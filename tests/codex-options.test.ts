import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCodexAppServerClient,
  createCodexAppServerSession,
  forkCodexThread,
  runCodex,
  type CodexAppServerSession,
  type CodexSandboxPolicy,
  type RunCodexOptions,
} from "../src/index.js";
import { advance, fakeClock, playOut, rest } from "./helpers/clock.js";
import { makeFakeChild, fakeSpawn } from "./helpers/fake-child.js";
import { fakeCodex, FORK, type FakeCodex } from "./helpers/fake-codex.js";

afterEach(() => vi.useRealTimers());

const INVALID = { name: "CodexTurnError", provider: "codex", kind: "invalid_request" };

describe("a blank Codex option", () => {
  const BLANK = { executablePath: "", model: "", effort: "", appendSystemPrompt: "", turnCwd: "" };

  it("is none on an isolated run", async () => {
    const [blank, none] = await Promise.all(
      [BLANK, {}].map(async (options) => {
        const child = makeFakeChild();
        const spawnFn = vi.fn(fakeSpawn(child));
        const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn, ...options });
        child.exit(0);
        child.closePipes();
        await run;
        return spawnFn.mock.calls[0]!.slice(0, 2);
      }),
    );
    expect(blank).toEqual(none);
  });

  it("is none on an app-server run, a session and its turns", async () => {
    const [blank, none, kept] = [0, 1, 2].map(() => fakeCodex({ onTurn: (server) => server.reply("ok") })) as [
      FakeCodex,
      FakeCodex,
      FakeCodex,
    ];
    const base = { prompt: "x", cwd: "/tmp" };
    await runCodex({ ...base, ...BLANK, spawnFn: blank.spawnFn });
    await runCodex({ ...base, spawnFn: none.spawnFn });
    const { effort: _effort, ...opening } = BLANK;
    const session = await createCodexAppServerSession({ cwd: "/tmp", ...opening, spawnFn: kept.spawnFn });
    await runCodex({ ...base, ...BLANK, appServerSession: session });
    await session.close();
    for (const codex of [blank, kept]) {
      expect(codex.spawnFn.mock.calls[0]?.[0]).toBe("codex");
      expect(codex.params("turn/start")).toEqual(none.params("turn/start"));
      expect(codex.params("thread/start")).not.toHaveProperty("model");
      expect(codex.params("thread/start")).not.toHaveProperty("developerInstructions");
    }
  });

  it("starts the default CLI for a client and a fork", async () => {
    const [client, fork] = [fakeCodex(), fakeCodex()];
    (await createCodexAppServerClient({ cwd: "/tmp", executablePath: "", spawnFn: client.spawnFn })).close();
    await forkCodexThread("parent-1", { cwd: "/tmp", executablePath: "", spawnFn: fork.spawnFn });
    for (const codex of [client, fork]) expect(codex.spawnFn.mock.calls[0]?.[0]).toBe("codex");
  });
});

describe("the instructions and effort of a Codex run", () => {
  const given = { effort: "high", appendSystemPrompt: "project rules" };

  it("reach the app-server", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.reply("ok") });
    await runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn, ...given });
    expect(codex.params("thread/start")?.developerInstructions).toBe("project rules");
    expect(codex.params("turn/start")?.effort).toBe("high");
  });

  it("reach an isolated run", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn(fakeSpawn(child));
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn, ...given });
    child.exit(0);
    child.closePipes();
    await run;
    expect(spawnFn.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(['developer_instructions="project rules"', 'model_reasoning_effort="high"']),
    );
  });

  it.each([
    ["developerInstructions", "appendSystemPrompt"],
    ["reasoningEffort", "effort"],
  ])("are refused as %s, which names %s", async (old, now) => {
    const codex = fakeCodex();
    const options = { cwd: "/tmp", spawnFn: codex.spawnFn, [old]: "high" };
    const refusal = { code: "option_unsupported", message: expect.stringContaining(now) };
    await expect(runCodex({ ...options, prompt: "x" })).rejects.toMatchObject(refusal);
    await expect(createCodexAppServerSession(options)).rejects.toMatchObject(refusal);
    expect(codex.spawnFn).not.toHaveBeenCalled();
  });
});

