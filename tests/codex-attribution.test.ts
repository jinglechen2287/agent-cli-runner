import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCodexAppServerClient,
  createCodexAppServerSession,
  runCodex,
  type RunCodexOptions,
} from "../src/index.js";
import { advance, fakeClock, playOut, watch } from "./helpers/clock.js";
import { fakeCodex, turnInfo, type FakeCodex } from "./helpers/fake-codex.js";

afterEach(() => vi.useRealTimers());

const COMMAND = { type: "commandExecution", command: "echo", status: "completed", exitCode: 0 };

describe("which turn a Codex event belongs to", () => {
  it("ignores a trailing error notification tagged with another turn's id", async () => {
    const codex = fakeCodex({
      onTurn(server) {
        // A late failure from an interrupted previous turn on this thread
        // must not settle the current turn.
        server.failTurn({ message: "rate limited" }, { turnId: "turn-0" });
        server.reply("Still healthy");
      },
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).resolves.toMatchObject({
      text: "Still healthy",
      exitCode: 0,
    });
  });

  it("fails fast when a thread-fatal error lands while turn/start is unacknowledged", async () => {
    // No ack, ever — only the fatal error. The run must reject with the
    // real error now, not a TimeoutError a minute later.
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start") return false;
        server.failTurn({ message: "thread wedged" }, { turnId: undefined });
        return true;
      },
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
      message: "Codex error: thread wedged",
    });
  });

  it("still fails the turn for an untagged (thread-fatal) error notification", async () => {
    const codex = fakeCodex({
      onTurn: (server) => server.failTurn({ message: "auth expired" }, { turnId: undefined }),
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
      message: "Codex error: auth expired",
    });
  });

  it("fails a resumed run on an untagged thread error that lands before thread/resume answers", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        // Current Codex tags its errors with a turn; the runner still treats an
        // untagged one as thread-fatal, matched by the id being resumed.
        if (message.method === "thread/resume") {
          server.notify("error", { threadId: "thread-9", error: { message: "rollout unreadable" } });
        }
      },
      onTurn: (server) => server.endTurn(),
    });
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", resumeSessionId: "thread-9", spawnFn: codex.spawnFn }),
    ).rejects.toMatchObject({ name: "CodexTurnError" });
    // The thread is lost: nothing may start on it.
    expect(codex.methods).not.toContain("turn/start");
  });

  it("ignores turn-scoped notifications that arrive before turn/start is sent", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "thread/resume") return false;
        server.threadId = "thread-9";
        server.respond(message.id, { thread: { id: "thread-9" } });
        // Trailing completion of an aborted earlier turn, delivered while the
        // runner is still resuming — before this run's turn/start exists. It
        // must not latch as this run's turn.
        server.endTurn("turn-old", "interrupted");
        return true;
      },
      onTurn: (server) => server.reply("Fresh answer"),
    });
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", resumeSessionId: "thread-9", spawnFn: codex.spawnFn }),
    ).resolves.toMatchObject({ text: "Fresh answer", exitCode: 0 });
  });

  it("ignores a stale completion arriving between turn/start and its ack", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        // Delivered before the ack: without pre-ack buffering this would
        // latch turn-old and settle the run as interrupted.
        if (message.method === "turn/start") server.endTurn("turn-old", "interrupted");
      },
      onTurn: (server) => server.reply("Fresh answer"),
    });
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", resumeSessionId: "thread-9", spawnFn: codex.spawnFn }),
    ).resolves.toMatchObject({ text: "Fresh answer", exitCode: 0 });
  });

  it("fails a start that names no turn, whatever a turn it doesn't know then reports", async () => {
    const onAssistantText = vi.fn();
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start") return false;
        server.say("An older answer", { turnId: "turn-old" });
        server.endTurn("turn-old");
        server.respond(message.id, {});
        return true;
      },
    });
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", resumeSessionId: "thread-9", spawnFn: codex.spawnFn, onAssistantText }),
    ).rejects.toMatchObject({ name: "CodexTurnError" });
    expect(onAssistantText.mock.calls).toEqual([]);
  });

  it("fails a turn with the reason its start gave, over a completion of a turn it doesn't know", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start") return false;
        server.endTurn("turn-old");
        server.respond(message.id, { turn: { status: "failed", error: { message: "no such model" } } });
        return true;
      },
    });
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", resumeSessionId: "thread-9", spawnFn: codex.spawnFn }),
    ).rejects.toMatchObject({ name: "CodexTurnError", message: "no such model" });
  });

  it("interrupts the turn that turn/started named when the start's answer names none", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start") return false;
        server.startTurn("turn-1");
        server.respond(message.id, {});
        return true;
      },
    });
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client })).rejects.toMatchObject({
      name: "CodexTurnError",
    });
    await codex.received("turn/interrupt");
    expect(codex.params("turn/interrupt")).toMatchObject({ turnId: "turn-1" });
    client.close();
  });

  it("ignores stale notifications from the previous turn on a reused session", async () => {
    const onToolUse = vi.fn();
    const codex = fakeCodex({
      onRequest(message, server) {
        // A late turn-1 notification lands before turn 2's start response.
        if (message.method === "turn/start" && server.turnId === "turn-2") {
          server.itemCompleted({ ...COMMAND, id: "stale-command" }, { turnId: "turn-1" });
        }
      },
      onTurn(server) {
        if (server.turnId === "turn-1") {
          server.reply("First done");
          return;
        }
        setImmediate(() => {
          server.itemStarted({ ...COMMAND, id: "fresh-command", status: "inProgress" });
          server.reply("Second done");
        });
      },
    });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(session.runTurn({ prompt: "one" })).resolves.toMatchObject({ text: "First done" });
    await expect(session.runTurn({ prompt: "two", onToolUse })).resolves.toMatchObject({ text: "Second done" });
    expect(onToolUse.mock.calls.map(([info]) => info.callId)).toEqual(["fresh-command"]);
    await session.close();
  });

  it("ignores stale notifications from any earlier turn on a reused session", async () => {
    const onAssistantText = vi.fn();
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start" || server.turnId !== "turn-3") return;
        // A notification from turn 1 arrives during turn 3. Tracking only
        // turn 2 as stale lets this old completion settle turn 3 early.
        server.say("Very stale", { turnId: "turn-1" });
        server.endTurn("turn-1");
      },
      onTurn(server) {
        const { turnId } = server;
        if (turnId === "turn-3") setImmediate(() => server.reply("turn-3 done"));
        else server.reply(`${turnId} done`);
      },
    });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await session.runTurn({ prompt: "one" });
    await session.runTurn({ prompt: "two" });
    await expect(session.runTurn({ prompt: "three", onAssistantText })).resolves.toMatchObject({ text: "turn-3 done" });
    expect(onAssistantText.mock.calls).toEqual([["turn-3 done"]]);
    await session.close();
  });
});

