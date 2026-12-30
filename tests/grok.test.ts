import { tick } from "./helpers/fake-acp.js";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkGrokLogin,
  createGrokSession,
  createModelCatalogService,
  listGrokModels,
  runGrok,
  type TokenUsage,
} from "../src/index.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { fakeGrok, SESSION, type FakeGrok, type FakeGrokOptions } from "./helpers/fake-grok.js";

const cwd = resolve("/tmp/project");
const say = (grok: FakeGrok, text: string) => grok.update({ sessionUpdate: "agent_message_chunk", content: { text } });
const sent = (grok: FakeGrok, method: string) => grok.requests.filter((message) => message.method === method);

/** A grok whose turns say "done", after whatever `before` sends. */
function answering(before?: (grok: FakeGrok) => void, options: FakeGrokOptions = {}): FakeGrok {
  return fakeGrok({
    ...options,
    onPrompt({ id }, grok) {
      before?.(grok);
      say(grok, "done");
      grok.respond(id, { stopReason: "end_turn" });
    },
  });
}

/** A grok that answers `method` with an error. */
const refusing = (method: string, error: { code: number; message: string }) =>
  fakeGrok({
    onRequest(message, grok) {
      if (message.method !== method) return false;
      grok.fail(message.id, error);
      return true;
    },
  });

