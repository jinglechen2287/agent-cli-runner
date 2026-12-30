import { describe, expect, it, vi } from "vitest";
import { SessionStateError } from "../src/errors.js";
import { rest } from "./helpers/clock.js";
import { assistant, init, makeFakeQuery, result, startSession, type FakeQuery } from "./helpers/fake-claude.js";

describe("createClaudeSession", () => {
  it("runs turns one after another on the same query", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const sessionIds: string[] = [];

    const first = session.runTurn({ prompt: "one", onSessionId: (id) => sessionIds.push(id) });
    await fake.waitForPrompt(1);
    fake.emit(init());
    fake.emit(assistant("first answer"));
    fake.emit(result("first answer"));
    await expect(first).resolves.toMatchObject({ text: "first answer", exitCode: 0 });

    const second = session.runTurn({ prompt: "two", onSessionId: (id) => sessionIds.push(id) });
    await fake.waitForPrompt(2);
    fake.emit(init());
    fake.emit(result("second answer"));
    await expect(second).resolves.toMatchObject({
      text: "second answer",
      exitCode: 0,
      sessionId: "11111111-1111-4111-8111-111111111111",
    });

    expect(fake.prompts).toEqual(["one", "two"]);
    // Each turn reports the session id once, so a per-turn host bridge sees it.
    expect(sessionIds).toHaveLength(2);
    expect(session.closed).toBe(false);
    expect(session.sessionId).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("rejects a second turn while one is active", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const first = session.runTurn({ prompt: "one" });
    const second = session.runTurn({ prompt: "two" });
    await expect(second).rejects.toThrow("already has an active turn");
    await expect(second).rejects.toBeInstanceOf(SessionStateError);
    await expect(second).rejects.toMatchObject({ code: "busy" });
    fake.emit(result("done"));
    await expect(first).resolves.toMatchObject({ text: "done" });
  });

  it("rejects for an error result with its messages, and stays open", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "one" });
    fake.emit(assistant("partial"));
    fake.emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["boom"],
      session_id: "11111111-1111-4111-8111-111111111111",
    });
    await expect(turn).rejects.toMatchObject({ name: "ProviderTurnError", message: "boom", text: "partial" });
    expect(session.closed).toBe(false);
  });

  it("answers a resumed session's prompt after an orphaned task's empty result", async () => {
    // On resume the CLI first settles a task the previous process left
    // running, with an empty result that names no prompt; the prompt's own
    // turn follows.
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "Reply PONG" });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
    fake.emit({ type: "system", subtype: "task_notification", task_id: "orphan", status: "stopped" });
    fake.emit(init());
    fake.emit(result(""));
    fake.emit(init());
    fake.emit(assistant("PONG"));
    fake.emit(result("PONG", { user_message_uuid: uuid, user_message_uuids: [uuid] }));
    await expect(turn).resolves.toMatchObject({ text: "PONG", exitCode: 0 });
    expect(session.closed).toBe(false);
  });

  it("does not settle a turn on a result that answers another prompt", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    let settled = false;
    const turn = session.runTurn({ prompt: "mine" });
    void turn.then(() => {
      settled = true;
    });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    fake.emit(assistant("someone else's answer"));
    fake.emit(result("someone else's answer", { user_message_uuid: "other", user_message_uuids: ["other"] }));
    await rest();
    expect(settled).toBe(false);
    fake.emit(assistant("mine"));
    fake.emit(result("mine", { user_message_uuid: uuid, user_message_uuids: [uuid] }));
    await expect(turn).resolves.toMatchObject({ text: "mine", exitCode: 0 });
  });

  it("closes the session when the CLI produces output between turns", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "one" });
    fake.emit(result("done"));
    await turn;
    // System chatter between turns is harmless.
    fake.emit({ type: "system", subtype: "session_state_changed" });
    fake.emit(assistant("I woke myself up"));
    await vi.waitFor(() => expect(session.closed).toBe(true));
    await expect(session.runTurn({ prompt: "two" })).rejects.toThrow("Claude produced output outside a turn");
  });

  it("tells onClose why it closed itself", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const onClose = vi.fn();
    session.onClose(onClose);
    fake.emit(assistant("I woke myself up"));
    await vi.waitFor(() => expect(session.closed).toBe(true));
    expect(onClose).toHaveBeenCalledWith(
      expect.objectContaining({ name: "ProviderTurnError", provider: "claude", code: "session_closed" }),
    );
    await expect(session.runTurn({ prompt: "one" })).rejects.toMatchObject({
      name: "SessionStateError",
      code: "closed",
    });
  });

  it("rejects later turns with the reason the CLI died", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    fake.fail(new Error("Claude Code process exited with code 1: invalid model"));
    await vi.waitFor(() => expect(session.closed).toBe(true));
    await expect(session.runTurn({ prompt: "one" })).rejects.toThrow("invalid model");
  });

  it.each([{}, [null], "text", 7])("goes on after a message whose content is %j", async (content) => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "one" });
    fake.emit({ type: "assistant", message: { content } });
    fake.emit({ type: "user", message: { content } });
    fake.emit(result("done"));
    await expect(turn).resolves.toMatchObject({ text: "done", exitCode: 0 });
    expect(session.closed).toBe(false);
  });

  it("rejects the active turn when the CLI exits mid-turn", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "one" });
    fake.end();
    await expect(turn).rejects.toThrow("Claude process exited");
    expect(session.closed).toBe(true);
  });

  it("rejects the active turn with the stream's own error", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "one" });
    fake.fail(new Error("Claude Code process exited with code 1"));
    await expect(turn).rejects.toThrow("Claude Code process exited with code 1");
  });

  it("tells onClose once when its handler closes the session again", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    let calls = 0;
    session.onClose(() => {
      calls += 1;
      if (calls < 5) void session.close();
    });
    await session.close();
    expect(calls).toBe(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("calls onClose once, and immediately for a late subscriber", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const early = vi.fn();
    session.onClose(early);
    await session.close();
    await session.close();
    expect(early).toHaveBeenCalledTimes(1);
    expect(fake.close).toHaveBeenCalledTimes(1);
    const late = vi.fn();
    session.onClose(late);
    expect(late).toHaveBeenCalledWith(expect.objectContaining({ message: "Claude session closed" }));
  });
});