describe("a start Codex answers with a turn that has completed", () => {
  /** Answers the start as completed, with `items`, and does `rest` besides. */
  const completing = (rest: (codex: FakeCodex) => void = () => {}, items: unknown[] = []) =>
    fakeCodex({
      onRequest(message, codex) {
        if (message.method !== "turn/start") return false;
        codex.respond(message.id, { turn: { ...turnInfo(codex.turnId), items } });
        rest(codex);
        return true;
      },
    });
  const run = (codex: FakeCodex, options: Partial<RunCodexOptions> = {}) =>
    watch(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn, ...options }));

  it("settles with what Codex said before it, though no end is ever told", async () => {
    fakeClock();
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start") return false;
        server.say("Done");
        server.ackTurn(message.id, server.turnId, "completed");
        return true;
      },
    });
    await expect(playOut(run(codex).promise)).resolves.toMatchObject({ text: "Done", exitCode: 0 });
    expect(codex.methods).not.toContain("turn/interrupt");
  });

  it("waits a moment for events still on their way", async () => {
    fakeClock();
    const onUsage = vi.fn();
    const codex = completing((server) => {
      setTimeout(() => {
        server.say("Late");
        server.event("thread/tokenUsage/updated", {
          tokenUsage: { last: { totalTokens: 60, inputTokens: 50, outputTokens: 10 } },
        });
        server.endTurn();
      }, 200);
    });
    const turn = run(codex, { onUsage });
    await advance(200);
    await expect(turn.promise).resolves.toMatchObject({ text: "Late", usage: { contextTokens: 50 } });
    expect(onUsage).toHaveBeenCalledOnce();
  });

  it("takes the answer the start itself carries", async () => {
    fakeClock();
    const onAssistantText = vi.fn();
    const codex = completing(undefined, [{ type: "agentMessage", id: "m1", text: "Carried" }]);
    await expect(playOut(run(codex, { onAssistantText }).promise)).resolves.toMatchObject({ text: "Carried" });
    expect(onAssistantText.mock.calls).toEqual([["Carried"]]);
  });

  it("keeps the answer the start carries when the end of the turn has none", async () => {
    const onAssistantText = vi.fn();
    const codex = completing((server) => server.endTurn(), [{ type: "agentMessage", id: "m1", text: "Carried" }]);
    await expect(run(codex, { onAssistantText }).promise).resolves.toMatchObject({ text: "Carried" });
    expect(onAssistantText.mock.calls).toEqual([["Carried"]]);
  });

  it("reports what both the start and an event tell of once", async () => {
    const onAssistantText = vi.fn();
    const onToolResult = vi.fn();
    const items = [
      { type: "commandExecution", id: "c1", command: "ls", status: "completed", exitCode: 0 },
      { type: "agentMessage", id: "m1", text: "Carried" },
    ];
    const codex = completing((server) => {
      for (const item of items) server.itemCompleted(item);
      server.endTurn();
    }, items);
    await expect(run(codex, { onAssistantText, onToolResult }).promise).resolves.toMatchObject({ text: "Carried" });
    expect(onAssistantText).toHaveBeenCalledOnce();
    expect(onToolResult).toHaveBeenCalledOnce();
  });

  it("fails when nothing says what came of it, and leaves the session open", async () => {
    fakeClock();
    let turns = 0;
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start" || turns++ > 0) return false;
        server.ackTurn(message.id, server.turnId, "completed");
        return true;
      },
      onTurn: (server) => server.reply("ok"),
    });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(playOut(session.runTurn({ prompt: "one" }))).rejects.toMatchObject({
      name: "CodexTurnError",
      code: "turn_result_missing",
    });
    await expect(session.runTurn({ prompt: "two" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });
});

