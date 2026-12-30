import { afterEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_STEER_GRACE_MS } from "../src/claude/options.js";
import { AbortError, SteerRejectedError } from "../src/index.js";
import { advance, fakeClock, rest, watch } from "./helpers/clock.js";
import { assistant, init, makeFakeQuery, result, startSession } from "./helpers/fake-claude.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("ClaudeSession background tasks", () => {
  it("closes the session when a background task outlives its turn", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const reasons: string[] = [];
    session.onClose((error) => reasons.push(error.message));
    const turn = session.runTurn({ prompt: "one" });
    fake.emit({ type: "system", subtype: "task_started", task_id: "bash-1", task_type: "local_bash" });
    fake.emit(result("started a server"));
    await expect(turn).resolves.toMatchObject({ text: "started a server", exitCode: 0 });
    expect(session.closed).toBe(true);
    expect(reasons).toEqual(["Claude left background tasks running at the end of a turn"]);
  });

  it("keeps the session when every task settled within the turn", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "one" });
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    fake.emit(result("done"));
    await turn;
    expect(session.closed).toBe(false);
  });

  it("holds the turn open until a background agent reports back", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    let settled = false;
    const turn = session.runTurn({ prompt: "research, then plan" });
    void turn.then(() => {
      settled = true;
    });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit(assistant("launched"));
    fake.emit(result("launched", { user_message_uuid: uuid, user_message_uuids: [uuid] }));
    await rest();
    expect(settled).toBe(false);
    expect(session.closed).toBe(false);

    // The CLI wakes itself for the agent's notification and answers it.
    fake.emit({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    fake.emit(init());
    fake.emit(assistant("plan: do the thing"));
    fake.emit(result("plan: do the thing"));
    await expect(turn).resolves.toMatchObject({ text: "plan: do the thing", exitCode: 0 });
    expect(session.closed).toBe(false);
  });

  it("waits for nothing more once a callback has closed the session", async () => {
    fakeClock();
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "go", onUsage: () => void session.close() });
    const outcome = expect(turn).rejects.toMatchObject({ code: "session_closed" });
    await session.steer({ prompt: "and that" });
    await fake.waitForPrompt(2);
    // Answers the prompt alone, so the turn would wait for the steer's answer.
    fake.emit(result("done", { user_message_uuid: fake.uuids[0], usage: { input_tokens: 5, output_tokens: 5 } }));
    await outcome;
    await rest();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles a held turn when no follow-up arrives within the grace period", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake, { followUpGraceMs: 20 });
    const turn = session.runTurn({ prompt: "research" });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit(result("launched", { user_message_uuid: uuid }));
    fake.emit({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    await expect(turn).resolves.toMatchObject({ text: "launched", exitCode: 0 });
    expect(session.closed).toBe(false);
  });

  it("ends a held turn soon when the answer to one subagent took in another's notification too", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake, { followUpGraceMs: 10_000, absorbedFollowUpGraceMs: 20 });
    const turn = session.runTurn({ prompt: "research" });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-2", task_type: "local_agent" });
    fake.emit(result("launched", { user_message_uuid: uuid }));
    fake.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-1",
      run_id: "run-1",
      status: "completed",
    });
    fake.emit(init());
    // The second lands mid-answer and is taken in between tool rounds: the
    // answer names only the first, and no further answer comes.
    fake.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-2",
      run_id: "run-2",
      status: "completed",
    });
    fake.emit(assistant("both are in"));
    fake.emit(result("both are in", { origin: { kind: "task-notification", runId: "run-1" } }));
    await expect(turn).resolves.toMatchObject({ text: "both are in", exitCode: 0 });
  });

  it("waits the whole time for the answer to a report that came before the CLI answered any", async () => {
    fakeClock();
    const fake = makeFakeQuery();
    const session = await startSession(fake, { followUpGraceMs: 10_000, absorbedFollowUpGraceMs: 20 });
    const turn = session.runTurn({ prompt: "research" });
    const watched = watch(turn);
    await fake.waitForPrompt(1);
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-2", task_type: "local_agent" });
    fake.emit(result("launched", { user_message_uuid: fake.uuids[0] }));
    // Both are queued by the time the CLI opens its answer to the first, which
    // so has nothing of the second in it.
    fake.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-1",
      run_id: "run-1",
      status: "completed",
    });
    fake.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-2",
      run_id: "run-2",
      status: "completed",
    });
    fake.emit(init());
    fake.emit(result("one", { origin: { kind: "task-notification", runId: "run-1" } }));
    await advance(9_999);
    expect(watched.settled).toBe(false);
    fake.emit(result("two", { origin: { kind: "task-notification", runId: "run-2" } }));
    await expect(turn).resolves.toMatchObject({ text: "two", exitCode: 0 });
  });

  it("keeps waiting, past the short wait, once the CLI starts answering a queued notification", async () => {
    fakeClock();
    const fake = makeFakeQuery();
    const session = await startSession(fake, { followUpGraceMs: 10_000, absorbedFollowUpGraceMs: 20 });
    const turn = session.runTurn({ prompt: "research" });
    let settled = false;
    void turn.then(() => {
      settled = true;
    });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-2", task_type: "local_agent" });
    fake.emit(result("launched", { user_message_uuid: uuid }));
    fake.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-1",
      run_id: "run-1",
      status: "completed",
    });
    fake.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-2",
      run_id: "run-2",
      status: "completed",
    });
    fake.emit(init());
    fake.emit(result("one", { origin: { kind: "task-notification", runId: "run-1" } }));
    fake.emit(init());
    await advance(60);
    expect(settled).toBe(false);
    fake.emit(result("two", { origin: { kind: "task-notification", runId: "run-2" } }));
    await expect(turn).resolves.toMatchObject({ text: "two", exitCode: 0 });
  });

  it("keeps a follow-up that works in silence for longer than the wait, and tells the next turn nothing of it", async () => {
    fakeClock();
    const fake = makeFakeQuery();
    const session = await startSession(fake, { followUpGraceMs: 30 });
    const turn = session.runTurn({ prompt: "research" });
    const watched = watch(turn);
    await fake.waitForPrompt(1);
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit(result("launched", { user_message_uuid: fake.uuids[0] }));
    fake.emit({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-1",
      run_id: "run-1",
      status: "completed",
    });
    fake.emit(init());
    await advance(1_000);
    expect(watched.settled).toBe(false);
    fake.emit(assistant("late answer from one"));
    fake.emit(result("late answer from one", { origin: { kind: "task-notification", runId: "run-1" } }));
    await expect(turn).resolves.toMatchObject({ text: "late answer from one" });
    const heard: string[] = [];
    const next = session.runTurn({ prompt: "two", onAssistantText: (text) => heard.push(text) });
    await fake.waitForPrompt(2);
    fake.emit(assistant("two's own"));
    fake.emit(result("two's own", { user_message_uuid: fake.uuids[1] }));
    await next;
    expect(heard).toEqual(["two's own"]);
    await session.close();
  });

  it("keeps waiting on a follow-up that is still producing output", async () => {
    fakeClock();
    const fake = makeFakeQuery();
    const session = await startSession(fake, { followUpGraceMs: 30 });
    const turn = session.runTurn({ prompt: "research" });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit(result("launched", { user_message_uuid: uuid }));
    fake.emit({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    // A long follow-up: output keeps arriving for well past the grace period.
    for (let i = 0; i < 6; i += 1) {
      await advance(15);
      fake.emit(assistant(`step ${i}`));
    }
    fake.emit(result("the plan"));
    await expect(turn).resolves.toMatchObject({ text: "the plan", exitCode: 0 });
    expect(session.closed).toBe(false);
  });
});

