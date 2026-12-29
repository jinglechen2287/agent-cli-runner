import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgySession, startAgyProcess, type AgyProcess, type CreateAgySessionOptions } from "../src/index.js";
import { writeLaunchMessage, writeReport, writeSubagent } from "./helpers/agy-brain.js";
import { answer, fakeAgy, SESSION, tick, type FakeAgy, type FakeAgyOptions } from "./helpers/fake-agy.js";

const folders: string[] = [];
function folder(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `agy-${name}-`));
  folders.push(dir);
  return dir;
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(options: FakeAgyOptions = {}, launch: { dangerouslySkipPermissions?: boolean } = {}) {
  const agy = fakeAgy({ onPrompt: answer("ok"), ...options });
  const [home, cwd] = [folder("home"), folder("project")];
  const process = await startAgyProcess({ cwd, env: { HOME: home }, spawnFn: agy.spawnFn, ...launch });
  const open = (more: Partial<CreateAgySessionOptions> = {}) => createAgySession({ process, cwd, stepReader: null, replyQuietMs: 30, ...more });
  return { agy, home, cwd, process, open };
}

const methods = (agy: FakeAgy) => agy.requests.flatMap((message) => message.method ?? []);
const paramsOf = (agy: FakeAgy, method: string) => agy.requests.filter((message) => message.method === method).map((message) => message.params);
const launchTool = (agy: FakeAgy, tool: Record<string, unknown>) => agy.update({ sessionUpdate: "tool_call", status: "in_progress", ...tool });

/** Expects the process to have gone, and to take no other session. */
async function expectEnded(agy: FakeAgy, process: AgyProcess, open: () => Promise<unknown>) {
  await vi.waitFor(() => expect(process.closed).toBe(true));
  expect(agy.child.kill).toHaveBeenCalled();
  await expect(open()).rejects.toThrow("closed");
}

