// Opt-in smoke test against the installed Codex CLI:
//   CODEX_LIVE=1 [CODEX_BIN=/path/to/codex] node scripts/codex-live-smoke.mjs [--record <folder>]
// Last run against Codex 0.180.0.
// Uses the built dist/, your own login and your own Codex config, so it spends
// a little of your quota: about ten short prompts at low effort, to CODEX_MODEL
// if you set it. Turns run in a temp folder and a read-only sandbox. The
// threads it made are archived, since Codex deletes none.
// CODEX_ONLY=X1,X3 picks steps. It checks for an update and installs none.
// --record writes what the runner and the app-server wrote to each other into
// that folder, without tokens, home paths, email addresses and your config.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbortError,
  createCodexAppServerSession,
  createModelCatalogService,
  createProviderUpdateService,
  forkCodexThread,
  runCodex,
} from "../dist/index.js";
import { assert, cliVersion, createRecorder, recordFolder, startSmoke } from "./live-smoke.mjs";

const { step, finish } = startSmoke({ name: "Codex", prefix: "CODEX", needs: { X2: "X1" } });
const executablePath = process.env.CODEX_BIN || "codex";
const recordTo = recordFolder();
const version = cliVersion("Codex", executablePath);
const cwd = mkdtempSync(join(tmpdir(), "codex-smoke-"));
const recorder = recordTo
  ? createRecorder({
      folder: recordTo,
      provider: "codex",
      version,
      folders: [cwd],
      withhold: ["config/read", "account/read"],
    })
  : undefined;
const model = process.env.CODEX_MODEL;
/** @type {string[]} */
const unarchived = [];
const base = {
  cwd,
  executablePath,
  ...(model ? { model } : {}),
  ...(recorder ? { spawnFn: recorder.spawnFn } : {}),
};
/** @type {import("../dist/index.js").CodexSandboxPolicy} */
const sandboxPolicy = { type: "readOnly" };
const TURN = { effort: "low", sandboxPolicy, timeoutMs: 120_000 };

/**
 * Opens a session whose thread is archived when it closes.
 * @param {{ resumeSessionId?: string, archive?: boolean }} [options]
 */
const open = (options = {}) =>
  createCodexAppServerSession({
    ...base,
    archive: true,
    onArchiveError: (threadId, error) => unarchived.push(`${threadId}: ${error.message}`),
    ...options,
  });
let first = "";
/** The thread that X1 leaves for X2, until a session has archived it. */
let toArchive = "";

await step("X1", async () => {
  // Left unarchived: X2 resumes it.
  const session = await open({ archive: false });
  toArchive = session.sessionId;
  try {
    const result = await session.runTurn({
      ...TURN,
      prompt: "Remember the word PINEAPPLE. Reply with the single word PONG.",
    });
    assert(/PONG/.test(result.text), `text was ${JSON.stringify(result.text)}`);
    assert(result.sessionId === session.sessionId, "missing session id");
    assert((result.usage?.contextTokens ?? 0) > 0, "missing usage");
    first = session.sessionId;
    return { text: result.text, usage: result.usage };
  } finally {
    await session.close();
  }
});

await step("X2", async () => {
  assert(first, "X1 left no thread");
  const side = await runCodex({
    ...base,
    ...TURN,
    forkSessionId: first,
    prompt: "What word did I ask you to remember? Reply with just the word.",
  });
  assert(/PINEAPPLE/i.test(side.text), `side fork text was ${JSON.stringify(side.text)}`);
  // A copy that is kept has the history too.
  const copy = await forkCodexThread(first, base);
  /** @type {string[]} */
  const texts = [];
  for (const resumeSessionId of [copy, first]) {
    const session = await open({ resumeSessionId });
    try {
      const result = await session.runTurn({
        ...TURN,
        prompt: "What word did I ask you to remember? Reply with just the word.",
      });
      assert(
        /PINEAPPLE/i.test(result.text),
        `text resumed from ${resumeSessionId === copy ? "the copy" : "the thread"} was ${JSON.stringify(result.text)}`,
      );
      texts.push(result.text);
    } finally {
      await session.close();
      if (resumeSessionId === first) toArchive = "";
    }
  }
  return { side: side.text, texts };
});

// A command and its result, a steer during it, and a compaction.
await step("X3", async () => {
  writeFileSync(join(cwd, "a.txt"), "The answer is 42.\n");
  const session = await open();
  try {
    /** @type {string[]} */
    const used = [];
    /** @type {Promise<void> | undefined} */
    let steered;
    let results = 0;
    const read = await session.runTurn({
      ...TURN,
      prompt: "Run a shell command that prints a.txt, then reply with the number in it.",
      onToolUse(use) {
        used.push(use.name);
        steered ??= session.steer({ prompt: "Also end your reply with the word BANANA." });
      },
      onToolResult: () => {
        results += 1;
      },
    });
    await steered;
    assert(used.length > 0 && results > 0, `tools were ${used.join(",")}, with ${results} results`);
    assert(/42/.test(read.text) && /BANANA/.test(read.text), `text was ${JSON.stringify(read.text)}`);
    let compactions = 0;
    const compacted = await session.compact({
      timeoutMs: 120_000,
      onCompaction: () => {
        compactions += 1;
      },
    });
    assert(
      compacted.text === "" && compactions === 1,
      `${compactions} compactions, text ${JSON.stringify(compacted.text)}`,
    );
    return { used, text: read.text, usage: compacted.usage };
  } finally {
    await session.close();
  }
});

await step("X4", async () => {
  const session = await open();
  try {
    const controller = new AbortController();
    const error = await session
      .runTurn({
        ...TURN,
        prompt: "Count from 1 to 300, one number per line, without using any tool.",
        signal: controller.signal,
        onAssistantTextDelta: () => controller.abort(),
      })
      .then(
        () => undefined,
        (caught) => caught,
      );
    assert(error instanceof AbortError, `expected AbortError, got ${error?.name}: ${error?.message}`);
    assert(!session.closed, "the session closed after a stop that Codex confirmed");
    const next = await session.runTurn({ ...TURN, prompt: "Reply with the single word READY." });
    assert(/READY/.test(next.text), `next text was ${JSON.stringify(next.text)}`);
    return { aborted: error.name, next: next.text };
  } finally {
    await session.close();
  }
});

// `codex exec`, whose stdout is another format than the app-server's.
await step("X5", async () => {
  const result = await runCodex({
    ...base,
    effort: "low",
    timeoutMs: 120_000,
    isolated: true,
    prompt: "Reply with a three word title for: fixing a login bug.",
  });
  assert(result.text, "the isolated run gave no text");
  return { title: result.text };
});

await step("X6", async () => {
  const catalog = await createModelCatalogService({ clis: { codex: { path: executablePath } } }).getCatalog(
    "codex",
    cwd,
  );
  assert(catalog.models.length > 0, "no models");
  const status = await createProviderUpdateService({ clis: { codex: { path: executablePath } } }).check("codex");
  assert(status.installedVersion, `the update check answered ${JSON.stringify(status)}`);
  return { models: catalog.models.map((option) => option.id), status };
});

// X2 may have failed, or been left out by CODEX_ONLY.
if (toArchive) await (await open({ resumeSessionId: toArchive })).close();

await step("X7", async () => {
  assert(unarchived.length === 0, `threads left in your history: ${unarchived.join("; ")}`);
});

recorder?.save();
rmSync(cwd, { recursive: true, force: true });
finish();
