// Opt-in smoke test against the installed Claude Code:
//   CLAUDE_LIVE=1 [CLAUDE_BIN=/path/to/claude] node scripts/claude-live-smoke.mjs [--record <folder>]
// Last run against Claude Code 2.1.358.
// Uses the built dist/ and your own login, so it spends a little of your quota:
// about ten short prompts to CLAUDE_MODEL (default haiku). It runs in a temp
// folder, loads none of your settings, and deletes the sessions it made.
// CLAUDE_ONLY=C1,C3 picks steps. It checks for an update and installs none.
// --record writes what the runner and Claude Code wrote to each other into
// that folder, without tokens, home paths and email addresses.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbortError,
  createClaudeSession,
  createModelCatalogService,
  createProviderUpdateService,
  deleteClaudeSession,
  ProviderTurnError,
  runClaude,
} from "../dist/index.js";
import { assert, cliVersion, createRecorder, recordFolder, startSmoke } from "./live-smoke.mjs";

const { step, finish } = startSmoke({ name: "Claude Code", prefix: "CLAUDE", needs: { C2: "C1" } });
const executablePath = process.env.CLAUDE_BIN || "claude";
const recordTo = recordFolder();
const version = cliVersion("Claude Code", executablePath);
const cwd = mkdtempSync(join(tmpdir(), "claude-smoke-"));
const recorder = recordTo
  ? createRecorder({ folder: recordTo, provider: "claude", version, folders: [cwd] })
  : undefined;
/** @type {import("../dist/index.js").CreateClaudeSessionOptions} */
const base = {
  cwd,
  executablePath,
  model: process.env.CLAUDE_MODEL || "haiku",
  permissionMode: "dontAsk",
  settingSources: [],
  strictMcpConfig: true,
  settings: { disableClaudeAiConnectors: true },
  ...(recorder ? { spawnFn: recorder.spawnFn } : {}),
};
const LIMIT = { timeoutMs: 120_000 };
/** @type {Set<string>} */
const made = new Set();
const deleteMade = async () => {
  for (const id of made) {
    await deleteClaudeSession(id, { cwd });
    made.delete(id);
  }
};
let first = "";

await step("C1", async () => {
  /** @type {string[]} */
  const ids = [];
  const result = await runClaude({
    ...base,
    ...LIMIT,
    prompt: "Remember the word PINEAPPLE. Reply with the single word PONG.",
    onSessionId(id) {
      ids.push(id);
      made.add(id);
    },
  });
  assert(/PONG/.test(result.text), `text was ${JSON.stringify(result.text)}`);
  assert(result.sessionId && ids[0] === result.sessionId, "missing session id");
  assert((result.usage?.contextTokens ?? 0) > 0, "missing usage");
  first = result.sessionId;
  return { text: result.text, usage: result.usage };
});

await step("C2", async () => {
  assert(first, "C1 left no session");
  const result = await runClaude({
    ...base,
    ...LIMIT,
    resumeSessionId: first,
    prompt: "What word did I ask you to remember? Reply with just the word.",
  });
  assert(/PINEAPPLE/i.test(result.text), `resumed text was ${JSON.stringify(result.text)}`);
  return { text: result.text };
});

// A tool call and its result, a steer during it, a second turn on the same process, and a compaction.
await step("C3", async () => {
  writeFileSync(join(cwd, "a.txt"), "The answer is 42.\n");
  const session = await createClaudeSession({ ...base, tools: ["Read"], allowedTools: ["Read"] });
  made.add(session.sessionId);
  try {
    /** @type {string[]} */
    const used = [];
    /** @type {Promise<void> | undefined} */
    let steered;
    let results = 0;
    const read = await session.runTurn({
      ...LIMIT,
      prompt: "Read a.txt with your Read tool, then reply with the number in it.",
      onToolUse(use) {
        used.push(use.name);
        steered ??= session.steer({ prompt: "Also end your reply with the word BANANA." });
      },
      onToolResult: () => {
        results += 1;
      },
    });
    await steered;
    assert(used.includes("Read") && results > 0, `tools were ${used.join(",")}, with ${results} results`);
    assert(/42/.test(read.text) && /BANANA/.test(read.text), `text was ${JSON.stringify(read.text)}`);
    /** @type {string[]} */
    const events = [];
    const compacted = await session.compact({
      ...LIMIT,
      onCompactionStart: () => events.push("start"),
      onCompaction: () => events.push("done"),
      onCompactionFailed: ({ error }) => events.push(`failed: ${error}`),
    });
    assert(compacted.text === "" && events.includes("done"), `compaction events were ${events.join(",")}`);
    return { used, text: read.text, events, usage: compacted.usage };
  } finally {
    await session.close();
  }
});

await step("C4", async () => {
  const session = await createClaudeSession(base);
  made.add(session.sessionId);
  try {
    const controller = new AbortController();
    const error = await session
      .runTurn({
        ...LIMIT,
        prompt: "Count from 1 to 300, one number per line.",
        signal: controller.signal,
        onAssistantTextDelta: () => controller.abort(),
      })
      .then(
        () => undefined,
        (caught) => caught,
      );
    assert(error instanceof AbortError, `expected AbortError, got ${error?.name}: ${error?.message}`);
    assert(session.closed, "the session stayed open after an abort");
    return { aborted: error.name };
  } finally {
    await session.close();
  }
});

await step("C5", async () => {
  // An isolated run has a permission mode of its own.
  const { permissionMode: _mode, ...isolated } = base;
  const result = await runClaude({
    ...isolated,
    ...LIMIT,
    isolated: true,
    prompt: "Reply with a three word title for: fixing a login bug.",
  });
  assert(result.text, "the isolated run gave no text");
  return { title: result.text };
});

await step("C6", async () => {
  const catalog = await createModelCatalogService({ clis: { claude: { path: executablePath } } }).getCatalog(
    "claude",
    cwd,
  );
  assert(catalog.source !== "claude-fallback", "nothing could be read from claude --help");
  const status = await createProviderUpdateService({ clis: { claude: { path: executablePath } } }).check("claude");
  assert(status.installedVersion, `the update check answered ${JSON.stringify(status)}`);
  return { models: catalog.models.map((model) => model.id), status };
});

await step("C7", async () => {
  const error = await runClaude({
    ...base,
    ...LIMIT,
    model: "claude-no-such-model",
    prompt: "Reply with the single word PONG.",
    onSessionId: (id) => made.add(id),
  }).then(
    () => undefined,
    (caught) => caught,
  );
  assert(error instanceof ProviderTurnError, `expected ProviderTurnError, got ${error?.name}: ${error?.message}`);
  const { message, kind, code, retryable, text } = error;
  assert(kind === "invalid_request", `kind was ${kind}, code ${code}: ${message}`);
  return { message, kind, code, retryable, text };
});

await step("C8", async () => {
  const deleted = made.size;
  await deleteMade();
  return { deleted };
});

// CLAUDE_ONLY may have left that step out.
await deleteMade();

recorder?.save();
rmSync(cwd, { recursive: true, force: true });
finish();
