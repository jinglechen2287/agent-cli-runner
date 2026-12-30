import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createCodexAppServerClient, runCodex } from "../src/index.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { fakeCodex, THREAD, turnInfo, type FakeCodex } from "./helpers/fake-codex.js";

describe("runCodex over app-server", () => {
  it("runs a new thread while preserving runner callbacks", async () => {
    const onSessionId = vi.fn();
    const onAssistantText = vi.fn();
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    const onUsage = vi.fn();
    const codex = fakeCodex({
      model: "gpt-test",
      onTurn(server) {
        const command = { type: "commandExecution", id: "command-1", command: "pnpm test", cwd: "/tmp/project" };
        server.itemStarted({ ...command, status: "inProgress" }, { startedAtMs: 1_000 });
        server.itemCompleted(
          { ...command, status: "completed", aggregatedOutput: "ok", exitCode: 0 },
          { completedAtMs: 2_000 },
        );
        server.say("Done");
        server.event("thread/tokenUsage/updated", {
          tokenUsage: {
            total: {},
            last: { totalTokens: 60, inputTokens: 50, cachedInputTokens: 40, outputTokens: 10 },
            modelContextWindow: 200_000,
          },
        });
        server.endTurn();
      },
    });

    const result = await runCodex({
      prompt: "make it round",
      cwd: "/tmp/project",
      model: "gpt-test",
      appendSystemPrompt: "project rules",
      dangerouslyBypassApprovalsAndSandbox: true,
      spawnFn: codex.spawnFn,
      onSessionId,
      onAssistantText,
      onToolUse,
      onToolResult,
      onUsage,
    });

    expect(codex.spawnFn).toHaveBeenCalledWith(
      "codex",
      ["app-server", "--stdio"],
      expect.objectContaining({ cwd: resolve("/tmp/project"), detached: process.platform !== "win32" }),
    );
    expect(codex.requests[0]).toMatchObject({
      method: "initialize",
      params: { capabilities: { experimentalApi: true } },
    });
    expect(codex.requests).toContainEqual({ method: "initialized", params: {} });
    expect(codex.params("thread/start")).toMatchObject({
      cwd: resolve("/tmp/project"),
      model: "gpt-test",
      developerInstructions: "project rules",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      experimentalRawEvents: true,
    });
    expect(codex.params("turn/start")).toMatchObject({
      threadId: THREAD,
      input: [{ type: "text", text: "make it round", text_elements: [] }],
    });
    expect(onSessionId).toHaveBeenCalledWith(THREAD);
    expect(onAssistantText).toHaveBeenCalledWith("Done");
    expect(onToolUse).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: "command-1",
        name: "Bash",
        summary: "pnpm test",
      }),
    );
    expect(onToolResult).toHaveBeenCalledWith({
      callId: "command-1",
      content: expect.objectContaining({ aggregatedOutput: "ok", exitCode: 0 }),
    });
    expect(onUsage).toHaveBeenCalledWith({
      // Input side only (cached included) — last.totalTokens also counts the
      // 10 output tokens and must not inflate context occupancy.
      contextTokens: 50,
      inputTokens: 10,
      cachedInputTokens: 40,
      outputTokens: 10,
      model: "gpt-test",
      contextWindow: 200_000,
    });
    expect(result).toEqual({
      text: "Done",
      exitCode: 0,
      sessionId: THREAD,
      usage: expect.objectContaining({ contextTokens: 50 }),
    });
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("sends app-server an absolute folder", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.endTurn() });
    await runCodex({ prompt: "x", cwd: "some/project", spawnFn: codex.spawnFn });
    expect(codex.spawnFn.mock.calls[0]?.[2]).toMatchObject({ cwd: resolve("some/project") });
    expect(codex.params("thread/start")).toMatchObject({ cwd: resolve("some/project") });
    expect(codex.params("turn/start")).toMatchObject({ cwd: resolve("some/project") });
  });

  it("leaves a plain run's capabilities alone", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.endTurn() });
    await runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn });
    expect(codex.params("initialize")?.capabilities).toEqual({ experimentalApi: true });
    expect(codex.params("thread/start")).not.toHaveProperty("threadSource");
  });

  it("names this package's version when it initializes", async () => {
    const codex = fakeCodex();
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    client.close();
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };
    expect(codex.params("initialize")?.clientInfo).toMatchObject({ version });
  });

  it("rejects unsupported native question requests instead of leaving a turn hung", async () => {
    const codex = fakeCodex({
      onTurn: (server) =>
        server.ask(99, "item/tool/requestUserInput", {
          threadId: THREAD,
          turnId: server.turnId,
          itemId: "question-1",
        }),
      onRequest(message, server) {
        if (message.id === 99 && message.error !== undefined) server.reply("Fallback");
      },
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).resolves.toMatchObject({
      text: "Fallback",
      exitCode: 0,
    });
    expect(codex.requests).toContainEqual({
      id: 99,
      error: { code: -32601, message: "Unsupported server request: item/tool/requestUserInput" },
    });
  });

  it("rejects with Codex's own error when it fails the turn", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.failTurn({ message: "rate limited" }) });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
      message: "Codex error: rate limited",
    });
  });

  it("rejects when the turn/start ack already reports a failed turn", async () => {
    // Terminal ack with no follow-up notifications: the runner must not
    // wait for a turn/completed that will never arrive.
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start") return false;
        server.ackTurn(message.id, "turn-1", "failed");
        return true;
      },
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
    });
  });
});

