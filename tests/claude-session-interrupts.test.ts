import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortError, ProviderTurnError, TimeoutError, type ClaudeSession } from "../src/index.js";
import { startedNow } from "../src/run-limits.js";
import { advance, fakeClock, rest, watch } from "./helpers/clock.js";
import { init, makeFakeQuery, result, startSession } from "./helpers/fake-claude.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("ClaudeSession interrupts", () => {
  it("interrupts on abort, then closes the session once the turn settles", async () => {
    // A live process would carry the stopped request into the next turn: an
    // interrupt that lands before any output leaves it unanswered, and the
    // model answers it alongside the next prompt. Resuming from disk does not.
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const reasons: string[] = [];
    session.onClose((error) => reasons.push(error.message));
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "one", signal: controller.signal });
    await fake.waitForPrompt(1);
    controller.abort();
    expect(fake.interrupt).toHaveBeenCalledTimes(1);
    // The CLI gets to finish the interrupt (and write its transcript) first.
    expect(fake.close).not.toHaveBeenCalled();
    fake.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [] });
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(session.closed).toBe(true);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(reasons).toEqual(["Claude session closed after an interrupted turn"]);
  });

  it("closes the session when an interrupted turn never settles", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake, { interruptGraceMs: 10 });
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "one", signal: controller.signal });
    await fake.waitForPrompt(1);
    controller.abort();
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(session.closed).toBe(true);
    expect(fake.close).toHaveBeenCalled();
  });

  it("rejects an already-aborted turn without sending it", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const controller = new AbortController();
    controller.abort();
    await expect(session.runTurn({ prompt: "one", signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
    expect(fake.prompts).toEqual([]);
    expect(fake.interrupt).not.toHaveBeenCalled();
  });

  it("closes at once when the CLI has yet to read the prompt, which it then never sees", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "one", signal: controller.signal });
    controller.abort();
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(session.closed).toBe(true);
    await rest();
    expect(fake.interrupt).not.toHaveBeenCalled();
    expect(fake.prompts).toEqual([]);
  });

  it.each([
    ["the turn is aborted", (_session: ClaudeSession, controller: AbortController) => controller.abort(), AbortError],
    ["the session closes", (session: ClaudeSession) => void session.close(), ProviderTurnError],
  ] as const)("sends no steer that the CLI has yet to read when %s", async (_name, stop, reason) => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "one", signal: controller.signal });
    await fake.waitForPrompt(1);
    const outcome = expect(turn).rejects.toBeInstanceOf(reason);
    void session.steer({ prompt: "and that" });
    stop(session, controller);
    await rest();
    fake.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [] });
    await outcome;
    expect(fake.prompts).toEqual(["one"]);
  });

  it("interrupts and rejects with TimeoutError when the turn times out", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "one", timeoutMs: 10 });
    await vi.waitFor(() => expect(fake.interrupt).toHaveBeenCalled());
    fake.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [] });
    const error = await turn.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TimeoutError);
    expect((error as Error).message).toContain("10ms");
    expect(session.closed).toBe(true);
  });

  it("stops a turn held open for a background agent at once", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "research", signal: controller.signal });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit(result("launched", { user_message_uuid: uuid }));
    await rest();
    controller.abort();
    // The CLI is idle between its turns, so no result will answer the
    // interrupt: the session goes without waiting out the grace period.
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(fake.interrupt).toHaveBeenCalledTimes(1);
    expect(session.closed).toBe(true);
  });

  it("ends an interrupted turn on its result, though a background agent is still running", async () => {
    // Nothing moves this clock, so a turn that waits out a grace period never settles.
    fakeClock();
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const controller = new AbortController();
    const turn = watch(session.runTurn({ prompt: "research", signal: controller.signal }));
    await fake.waitForPrompt(1);
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    await rest();
    controller.abort();
    fake.emit(
      result("stopped", { subtype: "error_during_execution", is_error: true, user_message_uuid: fake.uuids[0] }),
    );
    await rest();
    expect(turn.settled).toBe(true);
    await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
  });

  describe("while Claude answers what came after the turn's result", () => {
    const report = {
      type: "system",
      subtype: "task_notification",
      task_id: "agent-1",
      run_id: "run-1",
      status: "completed",
    };

    /** A turn past its own result, whose answer to a subagent's report has begun. */
    async function answering() {
      fakeClock();
      const fake = makeFakeQuery();
      // The wait for that answer is over long before the interrupt's.
      const session = await startSession(fake, { interruptGraceMs: 100, followUpGraceMs: 50 });
      const controller = new AbortController();
      const turn = watch(session.runTurn({ prompt: "research", signal: controller.signal }));
      await fake.waitForPrompt(1);
      fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
      fake.emit(result("launched", { user_message_uuid: fake.uuids[0] }));
      fake.emit(report);
      fake.emit(init());
      await rest();
      controller.abort();
      return { fake, session, turn };
    }

    it("gives the interrupt time to end that answer", async () => {
      const { fake, session, turn } = await answering();
      await advance(99);
      expect(turn.settled).toBe(false);
      expect(fake.close).not.toHaveBeenCalled();
      fake.emit(result("stopped", { subtype: "error_during_execution", is_error: true }));
      await rest();
      expect(session.closed).toBe(true);
      await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
    });

    it("closes the session when that answer never ends", async () => {
      const { session, turn } = await answering();
      await advance(100);
      expect(session.closed).toBe(true);
      await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
    });
  });

  it.each([Number.POSITIVE_INFINITY, Number.NaN, 2 ** 31, -1])(
    "refuses a timeout of %s before anything starts",
    async (timeoutMs) => {
      const fake = makeFakeQuery();
      const session = await startSession(fake);
      const refusal = { name: "ProviderTurnError", kind: "invalid_request" };
      await expect(session.runTurn({ prompt: "one", timeoutMs })).rejects.toMatchObject(refusal);
      await expect(session.compact({ timeoutMs })).rejects.toMatchObject(refusal);
      const turn = session.runTurn({ prompt: "two" });
      await fake.waitForPrompt(1);
      expect(fake.prompts).toEqual(["two"]);
      fake.emit(result("done"));
      await expect(turn).resolves.toMatchObject({ text: "done" });
    },
  );

  it("counts the timeout from when the run started", async () => {
    fakeClock();
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const limits = startedNow({ timeoutMs: 100 });
    await advance(60);
    const turn = session.runTurn({ prompt: "one", ...limits });
    await advance(39);
    expect(fake.interrupt).not.toHaveBeenCalled();
    await advance(1);
    expect(fake.interrupt).toHaveBeenCalledTimes(1);
    fake.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [] });
    await expect(turn).rejects.toBeInstanceOf(TimeoutError);
  });
});
