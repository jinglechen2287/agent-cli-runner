// Opt-in smoke test against a real Hermes Agent 0.23.5+:
//   HERMES_LIVE=1 [HERMES_BIN=/path/to/hermes] node scripts/hermes-live-smoke.mjs
// Uses the built dist/ and your default Hermes profile (its gateway, its
// sessions and its model quota). Every session it opens in a temp folder is
// deleted afterwards. HERMES_ONLY=H1,M2 picks steps; HERMES_MODEL picks the
// model (default: the profile's). Steps named M call the model. HERMES_BARE_PROFILE
// names a tool-free profile (`platform_toolsets: {acp: []}`) for the isolated step.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
if (process.env.HERMES_LIVE !== "1") {
  console.log("Set HERMES_LIVE=1 to run the live Hermes smoke test.");
  process.exit(0);
}

const {
  AbortError,
  createHermesSession,
  createModelCatalogService,
  createProviderUpdateService,
  deleteHermesSession,
  forkHermesSession,
  runHermes,
} = await import("../dist/index.js");

const executablePath = process.env.HERMES_BIN || "hermes";
const model = process.env.HERMES_MODEL || undefined;
const bareProfile = process.env.HERMES_BARE_PROFILE || undefined;
const only = new Set((process.env.HERMES_ONLY ?? "").split(",").filter(Boolean));
// Steps that build on another step's session bring it along.
const NEEDS = { H4: "H3", H5: "H3", H6: "H3", M4: "M2", M5: "M2", M6: "M2" };
const STEPS = ["H1", "H2", "H3", "H4", "H5", "H6", "H7", "H8", "H9", "H10", "M1", "M2", "M3", "M4", "M5", "M6", "M7", "M8", "M9"];
const unknown = [...only].filter((id) => !STEPS.includes(id));
if (unknown.length) {
  console.log(`Unknown HERMES_ONLY steps: ${unknown.join(", ")} (steps are ${STEPS.join(", ")})`);
  process.exit(1);
}
for (const id of [...only]) if (NEEDS[id]) only.add(NEEDS[id]);
const root = mkdtempSync(join(tmpdir(), "hermes-smoke-"));
const base = { executablePath, ...(model ? { model } : {}) };
const results = [];
const created = new Set();
const sessions = new Set();

/** A stdio MCP server with one `echo` tool, for M8. */
const MCP_SERVER = `
import { createInterface } from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    reply(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "smoke", version: "1" } });
  } else if (message.method === "tools/list") {
    reply(message.id, { tools: [{ name: "echo", description: "Echo text back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] });
  } else if (message.method === "tools/call") {
    reply(message.id, { content: [{ type: "text", text: "echo: " + (message.params.arguments?.text ?? "") }] });
  } else if (message.id !== undefined) {
    reply(message.id, {});
  }
});
`;

function folder(name) {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
}

