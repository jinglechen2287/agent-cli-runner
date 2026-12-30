import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AbortError,
  AgyAuthError,
  AgyTurnError,
  SteerRejectedError,
  TimeoutError,
  type BackgroundAgentInfo,
} from "../src/index.js";
import { writeReport } from "./helpers/agy-brain.js";
import {
  cancels,
  command,
  daemon,
  errorStep,
  expectEnd,
  expectRelease,
  home,
  makeConversationDb,
  launch,
  NOT_FOUND,
  open,
  prompt,
  prompted,
  readFile,
  replyStep,
  schedule,
  steps,
  systemStep,
  toolStep,
  type PromptedAgy,
} from "./helpers/agy-session.js";
import { advance, fakeClock, rest } from "./helpers/clock.js";
import { promptText } from "./helpers/fake-acp.js";
import { answer, fakeAgy, SESSION, type FakeAgy } from "./helpers/fake-agy.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

/** What reading the subagents' files fails with, when it is to. */
const subagentFiles = vi.hoisted((): { failure?: Error } => ({}));
vi.mock("../src/agy/subagents/children.js", async (original) => {
  const children = await original<typeof import("../src/agy/subagents/children.js")>();
  const createAgyChildReader: typeof children.createAgyChildReader = (...args) => {
    const reader = children.createAgyChildReader(...args);
    return {
      ...reader,
      read: (launches) => (subagentFiles.failure ? Promise.reject(subagentFiles.failure) : reader.read(launches)),
    };
  };
  return { ...children, createAgyChildReader };
});
afterEach(() => {
  delete subagentFiles.failure;
});

const HOLD_MS = 1_000;
const GRACE_MS = 200;
const REPLY_QUIET_MS = 30;
const BUILD = command("call_build", "npm run build");

beforeEach(fakeClock);

it.each(["interruptGraceMs", "replyQuietMs", "inactivityTimeoutMs", "commandHoldMs"] as const)(
  "refuses a %s setTimeout cannot hold",
  async (name) => {
    for (const value of [0, -1, Number.NaN, 3_000_000_000]) {
      await expect(open(fakeAgy(), { [name]: value })).rejects.toThrow(name);
    }
  },
);

it("fails the turn and closes the session when a check a timer starts goes wrong", async () => {
  const gone = new Error("the files are gone");
  const { agy, root, session, turn } = await prompted();
  launch(agy, root, "call_sub", "child-1");
  agy.endPrompt();
  await rest();
  subagentFiles.failure = gone;
  const outcome = expect(turn.promise).rejects.toMatchObject({ name: "AgyTurnError", cause: gone });
  await advance(30_000);
  await outcome;
  await rest();
  expect(session.closed).toBe(true);
});