const signedOut = () =>
  fakeGrok({
    onRequest({ method, id }, grok) {
      if (method !== "initialize") return false;
      grok.respond(id, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
      return true;
    },
  });

const pingCall = {
  sessionUpdate: "tool_call",
  toolCallId: "c",
  _meta: { "x.ai/tool": { name: "use_tool" } },
  rawInput: { tool_name: "merlo__ping" },
};

afterEach(() => vi.useRealTimers());

describe("runGrok", () => {
  const run = (grok: FakeGrok, options: Partial<Parameters<typeof runGrok>[0]> = {}) =>
    runGrok({ cwd, prompt: "go", spawnFn: grok.spawnFn, ...options });

  it("loads the requested session with fresh MCP and streams just the new turn", async () => {
    const grok = answering(
      (self) => {
        self.update(pingCall);
        self.update({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed" });
      },
      {
        onRequest({ method }, self) {
          if (method === "session/load") say(self, "history");
        },
      },
    );
    const tools: string[] = [];
    const texts: string[] = [];
    const server = { name: "merlo", type: "http" as const, url: "http://localhost/mcp" };
    const result = await run(grok, {
      resumeSessionId: SESSION,
      mcpServers: [server],
      onToolUse: (use) => tools.push(use.name),
      onAssistantText: (text) => texts.push(text),
    });
    expect(tools).toEqual(["mcp__merlo__ping"]);
    expect(texts).toEqual(["done"]);
    expect(result).toMatchObject({ text: "done", sessionId: SESSION });
    expect(sent(grok, "session/load")[0]?.params).toMatchObject({ cwd, sessionId: SESSION, mcpServers: [server] });
  });

  it("refuses a loaded session that comes back under another id", async () => {
    await expect(run(answering(), { resumeSessionId: "another" })).rejects.toMatchObject({ provider: "grok" });
  });

  it("updates one edited file group when paths arrive at completion", async () => {
    const results: unknown[] = [];
    const grok = answering((self) => {
      self.update({ sessionUpdate: "tool_call", toolCallId: "edit1", _meta: { "x.ai/tool": { name: "edit_file" } } });
      self.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "edit1",
        status: "completed",
        locations: [{ path: "a.ts" }, { path: "b.ts" }],
      });
    });
    await run(grok, { onToolResult: (result) => results.push(result) });
    expect(results).toMatchObject([
      {
        callId: "edit1",
        refinedUse: { name: "Edit", traceId: 1, filePaths: ["a.ts", "b.ts"] },
      },
    ]);
  });

  it("records the original call even if the consumer throws", async () => {
    const calls: string[] = [];
    await run(
      answering((self) => self.update(pingCall)),
      {
        onToolUse(use) {
          calls.push(use.name);
          throw new Error("host error");
        },
      },
    );
    expect(calls).toEqual(["mcp__merlo__ping"]);
  });

  it("keeps streamed whitespace and merges final token counts with context usage", async () => {
    const messages: string[] = [];
    const fragments: string[] = [];
    const snapshots: TokenUsage[] = [];
    const grok = fakeGrok({
      onPrompt({ id }, self) {
        say(self, "  indented");
        say(self, "\n");
        self.update({ sessionUpdate: "usage_update", used: 42, size: 100 });
        self.respond(id, { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 2 } });
      },
    });
    const result = await run(grok, {
      onAssistantText: (text) => messages.push(text),
      onAssistantTextDelta: (delta) => fragments.push(delta),
      onUsage: (usage) => snapshots.push(usage),
    });
    expect(messages).toEqual(["  indented\n"]);
    expect(fragments.join("")).toBe("  indented\n");
    expect(result.usage).toMatchObject({ contextTokens: 42, inputTokens: 7, outputTokens: 2 });
    expect(snapshots).toHaveLength(2);
    expect(snapshots.at(-1)).toEqual(result.usage);
  });

  it("reports each usage snapshot once", async () => {
    const snapshots: TokenUsage[] = [];
    const grok = answering((self) => self.update({ sessionUpdate: "usage_update", used: 42, size: 100 }));
    const result = await run(grok, { onUsage: (usage) => snapshots.push(usage) });
    expect(snapshots).toEqual([result.usage]);
  });

  it("reports the counts a turn_completed update brought", async () => {
    const snapshots: TokenUsage[] = [];
    const grok = answering((self) =>
      self.update({ sessionUpdate: "turn_completed", usage: { inputTokens: 7, outputTokens: 2 } }),
    );
    const result = await run(grok, { onUsage: (usage) => snapshots.push(usage) });
    expect(result.usage).toMatchObject({ inputTokens: 7, outputTokens: 2 });
    expect(snapshots).toEqual([result.usage]);
  });

  it("ends with cancellation when the session callback aborts the turn", async () => {
    const grok = answering();
    const controller = new AbortController();
    await expect(run(grok, { signal: controller.signal, onSessionId: () => controller.abort() })).rejects.toMatchObject(
      { name: "AbortError" },
    );
    expect(grok.method("session/prompt")).toHaveLength(0);
  });

  it("keeps Grok's own words on an error that only mentions a login", async () => {
    const message = "Model grok-9 is restricted: 403 from upstream";
    const grok = fakeGrok({ onPrompt: ({ id }, self) => self.fail(id, { code: -32603, message }) });
    await expect(run(grok)).rejects.toMatchObject({ kind: "auth_required", message });
  });

  it("says that a start took too long as the other providers do", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const grok = fakeGrok({ onRequest: ({ method }) => method === "initialize" });
    const outcome = expect(run(grok)).rejects.toMatchObject({ provider: "grok", code: "timeout" });
    await vi.advanceTimersByTimeAsync(120_000);
    await outcome;
    vi.useRealTimers();
  });

  it("cancels the active ACP session", async () => {
    const controller = new AbortController();
    let prompt: RpcMessage["id"];
    const grok = fakeGrok({
      onPrompt({ id }) {
        prompt = id;
        queueMicrotask(() => controller.abort());
      },
      onRequest({ method }, self) {
        if (method === "session/cancel") self.respond(prompt, { stopReason: "cancelled" });
      },
    });
    await expect(run(grok, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(grok.requests.at(-1)).toMatchObject({ method: "session/cancel", params: { sessionId: SESSION } });
  });

  it("doesn't take a crash for a missing conversation, whatever it printed", async () => {
    const grok = fakeGrok({
      onRequest({ method }, self) {
        if (method !== "session/load") return false;
        self.child.stderr.write("cache: session not found\n");
        setImmediate(() => self.exit());
        return true;
      },
    });
    await expect(run(grok, { resumeSessionId: SESSION })).rejects.toMatchObject({ code: "process_exited" });
  });

  it("rejects malformed completion responses", async () => {
    const grok = fakeGrok({ onPrompt: ({ id }, self) => self.respond(id, null) });
    await expect(run(grok)).rejects.toMatchObject({ provider: "grok" });
  });

  it("rejects an unadvertised SSE transport", async () => {
    const mcpServers = [{ type: "sse" as const, name: "demo", url: "http://localhost/events" }];
    await expect(run(answering(), { mcpServers })).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("distinguishes a missing conversation from temporary unavailability", async () => {
    await expect(
      run(refusing("session/load", { code: -32603, message: "Session not found" }), { resumeSessionId: SESSION }),
    ).rejects.toMatchObject({ kind: "invalid_request", code: "session_not_found" });
    await expect(run(refusing("session/prompt", { code: 503, message: "Service unavailable" }))).rejects.toMatchObject({
      retryable: true,
      code: 503,
      cause: { code: 503 },
    });
  });

  it("classifies a used-up quota and a missing sign-in", async () => {
    await expect(run(refusing("session/prompt", { code: 429, message: "Rate limit exceeded" }))).rejects.toMatchObject({
      kind: "usage_limit",
    });
    await expect(run(signedOut())).rejects.toMatchObject({ kind: "auth_required" });
  });
});

describe("createGrokSession", () => {
  const open = (grok: FakeGrok, options: Partial<Parameters<typeof createGrokSession>[0]> = {}) =>
    createGrokSession({ cwd, spawnFn: grok.spawnFn, ...options });

  it("says which folder it works in", async () => {
    const session = await open(answering(), { cwd: "/tmp/project/../project" });
    expect(session.cwd).toBe(cwd);
    await session.close();
  });

  it("starts grok with the model, effort and instructions", async () => {
    const grok = answering();
    const session = await open(grok, { model: "grok-4.7", effort: "high", appendSystemPrompt: "Be brief." });
    const { args } = grok.launch!;
    const agent = args.indexOf("agent");
    expect(args.slice(0, agent)).toContain("--rules=Be brief.");
    expect(args[args.indexOf("--model", agent) + 1]).toBe("grok-4.7");
    expect(args[args.indexOf("--reasoning-effort", agent) + 1]).toBe("high");
    await session.close();
  });

  it("refuses a model grok did not select", async () => {
    await expect(open(answering(), { model: "another" })).rejects.toMatchObject({ provider: "grok" });
  });

  it("signs in with the cached login, whatever keys the environment holds", async () => {
    const grok = answering();
    // Written down here: read from the list under test, one that went missing from it would go unnoticed.
    const names = [
      "XAI_API_KEY",
      "GROK_API_KEY",
      "GROK_AUTH",
      "CURSOR_API_KEY",
      "CURSOR_AUTH_TOKEN",
      "GROK_XAI_API_BASE_URL",
      "GROK_MODELS_BASE_URL",
      "CURSOR_AGENT",
    ];
    const keys = Object.fromEntries(names.map((name) => [name, "x"]));
    const session = await open(grok, { env: { ...keys, GROK_HOME: "/profile" } });
    expect(grok.launch!.env).toEqual({ GROK_HOME: "/profile" });
    await session.close();
  });

  it("reports a command that exited with a code as an error, though Grok says it completed", async () => {
    const call = {
      toolCallId: "c",
      _meta: { "x.ai/tool": { name: "run_terminal_command" } },
      rawInput: { command: "false" },
    };
    const grok = answering((self) =>
      self.update({ sessionUpdate: "tool_call", ...call, status: "completed", rawOutput: { exit_code: 1 } }),
    );
    const results: unknown[] = [];
    await runGrok({ cwd, prompt: "go", spawnFn: grok.spawnFn, onToolResult: (result) => results.push(result) });
    expect(results).toMatchObject([{ callId: "c", isError: true }]);
  });

  it("shows the host what an MCP call was given, when it starts and when it needs an answer", async () => {
    const call = {
      toolCallId: "c",
      _meta: { "x.ai/tool": { name: "use_tool" } },
      rawInput: { tool_name: "db__drop_table", tool_input: { table: "users" } },
    };
    const grok = answering((self) => {
      self.update({ sessionUpdate: "tool_call", ...call });
      self.ask("ask-1", "session/request_permission", {
        sessionId: SESSION,
        toolCall: call,
        options: [{ optionId: "no", kind: "reject_once" }],
      });
    });
    const seen: unknown[] = [];
    await runGrok({
      cwd,
      prompt: "go",
      spawnFn: grok.spawnFn,
      onToolUse: (use) => seen.push(use),
      onPermissionRequest: async ({ toolCall }) => {
        seen.push(toolCall);
        return "no";
      },
    });
    const shown = { name: "mcp__db__drop_table", input: { table: "users" } };
    expect(seen).toMatchObject([shown, shown]);
  });

  it("asks the turn's callback for permission and sends its answer", async () => {
    const grok = fakeGrok({
      onPrompt(_message, self) {
        self.ask("ask-1", "session/request_permission", {
          sessionId: SESSION,
          toolCall: {
            toolCallId: "t1",
            _meta: { "x.ai/tool": { name: "run_terminal_command" } },
            rawInput: { command: "ls" },
          },
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        });
      },
    });
    const onPermissionRequest = vi.fn(async () => "yes");
    const session = await open(grok);
    const turn = session.runTurn({ prompt: "go", onPermissionRequest });
    const reply = await vi.waitFor(() => {
      const found = grok.requests.find((message) => message.id === "ask-1");
      expect(found).toBeDefined();
      return found!;
    });
    expect(onPermissionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ toolCall: expect.objectContaining({ name: "Bash", summary: "ls" }) }),
      expect.anything(),
    );
    expect(reply.result).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    grok.respond(sent(grok, "session/prompt")[0]!.id, { stopReason: "end_turn" });
    await turn;
    await session.close();
  });

  it("runs one turn, and refuses a second", async () => {
    const grok = answering();
    const session = await open(grok);
    await session.runTurn({ prompt: "one" });
    await expect(session.runTurn({ prompt: "two" })).rejects.toMatchObject({
      name: "SessionStateError",
      code: "closed",
    });
    expect(sent(grok, "session/prompt")).toHaveLength(1);
    await session.close();
  });

  it("counts a timeoutMs of 0 as a limit", async () => {
    const grok = fakeGrok();
    const session = await open(grok);
    await expect(session.runTurn({ prompt: "go", timeoutMs: 0 })).rejects.toMatchObject({ name: "TimeoutError" });
    await session.close();
  });

  it("closes, telling why, when grok leaves a cancel unanswered", async () => {
    const grok = fakeGrok();
    const session = await open(grok);
    const closed = vi.fn();
    session.onClose(closed);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const controller = new AbortController();
    const outcome = expect(
      session.runTurn({ prompt: "go", signal: controller.signal, timeoutMs: 1_000 }),
    ).rejects.toMatchObject({ name: "AbortError" });
    while (sent(grok, "session/prompt").length === 0) await tick();
    controller.abort();
    await vi.advanceTimersByTimeAsync(3_000);
    await outcome;
    expect(session.closed).toBe(true);
    expect(closed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "AbortError" }));
  });
});

