// Opt-in smoke test against the installed Grok Build CLI:
//   GROK_LIVE=1 [GROK_BIN=/path/to/grok] node scripts/grok-live-smoke.mjs [--record <folder>]
// Not run against a real CLI yet: expect to correct it the first time.
// Uses the built dist/ and the login that grok has cached, so it spends a
// little of your quota: five short prompts, to GROK_MODEL if you set it. It
// runs in a temp folder. Its sessions stay in Grok's history, since Grok
// offers no way to delete them. GROK_ONLY=G1,G3 picks steps. It checks for an
// update and installs none.
// --record writes what the runner and Grok wrote to each other into that
// folder, without tokens, home paths and email addresses.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbortError,
  createGrokSession,
  createModelCatalogService,
  createProviderUpdateService,
  runGrok,
} from "../dist/index.js";
import { assert, cliVersion, createRecorder, recordFolder, startSmoke } from "./live-smoke.mjs";

const { step, finish } = startSmoke({ name: "Grok Build", prefix: "GROK", needs: { G2: "G1" } });
const executablePath = process.env.GROK_BIN || "grok";
const recordTo = recordFolder();
const version = cliVersion("Grok Build", executablePath);
const cwd = mkdtempSync(join(tmpdir(), "grok-smoke-"));
const recorder = recordTo ? createRecorder({ folder: recordTo, provider: "grok", version, folders: [cwd] }) : undefined;
const model = process.env.GROK_MODEL;
const base = {
  cwd,
  executablePath,
  ...(model ? { model } : {}),
  ...(recorder ? { spawnFn: recorder.spawnFn } : {}),
};
const LIMIT = { timeoutMs: 120_000 };
let first = "";

await step("G1", async () => {
  const result = await runGrok({
    ...base,
    ...LIMIT,
    prompt: "Remember the word PINEAPPLE. Reply with the single word PONG.",
  });
  assert(/PONG/.test(result.text), `text was ${JSON.stringify(result.text)}`);
  assert(result.sessionId, "missing session id");
  first = result.sessionId;
  return { text: result.text, usage: result.usage };
});

await step("G2", async () => {
  assert(first, "G1 left no session");
  const result = await runGrok({
    ...base,
    ...LIMIT,
    resumeSessionId: first,
    prompt: "What word did I ask you to remember? Reply with just the word.",
  });
  assert(/PINEAPPLE/i.test(result.text), `resumed text was ${JSON.stringify(result.text)}`);
  return { text: result.text };
});

// Without a yes, nothing is written.
await step("G3", async () => {
  /** @type {string[]} */
  const asked = [];
  const result = await runGrok({
    ...base,
    ...LIMIT,
    prompt:
      "Run exactly `echo hi > g3.txt` with your shell tool, once. If you may not, reply with the single word REFUSED.",
    onPermissionRequest: async ({ toolCall, options }) => {
      asked.push(toolCall.name);
      return options.find(({ kind }) => kind === "reject_once")?.id ?? "cancel";
    },
  });
  assert(asked.length > 0, "Grok asked for nothing");
  assert(!existsSync(join(cwd, "g3.txt")), "a rejected command ran");
  return { asked, text: result.text };
});

await step("G4", async () => {
  const session = await createGrokSession(base);
  try {
    const controller = new AbortController();
    const error = await session
      .runTurn({
        ...LIMIT,
        prompt: "Count from 1 to 300, one number per line, without using any tool.",
        signal: controller.signal,
        onAssistantTextDelta: () => controller.abort(),
      })
      .then(
        () => undefined,
        (caught) => caught,
      );
    assert(error instanceof AbortError, `expected AbortError, got ${error?.name}: ${error?.message}`);
    return { aborted: error.name, models: session.models.map((option) => option.id) };
  } finally {
    await session.close();
  }
});

await step("G5", async () => {
  const catalog = await createModelCatalogService({ clis: { grok: { path: executablePath } } }).getCatalog("grok", cwd);
  assert(catalog.models.length > 1, "no models");
  const status = await createProviderUpdateService({ clis: { grok: { path: executablePath } } }).check("grok");
  assert(status.installedVersion, `the update check answered ${JSON.stringify(status)}`);
  return { models: catalog.models.map((option) => option.id), status };
});

recorder?.save();
rmSync(cwd, { recursive: true, force: true });
finish();
