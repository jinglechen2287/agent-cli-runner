import { rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AbortError, type BackgroundAgentInfo } from "../src/index.js";
import {
  writeCancelNotice,
  writeFollowUpMessage,
  writeLaunchMessage,
  writeReport,
  writeSubagent,
} from "./helpers/agy-brain.js";
import { command, launch, methods, prompted, subagent, type PromptedAgy } from "./helpers/agy-session.js";
import { advance, fakeClock, rest } from "./helpers/clock.js";
import { SESSION } from "./helpers/fake-agy.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

/** How often a running prompt reads its subagents' files, and a held turn its own. */
const PROMPT_CHECK_MS = 5_000;
const HOLD_CHECK_MS = 30_000;
const REPLY_QUIET_MS = 30;

const LAUNCHED = "2026-12-22T00:00:57.000Z";
/** The time of day a message of the subagent's or the parent's was sent. */
const at = (time: string) => `2026-12-22T${time}.000Z`;

interface WatchedAgents extends PromptedAgy {
  updates: BackgroundAgentInfo[];
  /** The newest word on the subagent of a call. */
  latest(id: string): BackgroundAgentInfo | undefined;
  /** agy says something by itself, and closes the reply. */
  reply(text: string): void;
}

async function watching({ turn, ...options }: Parameters<typeof prompted>[0] = {}): Promise<WatchedAgents> {
  const updates: BackgroundAgentInfo[] = [];
  const started = await prompted({
    replyQuietMs: REPLY_QUIET_MS,
    ...options,
    turn: { onBackgroundAgentUpdate: (info) => updates.push(info), ...turn },
  });
  return {
    ...started,
    updates,
    latest: (id) => updates.filter((info) => info.id === id).at(-1),
    reply(text) {
      started.agy.say(text);
      started.agy.measure(100);
    },
  };
}

beforeEach(fakeClock);

