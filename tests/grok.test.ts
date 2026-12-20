import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import { captureRequests, makeFakeChild, send } from "./helpers/fake-child.js";
import { runGrok, listGrokModels } from "../src/grok.js";

function agent(mode = "ready", onPrompt?: () => void) {
  const child = makeFakeChild();
  child.kill.mockImplementation(() => {
    queueMicrotask(() => child.emit("close", null));
    return true;
  });
  const cwd = resolve("/tmp/project");
  const sessionId = "one";
  const notify = (update: unknown) => send(child, { method: "session/update", params: { sessionId, update } });
  let prompting: number | string | undefined;
  const requests = captureRequests(child, ({ method, id, params }) => {
    const answer = (result: unknown) => send(child, { id, result });
    if (method === "initialize" && mode === "slow") return setTimeout(() => answer(null), 100);
    if (method === "initialize")
      answer({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        authMethods: mode === "out" ? [] : [{ id: "cached_token" }],
      });
    if (method === "authenticate") answer({});
    if (method === "session/set_config_option")
      return answer({
        configOptions: [{ id: "thought_level", currentValue: params?.value, options: [{ value: params?.value }] }],
      });
    if (method === "session/new" || method === "session/load") {
      if (mode === "levels")
        return answer({
          sessionId,
          configOptions: [{ id: "model", currentValue: "a", options: [{ value: "a" }, { value: "b" }] }],
        });
      if (mode === "missing") return send(child, { id, error: { code: -32603, message: "Session not found" } });
      notify({ sessionUpdate: "agent_message_chunk", content: { text: "history" } });
      answer({
        sessionId,
        models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7", name: "Grok" }] },
      });
    }
    if (method === "session/prompt") {
      if (mode === "unavailable") return send(child, { id, error: { code: 503, message: "Service unavailable" } });
      if (mode === "quota") return send(child, { id, error: { code: 429, message: "Rate limit exceeded" } });
      if (mode === "stop") {
        prompting = id;
        onPrompt?.();
        return;
      }
      if (mode === "invalid") return answer(null);
      if (mode === "usage") {
        notify({ sessionUpdate: "agent_message_chunk", content: { text: "  indented" } });
        notify({ sessionUpdate: "agent_message_chunk", content: { text: "\n" } });
        notify({ sessionUpdate: "usage_update", used: 42, size: 100 });
        return answer({ stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 2 } });
      }
      if (mode === "edit") {
        notify({ sessionUpdate: "tool_call", toolCallId: "edit1", _meta: { "x.ai/tool": { name: "edit_file" } } });
        notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "edit1",
          status: "completed",
          locations: [{ path: "a.ts" }, { path: "b.ts" }],
        });
      }
      notify({
        sessionUpdate: "tool_call",
        toolCallId: "c",
        _meta: { "x.ai/tool": { name: "use_tool" } },
        rawInput: { tool_name: "merlo__ping" },
      });
      notify({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed" });
      notify({ sessionUpdate: "agent_message_chunk", content: { text: "done" } });
      answer({ stopReason: "end_turn" });
    }
    if (method === "session/cancel") send(child, { id: prompting, result: { stopReason: "cancelled" } });
  });
  return { opts: { cwd, spawnFn: (() => child) as never }, requests };
}