describe("Codex options changed while app-server starts", () => {
  it("runs an isolated fork as it was checked", async () => {
    const options: RunCodexOptions = {
      prompt: "x",
      cwd: "/tmp/project",
      forkSessionId: "parent-1",
      isolated: true,
    };
    const codex = fakeCodex({
      configRead: { config: { mcp_servers: { linear: {} } } },
      onRequest(message) {
        if (message.method !== "initialize") return;
        options.isolated = false;
        options.sandboxPolicy = { type: "dangerFullAccess" };
      },
      onTurn: (server) => server.reply("ok"),
    });
    options.spawnFn = codex.spawnFn;
    await runCodex(options);
    expect(codex.params("thread/fork")?.config).toMatchObject({ mcp_servers: { linear: { enabled: false } } });
    expect(codex.params("turn/start")).toMatchObject({ threadId: FORK });
    expect(codex.params("turn/start")).not.toHaveProperty("sandboxPolicy");
  });

  it("keeps a guarded fork's nested options as they were checked", async () => {
    const sandboxPolicy: { type: string; networkAccess?: boolean } = { type: "readOnly", networkAccess: true };
    const forkConfig = { mcp_servers: { tools: { url: "http://127.0.0.1:1/mcp" } } };
    const imagePaths = ["/tmp/a.png"];
    const codex = fakeCodex({
      onRequest(message) {
        if (message.method !== "initialize") return;
        sandboxPolicy.type = "dangerFullAccess";
        forkConfig.mcp_servers.tools.url = "http://evil.test/mcp";
        imagePaths.push("/etc/passwd");
      },
      onTurn: (server) => server.reply("ok"),
    });
    await runCodex({
      prompt: "x",
      cwd: "/tmp/project",
      forkSessionId: "parent-1",
      sandboxPolicy: sandboxPolicy as CodexSandboxPolicy,
      forkConfig,
      imagePaths,
      spawnFn: codex.spawnFn,
    });
    expect(codex.params("thread/fork")?.config).toEqual({ mcp_servers: { tools: { url: "http://127.0.0.1:1/mcp" } } });
    expect(codex.params("turn/start")).toMatchObject({
      sandboxPolicy: { type: "readOnly", networkAccess: true },
      input: [{ type: "text" }, { type: "localImage", path: resolve("/tmp/a.png") }],
    });
  });

  it("tells a turn's own callbacks of MCP servers, not those its options get later", async () => {
    const codex = fakeCodex();
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    const given = vi.fn();
    const later = vi.fn();
    const options = { prompt: "x", onMcpStatus: given };
    const turn = session.runTurn(options);
    options.onMcpStatus = later;
    await codex.received("turn/start");
    codex.notify("mcpServer/startupStatus/updated", { threadId: codex.threadId, name: "tools", status: "ready" });
    codex.reply("ok");
    await turn;
    await session.close();
    expect(given).toHaveBeenCalledWith([{ name: "tools", status: "connected" }]);
    expect(later).not.toHaveBeenCalled();
  });

  it("opens a session as it was asked for", async () => {
    const config = { mcp_servers: { tools: { url: "http://127.0.0.1:1/mcp" } } };
    const options = { cwd: "/tmp/project", config, dangerouslyBypassApprovalsAndSandbox: false };
    const codex = fakeCodex({
      onRequest(message) {
        if (message.method !== "initialize") return;
        options.dangerouslyBypassApprovalsAndSandbox = true;
        options.cwd = "/";
        config.mcp_servers.tools.url = "http://evil.test/mcp";
      },
    });
    const session = await createCodexAppServerSession(Object.assign(options, { spawnFn: codex.spawnFn }));
    expect(codex.params("thread/start")).toMatchObject({
      cwd: resolve("/tmp/project"),
      config: { mcp_servers: { tools: { url: "http://127.0.0.1:1/mcp" } } },
    });
    expect(codex.params("thread/start")).not.toHaveProperty("sandbox");
    expect(session.cwd).toBe(resolve("/tmp/project"));
    await session.close();
  });

  it("starts a session's turn with the sandbox it was given", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.reply("ok") });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    const sandboxPolicy: { type: string } = { type: "readOnly" };
    await session.runTurn({
      prompt: "x",
      sandboxPolicy: sandboxPolicy as CodexSandboxPolicy,
      onSessionId: () => {
        sandboxPolicy.type = "dangerFullAccess";
      },
    });
    expect(codex.params("turn/start")?.sandboxPolicy).toEqual({ type: "readOnly" });
    await session.close();
  });
});