describe("the items a finished turn lists", () => {
  const ending = (items: unknown[], before: (codex: FakeCodex) => void = () => {}, status?: string) =>
    fakeCodex({
      onTurn(server) {
        before(server);
        server.notify("turn/completed", {
          threadId: server.threadId,
          turn: { ...turnInfo(server.turnId, status), items },
        });
      },
    });
  const first = { type: "agentMessage", id: "m1", text: "Looking" };
  const last = { type: "agentMessage", id: "m2", text: "Found it" };
  const command = { type: "commandExecution", id: "c1", command: "ls", status: "completed", exitCode: 0 };

  it("are reported where no event told of them, the answer included", async () => {
    const told: string[] = [];
    const codex = ending([first, command, last], (server) => {
      server.itemCompleted(first);
      server.itemStarted({ ...command, status: "inProgress" });
    });
    const result = await runCodex({
      prompt: "x",
      cwd: "/tmp",
      spawnFn: codex.spawnFn,
      onAssistantText: (text) => told.push(text),
      onToolUse: ({ callId }) => told.push(`use ${callId}`),
      onToolResult: ({ callId }) => told.push(`result ${callId}`),
    });
    expect(told).toEqual(["Looking", "use c1", "result c1", "Found it"]);
    expect(result.text).toBe("Found it");
  });

  it("leave the answer alone when only an earlier message was missed", async () => {
    const codex = ending([first, last], (server) => server.itemCompleted(last));
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).resolves.toMatchObject({
      text: "Found it",
    });
  });

  describe("when the start, answered as completed, lists some of them too", () => {
    const answerOf = async (listed: unknown[], events: unknown[], ended: unknown[]) => {
      const told: string[] = [];
      const codex = fakeCodex({
        onRequest(message, server) {
          if (message.method !== "turn/start") return false;
          server.respond(message.id, { turn: { ...turnInfo(server.turnId), items: listed } });
          for (const item of events) server.itemCompleted(item as Record<string, unknown>);
          server.notify("turn/completed", {
            threadId: server.threadId,
            turn: { ...turnInfo(server.turnId), items: ended },
          });
          return true;
        },
      });
      const { text } = await runCodex({
        prompt: "x",
        cwd: "/tmp",
        spawnFn: codex.spawnFn,
        onAssistantText: (said) => told.push(said),
      });
      return { text, told: told.sort() };
    };
    const { id: _first, ...bareFirst } = first;
    const { id: _last, ...bareLast } = last;

    it.each([
      ["the end lists both", [first], [last], [first, last]],
      ["the end lists none", [first], [last], []],
      ["only the start lists the answer", [first, last], [first], []],
      ["none of them has an id", [bareFirst], [bareLast], [bareFirst, bareLast]],
    ])("answers with the last message, and tells of each once, when %s", async (_name, listed, events, ended) => {
      await expect(answerOf(listed, events, ended)).resolves.toEqual({
        text: "Found it",
        told: ["Found it", "Looking"],
      });
    });
  });

  it("give the answer by their own order, over the order the events came in", async () => {
    const codex = ending([first, last], (server) => {
      server.itemCompleted(last);
      server.itemCompleted(first);
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).resolves.toMatchObject({
      text: "Found it",
    });
  });

  it("leave the answer to a message that an event told of last, and they don't have", async () => {
    const codex = ending([first], (server) => {
      server.itemCompleted(first);
      server.itemCompleted(last);
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).resolves.toMatchObject({
      text: "Found it",
    });
  });

  describe("without ids", () => {
    const bare = ({ id: _id, ...item }: Record<string, unknown>) => item;
    const reportOf = async (codex: FakeCodex) => {
      const told: string[] = [];
      const calls: unknown[] = [];
      const number = (callId: unknown): number => {
        if (!calls.includes(callId)) calls.push(callId);
        return calls.indexOf(callId) + 1;
      };
      const { text } = await runCodex({
        prompt: "x",
        cwd: "/tmp",
        spawnFn: codex.spawnFn,
        onAssistantText: (said) => told.push(said),
        onToolUse: ({ callId, summary }) => told.push(`use ${summary} (${number(callId)})`),
        onToolResult: ({ callId }) => told.push(`result (${number(callId)})`),
      });
      return { told, text };
    };

    it("give the answer that no event told of, though an earlier message was heard", async () => {
      const codex = ending([first, bare(last)], (server) => server.itemCompleted(first));
      await expect(reportOf(codex)).resolves.toEqual({ told: ["Looking", "Found it"], text: "Found it" });
    });

    it.each([
      ["the events had ids", first, bare(first)],
      ["the events had none", bare(first), bare(first)],
      ["only the events had none", bare(first), first],
    ])("repeat no message when %s", async (_name, told, listed) => {
      const codex = ending([listed, bare(last)], (server) => server.itemCompleted(told));
      await expect(reportOf(codex)).resolves.toEqual({ told: ["Looking", "Found it"], text: "Found it" });
    });

    it("tell a message that was said twice from one that was heard once", async () => {
      const codex = ending([bare(last), bare(first), bare(last)], (server) => {
        server.itemCompleted(bare(last));
        server.itemCompleted(bare(first));
      });
      await expect(reportOf(codex)).resolves.toEqual({ told: ["Found it", "Looking", "Found it"], text: "Found it" });
    });

    it("report a command that only they have", async () => {
      const codex = ending([bare(command), last], (server) => server.itemCompleted(last));
      await expect(reportOf(codex)).resolves.toEqual({
        told: ["Found it", "use ls (1)", "result (1)"],
        text: "Found it",
      });
    });

    it.each([
      ["had an id", command, bare(command)],
      ["had none", bare(command), bare(command)],
      ["had none, and the list does", bare(command), command],
    ])("report each command once when the one heard %s", async (_name, told, listed) => {
      const codex = ending([listed, bare(command)], (server) => server.itemCompleted(told));
      await expect(reportOf(codex)).resolves.toEqual({
        told: ["use ls (1)", "result (1)", "use ls (2)", "result (2)"],
        text: "",
      });
    });

    it("end a command that was only heard to start, and report the other one like it", async () => {
      const codex = ending([bare(command), bare(command)], (server) =>
        server.itemStarted({ ...bare(command), status: "inProgress" }),
      );
      await expect(reportOf(codex)).resolves.toEqual({
        told: ["use ls (1)", "result (1)", "use ls (2)", "result (2)"],
        text: "",
      });
    });

    it.each([
      ["start", { ...command, status: "inProgress" }, bare(command)],
      ["end", { ...bare(command), status: "inProgress" }, command],
    ])("report a command once whose %s alone had an id", async (_name, started, completed) => {
      const codex = ending([command, last], (server) => {
        server.itemStarted(started);
        server.itemCompleted(completed);
      });
      await expect(reportOf(codex)).resolves.toEqual({
        told: ["use ls (1)", "result (1)", "Found it"],
        text: "Found it",
      });
    });

    it("report calls once though the list names their arguments in another order", async () => {
      const search = (args: unknown) => ({
        type: "mcpToolCall",
        server: "docs",
        tool: "search",
        arguments: args,
        status: "completed",
      });
      const codex = ending(
        [search({ page: { size: 5, at: 1 }, query: "a" }), search({ page: { size: 5, at: 1 }, query: "b" })],
        (server) => {
          server.itemCompleted(search({ query: "a", page: { at: 1, size: 5 } }));
          server.itemStarted({ ...search({ query: "b", page: { at: 1, size: 5 } }), status: "inProgress" });
        },
      );
      await expect(reportOf(codex)).resolves.toMatchObject({
        told: ["use undefined (1)", "result (1)", "use undefined (2)", "result (2)"],
      });
    });

    it("report commands alike once, whichever of them have an id where", async () => {
      const codex = ending([bare(command), { ...command, id: "c2" }], (server) => {
        server.itemCompleted(bare(command));
        server.itemCompleted(command);
      });
      await expect(reportOf(codex)).resolves.toEqual({
        told: ["use ls (1)", "result (1)", "use ls (2)", "result (2)"],
        text: "",
      });
    });

    it("end the one of two commands alike that still ran", async () => {
      const contents: unknown[] = [];
      const codex = ending(
        [
          { ...bare(command), aggregatedOutput: "one" },
          { ...bare(command), aggregatedOutput: "two" },
        ],
        (server) => {
          server.itemCompleted(command);
          server.itemStarted({ ...bare(command), status: "inProgress" });
        },
      );
      await runCodex({
        prompt: "x",
        cwd: "/tmp",
        spawnFn: codex.spawnFn,
        onToolResult: ({ content }) => contents.push((content as { aggregatedOutput?: string }).aggregatedOutput),
      });
      expect(contents).toEqual([undefined, "two"]);
    });

    it("report once what a start answered as completed lists, and an event tells of after it", async () => {
      const items = [bare(command), bare(last)];
      const codex = fakeCodex({
        onRequest(message, server) {
          if (message.method !== "turn/start") return false;
          server.respond(message.id, { turn: { ...turnInfo(server.turnId), items } });
          for (const item of items) server.itemCompleted(item);
          server.notify("turn/completed", { threadId: server.threadId, turn: { ...turnInfo(server.turnId), items } });
          return true;
        },
      });
      await expect(reportOf(codex)).resolves.toEqual({
        told: ["use ls (1)", "result (1)", "Found it"],
        text: "Found it",
      });
    });
  });

  it("give no result for a command that was still running", async () => {
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    const codex = ending([{ ...command, status: "inProgress", exitCode: null }], undefined, "failed");
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn, onToolUse, onToolResult }),
    ).rejects.toThrow();
    expect(onToolUse).toHaveBeenCalledOnce();
    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("are left out when they are another turn's", async () => {
    const onAssistantText = vi.fn();
    const codex = fakeCodex({
      onTurn(server) {
        if (server.turnId === "turn-2") {
          server.notify("turn/completed", {
            threadId: server.threadId,
            turn: { ...turnInfo("turn-1"), items: [first] },
          });
        }
        server.say("ok");
        server.endTurn();
      },
    });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await session.runTurn({ prompt: "one" });
    await expect(session.runTurn({ prompt: "two", onAssistantText })).resolves.toMatchObject({ text: "ok" });
    expect(onAssistantText.mock.calls).toEqual([["ok"]]);
    await session.close();
  });
});
