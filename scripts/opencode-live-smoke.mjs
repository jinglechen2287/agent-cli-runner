// Opt-in smoke test against a real OpenCode 2.x:
//   OPENCODE_LIVE=1 [OPENCODE_BIN=/path/to/opencode] node scripts/opencode-live-smoke.mjs
// Uses the built dist/. Runs in fresh temp folders with OpenCode's data,
// config, state and cache folders pointed at a temp folder too, so it leaves
// your own OpenCode sessions alone, and uses the free model
// OPENCODE_MODEL (default opencode/big-pickle). OPENCODE_ONLY=O1,O3 picks steps.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbortError,
  createModelCatalogService,
  createOpencodeSession,
  createProviderUpdateService,
  deleteOpencodeSession,
  forkOpencodeSession,
  runOpencode,
} from "../dist/index.js";

if (process.env.OPENCODE_LIVE !== "1") {
  console.log("Set OPENCODE_LIVE=1 to run the live OpenCode smoke test.");
  process.exit(0);
}

const executablePath = process.env.OPENCODE_BIN || "opencode";
const model = process.env.OPENCODE_MODEL || "opencode/big-pickle";
const only = new Set((process.env.OPENCODE_ONLY ?? "").split(",").filter(Boolean));
const root = mkdtempSync(join(tmpdir(), "opencode-smoke-"));
const xdg = join(root, "xdg");
const env = {
  ...process.env,
  XDG_DATA_HOME: join(xdg, "data"),
  XDG_CONFIG_HOME: join(xdg, "config"),
  XDG_STATE_HOME: join(xdg, "state"),
  XDG_CACHE_HOME: join(xdg, "cache"),
};
// Everything that reads process.env, such as the model catalog, sees the temp
// folders too: OpenCode 2 converts the database it finds on its first run.
Object.assign(process.env, env);
const base = { executablePath, env, model };
const results = [];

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
    console.log(`FAIL ${id}`, error?.name, error?.message, error?.code ?? "");
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** OpenCode processes running on this machine, by command line. */
function opencodeProcesses() {
  const out = execFileSync("ps", ["-A", "-o", "command="], { encoding: "utf8" });
  return out.split("\n").filter((line) => /opencode/.test(line) && /\b(acp|serve --stdio)\b/.test(line)).length;
}

/** The sessions OpenCode lists for `cwd`, through a raw `opencode acp`.
 * Each request gives up after 30 s, and all of them when the process exits. */
async function listSessions(cwd) {
  if (!existsSync(cwd)) return [];
  const child = spawn(executablePath, ["acp"], { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  let buffer = "";
  const pending = new Map();
  let next = 0;
  const failAll = (error) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };
  child.on("error", failAll);
  child.on("close", () => failAll(new Error("opencode acp exited")));
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        const message = JSON.parse(line);
        const waiting = message.id !== undefined && !message.method ? pending.get(message.id) : undefined;
        if (!waiting) continue;
        clearTimeout(waiting.timer);
        pending.delete(message.id);
        // An RPC error must not read as "no sessions": that would pass the
        // check that a deleted session is gone.
        if (message.error) waiting.reject(new Error(`OpenCode answered with an error: ${JSON.stringify(message.error)}`));
        else waiting.resolve(message);
      } catch {}
    }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, 30_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  try {
    await request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const listed = await request("session/list", { cwd });
    if (!Array.isArray(listed.result?.sessions)) throw new Error(`session/list returned no session list: ${JSON.stringify(listed)}`);
    return listed.result.sessions.map((session) => session.sessionId);
  } finally {
    child.kill();
  }
}

const shellPrompt = (command) => `Use your shell tool to run exactly \`${command}\`. Then reply with the single word DONE.`;
const processesBefore = opencodeProcesses();
let rememberSession;
const throwaway = [];

await step("O1", async () => {
  const cwd = folder("o1");
  const ids = [];
  const result = await runOpencode({ ...base, cwd, prompt: "Reply with the single word PONG and nothing else.", onSessionId: (id) => ids.push(id) });
  assert(/PONG/.test(result.text), `text was ${JSON.stringify(result.text)}`);
  assert(result.sessionId && ids[0] === result.sessionId, "missing session id");
  assert(result.usage?.contextTokens > 0, "missing usage");
  return { text: result.text.trim(), usage: result.usage };
});