describe("a Codex turn that is over", () => {
  /** The end of the turn, and what is wrongly said of it after, in one read. */
  const endThenMore = (codex: FakeCodex): string => {
    const about = { threadId: codex.threadId, turnId: codex.turnId };
    const item = (text: string) => ({
      method: "item/completed",
      params: { ...about, item: { type: "agentMessage", id: text, text } },
    });
    return [
      item("actual"),
      { method: "turn/completed", params: { threadId: codex.threadId, turn: turnInfo(codex.turnId) } },
      item("late"),
    ]
      .map((message) => `${JSON.stringify(message)}\n`)
      .join("");
  };

  it.each([
    [
      "live",
      (codex: FakeCodex, id: RpcMessage["id"]) => {
        codex.ackTurn(id);
        codex.child.stdout.write(endThenMore(codex));
      },
    ],
    [
      "held until the start was acknowledged",
      (codex: FakeCodex, id: RpcMessage["id"]) => {
        codex.child.stdout.write(endThenMore(codex));
        codex.ackTurn(id);
      },
    ],
  ])("takes nothing more, from events that come %s", async (_name, play) => {
    const onAssistantText = vi.fn();
    const { spawnFn } = fakeCodex({
      onRequest(message, codex) {
        if (message.method !== "turn/start") return false;
        play(codex, message.id);
        return true;
      },
    });
    const { text } = await runCodex({ prompt: "x", cwd: "/tmp", spawnFn, onAssistantText });
    expect(text).toBe("actual");
    expect(onAssistantText.mock.calls).toEqual([["actual"]]);
  });
});

describe("runCodex over a shared client", () => {
  it("routes concurrent turns and leaves its lifecycle to the owner", async () => {
    let threads = 0;
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method === "thread/start") {
          threads += 1;
          server.respond(message.id, { thread: { id: `thread-${threads}` } });
          return true;
        }
        if (message.method !== "turn/start") return false;
        const threadId = String(message.params?.threadId);
        const turnId = threadId.replace("thread", "turn");
        server.ackTurn(message.id, turnId);
        server.say(`Done ${threadId}`, { threadId, turnId });
        server.notify("turn/completed", { threadId, turn: turnInfo(turnId) });
        return true;
      },
    });
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });

    const [first, second] = await Promise.all([
      runCodex({ prompt: "one", cwd: "/tmp/one", appServerClient: client }),
      runCodex({ prompt: "two", cwd: "/tmp/two", appServerClient: client }),
    ]);

    expect(first).toMatchObject({ text: "Done thread-1", sessionId: "thread-1" });
    expect(second).toMatchObject({ text: "Done thread-2", sessionId: "thread-2" });
    expect(codex.child.kill).not.toHaveBeenCalled();
    client.close();
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it.each([
    [{ timeoutMs: Number.NaN }, { name: "CodexTurnError", kind: "invalid_request" }],
    [{ timeoutMs: 0 }, { name: "TimeoutError" }],
    [{ signal: AbortSignal.abort() }, { name: "AbortError" }],
  ])("refuses a run whose limits are %o", async (limits, refusal) => {
    const codex = fakeCodex();
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client, ...limits })).rejects.toMatchObject(
      refusal,
    );
    client.close();
  });

  it("rejects active turns when the owner closes the client", async () => {
    const codex = fakeCodex();
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    const run = runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client });
    await codex.received("turn/start");
    client.close();
    await expect(run).rejects.toThrow("Codex app-server was closed");
  });
});
