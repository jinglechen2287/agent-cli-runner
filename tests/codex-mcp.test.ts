import { describe, expect, it, vi } from "vitest";
import { createCodexAppServerSession, type CreateCodexAppServerSessionOptions } from "../src/index.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { fakeCodex, THREAD, tick, type FakeCodex, type FakeCodexOptions } from "./helpers/fake-codex.js";

/** A session whose turns stay open until the test ends them. */
async function open(options: FakeCodexOptions = {}, extra: Partial<CreateCodexAppServerSessionOptions> = {}) {
  const codex = fakeCodex(options);
  const session = await createCodexAppServerSession({
    cwd: "/tmp/project",
    dangerouslyBypassApprovalsAndSandbox: true,
    spawnFn: codex.spawnFn,
    ...extra,
  });
  return { codex, session };
}

describe("Codex MCP server status", () => {
  const status = (codex: FakeCodex, name: string, state: string, extra: Record<string, unknown> = {}) =>
    codex.notify("mcpServer/startupStatus/updated", {
      threadId: THREAD,
      name,
      status: state,
      error: null,
      failureReason: null,
      ...extra,
    });

  it("applies startup status that arrived before the thread id, and ignores other threads", async () => {
    const { codex, session } = await open({
      onRequest(message, server) {
        if (message.method !== "thread/start") return;
        status(server, "early", "starting");
        status(server, "other", "failed", { threadId: "someone-else", error: "no" });
      },
    });
    const snapshots: unknown[] = [];
    const turn = session.runTurn({ prompt: "x", onMcpStatus: (servers) => snapshots.push(servers) });
    await codex.received("turn/start");
    expect(snapshots[0]).toEqual([{ name: "early", status: "connecting" }]);

    status(codex, "early", "ready");
    status(codex, "bad", "failed", { error: "failed to start" });
    status(codex, "gone", "cancelled");
    status(codex, "other", "ready", { threadId: "someone-else" });
    codex.endTurn();
    await turn;
    expect(snapshots.at(-1)).toEqual([
      { name: "early", status: "connected" },
      { name: "bad", status: "failed", error: "failed to start" },
      { name: "gone", status: "failed" },
    ]);
    await session.close();
  });

  it("reports a server that needs signing in again as needs-auth", async () => {
    const { codex, session } = await open();
    const snapshots: unknown[] = [];
    const turn = session.runTurn({ prompt: "x", onMcpStatus: (servers) => snapshots.push(servers) });
    await codex.received("turn/start");
    status(codex, "linear", "failed", { error: "token expired", failureReason: "reauthenticationRequired" });
    codex.endTurn();
    await turn;
    expect(snapshots.at(-1)).toEqual([{ name: "linear", status: "needs-auth", error: "token expired" }]);
    await session.close();
  });

  it("sends the current snapshot at the start of a later turn", async () => {
    const { codex, session } = await open({ onTurn: (server) => server.endTurn() });
    status(codex, "a", "ready");
    await session.runTurn({ prompt: "x", onMcpStatus: () => {} });
    const snapshots: unknown[] = [];
    const second = session.runTurn({ prompt: "y", onMcpStatus: (servers) => snapshots.push(servers) });
    expect(snapshots).toEqual([[{ name: "a", status: "connected" }]]);
    await second;
    await session.close();
  });
});