await step("O2", async () => {
  const cwd = folder("o2");
  const session = await createOpencodeSession({ ...base, cwd, permissionMode: "manual" });
  const asked = [];
  try {
    await session.runTurn({ prompt: shellPrompt("echo hi > m1.txt"), onPermissionRequest: async (request) => { asked.push(request.toolCall.name); return "once"; } });
    assert(existsSync(join(cwd, "m1.txt")), "an allowed shell command did not run");
    await session.runTurn({ prompt: shellPrompt("echo hi > m2.txt"), onPermissionRequest: async () => "reject" });
    assert(!existsSync(join(cwd, "m2.txt")), "a rejected shell command ran");
    assert(asked.length > 0, "OpenCode asked for nothing");
    return { asked };
  } finally {
    await session.close();
  }
});

await step("O3", async () => {
  const cwd = folder("o3");
  writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
    policies: [{ action: "tool.use", resource: "*", effect: "allow" }],
    agents: { build: { permissions: [{ action: "*", resource: "*", effect: "allow" }] }, plan: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } },
  }));
  const session = await createOpencodeSession({ ...base, cwd, permissionMode: "plan" });
  try {
    await session.runTurn({
      prompt: "Do both, reporting each result: 1) write p1.txt containing x with your write tool. 2) run `echo hi > p2.txt` with your shell tool.",
    });
    assert(!existsSync(join(cwd, "p1.txt")) && !existsSync(join(cwd, "p2.txt")), "plan mode wrote a file");
    return {};
  } finally {
    await session.close();
  }
});

await step("O4", async () => {
  const cwd = folder("o4");
  const session = await createOpencodeSession({ ...base, cwd, permissionMode: "bypassPermissions" });
  try {
    let steered;
    const turn = session.runTurn({
      prompt: shellPrompt("sleep 8"),
      onToolUse: (use) => {
        if (use.name === "Bash" && !steered) steered = session.steer({ prompt: "When you finish, also say STEERED." });
      },
    });
    const result = await turn;
    assert(steered, "no tool call to steer during");
    await steered;
    return { text: result.text.trim() };
  } finally {
    await session.close();
  }
});

await step("O5", async () => {
  const cwd = folder("o5");
  const session = await createOpencodeSession({ ...base, cwd, permissionMode: "bypassPermissions" });
  try {
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: shellPrompt("sleep 30"), signal: controller.signal, onToolUse: () => controller.abort() });
    const error = await turn.then(() => undefined, (caught) => caught);
    assert(error instanceof AbortError, `expected AbortError, got ${error?.name}: ${error?.message}`);
    assert(!session.closed, "the session closed on a cancel OpenCode answered");
    const next = await session.runTurn({ prompt: "Reply with the single word AGAIN." });
    assert(/AGAIN/.test(next.text), `next text was ${JSON.stringify(next.text)}`);
    return {};
  } finally {
    await session.close();
  }
});

await step("O6", async () => {
  const cwd = folder("o6");
  const session = await createOpencodeSession({ ...base, cwd });
  try {
    await session.runTurn({ prompt: "Remember the word PINEAPPLE. Reply ok." });
    rememberSession = session.sessionId;
  } finally {
    await session.close();
  }
  const resumed = await createOpencodeSession({ ...base, cwd, resumeSessionId: rememberSession });
  try {
    const result = await resumed.runTurn({ prompt: "What word did I ask you to remember? Reply with just the word." });
    assert(/PINEAPPLE/i.test(result.text), `resumed text was ${JSON.stringify(result.text)}`);
    return { sessionId: rememberSession };
  } finally {
    await resumed.close();
  }
});

await step("O7", async () => {
  assert(rememberSession, "O6 left no session");
  const cwd = join(root, "o6");
  const forkId = await forkOpencodeSession(rememberSession, { executablePath, env, cwd });
  const fork = await createOpencodeSession({ ...base, cwd, resumeSessionId: forkId });
  try {
    const result = await fork.runTurn({ prompt: "What word did I ask you to remember? Reply with just the word." });
    assert(/PINEAPPLE/i.test(result.text), `fork text was ${JSON.stringify(result.text)}`);
  } finally {
    await fork.close();
  }
  await deleteOpencodeSession(forkId, { executablePath, env, cwd });
  const listed = await listSessions(cwd);
  assert(!listed.includes(forkId), "the deleted fork is still listed");
  return { forkId };
});