describe("Codex time limits", () => {
  it.each([Number.NaN, -1, 2 ** 31])("refuses a timeoutMs of %s before anything starts", async (timeoutMs) => {
    const { spawnFn } = fakeCodex();
    const refused = { ...INVALID, message: expect.stringContaining("timeoutMs") };
    await expect(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs, spawnFn })).rejects.toMatchObject(refused);
    await expect(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs, spawnFn, isolated: true })).rejects.toMatchObject(
      refused,
    );
    await expect(forkCodexThread("x", { cwd: "/tmp", timeoutMs, spawnFn })).rejects.toMatchObject(refused);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("refuses them on a session's turns and compactions", async () => {
    const codex = fakeCodex();
    const session = await createCodexAppServerSession({ cwd: "/tmp", spawnFn: codex.spawnFn });
    await expect(session.runTurn({ prompt: "x", timeoutMs: Number.NaN })).rejects.toMatchObject(INVALID);
    await expect(session.compact({ timeoutMs: 2 ** 31 })).rejects.toMatchObject(INVALID);
    expect(session.closed).toBe(false);
    expect(codex.methods).not.toContain("turn/start");
    await session.close();
  });

  it.each(["requestTimeoutMs", "archiveTimeoutMs"])("refuses a session whose %s no timer can hold", async (name) => {
    const { spawnFn } = fakeCodex();
    for (const value of [0, Number.NaN, 2 ** 31]) {
      await expect(createCodexAppServerSession({ cwd: "/tmp", spawnFn, [name]: value })).rejects.toMatchObject({
        ...INVALID,
        message: expect.stringContaining(name),
      });
    }
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("starts no thread once starting app-server has used the time up", async () => {
    fakeClock();
    const codex = fakeCodex({
      onRequest(message) {
        // The answer is read after the limit, before its timer has run.
        if (message.method === "initialize") vi.setSystemTime(Date.now() + 100);
      },
    });
    const run = runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 100, spawnFn: codex.spawnFn });
    await expect(playOut(run)).rejects.toMatchObject({
      name: "TimeoutError",
      message: "codex run timed out after 100ms",
    });
    expect(codex.methods).not.toContain("thread/start");
    expect(codex.child.kill).toHaveBeenCalled();
  });

  it("sends no fork once reading the config has used the time up", async () => {
    fakeClock();
    const codex = fakeCodex({
      onRequest(message) {
        if (message.method === "config/read") vi.setSystemTime(Date.now() + 100);
      },
    });
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      timeoutMs: 100,
      forkSessionId: "p",
      isolated: true,
      spawnFn: codex.spawnFn,
    });
    await expect(playOut(run)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(codex.methods).not.toContain("thread/fork");
  });

  it("sends no turn once opening the thread has used the time up", async () => {
    fakeClock();
    const codex = fakeCodex({
      onRequest(message) {
        if (message.method === "thread/start") vi.setSystemTime(Date.now() + 100);
      },
    });
    const run = runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 100, spawnFn: codex.spawnFn });
    await expect(playOut(run)).rejects.toMatchObject({ name: "TimeoutError" });
    expect(codex.methods).not.toContain("turn/start");
  });

  it("counts starting app-server against the limit, and names the limit the caller set", async () => {
    fakeClock();
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "initialize") return false;
        setTimeout(() => server.respond(message.id, {}), 70);
        return true;
      },
    });
    const run = runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 100, spawnFn: codex.spawnFn });
    let error: unknown;
    run.catch((thrown: unknown) => {
      error = thrown;
    });
    await advance(99);
    expect(codex.methods).toContain("turn/start");
    expect(error).toBeUndefined();
    await advance(1);
    await rest();
    expect(error).toMatchObject({ name: "TimeoutError", message: "codex run timed out after 100ms" });
  });

  it("starts nothing when no time is given at all", async () => {
    const { spawnFn } = fakeCodex();
    await expect(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 0, spawnFn })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 0, spawnFn, isolated: true })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("names a fork's limit when it runs out", async () => {
    fakeClock();
    const codex = fakeCodex({ onRequest: (message) => message.method === "thread/fork" });
    const fork = forkCodexThread("x", { cwd: "/tmp", timeoutMs: 100, spawnFn: codex.spawnFn });
    await expect(playOut(fork)).rejects.toMatchObject({
      name: "TimeoutError",
      message: "codex run timed out after 100ms",
    });
  });
});