describe("sessions on one agy process", () => {
  it("open one after another, signing in once", async () => {
    const { agy, process, open } = await setup();
    const first = await open();
    expect(await first.runTurn({ prompt: "one" })).toMatchObject({ text: "ok", sessionId: SESSION });
    await first.close();
    expect(first.closed).toBe(true);
    expect(process.closed).toBe(false);

    const second = await open({ resumeSessionId: SESSION });
    expect(await second.runTurn({ prompt: "two" })).toMatchObject({ text: "ok", sessionId: SESSION });
    await second.close();
    expect(methods(agy)).toEqual([
      "initialize", "authenticate",
      "session/new", "session/prompt", "session/close",
      "session/resume", "session/prompt", "session/close",
    ]);
    expect(agy.child.kill).not.toHaveBeenCalled();
    await process.close();
    expect(process.closed).toBe(true);
    expect(agy.child.kill).toHaveBeenCalled();
  });

  it("each bring their own system prompt and MCP servers", async () => {
    const { agy, open, process } = await setup();
    await (await open({ appendSystemPrompt: "first", mcpServers: [{ type: "http", name: "host", url: "http://127.0.0.1:1/a" }] })).close();
    await (await open({ resumeSessionId: SESSION, appendSystemPrompt: "second", mcpServers: [{ type: "http", name: "host", url: "http://127.0.0.1:1/b" }] })).close();
    expect(paramsOf(agy, "session/new")).toMatchObject([{ mcpServers: [{ url: "http://127.0.0.1:1/a" }], _meta: { antigravity: { systemPrompt: { append: "first" } } } }]);
    expect(paramsOf(agy, "session/resume")).toMatchObject([{ sessionId: SESSION, mcpServers: [{ url: "http://127.0.0.1:1/b" }], _meta: { antigravity: { systemPrompt: { append: "second" } } } }]);
    await process.close();
  });

  it("take nothing but the launch from what the process was given", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const [home, cwd] = [folder("home"), folder("project")];
    // As a host does that has one set of options for both.
    const first: CreateAgySessionOptions = { cwd, env: { HOME: home }, spawnFn: agy.spawnFn, stepReader: null, appendSystemPrompt: "first" };
    const process = await startAgyProcess(first);
    await (await createAgySession({ ...first, process })).close();
    await (await createAgySession({ ...first, process, resumeSessionId: SESSION, appendSystemPrompt: "second" })).close();
    expect(paramsOf(agy, "session/resume")).toMatchObject([{ sessionId: SESSION, _meta: { antigravity: { systemPrompt: { append: "second" } } } }]);
    await process.close();
  });

  it("hear only their own turns", async () => {
    const { agy, open, process } = await setup();
    const heard: string[] = [];
    const first = await open({ onContinuation: () => ({ onAssistantTextDelta: (text) => heard.push(`first: ${text}`) }) });
    await first.runTurn({ prompt: "one", onAssistantTextDelta: (text) => heard.push(`first: ${text}`) });
    await first.close();
    const second = await open({ resumeSessionId: SESSION });
    await second.runTurn({ prompt: "two", onAssistantTextDelta: (text) => heard.push(`second: ${text}`) });
    expect(heard).toEqual(["first: ok", "second: ok"]);
    // A request agy makes is answered once, by the session that is open.
    agy.ask("ask-1", "session/request_permission", { sessionId: SESSION, options: [{ optionId: "yes", kind: "allow_once" }], toolCall: { toolCallId: "t1", title: "ls" } });
    await vi.waitFor(() => expect(agy.requests.filter((message) => message.id === "ask-1")).toHaveLength(1));
    await second.close();
    await process.close();
  });

  it("approve what the process was started to approve", async () => {
    const { agy, open, process } = await setup({}, { dangerouslySkipPermissions: true });
    const session = await open();
    agy.ask("ask-1", "session/request_permission", { sessionId: SESSION, options: [{ optionId: "yes", kind: "allow_once" }], toolCall: { toolCallId: "t1", title: "ls" } });
    await vi.waitFor(() => expect(agy.requests.find((message) => message.id === "ask-1")?.result).toEqual({ outcome: { outcome: "selected", optionId: "yes" } }));
    await session.close();
    await process.close();
  });

  it("can't change what the process was started with", async () => {
    const { agy, home, open, process } = await setup({ onPrompt: (message, fake) => setTimeout(() => answer("ok")(message, fake), 50) });
    const asked: string[] = [];
    // Both would point the session at files that aren't the process's.
    const session = await open({ dangerouslySkipPermissions: true, geminiDir: join(home, "elsewhere"), env: { HOME: join(home, "nowhere") } });
    const turn = session.runTurn({ prompt: "go", onPermissionRequest: async (request) => { asked.push(request.kind); return "cancel"; } });
    agy.ask("ask-1", "session/request_permission", { sessionId: SESSION, options: [{ optionId: "yes", kind: "allow_once" }], toolCall: { toolCallId: "t1", title: "ls" } });
    await vi.waitFor(() => expect(agy.requests.find((message) => message.id === "ask-1")?.result).toEqual({ outcome: { outcome: "cancelled" } }));
    expect(asked).toEqual(["approval"]);
    await turn;
    await session.close();
    await process.close();
  });

  it("are refused in another folder, whose own skills the process knows nothing of", async () => {
    const { open, process } = await setup();
    await expect(open({ cwd: folder("other") })).rejects.toThrow("started in another folder");
    await (await open()).close();
    await process.close();
  });

  it("are refused while another is open, which goes on undisturbed", async () => {
    const { open, process } = await setup();
    const session = await open();
    await expect(open()).rejects.toThrow("already has a session open");
    expect(await session.runTurn({ prompt: "still here" })).toMatchObject({ text: "ok" });
    await session.close();
    await process.close();
  });

  it("can't be ones whose files go as their process ends", async () => {
    const { open, process } = await setup();
    for (const throwaway of [{ isolated: true }, { ephemeral: true }, { forkSessionId: SESSION }]) {
      await expect(open(throwaway)).rejects.toThrow("process of its own");
    }
    await (await open()).close();
    await process.close();
  });

  it("tell their listeners once that they closed, by themselves or with the process", async () => {
    const { agy, open, process } = await setup();
    const told: string[] = [];
    const first = await open();
    first.onClose(() => told.push("first"));
    await first.close();
    expect(told).toEqual(["first"]);
    first.onClose(() => told.push("first, asked later"));
    const second = await open({ resumeSessionId: SESSION });
    second.onClose(() => told.push("second"));
    process.onClose(() => told.push("process"));
    agy.child.emit("close", 1);
    await tick();
    expect(second.closed).toBe(true);
    expect(process.closed).toBe(true);
    expect(told.sort()).toEqual(["first", "first, asked later", "process", "second"]);
  });
});

