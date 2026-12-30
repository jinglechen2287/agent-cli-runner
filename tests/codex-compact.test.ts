import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexAppServerSession, SteerRejectedError } from "../src/index.js";
import { advance, fakeClock, playOut, rest, watch } from "./helpers/clock.js";
import { fakeCodex, THREAD, type FakeCodex, type FakeCodexOptions } from "./helpers/fake-codex.js";

afterEach(() => vi.useRealTimers());

const COMPACTION = { type: "contextCompaction", id: "c1" };

/** A session whose compactions go as `onCompact` says, once the request got its
 * reply, which names no turn. Its turns answer "poem". */
async function compactSession(onCompact: (codex: FakeCodex) => void, options: FakeCodexOptions = {}) {
  const codex = fakeCodex({
    model: "gpt-test",
    onTurn: (server) => server.reply("poem"),
    onCompact(server, message) {
      server.respond(message.id, {});
      onCompact(server);
    },
    ...options,
  });
  const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
  return { codex, session };
}

/** A compaction that works. */
const compacts = (codex: FakeCodex): void => {
  codex.startTurn();
  codex.itemStarted(COMPACTION);
  codex.itemCompleted(COMPACTION);
  codex.endTurn();
};

describe("CodexAppServerSession.compact", () => {
  it("compacts with thread/compact/start, taking the turn from turn/started", async () => {
    const { codex, session } = await compactSession((server) => {
      server.startTurn();
      server.itemStarted(COMPACTION);
      // As Codex 0.167 reports it: an estimate of the compacted history, with
      // no request behind it.
      server.event("thread/tokenUsage/updated", {
        tokenUsage: {
          total: { totalTokens: 16_441, inputTokens: 16_371, cachedInputTokens: 12_160, outputTokens: 70 },
          last: { totalTokens: 20_864, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          modelContextWindow: 258_400,
        },
      });
      server.itemCompleted(COMPACTION);
      server.endTurn();
    });
    await session.runTurn({ prompt: "write a poem" });
    const onCompaction = vi.fn();
    const onUsage = vi.fn();
    const result = await session.compact({ onCompaction, onUsage });
    expect(codex.params("thread/compact/start")).toEqual({ threadId: THREAD });
    expect(result).toMatchObject({ text: "", exitCode: 0, sessionId: THREAD });
    expect(onCompaction).toHaveBeenCalledWith({ trigger: "manual" });
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ contextTokens: 20_864, contextWindow: 258_400 }));
    expect(result.usage?.contextTokens).toBe(20_864);
    await session.close();
  });

  /** The context a request measured. */
  const measured = (server: FakeCodex, tokens: number): void =>
    server.event("thread/tokenUsage/updated", {
      tokenUsage: {
        last: { totalTokens: tokens + 10, inputTokens: tokens, outputTokens: 10 },
        modelContextWindow: 258_400,
      },
    });

  it.each([
    ["nothing", undefined, () => {}],
    ["the next request", 30_000, (server: FakeCodex) => measured(server, 30_000)],
  ])("takes the size from before a compaction as out of date, and then %s", async (_name, contextTokens, after) => {
    const { session } = await compactSession(compacts, {
      onTurn(server) {
        measured(server, 178_000);
        server.itemStarted(COMPACTION);
        server.itemCompleted(COMPACTION);
        after(server);
        server.reply("done");
      },
    });
    const { text, usage } = await session.runTurn({ prompt: "keep going" });
    expect(text).toBe("done");
    expect(usage?.contextTokens).toBe(contextTokens);
    await session.close();
  });

  it("takes the size as out of date when Codex tells only of a compaction's end", async () => {
    const { session } = await compactSession(compacts, {
      onTurn(server) {
        measured(server, 178_000);
        server.itemCompleted(COMPACTION);
        server.reply("done");
      },
    });
    expect(await session.runTurn({ prompt: "keep going" })).not.toHaveProperty("usage");
    await session.close();
  });

  it("keeps the size of a conversation it failed to compact", async () => {
    const { session } = await compactSession(compacts, {
      onTurn(server) {
        measured(server, 178_000);
        server.itemStarted(COMPACTION);
        server.reply("done");
      },
    });
    await expect(session.runTurn({ prompt: "keep going" })).resolves.toMatchObject({
      usage: { contextTokens: 178_000 },
    });
    await session.close();
  });

  it("reports the start of the compaction it asked for as manual", async () => {
    const calls: string[] = [];
    const { session } = await compactSession(compacts);
    const onCompactionStart = vi.fn(() => calls.push("start"));
    const onCompaction = vi.fn(() => calls.push("done"));
    await session.compact({ onCompactionStart, onCompaction });
    expect(onCompactionStart).toHaveBeenCalledWith({ trigger: "manual" });
    expect(calls).toEqual(["start", "done"]);
    await session.close();
  });

  it("reports a compaction Codex starts mid-turn as automatic", async () => {
    const { session } = await compactSession(compacts, {
      onTurn(server) {
        server.itemStarted(COMPACTION);
        server.itemCompleted(COMPACTION);
        server.endTurn();
      },
    });
    const onCompactionStart = vi.fn();
    const onCompaction = vi.fn();
    await session.runTurn({ prompt: "keep going", onCompactionStart, onCompaction });
    expect(onCompactionStart).toHaveBeenCalledWith({ trigger: "auto" });
    expect(onCompaction).toHaveBeenCalledWith({ trigger: "auto" });
    await session.close();
  });

  it("takes the turn when turn/started arrives before the reply", async () => {
    const { session } = await compactSession(compacts, {
      onCompact(server, message) {
        server.startTurn();
        server.respond(message.id, {});
        server.itemCompleted(COMPACTION);
        server.endTurn();
      },
    });
    await expect(session.compact({})).resolves.toMatchObject({ exitCode: 0 });
    await session.close();
  });

  it("takes neither an error nor usage for word of which turn is its own", async () => {
    const onUsage = vi.fn();
    const { session } = await compactSession((server) => {
      server.failTurn({ message: "not this one" }, { turnId: "turn-elsewhere" });
      server.event("thread/tokenUsage/updated", {
        turnId: "turn-elsewhere",
        tokenUsage: { last: { totalTokens: 60, inputTokens: 50, outputTokens: 10 } },
      });
      compacts(server);
    });
    await expect(session.compact({ onUsage })).resolves.toMatchObject({ exitCode: 0 });
    expect(onUsage).not.toHaveBeenCalled();
    await session.close();
  });

  it("fails with an error that came before the turn it names was known", async () => {
    const { session } = await compactSession((server) => {
      // Once the reply is in, which holds events back until then.
      setImmediate(() => {
        server.failTurn({ message: "too long" });
        setImmediate(() => server.startTurn());
      });
    });
    await expect(session.compact()).rejects.toMatchObject({ message: "Codex error: too long" });
    await session.close();
  });

  it.each([
    ["before", ["turn-elsewhere", "turn-1"]],
    ["after", ["turn-1", "turn-elsewhere"]],
  ])("fails with its own error when another turn's came %s it", async (_name, failing) => {
    const { codex, session } = await compactSession((server) => {
      setImmediate(() => {
        for (const turnId of failing) server.failTurn({ message: `${turnId} failed` }, { turnId });
        setImmediate(() => server.startTurn("turn-1"));
      });
    });
    await expect(session.compact({ timeoutMs: 1_000 })).rejects.toMatchObject({
      message: "Codex error: turn-1 failed",
    });
    expect(codex.method("turn/interrupt")).toEqual([]);
    await session.close();
  });

  it("ignores a late event from the previous turn while waiting for its own", async () => {
    const { session } = await compactSession((server) => {
      server.endTurn("turn-1");
      server.startTurn();
      server.endTurn(server.turnId, "failed");
    });
    await session.runTurn({ prompt: "write a poem" });
    await expect(session.compact({})).rejects.toThrow(/Codex turn failed/);
    await session.close();
  });

  it("fails with Codex's error, and the session takes the next turn", async () => {
    const { session } = await compactSession((server) => {
      if (server.turnId !== "turn-1") {
        compacts(server);
        return;
      }
      server.startTurn();
      server.failTurn({ message: "Error running remote compact task" });
      server.endTurn("turn-1", "failed");
    });
    await expect(session.compact({})).rejects.toThrow(/Error running remote compact task/);
    expect(session.closed).toBe(false);
    await expect(session.compact({})).resolves.toMatchObject({ exitCode: 0 });
    await session.close();
  });

  it("retires the session when the compaction never starts", async () => {
    fakeClock();
    const { codex, session } = await compactSession(() => {});
    await expect(playOut(session.compact({ timeoutMs: 1_000 }))).rejects.toMatchObject({ name: "TimeoutError" });
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("retires the session at the turn/start deadline when the compaction never starts", async () => {
    fakeClock();
    // The reply takes a third of the budget: the wait for turn/started gets
    // what is left of the deadline set when the request went out, not 60 s more.
    const { codex, session } = await compactSession(() => {}, {
      onCompact: (server, message) => void setTimeout(() => server.respond(message.id, {}), 20_000),
    });
    const compaction = watch(session.compact({}));
    await advance(59_900);
    expect(compaction.settled).toBe(false);
    await advance(100);
    await expect(compaction.promise).rejects.toMatchObject({ name: "TimeoutError" });
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("stops before the turn is known by retiring the session", async () => {
    fakeClock();
    const controller = new AbortController();
    const { codex, session } = await compactSession(() => queueMicrotask(() => controller.abort()));
    const compaction = watch(session.compact({ signal: controller.signal }));
    await rest();
    expect(compaction.settled).toBe(true);
    await expect(compaction.promise).rejects.toMatchObject({ name: "AbortError" });
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("stops a running compaction with turn/interrupt", async () => {
    const controller = new AbortController();
    const { codex, session } = await compactSession((server) => {
      server.startTurn();
      queueMicrotask(() => controller.abort());
    });
    const { promise } = watch(session.compact({ signal: controller.signal }));
    await codex.received("turn/interrupt");
    expect(codex.params("turn/interrupt")).toEqual({ threadId: THREAD, turnId: "turn-1" });
    codex.endTurn("turn-1", "interrupted");
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    await session.close();
  });

  it("cannot be steered", async () => {
    const { codex, session } = await compactSession((server) => server.startTurn());
    const compaction = session.compact({});
    await codex.received("thread/compact/start");
    await expect(session.steer({ prompt: "more" })).rejects.toBeInstanceOf(SteerRejectedError);
    codex.endTurn();
    await compaction;
    await session.close();
  });
});
