import { describe, expect, it } from "vitest";
import { createClaudeTurnReader } from "../src/claude/messages.js";
import { createClaudeTurnTranslator } from "../src/index.js";

describe("createClaudeTurnTranslator prompt correlation", () => {
  const ours = (text: string) => ({
    type: "result",
    subtype: "success",
    result: text,
    session_id: "s",
    user_message_uuid: "u1",
    user_message_uuids: ["u1"],
  });

  it("ignores an empty result that arrives before any output of the prompt", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.handle({ type: "result", subtype: "success", result: "", session_id: "orphan" });
    expect(t.done).toBe(false);
    t.handle({ type: "assistant", message: { content: [{ type: "text", text: "PONG" }] } });
    t.handle(ours("PONG"));
    expect(t.done).toBe(true);
    expect(t.finish()).toMatchObject({ text: "PONG", isError: false, sessionId: "s" });
  });

  it("ignores a result that names other prompts", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.handle({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["not mine"],
      user_message_uuids: ["u0"],
    });
    expect(t.done).toBe(false);
    t.handle(ours("mine"));
    expect(t.finish()).toMatchObject({ text: "mine", isError: false, errors: [] });
  });

  it("ignores an un-echoed result once the CLI is known to echo prompt uuids", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1", cliEchoesPromptUuid: true });
    t.handle({ type: "assistant", message: { content: [{ type: "text", text: "re: notification" }] } });
    t.handle({ type: "result", subtype: "success", result: "re: notification", session_id: "s" });
    expect(t.done).toBe(false);
    t.handle(ours("mine"));
    expect(t.done).toBe(true);
    expect(t.echoedPromptUuid).toBe(true);
  });

  it("accepts an un-echoed, non-empty result from a CLI that does not echo", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.handle({ type: "result", subtype: "success", result: "done", session_id: "s" });
    expect(t.done).toBe(true);
    expect(t.echoedPromptUuid).toBe(false);
  });

  it("waits past its result for a live background agent and its follow-up", () => {
    const t = createClaudeTurnReader({}, { promptUuid: "u1" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    t.handle({ type: "system", subtype: "task_started", task_id: "bash-1", task_type: "local_bash" });
    t.handle(ours("launched"));
    expect(t.done).toBe(false);
    expect(t.progress).toMatchObject({ resultSeen: true, agents: true, reports: "answered" });

    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-1", patch: { status: "completed" } });
    t.handle({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    expect(t.done).toBe(false);
    expect(t.progress).toMatchObject({ resultSeen: true, agents: false, reports: "owed" });
    expect(t.progress.inputOwed).toBe(false);

    t.handle({ type: "assistant", message: { content: [{ type: "text", text: "the plan" }] } });
    t.handle({ type: "result", subtype: "success", result: "the plan", session_id: "s" });
    expect(t.done).toBe(true);
    expect(t.progress.reports).toBe("answered");
    expect(t.finish()).toMatchObject({ text: "the plan", isError: false });
    // A shell does not hold the turn; the host decides what to do with it.
    expect([...t.liveTaskIds]).toEqual(["bash-1"]);
  });

  it("ignores a follow-up result that names another prompt", () => {
    const t = createClaudeTurnReader({}, { promptUuid: "u1" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    t.handle(ours("launched"));
    t.handle({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    t.handle({ type: "result", subtype: "success", result: "not mine", user_message_uuids: ["u2"] });
    expect(t.done).toBe(false);
    expect(t.progress).toMatchObject({ resultSeen: true, agents: false, reports: "owed" });
    t.handle({ type: "result", subtype: "success", result: "the plan", session_id: "s" });
    expect(t.done).toBe(true);
    expect(t.finish().text).toBe("the plan");
  });

  it.each([
    ["completed", "completed"],
    ["failed", "failed"],
    ["stopped", "interrupted"],
    ["killed", "interrupted"],
  ])("ends an agent's snapshot when only its notification says it %s", (status, shown) => {
    const seen: string[] = [];
    const t = createClaudeTurnTranslator(
      { onBackgroundAgentUpdate: (info) => seen.push(info.status) },
      { promptUuid: "u1" },
    );
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    t.handle(ours("launched"));
    t.handle({ type: "system", subtype: "task_notification", task_id: "agent-1", status });
    expect(seen).toEqual(["running", shown]);
    // The update that follows says nothing new about how it ended.
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-1", patch: { status } });
    expect(seen.at(-1)).toBe(shown);
  });

  it("keeps the last non-empty result text when a follow-up result is empty", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    t.handle(ours("launched"));
    t.handle({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    t.handle({ type: "result", subtype: "success", result: "", session_id: "s" });
    expect(t.done).toBe(true);
    expect(t.finish().text).toBe("launched");
  });

  it("waits for the answer to an agent that settled while the CLI answered another", () => {
    const t = createClaudeTurnReader({}, { promptUuid: "u1" });
    // As the CLI reports it: the task's update, then its notification.
    const settled = (taskId: string, runId: string) => {
      t.handle({ type: "system", subtype: "task_updated", task_id: taskId, patch: { status: "completed" } });
      t.handle({ type: "system", subtype: "task_notification", task_id: taskId, run_id: runId, status: "completed" });
    };
    const answer = (text: string, runId: string) => {
      t.handle({ type: "assistant", message: { content: [{ type: "text", text }] } });
      t.handle({
        type: "result",
        subtype: "success",
        result: text,
        session_id: "s",
        origin: { kind: "task-notification", producer: "session-task", runId },
      });
    };
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-2", task_type: "local_agent" });
    t.handle(ours("launched"));

    settled("agent-1", "run-1");
    // The second lands while the CLI is still answering the first.
    settled("agent-2", "run-2");
    answer("one is in", "run-1");
    expect(t.done).toBe(false);
    expect(t.progress).toMatchObject({ resultSeen: true, agents: false, reports: "owed" });

    answer("both are in", "run-2");
    expect(t.done).toBe(true);
    expect(t.finish().text).toBe("both are in");
  });

  it("still waits when the second agent's notification comes only after the answer to the first", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-2", task_type: "local_agent" });
    t.handle(ours("launched"));
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-1", patch: { status: "completed" } });
    t.handle({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-1",
      run_id: "run-1",
      status: "completed",
    });
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-2", patch: { status: "completed" } });
    t.handle({
      type: "result",
      subtype: "success",
      result: "one",
      session_id: "s",
      origin: { kind: "task-notification", runId: "run-1" },
    });
    expect(t.done).toBe(false);
    t.handle({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-2",
      run_id: "run-2",
      status: "completed",
    });
    t.handle({
      type: "result",
      subtype: "success",
      result: "two",
      session_id: "s",
      origin: { kind: "task-notification", runId: "run-2" },
    });
    expect(t.done).toBe(true);
  });

  it("thinks a notification absorbed only if it landed while the CLI was answering another", () => {
    const t = createClaudeTurnReader({}, { promptUuid: "u1" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-2", task_type: "local_agent" });
    t.handle(ours("launched"));
    // Both ended, neither notified yet: not absorbed, just late.
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-1", patch: { status: "completed" } });
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-2", patch: { status: "completed" } });
    expect(t.progress).toMatchObject({ resultSeen: true, agents: false, reports: "owed" });
    // Notified while the CLI is idle: it opens an answer for it.
    t.handle({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-1",
      run_id: "run-1",
      status: "completed",
    });
    expect(t.progress.reports).toBe("owed");
    t.handle({ type: "system", subtype: "init", session_id: "s" });
    // Notified mid-answer, and the answer names only the first.
    t.handle({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-2",
      run_id: "run-2",
      status: "completed",
    });
    expect(t.progress.reports).toBe("owed");
    t.handle({
      type: "result",
      subtype: "success",
      result: "both",
      session_id: "s",
      origin: { kind: "task-notification", runId: "run-1" },
    });
    expect(t.progress.reports).toBe("perhaps-answered");
  });

  it("needs no follow-up for an agent that settled before the result", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.handle({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    t.handle({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    t.handle(ours("done"));
    expect(t.done).toBe(true);
  });
});

describe("createClaudeTurnTranslator expected user messages", () => {
  const named = (text: string, uuids: string[]) => ({
    type: "result",
    subtype: "success",
    result: text,
    session_id: "s",
    user_message_uuids: uuids,
  });

  it("is done once one result answers the prompt and the steer together", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.expectUserMessage("u2");
    t.handle(named("both", ["u1", "u2"]));
    expect(t.done).toBe(true);
    expect(t.finish().text).toBe("both");
  });

  it("waits for the steer's own result after the prompt's", () => {
    const t = createClaudeTurnReader({}, { promptUuid: "u1" });
    t.expectUserMessage("u2");
    t.handle(named("first", ["u1"]));
    expect(t.done).toBe(false);
    expect(t.progress).toMatchObject({ resultSeen: true, inputOwed: true });
    t.handle(named("second", ["u2"]));
    expect(t.done).toBe(true);
    expect(t.finish().text).toBe("second");
  });

  it("counts a result naming the steer as answering the prompt before it", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.expectUserMessage("u2");
    t.handle({ type: "result", subtype: "success", result: "batched", session_id: "s", user_message_uuid: "u2" });
    expect(t.done).toBe(true);
  });

  it("still ignores a result naming neither the prompt nor a steer", () => {
    const t = createClaudeTurnReader({}, { promptUuid: "u1" });
    t.expectUserMessage("u2");
    t.handle(named("not mine", ["u0"]));
    expect(t.progress.resultSeen).toBe(false);
  });

  it("lets an un-echoed result answer every steer when the CLI does not echo", () => {
    const t = createClaudeTurnTranslator({}, { promptUuid: "u1" });
    t.expectUserMessage("u2");
    t.handle({ type: "assistant", message: { content: [{ type: "text", text: "both" }] } });
    t.handle({ type: "result", subtype: "success", result: "both", session_id: "s" });
    expect(t.done).toBe(true);
  });
});