describe("a command that runs on after agy answered", () => {
  it("holds the turn until it is done and agy has replied", async () => {
    const { agy, turn } = await prompted();
    agy.startTool(BUILD);
    agy.endPrompt();
    await advance(600_000);
    expect(turn.settled).toBe(false);
    agy.updateTool(BUILD, "completed", { output: "built", exit_code: 0 });
    agy.say("It built.");
    agy.measure(50);
    await expectEnd({ turn }, REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("It built.");
  });

  it("does not hold the turn when it is a daemon", async () => {
    const { agy, turn } = await prompted();
    agy.startTool(daemon("call_d"));
    agy.say("serving");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("serving");
  });

  it("is waited for no longer than commandHoldMs, and the session carries on", async () => {
    const { agy, session, turn } = await prompted({ commandHoldMs: HOLD_MS });
    agy.startTool(BUILD);
    agy.say("Here is the plan.");
    agy.endPrompt();
    await rest();
    await expectEnd({ turn }, HOLD_MS);
    expect((await turn.promise).text).toBe("Here is the plan.");
    // The command ending later finds no turn open.
    agy.updateTool(BUILD, "completed", { output: "found", exit_code: 0 });
    agy.say("It found nothing.");
    agy.measure(50);
    await rest();
    expect(session.closed).toBe(false);
  });

  it("leaves the reply that follows it time to finish, even past commandHoldMs", async () => {
    const { agy, turn } = await prompted({ commandHoldMs: 120, replyQuietMs: 150 });
    agy.startTool(BUILD);
    agy.endPrompt();
    await advance(80);
    // It ends just before the limit, and agy starts telling what it found.
    agy.updateTool(BUILD, "completed", { output: "ok", exit_code: 0 });
    agy.say("The command finished: ");
    await advance(100);
    agy.say("all 12 tests pass.");
    agy.measure(50);
    await expectEnd({ turn }, 150);
    expect((await turn.promise).text).toBe("The command finished: all 12 tests pass.");
  });

  it("is let go of when its output went quiet without a usage update", async () => {
    const { agy, turn } = await prompted({ commandHoldMs: 50 });
    agy.startTool(BUILD);
    agy.say("Watching.");
    agy.endPrompt();
    await rest();
    // It prints, and then nothing more comes: no usage update closes that reply, which counts as open for two minutes.
    agy.updateTool(BUILD, "in_progress", { output: "compiled" });
    await advance(119_000);
    expect(turn.settled).toBe(false);
    await advance(1_050);
    expect((await turn.promise).text).toBe("Watching.");
  });

  it("does not end the turn at a usage update in the middle of the reply that follows", async () => {
    const { agy, turn } = await prompted({ replyQuietMs: 200 });
    agy.startTool(BUILD);
    agy.endPrompt();
    await rest();
    agy.updateTool(BUILD, "completed", { output: "built", exit_code: 0 });
    agy.think("Let me read the output.");
    agy.measure(40);
    await advance(199);
    agy.startTool(readFile("call_r"));
    agy.updateTool(readFile("call_r"), "completed", { content: "done" });
    agy.say("It printed done.");
    agy.measure(60);
    await expectEnd({ turn }, 200);
    expect((await turn.promise).text).toBe("It printed done.");
  });

  it("ends the turn at the reply that follows though a daemon runs on", async () => {
    const { agy, turn } = await prompted();
    agy.startTool(daemon("call_d"));
    agy.startTool(BUILD);
    agy.endPrompt();
    await rest();
    agy.updateTool(BUILD, "completed", { output: "built", exit_code: 0 });
    agy.say("It built.");
    agy.measure(50);
    await expectEnd({ turn }, REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("It built.");
  });

  it("keeps the turn open past commandHoldMs when the reply that follows runs another", async () => {
    const { agy, turn } = await prompted({ commandHoldMs: 80, replyQuietMs: 15 });
    const next = command("call_next");
    agy.startTool(BUILD);
    agy.say("Started A.");
    agy.endPrompt();
    await advance(25);
    agy.updateTool(BUILD, "completed");
    agy.say("Running B.");
    agy.startTool(next);
    agy.measure(1_200);
    await advance(95);
    expect(turn.settled).toBe(false);
    agy.updateTool(next, "completed");
    agy.say("B passed.");
    agy.measure(1_600);
    await expectEnd({ turn }, 15);
    expect((await turn.promise).text).toBe("B passed.");
  });
});

/** agy 1.5.25 keeps session/prompt open while a command runs in the background. */
describe("a prompt kept open by a command", () => {
  /** agy has started a command, replied, and answers the prompt no more. */
  async function waiting(options: Parameters<typeof prompted>[0] = {}): Promise<PromptedAgy> {
    const started = await prompted({ commandHoldMs: HOLD_MS, interruptGraceMs: GRACE_MS, ...options });
    reply(started.agy);
    await rest();
    return started;
  }
  function reply(agy: FakeAgy, text = "Done.", call = BUILD): void {
    agy.startTool(call);
    agy.say(text);
    agy.measure(1_000);
  }
  /** agy stops its commands and its prompt, as asked. */
  function stop(agy: FakeAgy, ...calls: Array<typeof BUILD>): void {
    for (const call of calls) agy.updateTool(call, "failed");
    agy.endPrompt("cancelled");
  }

  it.each([
    ["with a step log", steps(10, replyStep(12))],
    ["without one", null],
  ])("is let go of after commandHoldMs, %s", async (_name, stepReader) => {
    const texts: string[] = [];
    const started = await waiting({ stepReader, turn: { onAssistantText: (text) => texts.push(text) } });
    const { agy, session, turn } = started;
    await expectRelease(started, HOLD_MS, "commandHoldMs");
    agy.updateTool(BUILD, "failed");
    agy.respond(agy.prompts()[0]!.id, {
      stopReason: "cancelled",
      usage: {
        inputTokens: 100,
        outputTokens: 25,
        cachedReadTokens: 80,
        cachedWriteTokens: 0,
        thoughtTokens: 10,
        totalTokens: 215,
      },
    });
    expect(await turn.promise).toMatchObject({
      text: "Done.",
      exitCode: 0,
      sessionId: SESSION,
      usage: { contextTokens: 1_000, inputTokens: 100, outputTokens: 25, cachedInputTokens: 80 },
    });
    expect(texts).toEqual(["Done."]);
    expect(session.closed).toBe(false);
  });

  describe("once let go of", () => {
    /** A turn let go of, whose command agy reports as stopped only later. */
    async function released() {
      const continued: string[] = [];
      let starts = 0;
      const started = await waiting({
        onContinuation: () => {
          starts += 1;
          return { onAssistantText: (text) => continued.push(text) };
        },
      });
      await advance(HOLD_MS);
      stop(started.agy);
      await started.turn.promise;
      return { ...started, continued, starts: () => starts };
    }

    it("is let go of though its place in agy's step log could not be read, as without a log", async () => {
      // The log has to be there for its index to be asked for.
      const dir = home();
      makeConversationDb(dir);
      const started = await waiting({
        env: { HOME: dir },
        stepReader: { lastIndex: () => undefined, lastStepAfter: () => undefined },
        outcomePollDelaysMs: [],
      });
      await expectRelease(started, HOLD_MS, "commandHoldMs");
    });

    it("leaves the command's late end unheard, and what agy says by itself heard", async () => {
      const { agy, continued, starts } = await released();
      agy.updateTool(BUILD, "failed");
      await rest();
      expect(starts()).toBe(0);
      agy.say("Idle notice.");
      agy.measure(1_100);
      await rest();
      expect(continued).toEqual(["Idle notice."]);
      expect(starts()).toBe(1);
    });

    it("keeps the command's late end out of the next turn, and that turn's hold as it was", async () => {
      const { agy, notes, root, session } = await released();
      const next = command("call_next");
      const uses: Array<string | undefined> = [];
      const results: Array<string | undefined> = [];
      const turn = await prompt(session, {
        onToolUse: (use) => uses.push(use.callId),
        onToolResult: (result) => results.push(result.callId),
      });
      reply(agy, "BETA", next);
      await advance(300);
      agy.updateTool(BUILD, "failed");
      await expectRelease({ agy, notes, root, session, turn }, HOLD_MS - 300, "commandHoldMs");
      stop(agy, next);
      expect((await turn.promise).text).toBe("BETA");
      expect(uses).toEqual(["call_next"]);
      expect(results).toEqual(["call_next"]);
    });

    it("takes no steer", async () => {
      const { session } = await waiting();
      await advance(HOLD_MS);
      await expect(session.steer({ prompt: "too late" })).rejects.toBeInstanceOf(SteerRejectedError);
    });

    it("rejects with AbortError when the turn is aborted before agy answers", async () => {
      const controller = new AbortController();
      const { agy, turn } = await waiting({ turn: { signal: controller.signal } });
      await advance(HOLD_MS);
      controller.abort();
      stop(agy);
      await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
    });

    it("retries a 404, however long past interruptGraceMs the retry takes", async () => {
      const { agy, session, turn } = await waiting({
        stepReader: steps(10, errorStep(12, NOT_FOUND), errorStep(12, NOT_FOUND), replyStep(14)),
      });
      await advance(HOLD_MS);
      stop(agy, BUILD);
      await advance(GRACE_MS * 2);
      expect(agy.prompts().map(promptText)).toEqual(["go", "continue"]);
      agy.say("Recovered.");
      agy.measure(2_000);
      agy.endPrompt();
      expect((await turn.promise).text).toBe("Recovered.");
      expect(session.closed).toBe(false);
    });

    it("does not cancel a 404's retry over a command agy never reported as stopped", async () => {
      const { agy, turn } = await waiting({
        stepReader: steps(10, errorStep(12, NOT_FOUND), errorStep(12, NOT_FOUND), replyStep(14)),
      });
      await advance(HOLD_MS);
      stop(agy);
      await rest();
      agy.say("Retry prose.");
      agy.measure(1_500);
      await advance(HOLD_MS * 2);
      expect(cancels(agy)).toBe(1);
      agy.endPrompt();
      expect((await turn.promise).text).toBe("Retry prose.");
    });

    it("rejects with the quota error its step log shows", async () => {
      const { agy, turn } = await waiting({
        stepReader: steps(
          10,
          errorStep(12, "Error 429, Message: quota hit, Status: RESOURCE_EXHAUSTED reason:QUOTA_EXHAUSTED"),
        ),
      });
      await advance(HOLD_MS);
      stop(agy, BUILD);
      await expect(turn.promise).rejects.toMatchObject({ name: "AgyTurnError", kind: "usage_limit" });
    });

    it.each([
      ["a sign-in error", { code: -32000, message: "Authentication required" }, AgyAuthError],
      ["a cancel that failed", { code: -32603, message: "failed to cancel command" }, AgyTurnError],
    ])("rejects with %s agy answers the cancel with", async (_name, error, type) => {
      const { agy, turn } = await waiting();
      await advance(HOLD_MS);
      agy.fail(agy.prompts()[0]!.id, error);
      const caught = await turn.promise.catch((reason: unknown) => reason);
      expect(caught).toBeInstanceOf(type);
      expect(caught).toMatchObject({ code: error.code, message: expect.stringContaining(error.message) });
    });
  });

  describe("by an agy that ignores the cancel", () => {
    it("ends with the reply after interruptGraceMs, and the session closes", async () => {
      const { session, turn, notes } = await waiting();
      await advance(HOLD_MS);
      await expectEnd({ turn }, GRACE_MS);
      expect(await turn.promise).toMatchObject({ text: "Done.", exitCode: 0 });
      expect(session.closed).toBe(true);
      expect(notes.at(-1)).toContain("closing session");
    });

    it("still ends with an abort while the step log is being read", async () => {
      const controller = new AbortController();
      const { turn } = await waiting({
        // The log shows the reply before the cancel, and a step still under way after it.
        stepReader: steps(10, replyStep(12), toolStep(13)),
        outcomePollDelaysMs: [150, 150],
        turn: { signal: controller.signal },
      });
      await advance(HOLD_MS + GRACE_MS);
      expect(turn.settled).toBe(false);
      controller.abort();
      await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
    });

    it("lets no other session on the conversation start a turn before this one has closed", async () => {
      const env = { HOME: home() };
      const other = await open(fakeAgy({ onPrompt: answer("ok") }), { env, resumeSessionId: SESSION });
      let next: Promise<unknown> | undefined;
      const { turn } = await waiting({
        env,
        onDiagnostic(note) {
          if (!note.includes("closing session")) return;
          next = other.runTurn({ prompt: "too early" });
          next.catch(() => {});
        },
      });
      await advance(HOLD_MS + GRACE_MS);
      await turn.promise;
      await expect(next).rejects.toMatchObject({ code: "session_busy" });
      await other.close();
    });

    it("refuses a turn started as this one ends, before the session has closed", async () => {
      let next: Promise<unknown> | undefined;
      let closedThen: boolean | undefined;
      const { session, turn } = await waiting({
        // The note comes between the turn's end and the close.
        onDiagnostic(note) {
          if (!note.includes("closing session")) return;
          closedThen = session.closed;
          next = session.runTurn({ prompt: "too late" });
          next.catch(() => {});
        },
      });
      await advance(HOLD_MS + GRACE_MS);
      expect((await turn.promise).text).toBe("Done.");
      expect(closedThen).toBe(false);
      await expect(next).rejects.toMatchObject({ name: "SessionStateError", code: "closed" });
      expect(session.closed).toBe(true);
    });
  });

  describe("counts commandHoldMs from agy's reply", () => {
    it("though one of several commands ends meanwhile", async () => {
      const started = await prompted({ commandHoldMs: HOLD_MS });
      const { agy, turn } = started;
      const others = [command("call_2"), command("call_3")];
      for (const call of [BUILD, ...others]) agy.startTool(call);
      agy.say("Committed.");
      agy.measure(1_000);
      await advance(300);
      agy.updateTool(BUILD, "completed", { exit_code: 0 });
      await expectRelease(started, HOLD_MS - 300, "commandHoldMs");
      stop(agy, ...others);
      expect((await turn.promise).text).toBe("Committed.");
    });

    it.each<[string, (agy: FakeAgy) => void]>([
      ["the command keeps printing", (agy) => agy.updateTool(BUILD, "in_progress", { output: "tick" })],
      ["agy repeats its usage", (agy) => agy.measure(1_000)],
    ])("though %s", async (_name, noise) => {
      const started = await waiting();
      for (let count = 0; count < 3; count += 1) {
        await advance(300);
        noise(started.agy);
      }
      await expectRelease(started, HOLD_MS - 900, "commandHoldMs");
      stop(started.agy, BUILD);
      expect((await started.turn.promise).text).toBe("Done.");
    });

    it("though a command of an earlier turn ends meanwhile", async () => {
      const first = await prompted({ commandHoldMs: HOLD_MS });
      const { agy, session } = first;
      reply(agy, "Started 1");
      agy.endPrompt();
      await advance(HOLD_MS);
      expect((await first.turn.promise).text).toBe("Started 1");
      const second = { ...first, turn: await prompt(session) };
      reply(agy, "Started 2", command("call_2"));
      await advance(300);
      agy.updateTool(BUILD, "completed");
      await expectRelease(second, HOLD_MS - 300, "commandHoldMs");
      stop(agy);
      expect((await second.turn.promise).text).toBe("Started 2");
    });

    it("or from the end of the last call that wasn't a command", async () => {
      const started = await prompted({ commandHoldMs: HOLD_MS });
      const { agy, turn } = started;
      agy.startTool(BUILD);
      agy.startTool(readFile("call_read"));
      agy.say("Done.");
      agy.measure(2_000);
      await advance(HOLD_MS * 2);
      expect(cancels(agy)).toBe(0);
      agy.updateTool(readFile("call_read"), "completed", { content: "ok" });
      await expectRelease(started, HOLD_MS, "commandHoldMs");
      stop(agy, BUILD);
      expect((await turn.promise).text).toBe("Done.");
    });

    it("or from when the prompt before a steer answered", async () => {
      const started = await prompted({ commandHoldMs: HOLD_MS });
      const { agy, session, turn } = started;
      agy.startTool(BUILD);
      const steer = session.steer({ prompt: "second" });
      agy.say("Steered reply.");
      agy.measure(2_000);
      await advance(HOLD_MS * 2);
      expect(cancels(agy)).toBe(0);
      agy.respond(agy.prompts()[0]!.id, { stopReason: "end_turn" });
      await steer;
      await expectRelease(started, HOLD_MS, "commandHoldMs");
      stop(agy, BUILD);
      expect((await turn.promise).text).toBe("Steered reply.");
    });
  });

  /** Each event comes 100 ms after the one before, the reply that starts the count included. */
  describe("goes on counting, starts over or stops as agy goes on", () => {
    const EVENT_MS = 100;
    type Event = (agy: FakeAgy) => void;
    const TESTS = command("call_tests");
    const READ = readFile("call_read");
    const says: Event = (agy) => agy.say("More.");
    const thinks: Event = (agy) => agy.think("Hm.");
    const measures: Event = (agy) => agy.measure(1_100);
    const prints: Event = (agy) => agy.updateTool(BUILD, "in_progress", { output: "tick" });
    const starts =
      (call: typeof BUILD): Event =>
      (agy) =>
        agy.startTool(call);
    const ends =
      (call: typeof BUILD): Event =>
      (agy) =>
        agy.updateTool(call, "completed");
    const plans: Event = (agy) =>
      agy.update({ sessionUpdate: "plan", entries: [{ content: "Test", status: "pending" }] });
    const names: Event = (agy) => agy.update({ sessionUpdate: "session_info_update", title: "Build" });
    const compacts: Event = (agy) => agy.update({ sessionUpdate: "compaction_update", status: "completed" });

    it.each<[string, Event[], number | "never"]>([
      ["the command prints", [prints, prints], HOLD_MS - 2 * EVENT_MS],
      ["agy measures the context again", [measures, prints], HOLD_MS - 2 * EVENT_MS],
      ["agy names the session", [names], HOLD_MS - EVENT_MS],
      ["agy compacts", [compacts], HOLD_MS - EVENT_MS],
      ["agy writes on", [says], "never"],
      ["agy writes on while the command prints", [says, prints], "never"],
      ["agy writes on and closes that reply", [says, measures], HOLD_MS],
      ["the command prints after that", [says, measures, prints], HOLD_MS - EVENT_MS],
      ["agy thinks", [thinks], "never"],
      ["agy thinks and says nothing of it", [thinks, measures, prints], "never"],
      ["agy thinks, then replies", [thinks, says, measures], HOLD_MS],
      ["agy plans", [plans], "never"],
      ["agy reads a file", [starts(READ), ends(READ), measures], "never"],
      ["agy reads a file, then replies", [starts(READ), ends(READ), says, measures], HOLD_MS],
      ["agy replies while a file is read", [starts(READ), says, measures], "never"],
      ["that file has been read", [starts(READ), says, measures, ends(READ)], HOLD_MS],
      ["agy starts another command", [starts(TESTS), measures], "never"],
      ["one of two commands ends", [starts(TESTS), says, measures, ends(TESTS)], HOLD_MS - EVENT_MS],
      ["the only command ends", [ends(BUILD), prints], "never"],
    ])("%s", async (_what, events, ms) => {
      const started = await waiting();
      const { agy, turn } = started;
      for (const event of events) {
        await advance(EVENT_MS);
        event(agy);
      }
      await rest();
      if (ms !== "never") {
        await expectRelease(started, ms, "commandHoldMs");
        return;
      }
      await advance(HOLD_MS * 3);
      expect(cancels(agy)).toBe(0);
      expect(turn.settled).toBe(false);
    });
  });

  describe("is not cancelled", () => {
    it.each<[string, (agy: FakeAgy) => void]>([
      [
        "for a command started after agy last spoke",
        (agy) => {
          agy.say("Running build now.");
          agy.measure(1_000);
          agy.startTool(BUILD);
        },
      ],
      [
        "before agy has replied",
        (agy) => {
          agy.startTool(BUILD);
          agy.think("thinking");
          agy.measure(1_000);
        },
      ],
      [
        "while an MCP tool runs too",
        (agy) => {
          agy.startTool({
            toolCallId: "call_mcp",
            name: "mcp_merlo_wait_for_task",
            kind: "other",
            title: "Run mcp_merlo_wait_for_task",
            _meta: { is_mcp_tool_call: true },
          });
          reply(agy);
        },
      ],
      [
        "while a daemon runs too",
        (agy) => {
          agy.startTool(daemon("call_daemon"));
          reply(agy);
        },
      ],
      [
        "while a schedule is open too",
        (agy) => {
          agy.startTool(schedule("call_sched"));
          reply(agy);
        },
      ],
    ])("%s", async (_name, script) => {
      const { agy, turn } = await prompted({ commandHoldMs: HOLD_MS });
      script(agy);
      await advance(HOLD_MS * 3);
      expect(cancels(agy)).toBe(0);
      expect(turn.settled).toBe(false);
    });

    it.each([
      ["no step", undefined],
      ["a tool call", toolStep(11)],
      ["a system step", systemStep(11)],
    ])("until its step log, which shows %s, shows a reply", async (_name, step) => {
      const started = await waiting({ stepReader: steps(10, step, step, replyStep(12)) });
      await advance(HOLD_MS * 2);
      expect(cancels(started.agy)).toBe(0);
      await expectRelease(started, HOLD_MS, "commandHoldMs");
    });

    it("when agy goes on while its step log is being read", async () => {
      let checks = 0;
      const { agy, turn } = await waiting({
        stepReader: steps(10, () => {
          checks += 1;
          agy.think("Wait, more work.");
          return replyStep(12);
        }),
      });
      await advance(HOLD_MS * 3);
      expect(checks).toBe(1);
      expect(cancels(agy)).toBe(0);
      expect(turn.settled).toBe(false);
    });

    it("until a question asked while its step log was being read is answered", async () => {
      let decide: ((choice: string) => void) | undefined;
      const started = await waiting({
        turn: {
          onPermissionRequest: () =>
            new Promise<string>((resolve) => {
              decide = resolve;
            }),
        },
        stepReader: steps(
          10,
          () => {
            agy.ask("perm-1", "session/request_permission", {
              sessionId: SESSION,
              toolCall: { toolCallId: "interaction_1", name: "ask_question" },
              options: [{ optionId: "ok", kind: "allow_once" }],
            });
            return replyStep(12);
          },
          replyStep(12),
        ),
      });
      const { agy, turn } = started;
      await advance(HOLD_MS * 3);
      expect(cancels(agy)).toBe(0);
      decide!("ok");
      await expectRelease(started, HOLD_MS, "commandHoldMs");
      stop(agy, BUILD);
      expect((await turn.promise).text).toBe("Done.");
    });

    it.each([
      ["with", true],
      ["without", false],
    ])("until its subagent has reported, %s onBackgroundAgentUpdate", async (_name, listens) => {
      const updates: BackgroundAgentInfo[] = [];
      const started = await prompted({
        commandHoldMs: HOLD_MS,
        turn: listens ? { onBackgroundAgentUpdate: (info) => updates.push(info) } : {},
      });
      const { agy, root, turn } = started;
      launch(agy, root, "call_sub", "child-1");
      reply(agy, "Launched.");
      await advance(HOLD_MS * 2);
      expect(cancels(agy)).toBe(0);
      writeReport(root, SESSION, "child-1", "m1", "helper finished", "2026-12-06T17:10:00.000Z");
      await expectRelease(started, HOLD_MS, "commandHoldMs");
      stop(agy, BUILD);
      expect((await turn.promise).text).toBe("Launched.");
      if (listens) expect(updates.at(-1)?.status).toBe("completed");
    });

    it("once a steer went out, until agy replies to it", async () => {
      const { agy, session, turn } = await waiting();
      await advance(300);
      const steer = session.steer({ prompt: "keep working" });
      await rest();
      // A usage update, and no word on the steer yet.
      agy.measure(1_100);
      await advance(HOLD_MS * 2);
      expect(cancels(agy)).toBe(0);
      expect(turn.settled).toBe(false);
      agy.updateTool(BUILD, "completed", { exit_code: 0 });
      agy.think("finishing");
      agy.say("Steered done.");
      for (const { id } of agy.prompts()) agy.respond(id, { stopReason: "end_turn" });
      await steer;
      expect((await turn.promise).text).toBe("Steered done.");
    });

    it("when it fails before commandHoldMs, whose error stands", async () => {
      const { agy, turn } = await waiting();
      await advance(300);
      agy.fail(agy.prompts()[0]!.id, { code: -32603, message: "boom" });
      await expect(turn.promise).rejects.toMatchObject({ name: "AgyTurnError", message: "boom" });
      expect(cancels(agy)).toBe(0);
    });

    it("while a daemon of an earlier turn runs, and is once it has ended", async () => {
      const first = await prompted({ commandHoldMs: HOLD_MS });
      const { agy, session } = first;
      reply(agy, "Up.", daemon("call_daemon"));
      agy.endPrompt();
      expect((await first.turn.promise).text).toBe("Up.");

      const second = await prompt(session);
      reply(agy);
      await advance(HOLD_MS * 3);
      expect(cancels(agy)).toBe(0);
      expect(second.settled).toBe(false);
      agy.updateTool(BUILD, "completed");
      agy.endPrompt();
      await second.promise;

      // The daemon ends with no turn open.
      agy.updateTool(daemon("call_daemon"), "completed", { exit_code: 0 });
      await rest();
      const third = { ...first, turn: await prompt(session) };
      reply(agy, "T3.", command("call_3"));
      await expectRelease(third, HOLD_MS, "commandHoldMs");
      stop(agy, command("call_3"));
      expect((await third.turn.promise).text).toBe("T3.");
    });

    it("while a subagent of an earlier turn runs", async () => {
      const { agy, root, session, turn } = await prompted({ commandHoldMs: HOLD_MS, turn: { timeoutMs: 20 } });
      launch(agy, root, "call_sub", "child-1");
      agy.endPrompt();
      await advance(20);
      await expect(turn.promise).rejects.toBeInstanceOf(TimeoutError);
      const next = await prompt(session);
      reply(agy);
      await advance(HOLD_MS * 3);
      expect(cancels(agy)).toBe(0);
      expect(next.settled).toBe(false);
    });
  });
});