describe("an agy process ends with its session", () => {
  it("when a turn is still running", async () => {
    const { agy, open, process } = await setup({ onPrompt: () => {} });
    const session = await open();
    const turn = session.runTurn({ prompt: "long" }).catch((error: Error) => error.message);
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    await session.close();
    expect(await turn).toBe("agy session closed");
    await expectEnded(agy, process, open);
  });

  it("when the session left a command running", async () => {
    const { agy, open, process } = await setup({
      onPrompt: (message, fake) => {
        launchTool(fake, { toolCallId: "server", title: "npm run dev", kind: "execute", rawInput: { CommandLine: "npm run dev", RunPersistent: true, IsDaemon: true } });
        answer("started")(message, fake);
      },
    });
    const session = await open({ commandHoldMs: 20 });
    expect(await session.runTurn({ prompt: "serve" })).toMatchObject({ text: "started" });
    await session.close();
    await expectEnded(agy, process, open);
  });

  it("when the session launched a subagent, which may go on after its report", async () => {
    let root = "";
    const { agy, home, open, process } = await setup({
      onPrompt: (message, fake) => {
        const call = { toolCallId: "call-1", name: "invoke_subagent", kind: "other", title: "Run invoke_subagent", rawInput: { Role: "Worker", TypeName: "self" } };
        launchTool(fake, call);
        writeSubagent(root, SESSION, "child-1");
        writeLaunchMessage(root, SESSION, "child-1", "call-1");
        writeReport(root, SESSION, "child-1", "m1", "done", "2026-11-20T22:04:22.957Z");
        fake.update({ sessionUpdate: "tool_call_update", ...call, status: "completed" });
        answer("reported")(message, fake);
      },
    });
    root = join(home, ".gemini", "antigravity-cli");
    const session = await open();
    expect(await session.runTurn({ prompt: "delegate" })).toMatchObject({ text: "reported" });
    await session.close();
    await expectEnded(agy, process, open);
  });

  it("when agy launched a subagent by itself between turns", async () => {
    const { agy, open, process } = await setup();
    const session = await open();
    await session.runTurn({ prompt: "go" });
    const call = { toolCallId: "call-1", name: "invoke_subagent", kind: "other", title: "Run invoke_subagent" };
    launchTool(agy, call);
    agy.update({ sessionUpdate: "tool_call_update", ...call, status: "completed" });
    await tick();
    await session.close();
    await expectEnded(agy, process, open);
  });

  it("but not because of a command that finished", async () => {
    const { open, process } = await setup({
      onPrompt: (message, fake) => {
        launchTool(fake, { toolCallId: "ls", title: "ls", kind: "execute", rawInput: { CommandLine: "ls" } });
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "ls", status: "completed" });
        answer("listed")(message, fake);
      },
    });
    const session = await open();
    expect(await session.runTurn({ prompt: "list" })).toMatchObject({ text: "listed" });
    await session.close();
    expect(process.closed).toBe(false);
    await process.close();
  });

  it("when agy says a command runs while the session closes", async () => {
    const { agy, open, process } = await setup({
      onRequest: (message, fake) => {
        if (message.method === "session/close") launchTool(fake, { toolCallId: "late", title: "npm test", kind: "execute" });
        return false;
      },
    });
    const session = await open();
    await session.close();
    await expectEnded(agy, process, open);
  });

  it("when agy won't close the session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { agy, open, process } = await setup({ onRequest: (message) => message.method === "session/close" });
    const session = await open();
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(2_000);
    await closing;
    vi.useRealTimers();
    await expectEnded(agy, process, open);
  });

  it("when agy doesn't answer a stop", async () => {
    const { agy, open, process } = await setup({ onPrompt: () => {} });
    const session = await open({ interruptGraceMs: 20 });
    const stop = new AbortController();
    const turn = session.runTurn({ prompt: "long", signal: stop.signal }).catch((error: Error) => error.name);
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    stop.abort();
    expect(await turn).toBe("AbortError");
    await expectEnded(agy, process, open);
  });

  it("when the session can't be opened", async () => {
    const { agy, open, process } = await setup({
      onRequest: (message, fake) => {
        if (message.method !== "session/resume") return false;
        fake.fail(message.id, { code: -32603, message: "Failed to read session" });
        return true;
      },
    });
    await expect(open({ resumeSessionId: SESSION })).rejects.toMatchObject({ name: "AgyTurnError", code: -32603 });
    await expectEnded(agy, process, open);
  });
});