describe("Codex MCP elicitation", () => {
  const ask = (codex: FakeCodex, id: number, params: Record<string, unknown> = {}) =>
    codex.ask(id, "mcpServer/elicitation/request", {
      threadId: THREAD,
      turnId: codex.turnId || "turn-1",
      serverName: "probe",
      _meta: null,
      message: "Who are you?",
      mode: "form",
      requestedSchema: { type: "object", properties: { name: { type: "string" } } },
      ...params,
    });

  it("asks Codex to surface forms, on the session's own thread and client only", async () => {
    const { codex, session } = await open();
    expect(codex.params("initialize")?.capabilities).toEqual({
      experimentalApi: true,
      extensions: { "openai/standard-form-input": {} },
    });
    expect(codex.params("thread/start")?.threadSource).toBe("user");
    await session.close();

    const resumed = await open({}, { resumeSessionId: THREAD });
    expect(resumed.codex.params("thread/resume")).not.toHaveProperty("threadSource");
    // Codex would otherwise read the whole history back, which nothing here uses.
    expect(resumed.codex.params("thread/resume")).toMatchObject({ excludeTurns: true });
    await resumed.session.close();
  });

  it("hands a form to the running turn and answers Codex with the result", async () => {
    const { codex, session } = await open();
    const onMcpElicitation = vi.fn(async () => ({ action: "accept" as const, content: { name: "Ada" } }));
    const turn = session.runTurn({ prompt: "x", onMcpElicitation });
    await codex.received("turn/start");
    ask(codex, 41);
    expect(await codex.answerTo(41)).toMatchObject({ result: { action: "accept", content: { name: "Ada" } } });
    expect(onMcpElicitation).toHaveBeenCalledWith(
      {
        serverName: "probe",
        message: "Who are you?",
        mode: "form",
        requestedSchema: { type: "object", properties: { name: { type: "string" } } },
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    codex.endTurn();
    await turn;
    await session.close();
  });

  it("hands over a URL request", async () => {
    const { codex, session } = await open();
    const onMcpElicitation = vi.fn(async () => ({ action: "decline" as const }));
    const turn = session.runTurn({ prompt: "x", onMcpElicitation });
    await codex.received("turn/start");
    ask(codex, 42, { mode: "url", url: "https://example.com/x", elicitationId: "e" });
    expect(await codex.answerTo(42)).toMatchObject({ result: { action: "decline" } });
    expect(onMcpElicitation).toHaveBeenCalledWith(
      { serverName: "probe", message: "Who are you?", mode: "url", url: "https://example.com/x" },
      expect.anything(),
    );
    codex.endTurn();
    await turn;
    await session.close();
  });

  it("declines other threads, unknown modes, and requests with no running turn", async () => {
    const { codex, session } = await open();
    ask(codex, 43);
    expect(await codex.answerTo(43)).toMatchObject({ result: { action: "decline" } });

    const onMcpElicitation = vi.fn(async () => ({ action: "accept" as const }));
    const turn = session.runTurn({ prompt: "x", onMcpElicitation });
    await codex.received("turn/start");
    ask(codex, 44, { threadId: "someone-else" });
    ask(codex, 45, { mode: "openaiForm" });
    ask(codex, 46, { mode: "openai/form" });
    for (const id of [44, 45, 46]) {
      expect(await codex.answerTo(id)).toMatchObject({ result: { action: "decline" } });
    }
    expect(onMcpElicitation).not.toHaveBeenCalled();
    codex.endTurn();
    await turn;
    await session.close();
  });

  it("declines with no callback, and cancels when it throws", async () => {
    const { codex, session } = await open();
    const first = session.runTurn({ prompt: "x" });
    await codex.received("turn/start");
    ask(codex, 47);
    expect(await codex.answerTo(47)).toMatchObject({ result: { action: "decline" } });
    codex.endTurn();
    await first;

    const second = session.runTurn({
      prompt: "y",
      onMcpElicitation: async () => {
        throw new Error("boom");
      },
    });
    await codex.received("turn/start", 2);
    ask(codex, 48);
    expect(await codex.answerTo(48)).toMatchObject({ result: { action: "cancel" } });
    codex.endTurn();
    await second;
    await session.close();
  });

  it("declines a late request from a turn that already ended", async () => {
    const { codex, session } = await open();
    const first = session.runTurn({ prompt: "x" });
    await codex.received("turn/start");
    codex.endTurn();
    await first;

    const onMcpElicitation = vi.fn(async () => ({ action: "accept" as const }));
    const second = session.runTurn({ prompt: "y", onMcpElicitation });
    await codex.received("turn/start", 2);
    ask(codex, 53, { turnId: "turn-1" });
    expect(await codex.answerTo(53)).toMatchObject({ result: { action: "decline" } });
    expect(onMcpElicitation).not.toHaveBeenCalled();
    ask(codex, 54, { turnId: "turn-2" });
    expect(await codex.answerTo(54)).toMatchObject({ result: { action: "accept" } });
    codex.endTurn();
    await second;
    await session.close();
  });

  it("declines a question of a turn that ran before the thread was resumed", async () => {
    const { codex, session } = await open({}, { resumeSessionId: THREAD });
    const onMcpElicitation = vi.fn(async () => ({ action: "accept" as const }));
    const turn = session.runTurn({ prompt: "x", onMcpElicitation });
    await codex.received("turn/start");
    ask(codex, 55, { turnId: "turn-of-another-process" });
    expect(await codex.answerTo(55)).toMatchObject({ result: { action: "decline" } });
    expect(onMcpElicitation).not.toHaveBeenCalled();
    codex.endTurn();
    await turn;
    await session.close();
  });

  it("holds a question until Codex has said which turn is running", async () => {
    let start: RpcMessage["id"];
    const { codex, session } = await open({
      onRequest: ({ method, id }) => {
        if (method !== "turn/start") return false;
        start = id;
        return true;
      },
    });
    const asked: string[] = [];
    const turn = session.runTurn({
      prompt: "x",
      onMcpElicitation: async ({ message }) => {
        asked.push(message);
        return { action: "accept" };
      },
    });
    await codex.received("turn/start");
    ask(codex, 56, { message: "ours", turnId: "turn-1" });
    ask(codex, 57, { message: "another's", turnId: "turn-0" });
    await tick();
    expect(asked).toEqual([]);
    codex.ackTurn(start);
    expect(await codex.answerTo(56)).toMatchObject({ result: { action: "accept" } });
    expect(await codex.answerTo(57)).toMatchObject({ result: { action: "decline" } });
    expect(asked).toEqual(["ours"]);
    codex.endTurn();
    await turn;
    await session.close();
  });

  it("answers a question it still holds when the turn ends", async () => {
    const { codex, session } = await open({
      onRequest: ({ method, id }, server) => {
        if (method !== "turn/start") return false;
        ask(server, 58, { turnId: "turn-1" });
        setImmediate(() => server.fail(id, { code: -32000, message: "no" }));
        return true;
      },
    });
    const onMcpElicitation = vi.fn(async () => ({ action: "accept" as const }));
    await expect(session.runTurn({ prompt: "x", onMcpElicitation })).rejects.toMatchObject({ name: "CodexTurnError" });
    expect(await codex.answerTo(58)).toMatchObject({ result: { action: "decline" } });
    expect(onMcpElicitation).not.toHaveBeenCalled();
    await session.close();
  });

  it("asks the running turn when Codex can't say which one a question is for", async () => {
    const { codex, session } = await open();
    const turn = session.runTurn({ prompt: "x", onMcpElicitation: async () => ({ action: "accept" }) });
    await codex.received("turn/start");
    ask(codex, 59, { turnId: null });
    expect(await codex.answerTo(59)).toMatchObject({ result: { action: "accept" } });
    codex.endTurn();
    await turn;
    await session.close();
  });

  it("cancels and aborts an open request when the turn settles", async () => {
    const { codex, session } = await open();
    let seen: AbortSignal | undefined;
    const turn = session.runTurn({
      prompt: "x",
      onMcpElicitation: (_request, { signal }) => {
        seen = signal;
        return new Promise(() => {});
      },
    });
    await codex.received("turn/start");
    ask(codex, 49);
    await vi.waitFor(() => expect(seen).toBeDefined());
    codex.endTurn();
    await turn;
    expect(await codex.answerTo(49)).toMatchObject({ result: { action: "cancel" } });
    expect(seen?.aborted).toBe(true);
    await session.close();
  });

  it("ends a request Codex says is already resolved, leaving others open", async () => {
    const { codex, session } = await open();
    const signals = new Map<string, AbortSignal>();
    const turn = session.runTurn({
      prompt: "x",
      onMcpElicitation: (request, { signal }) => {
        signals.set(request.message, signal);
        return new Promise(() => {});
      },
    });
    await codex.received("turn/start");
    ask(codex, 51, { message: "first" });
    ask(codex, 52, { message: "second" });
    await vi.waitFor(() => expect(signals.size).toBe(2));

    codex.notify("serverRequest/resolved", { threadId: "someone-else", requestId: 51 });
    await tick();
    expect(signals.get("first")?.aborted).toBe(false);

    codex.notify("serverRequest/resolved", { threadId: THREAD, requestId: 51 });
    expect(await codex.answerTo(51)).toMatchObject({ result: { action: "cancel" } });
    expect(signals.get("first")?.aborted).toBe(true);
    expect(signals.get("second")?.aborted).toBe(false);
    expect(codex.requests.some((message) => message.id === 52 && message.method === undefined)).toBe(false);
    codex.endTurn();
    await turn;
    await session.close();
  });

  it("keeps -32601 for every other server request", async () => {
    const { codex, session } = await open();
    codex.ask(50, "item/tool/requestUserInput", {});
    expect(await codex.answerTo(50)).toMatchObject({
      error: { code: -32601, message: "Unsupported server request: item/tool/requestUserInput" },
    });
    await session.close();
  });
});