describe("ClaudeSession.steer", () => {
  it("sends the steer into the running turn, to be read at the next tool round", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "do the thing" });
    await fake.waitForPrompt(1);
    await session.steer({ prompt: "also do this" });
    await fake.waitForPrompt(2);
    expect(fake.prompts).toEqual(["do the thing", "also do this"]);
    expect(fake.priorities).toEqual([undefined, "next"]);
    expect(fake.uuids[1]).toEqual(expect.any(String));
    expect(fake.uuids[1]).not.toBe(fake.uuids[0]);
    fake.emit(result("done", { user_message_uuids: [fake.uuids[0], fake.uuids[1]] }));
    await expect(turn).resolves.toMatchObject({ text: "done", exitCode: 0 });
  });

  it("holds the turn for a steer the CLI runs as its own turn", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    let settled = false;
    const turn = session.runTurn({ prompt: "do the thing" });
    void turn.then(() => {
      settled = true;
    });
    await fake.waitForPrompt(1);
    await session.steer({ prompt: "also do this" });
    await fake.waitForPrompt(2);
    const [promptUuid, steerUuid] = fake.uuids;
    fake.emit(assistant("first answer"));
    fake.emit(result("first answer", { user_message_uuids: [promptUuid] }));
    await rest();
    expect(settled).toBe(false);
    // The steer's own reply arrives while the turn is still open, so it is
    // not mistaken for output between turns.
    fake.emit(assistant("steered answer"));
    fake.emit(result("steered answer", { user_message_uuids: [steerUuid] }));
    await expect(turn).resolves.toMatchObject({ text: "steered answer", exitCode: 0 });
    expect(session.closed).toBe(false);
  });

  /** A turn whose prompt is answered, and whose steer is not. */
  async function steeredTurn(overrides: Parameters<typeof startSession>[1] = {}) {
    const fake = makeFakeQuery();
    const session = await startSession(fake, overrides);
    const turn = session.runTurn({ prompt: "do the thing" });
    const watched = watch(turn);
    await fake.waitForPrompt(1);
    await session.steer({ prompt: "also do this" });
    await fake.waitForPrompt(2);
    const [promptUuid, steerUuid] = fake.uuids;
    fake.emit(assistant("first answer"));
    fake.emit(result("first answer", { user_message_uuids: [promptUuid] }));
    await rest();
    return { fake, session, turn, watched, steerUuid };
  }

  it("fails the turn and closes the session when Claude never takes up a steer", async () => {
    fakeClock();
    // The waits for subagents are not the steer's.
    const { session, turn, watched } = await steeredTurn({ followUpGraceMs: 10, absorbedFollowUpGraceMs: 10 });
    let reason: Error | undefined;
    session.onClose((error) => {
      reason = error;
    });
    const outcome = turn.catch((error: unknown) => error);
    await advance(CLAUDE_STEER_GRACE_MS - 1);
    expect(watched.settled).toBe(false);
    await advance(1);
    expect(await outcome).toMatchObject({
      name: "ProviderTurnError",
      provider: "claude",
      code: "steer_unanswered",
      text: "first answer",
      retryable: false,
    });
    expect(session.closed).toBe(true);
    expect(reason).toMatchObject({ code: "session_closed" });
    await expect(session.runTurn({ prompt: "next" })).rejects.toMatchObject({
      name: "SessionStateError",
      code: "closed",
    });
  });

  it("waits as long as it takes for the answer to a steer Claude has taken up", async () => {
    fakeClock();
    const { fake, session, turn, watched, steerUuid } = await steeredTurn({ steerGraceMs: 20 });
    fake.emit(init());
    // A tool that runs for a while says nothing.
    await advance(1_000);
    expect(watched.settled).toBe(false);
    fake.emit(result("steered answer", { user_message_uuids: [steerUuid] }));
    await expect(turn).resolves.toMatchObject({ text: "steered answer", exitCode: 0 });
    expect(session.closed).toBe(false);
  });

  it("keeps the reason a turn was stopped while a steer was unanswered", async () => {
    // Nothing moves this clock: the interrupt's own result ends the turn.
    fakeClock();
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "do the thing", signal: controller.signal });
    const outcome = turn.catch((error: unknown) => error);
    await fake.waitForPrompt(1);
    await session.steer({ prompt: "also do this" });
    controller.abort();
    fake.emit(
      result("stopped", { subtype: "error_during_execution", is_error: true, user_message_uuids: [fake.uuids[0]] }),
    );
    await rest();
    expect(session.closed).toBe(true);
    expect(await outcome).toBeInstanceOf(AbortError);
  });

  it("settles on one result that names only the steer, the last of the batch", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "do the thing" });
    await fake.waitForPrompt(1);
    await session.steer({ prompt: "also do this" });
    await fake.waitForPrompt(2);
    fake.emit(result("both done", { user_message_uuid: fake.uuids[1] }));
    await expect(turn).resolves.toMatchObject({ text: "both done" });
  });

  it("rejects a steer with no turn running", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    await expect(session.steer({ prompt: "hello" })).rejects.toBeInstanceOf(SteerRejectedError);
  });

  it("rejects a steer once the turn's result has arrived", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "research" });
    await fake.waitForPrompt(1);
    // A live subagent holds the turn open past its result.
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit(result("launched", { user_message_uuids: [fake.uuids[0]] }));
    await rest();
    await expect(session.steer({ prompt: "too late" })).rejects.toBeInstanceOf(SteerRejectedError);
    expect(fake.prompts).toEqual(["research"]);
    fake.emit({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    fake.emit(result("all done"));
    await expect(turn).resolves.toMatchObject({ text: "all done" });
  });

  it("rejects a steer while the turn is being interrupted", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "one", signal: controller.signal });
    await fake.waitForPrompt(1);
    controller.abort();
    await expect(session.steer({ prompt: "two" })).rejects.toBeInstanceOf(SteerRejectedError);
    fake.emit(result("stopped", { subtype: "error_during_execution", is_error: true }));
    await expect(turn).rejects.toBeInstanceOf(AbortError);
  });

  it("rejects a steer after the session closed", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    await session.close();
    await expect(session.steer({ prompt: "hello" })).rejects.toBeInstanceOf(SteerRejectedError);
  });
});
