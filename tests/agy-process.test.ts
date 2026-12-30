import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgySession, startAgyProcess, type AgyProcess, type CreateAgySessionOptions } from "../src/index.js";
import { writeLaunchMessage, writeReport, writeSubagent } from "./helpers/agy-brain.js";
import {
  answer,
  configOptions,
  fakeAgy,
  SESSION,
  tick,
  type FakeAgy,
  type FakeAgyOptions,
} from "./helpers/fake-agy.js";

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
  const open = (more: Partial<CreateAgySessionOptions> = {}) =>
    createAgySession({ process, cwd, stepReader: null, replyQuietMs: 30, ...more });
  return { agy, home, cwd, process, open };
}

const methods = (agy: FakeAgy) => agy.requests.flatMap((message) => message.method ?? []);
const paramsOf = (agy: FakeAgy, method: string) =>
  agy.requests.filter((message) => message.method === method).map((message) => message.params);
const launchTool = (agy: FakeAgy, tool: Record<string, unknown>) =>
  agy.update({ sessionUpdate: "tool_call", status: "in_progress", ...tool });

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
      "initialize",
      "authenticate",
      "session/new",
      "session/prompt",
      "session/close",
      "session/resume",
      "session/prompt",
      "session/close",
    ]);
    expect(agy.child.kill).not.toHaveBeenCalled();
    await process.close();
    expect(process.closed).toBe(true);
    expect(agy.child.kill).toHaveBeenCalled();
  });

  it("end the process when a turn's settings would not go back, whatever agy says to the close", async () => {
    let turnOver = false;
    const { agy, process, open } = await setup({
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option" || !turnOver) return false;
        fake.fail(message.id, { code: -32603, message: "no" });
        return true;
      },
      onPrompt(message, fake) {
        turnOver = true;
        answer("ok")(message, fake);
      },
    });
    const notes: string[] = [];
    const session = await open({ onDiagnostic: (note) => notes.push(note) });
    const closing = session.runTurn({ prompt: "one", model: "claude-sonnet-4-6" }).then(() => session.close());
    await closing;
    expect(process.closed).toBe(true);
    expect(await process.isCurrent()).toBe(false);
    expect(notes).not.toEqual([]);
    expect(agy.child.kill).toHaveBeenCalled();
  });

  it("each bring their own system prompt and MCP servers", async () => {
    const { agy, open, process } = await setup();
    await (
      await open({
        appendSystemPrompt: "first",
        mcpServers: [{ type: "http", name: "host", url: "http://127.0.0.1:1/a" }],
      })
    ).close();
    await (
      await open({
        resumeSessionId: SESSION,
        appendSystemPrompt: "second",
        mcpServers: [{ type: "http", name: "host", url: "http://127.0.0.1:1/b" }],
      })
    ).close();
    expect(paramsOf(agy, "session/new")).toMatchObject([
      { mcpServers: [{ url: "http://127.0.0.1:1/a" }], _meta: { antigravity: { systemPrompt: { append: "first" } } } },
    ]);
    expect(paramsOf(agy, "session/resume")).toMatchObject([
      {
        sessionId: SESSION,
        mcpServers: [{ url: "http://127.0.0.1:1/b" }],
        _meta: { antigravity: { systemPrompt: { append: "second" } } },
      },
    ]);
    await process.close();
  });

  it("take nothing but the launch from what the process was given", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const [home, cwd] = [folder("home"), folder("project")];
    // As a host does that has one set of options for both.
    const first: CreateAgySessionOptions = {
      cwd,
      env: { HOME: home },
      spawnFn: agy.spawnFn,
      stepReader: null,
      appendSystemPrompt: "first",
    };
    const process = await startAgyProcess(first);
    await (await createAgySession({ ...first, process })).close();
    await (
      await createAgySession({ ...first, process, resumeSessionId: SESSION, appendSystemPrompt: "second" })
    ).close();
    expect(paramsOf(agy, "session/resume")).toMatchObject([
      { sessionId: SESSION, _meta: { antigravity: { systemPrompt: { append: "second" } } } },
    ]);
    await process.close();
  });

  it("take nothing from what agy still says of the last one while the next one opens", async () => {
    const OTHER = "77777777-2222-4333-8444-555555555555";
    let opened = 0;
    const { agy, open, process } = await setup({
      onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }),
      onRequest(message, fake) {
        if (message.method !== "session/new" || (opened += 1) === 1) return false;
        fake.update({ sessionUpdate: "usage_update", used: 1_000, size: 1_000_000 }, OTHER);
        fake.update({ sessionUpdate: "usage_update", used: 777_000, size: 1_000_000 }, SESSION);
        fake.respond(message.id, { sessionId: OTHER, configOptions: configOptions() });
        return true;
      },
    });
    await (await open()).close();
    const second = await open();
    expect(second.sessionId).toBe(OTHER);
    await expect(second.runTurn({ prompt: "two" })).resolves.toMatchObject({ usage: { contextTokens: 1_000 } });
    await second.close();
    expect(agy.child.kill).not.toHaveBeenCalled();
    await process.close();
  });

  it("refuse launch options that say something else than the process was started with, and take the same", async () => {
    const { home, open, process } = await setup({}, { dangerouslySkipPermissions: true });
    const others = [
      { dangerouslySkipPermissions: false },
      { env: { HOME: folder("other-home") } },
      { env: { HOME: home, GEMINI_API_KEY: "another" } },
      { geminiDir: folder("gemini") },
      { appDataDir: "other" },
      { authMethod: "api-key" },
      { executablePath: "/opt/agy" },
    ];
    for (const other of others)
      await expect(open(other)).rejects.toMatchObject({ provider: "agy", kind: "invalid_request" });
    const session = await open({
      dangerouslySkipPermissions: true,
      env: { HOME: home },
      executablePath: "agy",
      authMethod: "oauth-personal",
    });
    await session.close();
    await process.close();
    const placed = await startAgyProcess({
      cwd: folder("placed"),
      env: { HOME: home },
      geminiDir: folder("gemini"),
      spawnFn: fakeAgy().spawnFn,
    });
    await expect(open({ process: placed, env: { HOME: home, GEMINI_HOME: folder("other") } })).rejects.toMatchObject({
      kind: "invalid_request",
    });
    await placed.close();
    // Nor does a session get more allowed than its process.
    const plain = await setup();
    await expect(plain.open({ dangerouslySkipPermissions: true })).rejects.toMatchObject({ kind: "invalid_request" });
    await plain.process.close();
  });

  it("isn't started for a caller that has given up already", async () => {
    const agy = fakeAgy();
    const spawnFn = vi.fn(agy.spawnFn);
    await expect(
      startAgyProcess({ cwd: folder("project"), env: { HOME: folder("home") }, spawnFn, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("hear only their own turns", async () => {
    const { agy, open, process } = await setup();
    const heard: string[] = [];
    const first = await open({
      onContinuation: () => ({ onAssistantTextDelta: (text) => heard.push(`first: ${text}`) }),
    });
    await first.runTurn({ prompt: "one", onAssistantTextDelta: (text) => heard.push(`first: ${text}`) });
    await first.close();
    const second = await open({ resumeSessionId: SESSION });
    await second.runTurn({ prompt: "two", onAssistantTextDelta: (text) => heard.push(`second: ${text}`) });
    expect(heard).toEqual(["first: ok", "second: ok"]);
    // A request agy makes is answered once, by the session that is open.
    agy.ask("ask-1", "session/request_permission", {
      sessionId: SESSION,
      options: [{ optionId: "yes", kind: "allow_once" }],
      toolCall: { toolCallId: "t1", title: "ls" },
    });
    await vi.waitFor(() => expect(agy.requests.filter((message) => message.id === "ask-1")).toHaveLength(1));
    await second.close();
    await process.close();
  });

  it("approve what the process was started to approve", async () => {
    const { agy, open, process } = await setup({}, { dangerouslySkipPermissions: true });
    const session = await open();
    agy.ask("ask-1", "session/request_permission", {
      sessionId: SESSION,
      options: [{ optionId: "yes", kind: "allow_once" }],
      toolCall: { toolCallId: "t1", title: "ls" },
    });
    await vi.waitFor(() =>
      expect(agy.requests.find((message) => message.id === "ask-1")?.result).toEqual({
        outcome: { outcome: "selected", optionId: "yes" },
      }),
    );
    await session.close();
    await process.close();
  });

  it("leave the process alone when their open was aborted beforehand", async () => {
    const { process, open } = await setup();
    await expect(open({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(process.closed).toBe(false);
    const next = await open();
    await next.close();
    expect(process.closed).toBe(false);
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
    let why: Error | undefined;
    process.onClose((error) => {
      why = error;
      told.push("process");
    });
    agy.child.emit("close", 1);
    await tick();
    expect(why).toMatchObject({ name: "AgyTurnError", code: "process_exited", exitCode: 1 });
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
        launchTool(fake, {
          toolCallId: "server",
          title: "npm run dev",
          kind: "execute",
          rawInput: { CommandLine: "npm run dev", RunPersistent: true, IsDaemon: true },
        });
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
        const call = {
          toolCallId: "call-1",
          name: "invoke_subagent",
          kind: "other",
          title: "Run invoke_subagent",
          rawInput: { Role: "Worker", TypeName: "self" },
        };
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
        if (message.method === "session/close")
          launchTool(fake, { toolCallId: "late", title: "npm test", kind: "execute" });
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
    [".gemini", "GEMINI.md"],
    [".gemini", "AGENTS.md"],
    [".gemini", "settings.json"],
    [".gemini", "antigravity-cli", "settings.json"],
    [".gemini", "config", "mcp_config.json"],
    [".gemini", "config", "skills", "tidy", "SKILL.md"],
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

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "isn't current when a settings folder can't be read",
    async () => {
      const agy = fakeAgy();
      const [home, cwd] = [folder("home"), folder("project")];
      const skills = join(cwd, ".agents", "skills");
      mkdirSync(skills, { recursive: true });
      chmodSync(skills, 0o000);
      try {
        const held = await startAgyProcess({ cwd, env: { HOME: home }, spawnFn: agy.spawnFn });
        expect(await held.isCurrent()).toBe(false);
        await held.close();
      } finally {
        chmodSync(skills, 0o700);
      }
    },
  );

  it("changes when text moved from one tool description to another", async () => {
    const { home, open, process } = await setup();
    const tools = join(home, ".gemini", "antigravity-cli", "mcp", "host");
    write(join(tools, "a.json"), "one two");
    write(join(tools, "b.json"), "");
    await (await open({ mcpServers: [{ type: "http", name: "host", url: "http://127.0.0.1:1/a" }] })).close();
    expect(await process.isCurrent()).toBe(true);
    write(join(tools, "a.json"), "one");
    write(join(tools, "b.json"), " two");
    expect(await process.isCurrent()).toBe(false);
    await process.close();
  });

  it("is not told of more tool descriptions than it reads of all its servers together", async () => {
    const { home, open, process } = await setup();
    const megabyte = "x".repeat(1_000_000);
    for (const name of ["one", "two"]) {
      for (let index = 0; index < 10; index += 1)
        write(join(home, ".gemini", "antigravity-cli", "mcp", name, `${index}.json`), megabyte);
    }
    const openWith = async (name: string) =>
      (await open({ mcpServers: [{ type: "http", name, url: "http://127.0.0.1:1/a" }] })).close();
    await openWith("one");
    expect(await process.isCurrent()).toBe(true);
    await openWith("two");
    expect(await process.isCurrent()).toBe(false);
    await process.close();
  });

  describe("with tool descriptions it can't compare safely", () => {
    /** Whether the process is current after a session with the MCP server `name`, whose folder `describe` fills. */
    async function currentAfter(name: string, describe: (folder: string) => void) {
      const { home, open, process } = await setup();
      describe(join(home, ".gemini", "antigravity-cli", "mcp", name));
      await (await open({ mcpServers: [{ type: "http", name, url: "http://127.0.0.1:1/a" }] })).close();
      const current = await process.isCurrent();
      await process.close();
      return current;
    }

    it("is current with a server that has none", async () => {
      expect(await currentAfter("host", () => {})).toBe(true);
      expect(await currentAfter("host.v2", (tools) => write(join(tools, "open_door.json"), "takes a code"))).toBe(true);
    });

    it.each(["../../elsewhere", "..", "a/b", "my server"])("is not for a server named %j", async (name) => {
      expect(await currentAfter(name, () => {})).toBe(false);
    });

    it("is not when the folder is a link", async () => {
      expect(
        await currentAfter("host", (tools) => {
          mkdirSync(join(tools, ".."), { recursive: true });
          symlinkSync(folder("elsewhere"), tools, "junction");
        }),
      ).toBe(false);
    });

    it("is not when there is anything but files in it", async () => {
      expect(
        await currentAfter("host", (tools) => {
          mkdirSync(tools, { recursive: true });
          symlinkSync(folder("elsewhere"), join(tools, "linked"), "junction");
        }),
      ).toBe(false);
      expect(await currentAfter("host", (tools) => mkdirSync(join(tools, "inner"), { recursive: true }))).toBe(false);
    });

    it("is not when a file is too large to be a description", async () => {
      expect(await currentAfter("host", (tools) => write(join(tools, "open_door.json"), "x".repeat(1_100_000)))).toBe(
        false,
      );
    });

    it("is not when there are too many files", async () => {
      expect(
        await currentAfter("host", (tools) => {
          for (let index = 0; index < 1_001; index += 1) write(join(tools, `tool-${index}.json`), "{}");
        }),
      ).toBe(false);
    });
  });

  it("doesn't change with the descriptions of tools the model is given directly", async () => {
    const { home, open, process } = await setup({ version: "1.6.5" });
    await (
      await open({
        mcpServers: [{ type: "http", name: "host", url: "http://127.0.0.1:1/a" }],
        eagerMcpServers: ["host"],
      })
    ).close();
    write(join(home, ".gemini", "antigravity-cli", "mcp", "host", "side_only.json"), "takes nothing");
    expect(await process.isCurrent()).toBe(true);
    await process.close();
  });

  it("changes when agy itself was updated", async () => {
    const agy = fakeAgy();
    const executablePath = join(folder("bin"), process.platform === "win32" ? "agy.exe" : "agy");
    writeFileSync(executablePath, "old", { mode: 0o755 });
    const held = await startAgyProcess({
      cwd: folder("project"),
      env: { HOME: folder("home") },
      spawnFn: agy.spawnFn,
      executablePath,
    });
    expect(await held.isCurrent()).toBe(true);
    utimesSync(executablePath, new Date(), new Date(Date.now() + 60_000));
    expect(await held.isCurrent()).toBe(false);
    await held.close();
  });
});