describe("Grok ACP", () => {
  it("loads the requested session with fresh MCP and streams just the new turn", async () => {
    const { opts, requests } = agent();
    const tools: string[] = [];
    const server = { name: "merlo", type: "http" as const, url: "http://localhost/mcp" };
    const result = await runGrok({
      ...opts,
      prompt: "go",
      resumeSessionId: "one",
      mcpServers: [server],
      onToolUse: (t) => tools.push(t.name),
    });
    expect(tools).toEqual(["mcp__merlo__ping"]);
    expect(result.text).toBe("done");
    expect(requests.find((r) => r.method === "session/load")?.params).toMatchObject({
      cwd: opts.cwd,
      sessionId: "one",
      mcpServers: [server],
    });
  });
  it("updates one edited file group when paths arrive at completion", async () => {
    const results: unknown[] = [];
    await runGrok({ ...agent("edit").opts, prompt: "edit", onToolResult: (t) => results.push(t) });
    expect(results[0]).toMatchObject({
      callId: "edit1",
      refinedUse: { name: "Edit", traceId: 1, filePaths: ["a.ts", "b.ts"] },
    });
  });

  it("charges handshake time to the run timeout", async () => {
    await expect(runGrok({ ...agent("slow").opts, prompt: "go", timeoutMs: 10 })).rejects.toMatchObject({
      name: "TimeoutError",
    });
  });

  it("reads the effort choices for each advertised model", async () => {
    expect(await listGrokModels(agent("levels").opts)).toMatchObject([
      { id: "a", efforts: ["a"] },
      { id: "b", efforts: ["b"] },
    ]);
  });

  it("preserves the original RPC failure for callers", async () => {
    await expect(runGrok({ ...agent("unavailable").opts, prompt: "go" })).rejects.toMatchObject({
      cause: { code: 503 },
    });
  });

  it("ends with cancellation when the session callback aborts the turn", async () => {
    const { opts, requests } = agent();
    const controller = new AbortController();
    await expect(
      runGrok({ ...opts, prompt: "go", signal: controller.signal, onSessionId: () => controller.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(requests.at(-1)).toMatchObject({ method: "session/cancel" });
  });

  it("cancels the active ACP session", async () => {
    const controller = new AbortController();
    const { opts, requests } = agent("stop", () => queueMicrotask(() => controller.abort()));
    await expect(runGrok({ ...opts, prompt: "go", signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(requests.at(-1)).toMatchObject({ method: "session/cancel", params: { sessionId: "one" } });
  });

  it("rejects malformed completion responses", async () => {
    await expect(runGrok({ ...agent("invalid").opts, prompt: "go" })).rejects.toMatchObject({ provider: "grok" });
  });

  it("distinguishes a missing conversation from temporary unavailability", async () => {
    await expect(runGrok({ ...agent("missing").opts, resumeSessionId: "one", prompt: "go" })).rejects.toMatchObject({
      code: "session_not_found",
    });
    await expect(runGrok({ ...agent("unavailable").opts, prompt: "go" })).rejects.toMatchObject({ retryable: true });
  });

  it("keeps streamed whitespace and merges final token counts with context usage", async () => {
    const messages: string[] = [];
    const fragments: string[] = [];
    const result = await runGrok({
      ...agent("usage").opts,
      prompt: "go",
      onAssistantText: (text) => messages.push(text),
      onAssistantTextDelta: (delta) => fragments.push(delta),
    });
    expect(messages).toEqual([fragments.join("")]);
    expect(result.usage).toMatchObject({ contextTokens: 42, inputTokens: 7, outputTokens: 2 });
  });

  it("records the original call even if the consumer throws", async () => {
    const calls: string[] = [];
    await runGrok({
      ...agent().opts,
      prompt: "go",
      onToolUse: (use) => {
        calls.push(use.name);
        throw new Error("host error");
      },
    });
    expect(calls).toEqual(["mcp__merlo__ping"]);
  });

  it("rejects an unadvertised SSE transport", async () => {
    await expect(
      runGrok({
        ...agent().opts,
        prompt: "go",
        mcpServers: [{ type: "sse", name: "demo", url: "http://localhost/events" }],
      }),
    ).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("discovers the signed in model in a temporary directory", async () => {
    const { opts, requests } = agent();
    expect(await listGrokModels(opts)).toMatchObject([{ id: "grok-4.7", isCurrent: true }]);
    const cwd = String(requests.find((r) => r.method === "session/new")?.params?.cwd);
    expect(dirname(cwd)).toBe(resolve(tmpdir()));
  });
  it.each([
    ["quota", "usage_limit"],
    ["out", "auth_required"],
  ])("classifies %s", async (mode, kind) => {
    await expect(runGrok({ ...agent(mode).opts, prompt: "go" })).rejects.toMatchObject({ kind });
  });
});
