import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { MissingCliError, type CreateClaudeSessionOptions } from "../src/index.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { closingSession, EXECUTABLE, makeFakeQuery, startSession } from "./helpers/fake-claude.js";

describe("createClaudeSession options", () => {
  it("maps a regular session onto Agent SDK options", async () => {
    const fake = makeFakeQuery();
    const hooks = { PreToolUse: [{ matcher: "*", hooks: [async () => ({})] }] };
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("KEEP_ME", "yes");
    await startSession(fake, {
      model: "opus",
      effort: "high",
      permissionMode: "plan",
      tools: ["default"],
      allowedTools: ["Glob", "Grep"],
      disallowedTools: ["ExitPlanMode"],
      settingSources: ["user", "project", "local"],
      settings: { disableAllHooks: false },
      appendSystemPrompt: "Be brief.",
      hooks,
      strictMcpConfig: true,
    });
    vi.unstubAllEnvs();
    const options = fake.options();
    expect(options).toMatchObject({
      cwd: resolve("/tmp/proj"),
      pathToClaudeCodeExecutable: EXECUTABLE,
      sessionId: "11111111-1111-4111-8111-111111111111",
      systemPrompt: { type: "preset", preset: "claude_code", append: "Be brief." },
      includePartialMessages: true,
      model: "opus",
      effort: "high",
      permissionMode: "plan",
      tools: { type: "preset", preset: "claude_code" },
      allowedTools: ["Glob", "Grep"],
      disallowedTools: ["ExitPlanMode"],
      settingSources: ["user", "project", "local"],
      settings: { disableAllHooks: false },
      // Off the command line, where other processes could read them.
      settingsDelivery: "initialize",
      hooks,
      strictMcpConfig: true,
    });
    expect(options.resume).toBeUndefined();
    expect(options.persistSession).toBeUndefined();
    expect(options.env?.CLAUDECODE).toBeUndefined();
    expect(options.env?.KEEP_ME).toBe("yes");
    expect(typeof options.spawnClaudeCodeProcess).toBe("function");
  });

  it("resumes by id and maps manual to the CLI's default mode", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake, {
      newSessionId: undefined,
      resumeSessionId: "22222222-2222-4222-8222-222222222222",
      permissionMode: "manual",
    });
    expect(session.sessionId).toBe("22222222-2222-4222-8222-222222222222");
    expect(fake.options()).toMatchObject({
      resume: "22222222-2222-4222-8222-222222222222",
      permissionMode: "default",
    });
    expect(fake.options().sessionId).toBeUndefined();
  });

  it.each(["resumeSessionId", "newSessionId", "forkSessionId"])("takes an empty %s as none", async (name) => {
    const fake = makeFakeQuery();
    const session = await startSession(fake, { newSessionId: undefined, [name]: "" });
    expect(session.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.options().sessionId).toBe(session.sessionId);
    expect(fake.options().resume).toBeUndefined();
  });

  it("allows bypassPermissions only with the SDK's explicit opt-in", async () => {
    const fake = makeFakeQuery();
    await startSession(fake, { permissionMode: "bypassPermissions" });
    expect(fake.options()).toMatchObject({
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
    });
  });

  it("keeps an explicit empty tool list empty", async () => {
    const fake = makeFakeQuery();
    await startSession(fake, { tools: [] });
    expect(fake.options().tools).toEqual([]);
  });

  it("runs isolated sessions without tools, MCP, persistence, or customizations", async () => {
    const fake = makeFakeQuery();
    await startSession(fake, { newSessionId: undefined, isolated: true, model: "haiku" });
    expect(fake.options()).toMatchObject({
      tools: [],
      strictMcpConfig: true,
      persistSession: false,
      extraArgs: { "safe-mode": null },
      model: "haiku",
      systemPrompt: { type: "preset", preset: "claude_code" },
    });
    expect(fake.options().sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("takes an empty list of MCP servers as none in an isolated session", async () => {
    const fake = makeFakeQuery();
    await startSession(fake, { newSessionId: undefined, isolated: true, mcpServers: {} });
    expect(fake.options()).toMatchObject({ tools: [], strictMcpConfig: true });
  });

  it("forks a session as an isolated, non-persistent side run", async () => {
    const fake = makeFakeQuery();
    await startSession(fake, {
      newSessionId: undefined,
      isolated: true,
      forkSessionId: "22222222-2222-4222-8222-222222222222",
    });
    expect(fake.options()).toMatchObject({
      resume: "22222222-2222-4222-8222-222222222222",
      forkSession: true,
      tools: [],
      strictMcpConfig: true,
      persistSession: false,
      extraArgs: { "safe-mode": null },
    });
    // The fork gets an id of its own, never the parent's.
    expect(fake.options().sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake.options().sessionId).not.toBe("22222222-2222-4222-8222-222222222222");
  });

  it("denies every tool a forked run reaches for", async () => {
    const fake = makeFakeQuery();
    await startSession(fake, {
      newSessionId: undefined,
      isolated: true,
      forkSessionId: "22222222-2222-4222-8222-222222222222",
    });
    const [matcher] = fake.options().hooks?.PreToolUse ?? [];
    expect(matcher?.matcher).toBe("*");
    const decision = await matcher!.hooks[0]!(
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } } as never,
      "tool-1",
      { signal: new AbortController().signal },
    );
    expect(decision).toMatchObject({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
    });
  });

  it("forks a guarded session with the caller's tools, permissions and guard, saving nothing", async () => {
    const fake = makeFakeQuery();
    const guard = { matcher: "*", hooks: [async () => ({})] };
    await startSession(fake, {
      newSessionId: undefined,
      forkSessionId: "22222222-2222-4222-8222-222222222222",
      tools: ["default"],
      allowedTools: ["Glob", "Grep"],
      permissionMode: "auto",
      settingSources: ["user", "project", "local"],
      settings: { disableAllHooks: false },
      hooks: { PreToolUse: [guard] },
    });
    expect(fake.options()).toMatchObject({
      resume: "22222222-2222-4222-8222-222222222222",
      forkSession: true,
      persistSession: false,
      tools: { type: "preset", preset: "claude_code" },
      allowedTools: ["Glob", "Grep"],
      permissionMode: "auto",
      settingSources: ["user", "project", "local"],
      settings: { disableAllHooks: false },
    });
    // The caller's guard alone decides: nothing is put in front of it.
    expect(fake.options().hooks?.PreToolUse).toEqual([guard]);
    expect(fake.options().sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("passes MCP servers through to the SDK", async () => {
    const fake = makeFakeQuery();
    const mcpServers = { "agent-remote": { type: "http" as const, url: "http://127.0.0.1:1/mcp" } };
    await startSession(fake, { mcpServers });
    expect(fake.options().mcpServers).toEqual(mcpServers);
  });

  it("leaves MCP servers out when none are given", async () => {
    const fake = makeFakeQuery();
    await startSession(fake);
    expect(fake.options()).not.toHaveProperty("mcpServers");
  });

  it.each([
    [{ newSessionId: "a", resumeSessionId: "b" }, "mutually exclusive"],
    [
      { isolated: true, mcpServers: { x: { type: "http" as const, url: "http://127.0.0.1:1" } } },
      "cannot set MCP servers",
    ],
    [{ newSessionId: undefined, isolated: true, resumeSessionId: "b" }, "cannot resume"],
    [{ isolated: true, permissionMode: "plan" as const }, "cannot set a permission mode"],
    [{ isolated: true, allowedTools: ["Read"] }, "cannot allow tools"],
    [{ isolated: true, tools: ["Read"] }, "cannot set tools"],
    [{ interruptGraceMs: 0 }, "interruptGraceMs"],
    [{ followUpGraceMs: Number.POSITIVE_INFINITY }, "followUpGraceMs"],
    [{ absorbedFollowUpGraceMs: -1 }, "absorbedFollowUpGraceMs"],
    [{ steerGraceMs: Number.NaN }, "steerGraceMs"],
    [{ isolated: true, forkSessionId: "p" }, "mutually exclusive"],
    [{ newSessionId: undefined, isolated: true, forkSessionId: "p", resumeSessionId: "b" }, "mutually exclusive"],
  ])("rejects invalid option combinations %#", async (overrides, message) => {
    const fake = makeFakeQuery();
    const started = startSession(fake, overrides);
    await expect(started).rejects.toThrow(message);
    await expect(started).rejects.toMatchObject({ provider: "claude", kind: "invalid_request" });
  });

  it("refuses settings that refer to themselves, and takes one part used twice", async () => {
    const shared = { deny: ["Bash"] };
    const looped: Record<string, unknown> = { permissions: shared };
    looped.again = looped;
    await expect(startSession(makeFakeQuery(), { settings: looped })).rejects.toMatchObject({
      provider: "claude",
      kind: "invalid_request",
    });
    const session = await startSession(makeFakeQuery(), { settings: { permissions: shared, again: shared } });
    await session.close();
  });

  it("rejects with MissingCliError when the executable is not on PATH", async () => {
    const fake = makeFakeQuery();
    const cwd = tmpdir();
    await expect(
      startSession(fake, {
        cwd,
        executablePath: "claude-does-not-exist",
        env: { PATH: "/nonexistent" },
      }),
    ).rejects.toBeInstanceOf(MissingCliError);
    await expect(startSession(fake, { cwd, executablePath: "/nonexistent/claude" })).rejects.toBeInstanceOf(
      MissingCliError,
    );
  });

  it("resolves a bare executable name to an absolute path through PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-path-"));
    // Windows finds a CLI by its extension; elsewhere by its execute bit.
    const bin = join(dir, process.platform === "win32" ? "claude.cmd" : "claude");
    writeFileSync(bin, "#!/bin/sh\n");
    chmodSync(bin, 0o755);
    const fake = makeFakeQuery();
    await startSession(fake, {
      executablePath: undefined,
      env: { PATH: [join(dir, "missing"), dir].join(delimiter) },
    });
    expect(fake.options().pathToClaudeCodeExecutable).toBe(bin);
  });

  it("resolves a relative cwd once, for the host, the SDK and the process", async () => {
    const fake = makeFakeQuery();
    const spawnFn = vi.fn(fakeSpawn(makeFakeChild({ exitOnKill: true })));
    const session = await startSession(fake, { cwd: "some/project", spawnFn });
    fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    expect(session.cwd).toBe(resolve("some/project"));
    expect(fake.options().cwd).toBe(resolve("some/project"));
    expect(spawnFn.mock.calls[0]?.[2]).toMatchObject({ cwd: resolve("some/project") });
    await session.close();
  });

  it("keeps nested settings and MCP servers when the caller changes them later", async () => {
    const settings = { permissions: { deny: ["Bash"] }, sandbox: { enabled: true } };
    const docs = { type: "http" as const, url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer one" } };
    const probe = { command: "probe", args: ["--safe"], env: { TOKEN: "one" } };
    const fake = makeFakeQuery();
    await startSession(fake, { settings, mcpServers: { docs, probe } });
    settings.permissions.deny.length = 0;
    settings.sandbox.enabled = false;
    docs.headers.Authorization = "Bearer two";
    probe.args.push("--unsafe");
    probe.env.TOKEN = "two";
    expect(fake.options()).toMatchObject({
      settings: { permissions: { deny: ["Bash"] }, sandbox: { enabled: true } },
      mcpServers: {
        docs: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer one" } },
        probe: { command: "probe", args: ["--safe"], env: { TOKEN: "one" } },
      },
    });
  });

  it("hands the SDK the caller's own hook callbacks and in-process MCP server", async () => {
    const guard = async () => ({});
    const server = createSdkMcpServer({ name: "local" });
    const fake = makeFakeQuery();
    await startSession(fake, { hooks: { PreToolUse: [{ hooks: [guard] }] }, mcpServers: { local: server } });
    expect(fake.options().hooks?.PreToolUse?.[0]?.hooks[0]).toBe(guard);
    expect((fake.options().mcpServers?.local as typeof server | undefined)?.instance).toBe(server.instance);
  });

  it("starts with the environment it was given, though the caller changes it before the CLI starts", async () => {
    const old = await closingSession();
    const fake = makeFakeQuery();
    const env: NodeJS.ProcessEnv = { WHOSE: "the session's" };
    const opening = startSession(fake, { newSessionId: undefined, resumeSessionId: old.sessionId, env });
    env.WHOSE = "somebody else's";
    await old.exit();
    const session = await opening;
    expect(fake.options().env).toMatchObject({ WHOSE: "the session's" });
    await session.close();
  });

  it("keeps the options it was created with when the caller changes them later", async () => {
    const guard = async () => ({});
    const mcpServers: NonNullable<CreateClaudeSessionOptions["mcpServers"]> = {
      docs: { type: "http", url: "http://127.0.0.1:1/mcp" },
    };
    const given = {
      tools: ["Read"],
      allowedTools: ["Glob"],
      disallowedTools: ["Bash"],
      settingSources: ["user" as const],
      settings: { disableAllHooks: false } as Record<string, unknown>,
      hooks: { PreToolUse: [{ matcher: "*", hooks: [guard] }] },
      mcpServers,
    };
    const fake = makeFakeQuery();
    await startSession(fake, given);
    given.tools.push("Write");
    given.allowedTools.push("Write");
    given.disallowedTools.length = 0;
    given.settingSources.length = 0;
    given.settings.disableAllHooks = true;
    given.hooks.PreToolUse[0]!.hooks.length = 0;
    given.hooks.PreToolUse.length = 0;
    delete mcpServers.docs;
    expect(fake.options()).toMatchObject({
      tools: ["Read"],
      allowedTools: ["Glob"],
      disallowedTools: ["Bash"],
      settingSources: ["user"],
      settings: { disableAllHooks: false },
      hooks: { PreToolUse: [{ matcher: "*", hooks: [guard] }] },
      mcpServers: { docs: { type: "http", url: "http://127.0.0.1:1/mcp" } },
    });
  });
});