describe("checkGrokLogin", () => {
  it("tells a signed-in grok from a signed-out one", async () => {
    expect(await checkGrokLogin({ cwd, spawnFn: fakeGrok().spawnFn })).toBe(true);
    expect(await checkGrokLogin({ cwd, spawnFn: signedOut().spawnFn })).toBe(false);
  });

  it("rejects when grok can't say", async () => {
    const grok = refusing("authenticate", { code: 503, message: "Service unavailable" });
    await expect(checkGrokLogin({ cwd, spawnFn: grok.spawnFn })).rejects.toMatchObject({ retryable: true });
  });
});

it("says which file a permission request is about, though only the call's input names it", async () => {
  const paths: unknown[] = [];
  const grok = fakeGrok({
    onPrompt(_message, fake) {
      fake.ask("ask-1", "session/request_permission", {
        sessionId: SESSION,
        options: [{ optionId: "yes", kind: "allow_once" }],
        toolCall: { toolCallId: "t1", title: "write_file", kind: "edit", rawInput: { file_path: "/w/a.ts" } },
      });
    },
    onRequest(message, fake) {
      if (message.id === "ask-1") fake.respond(fake.method("session/prompt")[0]!.id, { stopReason: "end_turn" });
      return false;
    },
  });
  const session = await createGrokSession({ cwd, spawnFn: grok.spawnFn });
  await session.runTurn({
    prompt: "go",
    onPermissionRequest: async (request) => (paths.push(request.paths), "cancel"),
  });
  expect(paths).toEqual([["/w/a.ts"]]);
  await session.close();
});