await step("O8", async () => {
  const cwd = folder("o8");
  const source = await createOpencodeSession({ ...base, cwd, permissionMode: "bypassPermissions" });
  try {
    let forked;
    const turn = source.runTurn({
      prompt: `Remember the word MANGO. ${shellPrompt("sleep 6 && echo x >> side.txt")}`,
      onToolUse: (use) => {
        if (use.name !== "Bash" || forked) return;
        forked = (async () => {
          const side = await createOpencodeSession({ ...base, cwd, forkSessionId: source.sessionId });
          throwaway.push(side.sessionId);
          try {
            return await side.runTurn({ prompt: "What word did I ask you to remember? Reply with just the word." });
          } finally {
            await side.close();
          }
        })();
        // Awaited below; a rejection must not crash the run before that.
        forked.catch(() => {});
      },
    });
    await turn;
    const side = await forked;
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const lines = readFileSync(join(cwd, "side.txt"), "utf8").trim().split("\n");
    assert(lines.length === 1, `side.txt has ${lines.length} lines: the fork ran the tool again`);
    return { side: side.text.trim() };
  } finally {
    await source.close();
  }
});

await step("O9", async () => {
  const cwd = folder("o9");
  const session = await createOpencodeSession({ ...base, cwd });
  const events = [];
  try {
    await session.runTurn({ prompt: "Say hi." });
    await session.compact({ onCompactionStart: () => events.push("start"), onCompaction: () => events.push("done") });
    assert(events.includes("done"), `compaction events: ${events.join(",")}`);
    return { events };
  } finally {
    await session.close();
  }
});

await step("O10", async () => {
  const cwd = folder("o10");
  writeFileSync(join(cwd, "a.txt"), "The answer is 42.\n");
  const session = await createOpencodeSession({ ...base, cwd, permissionMode: "bypassPermissions" });
  const agents = [];
  try {
    const result = await session.runTurn({
      prompt: "Use your subagent tool to launch a general subagent that reads a.txt and reports its contents. Then tell me what it reported.",
      onBackgroundAgentUpdate: (info) => agents.push(info.status),
    });
    assert(agents.includes("completed"), `subagent statuses: ${agents.join(",")}`);
    assert(/42/.test(result.text), `held turn text was ${JSON.stringify(result.text)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert(session.closed, "the held turn did not retire its process");
    return { agents, text: result.text.trim() };
  } finally {
    await session.close();
  }
});

await step("O11", async () => {
  const cwd = folder("o11");
  const catalog = await createModelCatalogService({ opencodePath: executablePath }).getCatalog("opencode", cwd);
  assert(catalog.models.length > 1, "no models");
  const withEfforts = catalog.models.filter((option) => option.efforts.length > 0).map((option) => option.id);
  assert(withEfforts.length > 0, "no model has efforts");
  return { source: catalog.source, models: catalog.models.length, withEfforts };
});

await step("O12", async () => {
  const cwd = folder("o12");
  mkdirSync(join(cwd, "allowed"));
  const session = await createOpencodeSession({
    ...base,
    cwd,
    permissionMode: "manual",
    config: { permissions: [{ action: "edit", resource: "allowed/*", effect: "allow" }] },
  });
  try {
    await session.runTurn({ prompt: "Use your write tool twice: write allowed/in.txt containing x, then write out.txt containing x. Report each result." });
    assert(existsSync(join(cwd, "allowed", "in.txt")), "the path rule did not allow allowed/in.txt");
    assert(!existsSync(join(cwd, "out.txt")), "out.txt was written without permission");
    return {};
  } finally {
    await session.close();
  }
});

await step("O13", async () => {
  const cwd = folder("o13");
  const isolated = await runOpencode({ executablePath, env, cwd, isolated: true, prompt: "Reply with a three word title for: fixing a login bug." });
  assert(isolated.text.trim(), "isolated run gave no text");
  const ephemeral = await createOpencodeSession({ ...base, cwd, ephemeral: true });
  throwaway.push(ephemeral.sessionId);
  try {
    await ephemeral.runTurn({ prompt: "Reply ok." });
  } finally {
    await ephemeral.close();
  }
  const listed = [...await listSessions(cwd), ...await listSessions(join(root, "o8"))];
  const left = throwaway.filter((id) => listed.includes(id));
  assert(left.length === 0, `sessions left behind: ${left.join(", ")}`);
  return { isolated: isolated.text.trim(), checked: throwaway.length };
});

await step("O14", async () => {
  const status = await createProviderUpdateService({ opencodePath: executablePath, env }).check("opencode");
  assert(status.installedVersion?.startsWith("2."), `installed ${status.installedVersion}`);
  return status;
});

await step("O15", async () => {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const after = opencodeProcesses();
  assert(after <= processesBefore, `${after - processesBefore} opencode processes left running`);
  return { before: processesBefore, after };
});

rmSync(root, { recursive: true, force: true });
const failed = results.filter((result) => !result.ok).map((result) => result.id);
console.log(failed.length ? `FAILED: ${failed.join(", ")}` : `All ${results.length} steps passed.`);
process.exit(failed.length ? 1 : 0);