describe("a turn whose subagents outlive the prompt", () => {
  it("is held until every subagent has reported", async () => {
    const { agy, root, turn, updates, latest, reply } = await watching();
    launch(agy, root, "call_fast", "fast-1", { role: "Fast" });
    launch(agy, root, "call_slow", "slow-1", { role: "Slow" });
    agy.say("STARTED");
    agy.endPrompt();
    await rest();
    expect(updates.map((info) => [info.id, info.status])).toEqual([
      ["call_fast", "running"],
      ["call_slow", "running"],
    ]);

    writeReport(root, SESSION, "fast-1", "m1", "fast-done", at("22:04:22"));
    reply("FAST reported.");
    await advance(REPLY_QUIET_MS);
    expect(latest("call_fast")).toMatchObject({
      status: "completed",
      provider: "agy",
      parentToolCallId: "call_fast",
      description: "Fast",
      agentType: "self",
      summary: "fast-done",
    });
    expect(turn.settled).toBe(false);

    writeReport(root, SESSION, "slow-1", "m2", "slow-done", at("22:04:46"));
    reply("SLOW reported.");
    await advance(REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("SLOW reported.");
  });

  it("ends when agy never says a word about the last report", async () => {
    const { agy, root, turn, latest } = await watching();
    launch(agy, root, "call_1", "child-1");
    agy.say("STARTED");
    agy.endPrompt();
    await rest();
    writeReport(root, SESSION, "child-1", "m1", "done", at("22:04:22"));
    await advance(2 * 60_000);
    expect(turn.settled).toBe(false);
    await advance(2 * HOLD_CHECK_MS);
    expect(latest("call_1")).toMatchObject({ status: "completed", summary: "done" });
    expect((await turn.promise).text).toBe("STARTED");
  });

  it("ends for a report that 256 newer messages had buried before anyone looked", async () => {
    const { agy, root, turn, latest } = await watching();
    launch(agy, root, "call_1", "child-1", { at: "2020-01-01T10:00:00.000Z" });
    writeReport(root, SESSION, "child-1", "m1", "done", "2020-01-01T10:01:00.000Z");
    const later = new Date(Date.now() + 60_000);
    for (let index = 0; index < 256; index += 1) {
      writeReport(root, SESSION, "someone-else", `noise-${index}`, "noise", "2020-01-01T10:02:00.000Z");
      utimesSync(join(root, "brain", SESSION, ".system_generated", "messages", `noise-${index}.json`), later, later);
    }
    agy.say("STARTED");
    agy.endPrompt();
    await advance(2 * 60_000 + 2 * HOLD_CHECK_MS);
    expect(latest("call_1")).toMatchObject({ status: "completed", summary: "done" });
    expect((await turn.promise).text).toBe("STARTED");
  });

  it("keeps two replies apart when the second starts before the first's quiet time is over", async () => {
    const texts: string[] = [];
    const { agy, root, turn, reply } = await watching({ turn: { onAssistantText: (text) => texts.push(text) } });
    launch(agy, root, "call_a", "a-1");
    launch(agy, root, "call_b", "b-1");
    agy.endPrompt();
    await rest();
    writeReport(root, SESSION, "a-1", "m1", "a-done", at("22:04:22"));
    writeReport(root, SESSION, "b-1", "m2", "b-done", at("22:04:23"));
    reply("A reported.");
    await advance(REPLY_QUIET_MS - 1);
    reply("B reported.");
    await advance(REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("B reported.");
    expect(texts).toEqual(["A reported.", "B reported."]);
  });

  it("ends with the prompt when the subagent has reported by then", async () => {
    const { agy, root, turn, latest } = await watching();
    launch(agy, root, "call_1", "child-1");
    writeReport(root, SESSION, "child-1", "m1", "waited-done", at("22:07:00"));
    agy.say("waited-done");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("waited-done");
    expect(latest("call_1")).toMatchObject({ status: "completed", summary: "waited-done" });
  });

  it("ends with the prompt when the subagent has reported since a parent's send_message", async () => {
    const { agy, root, turn, latest } = await watching();
    launch(agy, root, "call_1", "child-1", { at: LAUNCHED });
    writeFollowUpMessage(root, SESSION, "child-1", "call_msg", at("00:03:05"));
    writeReport(root, SESSION, "child-1", "m1", "full review", at("00:08:06"));
    agy.say("All reviews in.");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("All reviews in.");
    expect(latest("call_1")).toMatchObject({ status: "completed", summary: "full review" });
  });

  it("goes on when a send_message wakes a subagent that had reported", async () => {
    const { agy, root, turn, latest, reply } = await watching();
    launch(agy, root, "call_a", "a-1", { at: LAUNCHED });
    launch(agy, root, "call_b", "b-1", { at: LAUNCHED });
    agy.endPrompt();
    await rest();

    // A sends an early blocker, and agy's reply commits A as completed while B still runs.
    writeReport(root, SESSION, "a-1", "m1", "need file list", at("00:01:18"));
    reply("Waiting on B.");
    await advance(REPLY_QUIET_MS);
    expect(latest("call_a")?.status).toBe("completed");

    // B finishes, and agy sends A a follow-up instead of ending the turn.
    writeReport(root, SESSION, "b-1", "m2", "b-done", at("00:02:00"));
    writeFollowUpMessage(root, SESSION, "a-1", "call_msg", at("00:03:05"));
    reply("Sent file list to A.");
    await advance(REPLY_QUIET_MS);
    expect(latest("call_a")?.status).toBe("running");
    expect(latest("call_a")?.summary).toBeUndefined();
    expect(latest("call_a")?.endedAt).toBeUndefined();
    await advance(REPLY_QUIET_MS * 2);
    expect(turn.settled).toBe(false);

    writeReport(root, SESSION, "a-1", "m3", "a-final", at("00:04:00"));
    reply("Both done.");
    await advance(REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("Both done.");
    expect(latest("call_a")).toMatchObject({ status: "completed", summary: "a-final" });
  });

  it("says nothing new of a killed subagent, nor of a completed one whose report is gone", async () => {
    const { agy, root, turn, updates, latest, reply } = await watching();
    launch(agy, root, "call_a", "a-1", { at: LAUNCHED });
    launch(agy, root, "call_b", "b-1", { at: LAUNCHED });
    launch(agy, root, "call_k", "k-1", { at: LAUNCHED, state: "SUBAGENT_STATE_KILLED" });
    writeReport(root, SESSION, "a-1", "m1", "a-done", at("00:01:00"));
    agy.endPrompt();
    await rest();
    expect(latest("call_k")?.status).toBe("interrupted");
    expect(latest("call_a")?.status).toBe("completed");
    const told = updates.length;

    // agy keeps only so many messages: A's report goes, with no send_message to wake A.
    rmSync(join(root, "brain", SESSION, ".system_generated", "messages", "m1.json"));
    reply("Still waiting on B.");
    await advance(REPLY_QUIET_MS);
    expect(updates).toHaveLength(told);

    writeReport(root, SESSION, "b-1", "m2", "b-done", at("00:02:00"));
    reply("Done.");
    await advance(REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("Done.");
  });

  it("ends at the next check of a subagent the user cancelled, which agy says nothing about", async () => {
    const { agy, root, turn, latest } = await watching();
    launch(agy, root, "call_1", "child-1", { at: LAUNCHED });
    agy.say("Started worker.");
    agy.endPrompt();
    await rest();
    writeCancelNotice(root, SESSION, "child-1", "cancel-1", at("00:01:10"));
    await advance(HOLD_CHECK_MS - 1);
    expect(latest("call_1")?.status).toBe("running");
    expect(turn.settled).toBe(false);
    await advance(1);
    expect((await turn.promise).text).toBe("Started worker.");
    expect(latest("call_1")?.status).toBe("interrupted");
  });

  it("waits for a question's answer though its subagent was cancelled meanwhile", async () => {
    let decide: ((choice: string) => void) | undefined;
    const { agy, root, turn, latest } = await watching({
      turn: {
        onPermissionRequest: () =>
          new Promise<string>((resolve) => {
            decide = resolve;
          }),
      },
    });
    launch(agy, root, "call_1", "child-1", { at: LAUNCHED });
    agy.say("Started worker.");
    agy.endPrompt();
    await rest();
    agy.ask("q1", "session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "interaction_1", name: "ask_user", kind: "other", title: "Proceed?" },
      options: [{ optionId: "yes", kind: "allow_once" }],
    });
    writeCancelNotice(root, SESSION, "child-1", "cancel-1", at("00:01:10"));
    await advance(HOLD_CHECK_MS);
    expect(latest("call_1")?.status).toBe("interrupted");
    expect(turn.settled).toBe(false);

    decide!("yes");
    await advance(REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("Started worker.");
  });

  it("gives up on a subagent agy left no record of", async () => {
    const { agy, turn, latest } = await watching();
    agy.startTool(subagent("call_1"));
    agy.updateTool(subagent("call_1"), "completed");
    agy.say("STARTED");
    agy.endPrompt();
    await advance(60_000);
    expect(turn.settled).toBe(false);
    await advance(60_000);
    expect((await turn.promise).text).toBe("STARTED");
    expect(latest("call_1")?.status).toBe("failed");
  });

  it("is not held for a launch that failed", async () => {
    const { agy, turn, updates } = await watching();
    agy.startTool(subagent("call_1"));
    agy.updateTool(subagent("call_1"), "failed", { error: "launch refused" });
    agy.update({ sessionUpdate: "tool_call", ...subagent("call_2"), status: "failed" });
    agy.say("could not start");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("could not start");
    expect(updates.map((info) => [info.id, info.status])).toEqual([
      ["call_1", "running"],
      ["call_1", "failed"],
    ]);
    expect(updates.at(-1)?.endedAt).toBeDefined();
  });

  it.each([
    ["while it runs", ["in_progress", "completed"]],
    ["as it completes", ["completed"]],
  ])("is held for a launch whose title comes %s", async (_when, statuses) => {
    const uses: Array<string | undefined> = [];
    const { agy, root, turn, updates, latest, reply } = await watching({
      turn: { onToolUse: (use) => uses.push(use.callId) },
    });
    const { title: _title, ...untitled } = subagent("call_1", "Late");
    agy.startTool(untitled);
    for (const status of statuses) agy.updateTool(subagent("call_1", "Late"), status);
    writeSubagent(root, SESSION, "child-1");
    writeLaunchMessage(root, SESSION, "child-1", "call_1");
    agy.say("STARTED");
    agy.endPrompt();
    await advance(REPLY_QUIET_MS);
    expect(turn.settled).toBe(false);
    expect(updates).toMatchObject([{ id: "call_1", status: "running", description: "Late" }]);
    expect(uses).toEqual(["call_1"]);

    writeReport(root, SESSION, "child-1", "m1", "done", at("22:04:22"));
    reply("It is done.");
    await advance(REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("It is done.");
    expect(latest("call_1")).toMatchObject({ status: "completed", summary: "done" });
  });

  it("is not held for a launch that failed, whose title came late", async () => {
    const { agy, turn, updates } = await watching();
    for (const id of ["call_1", "call_2"]) {
      const { title: _title, ...untitled } = subagent(id);
      agy.startTool(untitled);
    }
    agy.updateTool(subagent("call_1"), "in_progress");
    agy.updateTool(subagent("call_1"), "failed");
    // Known for a launch only as it fails, so nothing was ever started.
    agy.updateTool(subagent("call_2"), "failed");
    agy.say("could not start");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("could not start");
    expect(updates.map((info) => [info.id, info.status])).toEqual([
      ["call_1", "running"],
      ["call_1", "failed"],
    ]);
  });

  it("aborts without cancelling agy, whose subagent runs on", async () => {
    const controller = new AbortController();
    const { agy, turn, latest } = await watching({ turn: { signal: controller.signal } });
    agy.startTool(subagent("call_1"));
    agy.updateTool(subagent("call_1"), "completed");
    agy.endPrompt();
    await rest();
    controller.abort();
    await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
    expect(methods(agy)).not.toContain("session/cancel");
    expect(latest("call_1")?.status).toBe("running");
  });

  it("tells a turn that is over nothing more of its subagents, not even as the session closes", async () => {
    const controller = new AbortController();
    const { agy, session, turn, updates } = await watching({ turn: { signal: controller.signal } });
    agy.startTool(subagent("call_1"));
    agy.updateTool(subagent("call_1"), "completed");
    agy.endPrompt();
    await rest();
    controller.abort();
    await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
    const heard = updates.length;
    await session.close();
    expect(updates).toHaveLength(heard);
  });

  it("tells the turn running then how a subagent of an earlier turn ended", async () => {
    const controller = new AbortController();
    const { agy, session, turn } = await watching({ turn: { signal: controller.signal } });
    agy.startTool(subagent("call_1"));
    agy.updateTool(subagent("call_1"), "completed");
    agy.endPrompt();
    await rest();
    controller.abort();
    await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
    const heard: string[] = [];
    const next = session.runTurn({
      prompt: "next",
      onBackgroundAgentUpdate: ({ id, status }) => heard.push(`${id} ${status}`),
    });
    next.catch(() => {});
    await rest();
    await session.close();
    expect(heard).toEqual(["call_1 interrupted"]);
  });

  it("is held past commandHoldMs, which is for commands alone", async () => {
    const { agy, root, turn } = await watching({ commandHoldMs: 50 });
    launch(agy, root, "call_1", "child-1");
    agy.endPrompt();
    await advance(500);
    expect(turn.settled).toBe(false);
  });

  it("stops waiting for a command left running by the reply to a subagent's report", async () => {
    const { agy, root, turn } = await watching({ commandHoldMs: 50 });
    launch(agy, root, "call_1", "child-1");
    agy.endPrompt();
    await advance(500);
    writeReport(root, SESSION, "child-1", "m1", "slow-done", at("22:04:46"));
    agy.say("Slow is done; running the tests.");
    agy.startTool(command("call_c"));
    agy.measure(100);
    // A reply that leaves a command running counts as open for two minutes; past that, only the command holds the turn.
    await advance(119_000);
    expect(turn.settled).toBe(false);
    await advance(1_050);
    expect((await turn.promise).text).toBe("Slow is done; running the tests.");
  });
});

describe("a subagent that reports while the prompt runs", () => {
  /** A subagent whose first report is shown while the prompt that launched it still runs. */
  async function reportedEarly(report: string, options: Parameters<typeof watching>[0] = {}) {
    const started = await watching(options);
    launch(started.agy, started.root, "call_1", "child-1", { at: LAUNCHED });
    await rest();
    expect(started.latest("call_1")?.status).toBe("running");
    writeReport(started.root, SESSION, "child-1", "m1", report, at("00:01:18"));
    await advance(PROMPT_CHECK_MS);
    expect(started.latest("call_1")).toMatchObject({ status: "completed", summary: report });
    return started;
  }

  it("is shown done, and the turn goes on to its own end", async () => {
    const { agy, turn } = await reportedEarly("audit-done");
    agy.say("All audits are in.");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("All audits are in.");
  });

  it("does not leave the turn to inactivityTimeoutMs", async () => {
    const { agy, session, turn } = await reportedEarly("done", { inactivityTimeoutMs: 1_270 });
    await advance(1_500);
    agy.say("Follow-up after the report.");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("Follow-up after the report.");
    expect(session.closed).toBe(false);
  });

  it("is told of again with its latest report as the turn ends", async () => {
    const { agy, root, turn, latest } = await reportedEarly("first results");
    writeReport(root, SESSION, "child-1", "m2", "final results", at("00:05:22"));
    agy.endPrompt();
    await turn.promise;
    expect(latest("call_1")).toMatchObject({ status: "completed", summary: "final results" });
  });

  it("is told of again when it is killed after its report", async () => {
    const { agy, root, turn, latest } = await reportedEarly("partial");
    writeSubagent(root, SESSION, "child-1", { state: "SUBAGENT_STATE_KILLED" });
    agy.say("Stopped it.");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("Stopped it.");
    expect(latest("call_1")?.status).toBe("interrupted");
  });

  it("stays done when the session closes before agy answers", async () => {
    const { session, latest } = await reportedEarly("all done");
    await session.close();
    expect(latest("call_1")).toMatchObject({ status: "completed", summary: "all done" });
  });

  it("is shown running again once a send_message wakes it", async () => {
    const { agy, root, turn, latest } = await reportedEarly("need file list");
    const shown = latest("call_1")!;
    writeFollowUpMessage(root, SESSION, "child-1", "call_msg", at("00:03:05"));
    await advance(PROMPT_CHECK_MS);
    const woken = latest("call_1")!;
    expect(woken.status).toBe("running");
    expect(woken.updatedAt).toBeGreaterThanOrEqual(shown.updatedAt);
    expect(woken.summary).toBeUndefined();
    expect(woken.endedAt).toBeUndefined();

    writeReport(root, SESSION, "child-1", "m2", "final review", at("00:07:23"));
    agy.say("Done.");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("Done.");
    expect(latest("call_1")).toMatchObject({ status: "completed", summary: "final review" });
  });

  it("holds the turn when a send_message wakes it right before the prompt ends, and is cut short by a close", async () => {
    const { agy, root, session, turn, latest } = await reportedEarly("need file list");
    const shown = latest("call_1")!;
    writeFollowUpMessage(root, SESSION, "child-1", "call_msg", at("00:03:05"));
    agy.say("Sent file list.");
    agy.endPrompt();
    await rest();
    expect(latest("call_1")?.status).toBe("running");
    expect(latest("call_1")!.updatedAt).toBeGreaterThanOrEqual(shown.updatedAt);
    expect(turn.settled).toBe(false);

    await session.close();
    expect(latest("call_1")?.status).toBe("interrupted");
    expect(latest("call_1")?.summary).toBeUndefined();
  });

  it("does not end a turn held for a command too: agy's own reply does", async () => {
    const { agy, root, turn, latest } = await watching({ commandHoldMs: 100 });
    launch(agy, root, "call_1", "child-1");
    agy.startTool(command("call_2"));
    agy.say("Starting work.");
    agy.endPrompt();
    await rest();
    writeReport(root, SESSION, "child-1", "m1", "done", at("22:04:22"));
    await advance(PROMPT_CHECK_MS + 120);
    expect(turn.settled).toBe(false);
    agy.updateTool(command("call_2"), "completed", { output: "slept", exit_code: 0 });
    agy.say("Follow-up after the report.");
    agy.measure(50);
    await advance(REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("Follow-up after the report.");
    expect(latest("call_1")?.status).toBe("completed");
  });

  it("is not given up on for a launch that waited long for approval", async () => {
    let approve: ((choice: string) => void) | undefined;
    const { agy, root, turn, latest, updates } = await watching({
      turn: {
        onPermissionRequest: () =>
          new Promise<string>((resolve) => {
            approve = resolve;
          }),
      },
    });
    agy.startTool(subagent("call_1"));
    agy.ask("approve", "session/request_permission", {
      sessionId: SESSION,
      toolCall: subagent("call_1"),
      options: [{ optionId: "allow", kind: "allow_once" }],
    });
    // Past the time a subagent agy has no record of is given up on.
    await advance(125_000);
    expect(updates.map((info) => info.status)).toEqual(["running"]);
    approve!("allow");
    writeSubagent(root, SESSION, "child-1");
    writeLaunchMessage(root, SESSION, "child-1", "call_1");
    agy.updateTool(subagent("call_1"), "completed");
    agy.endPrompt();
    await rest();
    expect(turn.settled).toBe(false);
    writeReport(root, SESSION, "child-1", "m1", "done", at("22:04:22"));
    agy.say("Follow-up after the report.");
    agy.measure(50);
    await advance(REPLY_QUIET_MS);
    expect((await turn.promise).text).toBe("Follow-up after the report.");
    expect(latest("call_1")?.status).toBe("completed");
  });
});