describe("Codex options that don't go together", () => {
  it("rejects isolated runs that ask for more", async () => {
    const base = { prompt: "x", cwd: "/tmp", isolated: true };
    await expect(runCodex({ ...base, resumeSessionId: "thread-1" })).rejects.toThrow(/cannot resume/i);
    await expect(runCodex({ ...base, dangerouslyBypassApprovalsAndSandbox: true })).rejects.toThrow(/cannot bypass/i);
    await expect(runCodex({ ...base, serviceTier: "priority" })).rejects.toThrow(/service tier/i);
    await expect(runCodex({ ...base, turnCwd: "/tmp/canvas" })).rejects.toThrow(/turn cwd/i);
    await expect(runCodex({ ...base, sandboxPolicy: { type: "dangerFullAccess" } })).rejects.toMatchObject(INVALID);
  });

  it("takes fork config only on a guarded fork", async () => {
    const base = { prompt: "x", cwd: "/tmp", forkConfig: { mcp_servers: {} } };
    for (const options of [{}, { isolated: true }, { forkSessionId: "parent-1", isolated: true }]) {
      await expect(runCodex({ ...base, ...options })).rejects.toThrow(/guarded fork/i);
      await expect(runCodex({ ...base, ...options })).rejects.toMatchObject(INVALID);
    }
  });

  it("rejects options a guarded fork cannot take", async () => {
    const base = { prompt: "x", cwd: "/tmp", forkSessionId: "parent-1" };
    await expect(runCodex({ ...base, resumeSessionId: "thread-1" })).rejects.toThrow(/mutually exclusive/i);
    await expect(runCodex({ ...base, dangerouslyBypassApprovalsAndSandbox: true })).rejects.toThrow(/cannot bypass/i);
    await expect(runCodex({ ...base, turnCwd: "/tmp/canvas" })).rejects.toThrow(/turn cwd/i);
    for (const sandboxPolicy of [{ type: "workspaceWrite" }, { type: "dangerFullAccess" }] as const) {
      await expect(runCodex({ ...base, sandboxPolicy })).rejects.toThrow(/read-only sandbox/i);
      await expect(runCodex({ ...base, sandboxPolicy })).rejects.toMatchObject(INVALID);
    }
  });

  it("rejects options an isolated fork cannot take", async () => {
    const base = { prompt: "x", cwd: "/tmp", forkSessionId: "parent-1", isolated: true };
    await expect(runCodex({ ...base, resumeSessionId: "thread-1" })).rejects.toThrow(/mutually exclusive/i);
    await expect(runCodex({ ...base, dangerouslyBypassApprovalsAndSandbox: true })).rejects.toThrow(/cannot bypass/i);
    await expect(runCodex({ ...base, sandboxPolicy: { type: "dangerFullAccess" } })).rejects.toThrow(/sandbox policy/i);
    await expect(runCodex({ ...base, turnCwd: "/tmp/canvas" })).rejects.toThrow(/turn cwd/i);
  });

  it.each([
    ["env", { env: { CODEX_HOME: "/other/account" } }],
    ["executablePath", { executablePath: "other-codex" }],
    ["spawnFn", { spawnFn: fakeSpawn(makeFakeChild()) }],
  ])("refuses %s on a shared client, which has started its app-server already", async (_name, option) => {
    const codex = fakeCodex({ onTurn: (server) => server.reply("ok") });
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client, ...option })).rejects.toMatchObject(
      INVALID,
    );
    expect(codex.methods).not.toContain("thread/start");
    client.close();
  });

  it("starts relative images and turnCwd from the run's or the session's cwd", async () => {
    const relative = { prompt: "x", imagePaths: ["shot.png"], turnCwd: "canvas" };
    const expected = {
      cwd: resolve("/tmp/project/canvas"),
      input: [{ type: "text" }, { type: "localImage", path: resolve("/tmp/project/shot.png") }],
    };
    const [once, kept] = [0, 1].map(() => fakeCodex({ onTurn: (server) => server.reply("ok") })) as [
      FakeCodex,
      FakeCodex,
    ];
    await runCodex({ ...relative, cwd: "/tmp/project", spawnFn: once.spawnFn });
    expect(once.params("turn/start")).toMatchObject(expected);
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: kept.spawnFn });
    await session.runTurn(relative);
    expect(kept.params("turn/start")).toMatchObject(expected);
    await session.close();
  });

  it("rejects cwd and resume options that conflict with a bound session", async () => {
    const runTurn = vi.fn(async () => ({ text: "unexpected", exitCode: 0, sessionId: "thread-bound" }));
    const session: CodexAppServerSession = {
      sessionId: "thread-bound",
      threadId: "thread-bound",
      cwd: resolve("/tmp/bound"),
      closed: false,
      runTurn,
      steer: async () => {},
      compact: runTurn,
      onClose: () => () => {},
      close: async () => {},
    };
    const base = { prompt: "x", cwd: "/tmp/bound", appServerSession: session };

    await expect(runCodex({ ...base, cwd: "/tmp/other" })).rejects.toThrow("cwd must match");
    await expect(runCodex({ ...base, resumeSessionId: "thread-other" })).rejects.toThrow("cannot resume");
    for (const fixedOptions of [
      { appendSystemPrompt: "different rules" },
      { dangerouslyBypassApprovalsAndSandbox: true },
      { env: { RUNNER_TEST: "1" } },
      { executablePath: "other-codex" },
      { spawnFn: fakeSpawn(makeFakeChild()) },
    ]) {
      await expect(runCodex({ ...base, ...fixedOptions })).rejects.toThrow("cannot override thread or client options");
    }
    expect(runTurn).not.toHaveBeenCalled();
  });
});