describe("ClaudeSession context window", () => {
  const reply = (model: string, text = "ok") => ({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      model,
      content: [{ type: "text", text }],
      usage: { input_tokens: 5, cache_read_input_tokens: 300_000, output_tokens: 3 },
    },
  });

  /** Runs one turn that a single reply and result answer. */
  async function turn(
    fake: FakeQuery,
    session: Awaited<ReturnType<typeof startSession>>,
    count: number,
    lines: unknown[],
  ) {
    const onUsage = vi.fn();
    const running = session.runTurn({ prompt: `turn ${count}`, onUsage });
    await fake.waitForPrompt(count);
    for (const line of lines) fake.emit(line);
    return { result: await running, onUsage };
  }

  it("keeps the init line's [1m] marker for turns after the first", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    await turn(fake, session, 1, [
      { ...init(), model: "claude-sonnet-4-6[1m]" },
      reply("claude-sonnet-4-6"),
      result("ok"),
    ]);
    const second = await turn(fake, session, 2, [reply("claude-sonnet-4-6"), result("ok")]);
    expect(second.onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-sonnet-4-6[1m]", contextWindow: 1_000_000 }),
    );
  });

  it("uses the window an earlier result reported while a later turn runs", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    await turn(fake, session, 1, [
      init(),
      reply("claude-opus-5-5"),
      result("ok", { modelUsage: { "claude-opus-5-5": { contextWindow: 500_000 } } }),
    ]);
    const second = await turn(fake, session, 2, [
      reply("claude-opus-5-5"),
      result("ok", { modelUsage: { "claude-opus-5-5": { contextWindow: "huge" } } }),
    ]);
    expect(second.onUsage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ model: "claude-opus-5-5", contextWindow: 500_000 }),
    );
    expect(second.result.usage).toMatchObject({ model: "claude-opus-5-5", contextWindow: 500_000 });
  });

  it("keeps each session's reported windows to itself", async () => {
    const fakeA = makeFakeQuery();
    const fakeB = makeFakeQuery();
    const a = await startSession(fakeA);
    const b = await startSession(fakeB, { newSessionId: "22222222-2222-4222-8222-222222222222" });
    const learn = (contextWindow: number) => [
      init(),
      reply("claude-opus-5-5"),
      result("ok", { modelUsage: { "claude-opus-5-5": { contextWindow } } }),
    ];
    await turn(fakeA, a, 1, learn(500_000));
    await turn(fakeB, b, 1, learn(300_000));
    const secondA = await turn(fakeA, a, 2, [reply("claude-opus-5-5"), result("ok")]);
    const secondB = await turn(fakeB, b, 2, [reply("claude-opus-5-5"), result("ok")]);
    expect(secondA.onUsage).toHaveBeenNthCalledWith(1, expect.objectContaining({ contextWindow: 500_000 }));
    expect(secondB.onUsage).toHaveBeenNthCalledWith(1, expect.objectContaining({ contextWindow: 300_000 }));
  });

  it("learns nothing from a result that answers another prompt", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const onUsage = vi.fn();
    const first = session.runTurn({ prompt: "turn 1", onUsage });
    await fake.waitForPrompt(1);
    const uuid = fake.uuids[0];
    fake.emit(init());
    fake.emit(
      result("other", {
        user_message_uuid: "other",
        user_message_uuids: ["other"],
        modelUsage: { "claude-opus-5-5": { contextWindow: 500_000 } },
      }),
    );
    fake.emit(reply("claude-opus-5-5"));
    fake.emit(result("ok", { user_message_uuid: uuid, user_message_uuids: [uuid] }));
    await first;
    const onSecondUsage = vi.fn();
    const second = session.runTurn({ prompt: "turn 2", onUsage: onSecondUsage });
    await fake.waitForPrompt(2);
    const secondUuid = fake.uuids[1];
    fake.emit(reply("claude-opus-5-5"));
    fake.emit(result("ok", { user_message_uuid: secondUuid, user_message_uuids: [secondUuid] }));
    await second;
    expect(onSecondUsage).toHaveBeenNthCalledWith(1, expect.objectContaining({ contextWindow: 1_000_000 }));
  });
});
