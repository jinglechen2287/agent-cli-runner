import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpencodeTurnOptions } from "../src/opencode/session.js";
import { advance, fakeClock, rest, watch } from "./helpers/clock.js";
import { CHILD, fakeOpencode, SESSION, type FakeOpencode } from "./helpers/fake-opencode.js";
import { open, subagentCall } from "./helpers/opencode-session.js";

const HOLD_MS = 1_000;
const QUIET_MS = 100;
/** How long the parent may take to begin its reply to a subagent that ended. */
const FIRST_REPLY_MS = 60_000;
const SECOND = "ses_dc2268622ffeSecondChild001";

beforeEach(fakeClock);
afterEach(() => {
  vi.useRealTimers();
});

/** A turn whose prompt has just answered, with a subagent at work. */
async function held(turnOptions: Partial<OpencodeTurnOptions> = {}) {
  const opencode = fakeOpencode({
    onPrompt(message, fake) {
      subagentCall(fake);
      fake.respond(message.id, { stopReason: "end_turn" });
    },
  });
  const session = await open(opencode, { subagentHoldMs: HOLD_MS, replyQuietMs: QUIET_MS });
  const turn = watch(session.runTurn({ prompt: "delegate", ...turnOptions }));
  await rest();
  /** The turn ends `ms` from now, no earlier. */
  const expectEnd = async (end: "answers" | "times out", ms: number): Promise<void> => {
    await advance(ms - 1);
    expect(turn.settled).toBe(false);
    await advance(1);
    expect(turn.settled).toBe(true);
    const outcome = await turn.promise.then(
      () => "answers",
      (error: { code?: string }) => (error.code === "subagent_timeout" ? "times out" : error),
    );
    expect(outcome).toBe(end);
  };
  return { opencode, turn, expectEnd };
}

type Event = (fake: FakeOpencode) => void;
const childStatus =
  (status: string, childSessionId = CHILD): Event =>
  (fake) =>
    fake.childUpdate({ childSessionId, type: "status", status });
const childSays =
  (update: Record<string, unknown>): Event =>
  (fake) =>
    fake.childUpdate({ type: "update", update });
const ended = childStatus("completed");
const says: Event = (fake) => fake.say("The subagent is done.");
const measures: Event = (fake) => fake.measure(1_000);
const compacts =
  (status: string): Event =>
  (fake) =>
    fake.update({ sessionUpdate: "compaction_update", compactionId: "c1", status });
const lists: Event = (fake) => fake.update({ sessionUpdate: "available_commands_update", availableCommands: [] });
const shell =
  (status: string): Event =>
  (fake) =>
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_1",
      name: "shell",
      status,
      rawInput: { command: "npm test" },
    });

describe("a turn held for its subagents", () => {
  /** What happens, `STEP_MS` apart, and when the turn ends after the last of it. */
  const STEP_MS = 10;
  it.each<[string, Event[], "answers" | "times out", number]>([
    ["nothing more happens", [], "times out", HOLD_MS],
    [
      "the subagent writes",
      [childSays({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading." } })],
      "times out",
      HOLD_MS,
    ],
    [
      "the subagent's context is measured",
      [childSays({ sessionUpdate: "usage_update", used: 10, size: 100 })],
      "times out",
      HOLD_MS,
    ],
    [
      "the subagent only gets a title",
      [childSays({ sessionUpdate: "session_info_update", title: "Reader" })],
      "times out",
      HOLD_MS - STEP_MS,
    ],
    ["the subagent is said to run again", [childStatus("running")], "times out", HOLD_MS - STEP_MS],
    ["another subagent shows up", [childStatus("created", SECOND)], "times out", HOLD_MS],
    ["the parent writes", [says], "times out", HOLD_MS],
    ["the parent's context is measured", [measures], "times out", HOLD_MS],
    ["the parent compacts", [compacts("in_progress")], "times out", HOLD_MS],
    [
      "the parent's compaction is said to be over twice",
      [compacts("completed"), compacts("completed")],
      "times out",
      HOLD_MS - STEP_MS,
    ],
    ["the session's commands are listed", [lists], "times out", HOLD_MS - STEP_MS],
    ["the subagent ends", [ended], "answers", FIRST_REPLY_MS],
    ["the subagent ends after the parent wrote", [says, ended], "answers", FIRST_REPLY_MS],
    ["the subagent ends and the parent replies", [ended, says], "answers", QUIET_MS],
    ["the parent's context is measured before it replies", [ended, measures], "answers", FIRST_REPLY_MS],
    ["the parent's context is measured after it replied", [ended, says, measures], "answers", QUIET_MS],
    ["the parent runs a command in its reply", [ended, says, shell("in_progress")], "times out", HOLD_MS],
    ["that command ends", [ended, says, shell("in_progress"), shell("completed")], "answers", QUIET_MS],
    ["one of two subagents ends", [childStatus("running", SECOND), ended, says], "times out", HOLD_MS],
    [
      "the second of two ends",
      [childStatus("running", SECOND), ended, says, childStatus("failed", SECOND)],
      "answers",
      FIRST_REPLY_MS,
    ],
  ])("%s", async (_what, events, end, ms) => {
    const { opencode, expectEnd } = await held();
    for (const event of events) {
      await advance(STEP_MS);
      event(opencode);
    }
    await rest();
    await expectEnd(end, ms);
  });

  const ask: Event = (fake) =>
    fake.ask(11, "session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "call_w", title: "x.txt", kind: "edit" },
      options: [{ optionId: "once", kind: "allow_once" }],
    });

  it("stands still while a question is with the host", async () => {
    let decide: ((choice: string) => void) | undefined;
    const { opencode, turn, expectEnd } = await held({
      onPermissionRequest: () =>
        new Promise((resolve) => {
          decide = resolve;
        }),
    });
    ask(opencode);
    await advance(HOLD_MS * 600);
    expect(turn.settled).toBe(false);
    decide!("once");
    await rest();
    await expectEnd("times out", HOLD_MS);
  });

  it("leaves no wait running once the host has stopped it, whatever was still asked", async () => {
    const controller = new AbortController();
    const { opencode, turn } = await held({
      signal: controller.signal,
      onPermissionRequest: () => new Promise(() => {}),
    });
    ask(opencode);
    await rest();
    controller.abort();
    await expect(turn.promise).rejects.toMatchObject({ name: "AbortError" });
    await rest();
    expect(vi.getTimerCount()).toBe(0);
  });
});