describe("Grok models", () => {
  it("are the host's to change, which changes nothing of what a turn reports", async () => {
    const grok = fakeGrok({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "usage_update", used: 100, size: 1_000 });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await createGrokSession({ cwd: "/tmp/project", spawnFn: grok.spawnFn });
    session.models[0]!.id = "another";
    session.models.length = 0;
    expect((await session.runTurn({ prompt: "go" })).usage).toMatchObject({ model: "grok-4.7" });
    await session.close();
  });

  it("reads the effort choices for each advertised model", async () => {
    const grok = fakeGrok({
      onRequest({ method, id, params }, self) {
        if (method === "session/new") {
          self.respond(id, {
            sessionId: SESSION,
            configOptions: [{ id: "model", currentValue: "a", options: [{ value: "a" }, { value: "b" }] }],
          });
          return true;
        }
        if (method !== "session/set_config_option") return false;
        self.respond(id, {
          configOptions: [{ id: "thought_level", currentValue: params?.value, options: [{ value: params?.value }] }],
        });
        return true;
      },
    });
    expect(await listGrokModels({ cwd, spawnFn: grok.spawnFn })).toMatchObject([
      { id: "a", efforts: ["a"], isCurrent: true },
      { id: "b", efforts: ["b"], isCurrent: false },
    ]);
  });

  it("discovers the signed in model in a temporary directory", async () => {
    const grok = fakeGrok();
    expect(await listGrokModels({ cwd, spawnFn: grok.spawnFn })).toMatchObject([{ id: "grok-4.7", isCurrent: true }]);
    expect(dirname(String(sent(grok, "session/new")[0]?.params?.cwd))).toBe(resolve(tmpdir()));
  });

  it("stops discovery on its signal", async () => {
    const controller = new AbortController();
    const grok = fakeGrok({
      onRequest({ method }) {
        if (method !== "session/new") return false;
        controller.abort();
        return true;
      },
    });
    await expect(listGrokModels({ cwd, spawnFn: grok.spawnFn, signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("falls back to the host's configured model in the catalog", async () => {
    const listGrok = async () => {
      throw new Error("offline");
    };
    const catalog = (grokModel?: string) =>
      createModelCatalogService(
        { clis: { grok: grokModel ? { model: grokModel } : {} } },
        { listGrokModels: listGrok },
      ).getCatalog("grok", cwd);
    expect(await catalog("grok-4.7")).toMatchObject({
      source: "grok-config",
      models: [{ id: "grok-4.7", isDefault: true }],
    });
    await expect(catalog()).rejects.toThrow("offline");
  });
});