async function step(id, run) {
  if (only.size && !only.has(id)) return;
  const started = Date.now();
  try {
    const detail = await run();
    results.push({ id, ok: true });
    console.log(`PASS ${id} (${Date.now() - started} ms)`, JSON.stringify(detail ?? {}));
  } catch (error) {
    results.push({ id, ok: false });
    console.log(`FAIL ${id}`, error?.name, error?.message, error?.code ?? "", error?.text ? `text=${JSON.stringify(error.text).slice(0, 200)}` : "");
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function gatewayPids() {
  try {
    return execFileSync("pgrep", ["-f", "hermes_cli.main --profile default gateway run"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** Open a session, remembering its id for cleanup. */
async function open(options) {
  const session = await createHermesSession({ ...base, ...options });
  created.add(session.sessionId);
  sessions.add(session);
  return session;
}

async function deleted(sessionId) {
  try {
    await deleteHermesSession(sessionId, { executablePath });
    return false;
  } catch (error) {
    return error?.code === "session_not_found";
  }
}

// --- no model -------------------------------------------------------------

await step("H1", async () => {
  // A cold or warm start; the gateway outlives the viewer.
  const session = await open({ cwd: folder("h1") });
  const before = gatewayPids();
  assert(before.length > 0, "no gateway running while a session is open");
  await session.close();
  const after = gatewayPids();
  assert(before.some((pid) => after.includes(pid)), `gateway gone: ${before} -> ${after}`);
  return { sessionId: session.sessionId, gateway: after };
});

await step("H2", async () => {
  const session = await open({ cwd: folder("h2"), model: "openai-codex:gpt-5.5", effort: "low", serviceTier: "fast", mode: "accept_edits" });
  await session.close();
  return { sessionId: session.sessionId };
});

let resumable;
await step("H3", async () => {
  const session = await open({ cwd: folder("h3") });
  const result = await session.runTurn({ prompt: "/tools" });
  assert(/Available tools|No tools available/.test(result.text), `unexpected /tools reply: ${result.text}`);
  resumable = session.sessionId;
  await session.close();
  return { tools: result.text.split("\n")[0] };
});

await step("H4", async () => {
  assert(resumable, "H3 opened no session");
  const session = await open({ cwd: folder("h3"), resumeSessionId: resumable });
  const result = await session.runTurn({ prompt: "/help" });
  assert(result.text.includes("/compress"), "no /help reply");
  await session.close();
  const missing = await createHermesSession({ ...base, cwd: folder("h4"), resumeSessionId: "local-0000000000000000missing" }).catch((error) => error);
  assert(missing?.code === "session_not_found", `missing session gave ${missing?.code}`);
  return { resumed: resumable };
});

await step("H5", async () => {
  assert(resumable, "H3 opened no session");
  const fork = await createHermesSession({ ...base, cwd: folder("h3"), forkSessionId: resumable });
  sessions.add(fork);
  const id = fork.sessionId;
  assert(id !== resumable, "the fork kept the source's id");
  await fork.close();
  assert(await deleted(id), `side fork ${id} still exists after close`);
  return { fork: id };
});

await step("H6", async () => {
  assert(resumable, "H3 opened no session");
  const id = await forkHermesSession(resumable, { cwd: folder("h3"), executablePath });
  created.add(id);
  await deleteHermesSession(id, { executablePath });
  assert(await deleted(id), `fork ${id} still exists after delete`);
  return { fork: id };
});

await step("H7", async () => {
  const session = await createHermesSession({ ...base, cwd: folder("h7"), ephemeral: true });
  sessions.add(session);
  const id = session.sessionId;
  await session.close();
  assert(await deleted(id), `ephemeral ${id} still exists after close`);
  return { ephemeral: id };
});

await step("H8", async () => {
  const refused = await createHermesSession({ ...base, cwd: folder("h8"), isolated: true, profile: "default" }).catch((error) => error);
  assert(refused?.code === "isolated_unsupported", `isolated on the default profile gave ${refused?.code ?? "a session"}`);
  if (!bareProfile) return { bare: "skipped (set HERMES_BARE_PROFILE)" };
  const result = await runHermes({ ...base, cwd: folder("h8b"), isolated: true, profile: bareProfile, prompt: "Reply with exactly: bare" });
  return { bare: result.text };
});

await step("H9", async () => {
  const catalog = await createModelCatalogService({ hermesPath: executablePath }).getCatalog("hermes", folder("h9"));
  assert(catalog.source === "hermes-acp" && catalog.models.length > 1, `catalog: ${catalog.source}, ${catalog.models.length} models`);
  const current = catalog.models[0];
  return { models: catalog.models.length, default: current?.label, tiers: current?.serviceTiers.map((tier) => tier.id) };
});

await step("H10", async () => {
  const status = await createProviderUpdateService({ hermesPath: executablePath }).check("hermes");
  assert(status.state === "current" || status.state === "update_available", `update check: ${JSON.stringify(status)}`);
  return status;
});

// --- model ----------------------------------------------------------------

let talking;
await step("M1", async () => {
  const usage = [];
  const result = await runHermes({ ...base, cwd: folder("m1"), ephemeral: true, prompt: "Reply with exactly the word: pong", onUsage: (u) => usage.push(u) });
  assert(/pong/i.test(result.text), `reply: ${result.text}`);
  return { text: result.text, usage: result.usage };
});

await step("M2", async () => {
  talking = await open({ cwd: folder("m2"), effort: "low" });
  const first = await talking.runTurn({ prompt: "Reply with exactly: one" });
  const second = await talking.runTurn({ prompt: "Reply with exactly: two", effort: "medium" });
  return { first: first.text, second: second.text, usage: second.usage };
});

await step("M3", async () => {
  const cwd = folder("m3");
  const asked = [];
  const session = await open({ cwd, mode: "default" });
  const result = await session.runTurn({
    prompt: "Create a file named note.txt in the current folder containing the word hello, using your file-writing tool. Do not use the terminal.",
    onPermissionRequest: async (request) => {
      asked.push({ name: request.toolCall.name, paths: request.paths });
      return request.options.find((option) => option.kind === "reject_once")?.id ?? "cancel";
    },
  });
  await session.close();
  assert(asked.some((ask) => ask.name === "Edit"), `no edit approval asked: ${JSON.stringify(asked)}`);
  assert(!existsSync(join(cwd, "note.txt")), "the denied edit was written");
  return { asked, text: result.text.slice(0, 120) };
});

await step("M4", async () => {
  assert(talking, "M2 opened no session");
  const controller = new AbortController();
  const turn = talking.runTurn({ prompt: "Write the numbers from 1 to 2000, one per line, nothing else.", signal: controller.signal });
  setTimeout(() => controller.abort(), 1_500);
  const error = await turn.catch((e) => e);
  assert(error instanceof AbortError, `abort gave ${error?.name}: ${error?.message}`);
  const after = await talking.runTurn({ prompt: "Reply with exactly: back" });
  return { after: after.text };
});

await step("M5", async () => {
  assert(talking, "M2 opened no session");
  let failed;
  const turn = talking.runTurn({ prompt: "Write a 300-word story about a lighthouse." }).catch((error) => {
    failed = error;
  });
  await new Promise((done) => setTimeout(done, 2_500));
  if (failed) throw failed;
  await talking.steer({ prompt: "Stop the story. Instead reply with exactly: steered" });
  const result = await turn;
  if (failed) throw failed;
  assert(/steered/i.test(result.text), `steered reply: ${result.text.slice(0, 200)}`);
  return { text: result.text };
});

await step("M6", async () => {
  assert(talking, "M2 opened no session");
  const events = [];
  const result = await talking.compact({
    instructions: "the replies so far",
    onCompactionStart: (info) => events.push(["start", info]),
    onCompaction: (info) => events.push(["done", info]),
    onCompactionFailed: (info) => events.push(["failed", info]),
  }).catch((error) => {
    // A conversation this short has nothing Hermes would remove: its no-op
    // reply must come back as a failed compaction, and nothing else may.
    if (error?.code === "compaction_failed" && /No changes from compression/.test(error.message)) return { noOp: true };
    throw error;
  });
  const ended = result.noOp ? "failed" : "done";
  assert(events.length === 2 && events[0]?.[0] === "start" && events[1]?.[0] === ended, `events: ${JSON.stringify(events)}`);
  return { events, noOp: result.noOp === true };
});

await step("M7", async () => {
  // A 1x1 red PNG.
  const image = join(folder("m7"), "red.png");
  writeFileSync(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));
  const result = await runHermes({ ...base, cwd: folder("m7"), ephemeral: true, prompt: "What color is this image? One word.", imagePaths: [image] });
  return { text: result.text };
});

await step("M8", async () => {
  // A stdio MCP server with one tool; its name must come back as mcp__smoke__echo.
  const server = join(folder("m8"), "server.mjs");
  writeFileSync(server, MCP_SERVER);
  const uses = [];
  const result = await runHermes({
    ...base,
    cwd: folder("m8"),
    ephemeral: true,
    mcpServers: [{ name: "smoke", command: process.execPath, args: [server] }],
    prompt: "Call the echo tool from the smoke MCP server with text 'hi', then reply with what it returned.",
    onToolUse: (use) => uses.push(use.name),
  });
  assert(uses.includes("mcp__smoke__echo"), `tool names: ${uses.join(", ")}`);
  return { uses, text: result.text.slice(0, 120) };
});

await step("M9", async () => {
  const ended = [];
  const session = await open({
    cwd: folder("m9"),
    replyQuietMs: 5_000,
    onContinuation: () => ({ onEnd: (outcome) => ended.push(outcome) }),
  });
  await session.runTurn({
    prompt: "Start this shell command in the background with notification on completion, then reply 'started' without waiting: sleep 5 && echo smoke-done",
  });
  const deadline = Date.now() + 90_000;
  while (ended.length === 0 && Date.now() < deadline) await new Promise((done) => setTimeout(done, 1_000));
  await session.close();
  assert(ended.length === 1, `continuations: ${ended.length}`);
  assert(ended[0].result, `the continuation failed: ${ended[0].error?.message}`);
  return { continuation: ended[0].result.text.slice(0, 120) };
});

for (const session of sessions) await session.close();
const leftover = [];
for (const id of created) {
  await deleteHermesSession(id, { executablePath }).catch((error) => {
    if (error?.code !== "session_not_found") leftover.push(`${id}: ${error?.message}`);
  });
}
if (leftover.length) console.log(`Could not delete smoke sessions from your profile:\n  ${leftover.join("\n  ")}`);
rmSync(root, { recursive: true, force: true });
const failed = results.filter((result) => !result.ok).map((result) => result.id);
console.log(failed.length ? `FAILED: ${failed.join(", ")}` : `All ${results.length} steps passed`);
process.exit(failed.length ? 1 : 0);