describe("whether an agy process is current", () => {
  const write = (path: string, text: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  /** What agy reads as it starts, and where. */
  const SETTINGS = [
    [".gemini", "GEMINI.md"], [".gemini", "AGENTS.md"], [".gemini", "settings.json"],
    [".gemini", "antigravity-cli", "settings.json"],
    [".gemini", "config", "mcp_config.json"], [".gemini", "config", "skills", "tidy", "SKILL.md"],
  ];

  it("changes with each file agy read as it started, added or edited", async () => {
    for (const path of SETTINGS) {
      const { home, open, process } = await setup();
      await (await open()).close();
      expect(await process.isCurrent()).toBe(true);
      write(join(home, ...path), "new");
      expect({ path, current: await process.isCurrent() }).toEqual({ path, current: false });
      await process.close();
    }
  });

  it("changes with the project's own skills, but not with the empty folders agy makes for them", async () => {
    const { cwd, process } = await setup();
    for (const name of [".agents", ".gemini"]) mkdirSync(join(cwd, name, "skills"), { recursive: true });
    expect(await process.isCurrent()).toBe(true);
    write(join(cwd, ".agents", "skills", "tidy", "SKILL.md"), "new");
    expect(await process.isCurrent()).toBe(false);
    await process.close();
  });

  it("changes when something else wrote to the conversation after the session closed, and not when the session did", async () => {
    let log = "";
    const { home, open, process } = await setup({
      onPrompt: (message, fake) => {
        write(log, "the session's own steps");
        answer("ok")(message, fake);
      },
    });
    log = join(home, ".gemini", "antigravity-cli", "conversations", `${SESSION}.db-wal`);
    const session = await open();
    expect(await process.isCurrent()).toBe(false); // One is open.
    await session.runTurn({ prompt: "one" });
    await session.close();
    expect(await process.isCurrent()).toBe(true);
    write(log, "a turn from a terminal, which is longer");
    expect(await process.isCurrent()).toBe(false);
    await process.close();
    expect(await process.isCurrent()).toBe(false);
  });

  it("changes when something else wrote to a conversation it had open before its last one", async () => {
    const { home, open, process } = await setup();
    const log = (id: string) => join(home, ".gemini", "antigravity-cli", "conversations", `${id}.db`);
    write(log(SESSION), "one");
    write(log("other"), "two");
    await (await open({ resumeSessionId: SESSION })).close();
    await (await open({ resumeSessionId: "other" })).close();
    expect(await process.isCurrent()).toBe(true);
    write(log(SESSION), "one, and more");
    expect(await process.isCurrent()).toBe(false);
    await process.close();
  });

  it("changes when another agy replaced the tool descriptions this one's model reads, and not when it wrote the same", async () => {
    let tools = "";
    const { home, open, process } = await setup({
      // agy describes a server's tools as it connects, before it answers.
      onRequest: (message) => {
        if (message.method === "session/new") write(join(tools, "open_door.json"), "takes a code");
        return false;
      },
    });
    tools = join(home, ".gemini", "antigravity-cli", "mcp", "host");
    const mcpServers = [{ type: "http" as const, name: "host", url: "http://127.0.0.1:1/a" }];
    await (await open({ mcpServers })).close();
    expect(await process.isCurrent()).toBe(true);
    write(join(tools, "open_door.json"), "takes a code");
    expect(await process.isCurrent()).toBe(true);
    rmSync(join(tools, "open_door.json"));
    write(join(tools, "side_only.json"), "takes nothing");
    expect(await process.isCurrent()).toBe(false);
    await process.close();
  });

  it("doesn't change with the descriptions of tools the model is given directly", async () => {
    const { home, open, process } = await setup({ version: "1.6.5" });
    await (await open({ mcpServers: [{ type: "http", name: "host", url: "http://127.0.0.1:1/a" }], eagerMcpServers: ["host"] })).close();
    write(join(home, ".gemini", "antigravity-cli", "mcp", "host", "side_only.json"), "takes nothing");
    expect(await process.isCurrent()).toBe(true);
    await process.close();
  });

  it("changes when agy itself was updated", async () => {
    const agy = fakeAgy();
    const executablePath = join(folder("bin"), process.platform === "win32" ? "agy.exe" : "agy");
    writeFileSync(executablePath, "old", { mode: 0o755 });
    const held = await startAgyProcess({ cwd: folder("project"), env: { HOME: folder("home") }, spawnFn: agy.spawnFn, executablePath });
    expect(await held.isCurrent()).toBe(true);
    utimesSync(executablePath, new Date(), new Date(Date.now() + 60_000));
    expect(await held.isCurrent()).toBe(false);
    await held.close();
  });
});
