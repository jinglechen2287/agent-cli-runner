import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCodexAppServerClient,
  createCodexAppServerSession,
  runCodex,
  type RunCodexOptions,
} from "../src/index.js";
import { advance, fakeClock, playOut, rest, watch } from "./helpers/clock.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { fakeCodex, THREAD, tick, type FakeCodex, type FakeCodexOptions } from "./helpers/fake-codex.js";

beforeEach(() => fakeClock());
afterEach(() => vi.useRealTimers());

/** `turn/start` gets no ack and no turn/started notification. */
const silent: FakeCodexOptions = { onRequest: (message) => message.method === "turn/start" };
/** The started notification arrives but the ack never does. */
const startedUnacked: FakeCodexOptions = {
  onRequest(message, codex) {
    if (message.method !== "turn/start") return false;
    codex.startTurn();
    return true;
  },
};

describe("stopping a Codex run", () => {
  it("does not spawn app-server for an already-aborted one-shot run", async () => {
    const { spawnFn } = fakeCodex();
    await expect(runCodex({ prompt: "x", cwd: "/tmp", signal: AbortSignal.abort(), spawnFn })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it.each([
    ["an abort", { abort: true }, "AbortError"],
    ["the timeout", { timeoutMs: 20 }, "TimeoutError"],
  ] as const)("stops an app-server still initializing on %s", async (_name, how, name) => {
    const controller = new AbortController();
    const codex = fakeCodex({
      onRequest() {
        if ("abort" in how) controller.abort();
        return true;
      },
    });
    await expect(
      playOut(
        runCodex({
          prompt: "x",
          cwd: "/tmp",
          spawnFn: codex.spawnFn,
          signal: controller.signal,
          ...("timeoutMs" in how ? { timeoutMs: how.timeoutMs } : {}),
        }),
      ),
    ).rejects.toMatchObject({ name });
    expect(codex.methods).toEqual(["initialize"]);
    expect(codex.child.kill).toHaveBeenCalled();
  });

  it("closes the app-server it started when the run is stopped while that server starts", async () => {
    const controller = new AbortController();
    const codex = fakeCodex({
      onRequest(message) {
        if (message.method === "initialize") queueMicrotask(() => controller.abort());
      },
    });
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", signal: controller.signal, spawnFn: codex.spawnFn }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("sends no turn when the run is stopped as its thread opens", async () => {
    const codex = fakeCodex();
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    const controller = new AbortController();
    await expect(
      runCodex({
        prompt: "x",
        cwd: "/tmp",
        appServerClient: client,
        signal: controller.signal,
        onSessionId: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await tick();
    expect(codex.methods).toEqual(["initialize", "initialized", "thread/start"]);
    client.close();
  });

  it("resumes a thread and interrupts only its active turn when aborted", async () => {
    const controller = new AbortController();
    const codex = fakeCodex({ onTurn: () => queueMicrotask(() => controller.abort()) });
    await expect(
      runCodex({
        prompt: "continue",
        cwd: "/tmp/project",
        resumeSessionId: "thread-2",
        signal: controller.signal,
        spawnFn: codex.spawnFn,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(codex.params("thread/resume")).toEqual({
      threadId: "thread-2",
      excludeTurns: true,
      cwd: resolve("/tmp/project"),
      // Resumed threads keep raw events, so WebFetch URL enrichment does not
      // silently disappear after a resume.
      experimentalRawEvents: true,
    });
    expect(codex.params("turn/interrupt")).toEqual({ threadId: "thread-2", turnId: "turn-1" });
  });

  it("interrupts a timed-out turn and rejects with TimeoutError", async () => {
    const codex = fakeCodex();
    await expect(
      playOut(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 10, spawnFn: codex.spawnFn })),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(codex.params("turn/interrupt")).toEqual({ threadId: THREAD, turnId: "turn-1" });
  });
});

describe("a Codex run that fails after it was stopped", () => {
  /** The interrupt goes unanswered. */
  const deaf: FakeCodexOptions = { onRequest: (message) => message.method === "turn/interrupt" };

  it.each([
    ["app-server exits", (codex: FakeCodex) => codex.exit(9)],
    ["Codex fails the turn", (codex: FakeCodex) => codex.failTurn({ message: "stream lost" })],
    ["Codex fails the thread", (codex: FakeCodex) => codex.failTurn({ message: "thread lost" }, { turnId: undefined })],
  ])("rejects with the reason it was stopped when %s", async (_name, fail) => {
    const aborted = fakeCodex(deaf);
    const controller = new AbortController();
    const abortedRun = watch(
      runCodex({ prompt: "x", cwd: "/tmp", signal: controller.signal, spawnFn: aborted.spawnFn }),
    );
    await aborted.received("turn/start");
    await rest();
    controller.abort();
    await rest();
    fail(aborted);
    await expect(abortedRun.promise).rejects.toMatchObject({ name: "AbortError" });

    const late = fakeCodex(deaf);
    const lateRun = watch(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 100, spawnFn: late.spawnFn }));
    await advance(100);
    fail(late);
    await expect(lateRun.promise).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("rejects with the failure when that came first", async () => {
    const codex = fakeCodex(deaf);
    const controller = new AbortController();
    const run = watch(runCodex({ prompt: "x", cwd: "/tmp", signal: controller.signal, spawnFn: codex.spawnFn }));
    await codex.received("turn/start");
    await rest();
    codex.child.emit("close", 9);
    await rest();
    controller.abort();
    await expect(run.promise).rejects.toMatchObject({ name: "CodexTurnError" });
  });
});

describe("a Codex stop that is not confirmed", () => {
  const refuses = (then: (codex: FakeCodex) => void = () => {}): FakeCodexOptions => ({
    onRequest(message, codex) {
      if (message.method !== "turn/interrupt") return false;
      codex.fail(message.id, { code: -32600, message: "no active turn to interrupt" });
      then(codex);
      return true;
    },
  });
  const unconfirmed: Array<[string, FakeCodexOptions]> = [
    ["refuses", refuses()],
    ["never answers", { onRequest: (message) => message.method === "turn/interrupt" }],
  ];

  it.each(unconfirmed)("closes the session when Codex %s it", async (_name, options) => {
    const codex = fakeCodex(options);
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    const onClose = vi.fn();
    session.onClose(onClose);
    await expect(playOut(session.runTurn({ prompt: "x", timeoutMs: 100 }))).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(session.closed).toBe(true);
    expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ code: "session_closed" }));
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it.each(unconfirmed)("leaves a borrowed client running when Codex %s it", async (_name, options) => {
    const codex = fakeCodex(options);
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    await expect(
      playOut(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client, timeoutMs: 100 })),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(codex.child.kill).not.toHaveBeenCalled();
    client.close();
  });

  it.each<[string, FakeCodexOptions]>([
    ["before its start was acknowledged", startedUnacked],
    ["once it was acknowledged", {}],
  ])("takes the turn's end as the answer to a stop that came %s", async (_when, starting) => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method === "turn/interrupt") return true;
        return starting.onRequest?.(message, server);
      },
    });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    const controller = new AbortController();
    const turn = watch(session.runTurn({ prompt: "x", signal: controller.signal }));
    const { id } = await codex.received("turn/start");
    await rest();
    controller.abort();
    const interrupt = await codex.received("turn/interrupt");
    codex.ackTurn(id);
    codex.endTurn("turn-1", "interrupted");
    await rest();
    expect(turn.settled).toBe(true);
    await expect(turn.promise).rejects.toMatchObject({ name: "AbortError" });
    codex.respond(interrupt.id, {});
    await rest();
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("keeps the session open when Codex refuses because the turn was already ending", async () => {
    const codex = fakeCodex(refuses((server) => void setTimeout(() => server.endTurn(), 50)));
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(playOut(session.runTurn({ prompt: "x", timeoutMs: 100 }))).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await advance(5_000);
    expect(session.closed).toBe(false);
    const next = session.runTurn({ prompt: "y" });
    await codex.received("turn/start", 2);
    codex.reply("Done");
    await expect(next).resolves.toMatchObject({ text: "Done" });
    await session.close();
  });
});

describe("a Codex start that may have started a turn", () => {
  const unclear: Array<[string, NonNullable<FakeCodexOptions["onRequest"]>]> = [
    ["the answer names no turn", (message, codex) => codex.respond(message.id, {})],
    [
      "the thread fails before the answer",
      (_message, codex) => codex.failTurn({ message: "thread wedged" }, { turnId: undefined }),
    ],
    [
      "events flood in without an answer",
      (_message, codex) => {
        for (let count = 0; count <= 10_000; count += 1) codex.event("item/agentMessage/delta", { delta: "x" });
      },
    ],
  ];
  const starting = (handle: NonNullable<FakeCodexOptions["onRequest"]>): FakeCodexOptions => ({
    onRequest(message, codex) {
      if (message.method !== "turn/start") return false;
      handle(message, codex);
      return true;
    },
  });

  it.each(unclear)("closes the session when %s", async (_name, handle) => {
    const codex = fakeCodex(starting(handle));
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    const onClose = vi.fn();
    session.onClose(onClose);
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({ name: "CodexTurnError" });
    expect(session.closed).toBe(true);
    expect(onClose).toHaveBeenCalledWith(expect.objectContaining({ name: "CodexTurnError", code: "session_closed" }));
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it.each(unclear)("leaves a borrowed client running when %s", async (_name, handle) => {
    const codex = fakeCodex(starting(handle));
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client })).rejects.toMatchObject({
      name: "CodexTurnError",
    });
    expect(codex.child.kill).not.toHaveBeenCalled();
    client.close();
  });

  it.each([
    ["refuses it", (codex: FakeCodex, id: RpcMessage["id"]) => codex.fail(id, { code: -32600, message: "no" })],
    [
      "answers that it failed",
      (codex: FakeCodex, id: RpcMessage["id"]) =>
        codex.respond(id, { turn: { status: "failed", error: { message: "no" } } }),
    ],
  ])("keeps the session open when Codex %s", async (_name, refuse) => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start" || server.turnId !== "turn-1") return false;
        refuse(server, message.id);
        return true;
      },
      onTurn: (server) => server.reply("ok"),
    });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({ name: "CodexTurnError", message: "no" });
    await expect(session.runTurn({ prompt: "x" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });
});

describe("a Codex request that goes unanswered", () => {
  it("rejects with TimeoutError", async () => {
    const codex = fakeCodex();
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn, requestTimeoutMs: 20 });
    await expect(playOut(client.request("model/list"))).rejects.toMatchObject({
      name: "TimeoutError",
      message: expect.stringContaining("model/list"),
    });
    client.close();
  });

  it("gives turn/start more headroom than the default request timeout", async () => {
    const codex = fakeCodex(startedUnacked);
    const run = watch(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn }));
    await advance(15_000);
    expect(run.settled).toBe(false);
    await advance(45_000);
    await expect(run.promise).rejects.toMatchObject({ name: "TimeoutError" });
    expect(codex.params("turn/interrupt")).toEqual({ threadId: THREAD, turnId: "turn-1" });
  });

  /** Runs that open with each request that can be slow. */
  const openings: Array<[string, Partial<RunCodexOptions>]> = [
    ["initialize", {}],
    ["thread/start", {}],
    ["thread/resume", { resumeSessionId: "thread-old" }],
    ["thread/fork", { forkSessionId: "parent-1" }],
    ["config/read", { forkSessionId: "parent-1", isolated: true }],
  ];

  it.each(openings)("waits for %s as long as the run may take", async (method, options) => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== method) return false;
        const answer = method === "config/read" ? { config: {} } : { thread: { id: server.threadId } };
        setTimeout(() => server.respond(message.id, answer), 30_000);
        return true;
      },
      onTurn: (server) => server.reply("Done"),
    });
    const run = watch(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 45_000, ...options, spawnFn: codex.spawnFn }));
    await advance(29_999);
    expect(run.settled).toBe(false);
    await advance(1);
    await expect(run.promise).resolves.toMatchObject({ text: "Done" });
  });

  it.each(openings)("gives up on %s at the run's timeout, or after a minute without one", async (method, options) => {
    const unanswered = () => fakeCodex({ onRequest: (message) => message.method === method }).spawnFn;
    const limited = watch(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 45_000, ...options, spawnFn: unanswered() }));
    // In a home of its own: only one run at a time may resume a thread.
    const unlimited = watch(
      runCodex({
        prompt: "x",
        cwd: "/tmp",
        env: { CODEX_HOME: "/tmp/other-codex-home" },
        ...options,
        spawnFn: unanswered(),
      }),
    );
    await advance(44_999);
    expect(limited.settled).toBe(false);
    await advance(1);
    await expect(limited.promise).rejects.toMatchObject({ name: "TimeoutError" });
    await advance(14_999);
    expect(unlimited.settled).toBe(false);
    await advance(1);
    await expect(unlimited.promise).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("gives a session a minute to open its thread, unless its host set a limit for each request", async () => {
    const unanswered = () => fakeCodex({ onRequest: (message) => message.method === "thread/resume" }).spawnFn;
    const opening = { cwd: "/tmp/project", resumeSessionId: "thread-old" };
    const plain = watch(createCodexAppServerSession({ ...opening, spawnFn: unanswered() }));
    const strict = watch(createCodexAppServerSession({ ...opening, requestTimeoutMs: 200, spawnFn: unanswered() }));
    await advance(200);
    await expect(strict.promise).rejects.toMatchObject({ name: "TimeoutError" });
    await advance(59_799);
    expect(plain.settled).toBe(false);
    await advance(1);
    await expect(plain.promise).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("keeps to the limit a borrowed client was made with", async () => {
    const codex = fakeCodex({ onRequest: (message) => message.method === "thread/start" });
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn, requestTimeoutMs: 200 });
    const run = watch(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client }));
    await advance(200);
    expect(run.settled).toBe(true);
    await expect(run.promise).rejects.toMatchObject({ name: "TimeoutError" });
    client.close();
  });

  describe.each([
    ["shorter", 200],
    ["longer", 90_000],
  ])("with a limit of its host's for each request, %s than its own", (_name, requestTimeoutMs) => {
    const waitsFor = async (run: ReturnType<typeof watch>) => {
      await advance(requestTimeoutMs - 1);
      expect(run.settled).toBe(false);
      await advance(1);
      expect(run.settled).toBe(true);
      await expect(run.promise).rejects.toMatchObject({ name: "TimeoutError" });
    };

    it("keeps to it for turn/start on a borrowed client", async () => {
      const codex = fakeCodex(silent);
      const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn, requestTimeoutMs });
      await waitsFor(watch(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client })));
      client.close();
    });

    it("keeps to it for turn/start and for a compaction's start in a session", async () => {
      for (const start of ["runTurn", "compact"] as const) {
        const codex = fakeCodex({
          onRequest: ({ method }) => method === "turn/start" || method === "thread/compact/start",
        });
        const session = await createCodexAppServerSession({
          cwd: "/tmp/project",
          spawnFn: codex.spawnFn,
          requestTimeoutMs,
        });
        await waitsFor(watch<unknown>(session[start]({ prompt: "x" })));
        await session.close();
      }
    });
  });

  it("caps the turn/start wait at the run timeout when the server stays silent", async () => {
    const codex = fakeCodex(silent);
    const run = watch(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 5_000, spawnFn: codex.spawnFn }));
    await advance(4_999);
    expect(run.settled).toBe(false);
    await advance(1);
    expect(run.settled).toBe(true);
    await expect(run.promise).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("rejects at the run timeout though the interrupt goes unanswered too", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method === "turn/interrupt") return true;
        return startedUnacked.onRequest?.(message, server);
      },
    });
    const run = watch(runCodex({ prompt: "x", cwd: "/tmp", timeoutMs: 5_000, spawnFn: codex.spawnFn }));
    await advance(5_000);
    expect(run.settled).toBe(true);
    await expect(run.promise).rejects.toMatchObject({
      name: "TimeoutError",
      message: "codex run timed out after 5000ms",
    });
  });

  it("leaves a borrowed shared client running when turn/start goes unacked", async () => {
    // The runner must not retire a client it borrowed — other threads may be
    // mid-turn on it.
    const codex = fakeCodex(silent);
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    await expect(
      playOut(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client, timeoutMs: 1_000 })),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(codex.child.kill).not.toHaveBeenCalled();
    client.close();
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("retires the session when turn/start times out before the turn is identified", async () => {
    // The possibly-running turn can never be interrupted by id.
    const codex = fakeCodex(silent);
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(playOut(session.runTurn({ prompt: "x", timeoutMs: 1_000 }))).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("retires the session when turn/start times out even with an identified turn", async () => {
    const codex = fakeCodex(startedUnacked);
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(playOut(session.runTurn({ prompt: "x", timeoutMs: 1_000 }))).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(codex.params("turn/interrupt")).toEqual({ threadId: THREAD, turnId: "turn-1" });
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("aborts immediately when the signal fires before the turn is identified", async () => {
    const controller = new AbortController();
    const codex = fakeCodex({
      onRequest(message) {
        if (message.method !== "turn/start") return false;
        // The server stays silent; the user aborts while the ack is pending.
        queueMicrotask(() => controller.abort());
        return true;
      },
    });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    const turn = watch(session.runTurn({ prompt: "x", signal: controller.signal }));
    await rest();
    expect(turn.settled).toBe(true);
    await expect(turn.promise).rejects.toMatchObject({ name: "AbortError" });
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });
});
