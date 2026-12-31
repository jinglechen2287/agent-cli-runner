// Opt-in smoke test against a real Hermes Agent 0.23.5+:
//   HERMES_LIVE=1 [HERMES_BIN=/path/to/hermes] node scripts/hermes-live-smoke.mjs
// Last run against Hermes 0.23.6.
// Uses the built dist/ and your default Hermes profile (its gateway, its
// sessions and its model quota). Every session it opens in a temp folder is
// deleted afterwards. HERMES_ONLY=H1,M2 picks steps; HERMES_MODEL picks the
// model (default: the profile's). Steps named M call the model. HERMES_BARE_PROFILE
// names a tool-free profile (`platform_toolsets: {acp: []}`) for the isolated step.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, startSmoke } from "./live-smoke.mjs";

const { step, finish } = startSmoke({
  name: "Hermes",
  prefix: "HERMES",
  needs: { H4: "H3", H5: "H3", H6: "H3", M4: "M2", M5: "M2", M6: "M2" },
});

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
const root = mkdtempSync(join(tmpdir(), "hermes-smoke-"));
const base = { executablePath, ...(model ? { model } : {}) };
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

function gatewayPids() {
  try {
    return execFileSync("pgrep", ["-f", "hermes_cli.main --profile default gateway run"], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean);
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
  assert(
    before.some((pid) => after.includes(pid)),
    `gateway gone: ${before.join()} -> ${after.join()}`,
  );
  return { sessionId: session.sessionId, gateway: after };
});

await step("H2", async () => {
  const session = await open({
    cwd: folder("h2"),
    model: "openai-codex:gpt-5.5",
    effort: "low",
    serviceTier: "fast",
    mode: "accept_edits",
  });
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
  const missing = await createHermesSession({
    ...base,
    cwd: folder("h4"),
    resumeSessionId: "local-0000000000000000missing",
  }).catch((error) => error);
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
  const refused = await createHermesSession({ ...base, cwd: folder("h8"), isolated: true, profile: "default" }).catch(
    (error) => error,
  );
  assert(
    refused?.code === "isolated_unsupported",
    `isolated on the default profile gave ${refused?.code ?? "a session"}`,
  );
  if (!bareProfile) return { bare: "skipped (set HERMES_BARE_PROFILE)" };
  const result = await runHermes({
    ...base,
    cwd: folder("h8b"),
    isolated: true,
    profile: bareProfile,
    prompt: "Reply with exactly: bare",
  });
  return { bare: result.text };
});

await step("H9", async () => {
  const catalog = await createModelCatalogService({ clis: { hermes: { path: executablePath } } }).getCatalog(
    "hermes",
    folder("h9"),
  );
  assert(
    catalog.source === "hermes-acp" && catalog.models.length > 1,
    `catalog: ${catalog.source}, ${catalog.models.length} models`,
  );
  const current = catalog.models[0];
  return {
    models: catalog.models.length,
    default: current?.label,
    tiers: current?.serviceTiers.map((tier) => tier.id),
  };
});

await step("H10", async () => {
  const status = await createProviderUpdateService({ clis: { hermes: { path: executablePath } } }).check("hermes");
  assert(status.state === "current" || status.state === "update_available", `update check: ${JSON.stringify(status)}`);
  return status;
});

// --- model ----------------------------------------------------------------

let talking;
await step("M1", async () => {
  const usage = [];
  const result = await runHermes({
    ...base,
    cwd: folder("m1"),
    ephemeral: true,
    prompt: "Reply with exactly the word: pong",
    onUsage: (u) => usage.push(u),
  });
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
    prompt:
      "Create a file named note.txt in the current folder containing the word hello, using your file-writing tool. Do not use the terminal.",
    onPermissionRequest: async (request) => {
      asked.push({ name: request.toolCall.name, paths: request.paths });
      return request.options.find((option) => option.kind === "reject_once")?.id ?? "cancel";
    },
  });
  await session.close();
  assert(
    asked.some((ask) => ask.name === "Edit"),
    `no edit approval asked: ${JSON.stringify(asked)}`,
  );
  assert(!existsSync(join(cwd, "note.txt")), "the denied edit was written");
  return { asked, text: result.text.slice(0, 120) };
});

await step("M4", async () => {
  assert(talking, "M2 opened no session");
  const controller = new AbortController();
  const turn = talking.runTurn({
    prompt: "Write the numbers from 1 to 2000, one per line, nothing else.",
    signal: controller.signal,
  });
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
  const result = await talking
    .compact({
      instructions: "the replies so far",
      onCompactionStart: (info) => events.push(["start", info]),
      onCompaction: (info) => events.push(["done", info]),
      onCompactionFailed: (info) => events.push(["failed", info]),
    })
    .catch((error) => {
      // A conversation this short has nothing Hermes would remove: its no-op
      // reply must come back as a failed compaction, and nothing else may.
      if (error?.code === "compaction_failed" && /No changes from compression/.test(error.message))
        return { noOp: true };
      throw error;
    });
  const ended = result.noOp ? "failed" : "done";
  assert(
    events.length === 2 && events[0]?.[0] === "start" && events[1]?.[0] === ended,
    `events: ${JSON.stringify(events)}`,
  );
  return { events, noOp: result.noOp === true };
});

await step("M7", async () => {
  // 64x64 pixels of red. A model can't tell the color of a single one.
  const image = join(folder("m7"), "red.png");
  writeFileSync(
    image,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PQQkAAAgAsetfWiP4FgYrsKZeS0BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEDgsqnc8OJg6Ln3AAAAAElFTkSuQmCC",
      "base64",
    ),
  );
  const result = await runHermes({
    ...base,
    cwd: folder("m7"),
    ephemeral: true,
    prompt: "What color is this image? One word.",
    imagePaths: [image],
  });
  assert(/red/i.test(result.text), `a red image was called ${JSON.stringify(result.text)}`);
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
  /** What Hermes said with no turn open, which it may do in more than one go. */
  const said = [];
  const session = await open({
    cwd: folder("m9"),
    replyQuietMs: 5_000,
    onContinuation: () => ({ onAssistantText: (text) => said.push(text) }),
  });
  await session.runTurn({
    prompt:
      "Start this shell command in the background with notification on completion, then reply 'started' without waiting: sleep 5 && echo smoke-done. When you are told that it finished, use no tools and reply with exactly: it is done",
  });
  const deadline = Date.now() + 90_000;
  while (!/it is done/i.test(said.join("")) && Date.now() < deadline)
    await new Promise((done) => setTimeout(done, 1_000));
  await session.close();
  assert(/it is done/i.test(said.join("")), `Hermes said ${JSON.stringify(said)} once the command had finished`);
  return { said };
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
finish();
