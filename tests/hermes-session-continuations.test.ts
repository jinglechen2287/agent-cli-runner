import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortError, TimeoutError } from "../src/errors.js";
import { advance, fakeClock, playOut } from "./helpers/clock.js";
import { answer, fakeHermes, promptText, SESSION, tick } from "./helpers/fake-hermes.js";
import { open } from "./helpers/hermes-session.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("Hermes continuations", () => {
  it("hands output with no turn open to onContinuation, which ends after quiet with nothing pending", async () => {
    fakeClock();
    const hermes = fakeHermes({ onPrompt: answer("turn reply") });
    const ends: unknown[] = [];
    const texts: string[] = [];
    const session = await open(hermes, {
      replyQuietMs: 20,
      onContinuation: () => ({ onAssistantText: (text) => texts.push(text), onEnd: (outcome) => ends.push(outcome) }),
    });
    hermes.update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "process: wait", kind: "execute" });
    hermes.update({
      content: { text: "The build finished.", type: "text" },
      messageId: "bg",
      sessionUpdate: "agent_message_chunk",
    });
    // The next turn waits for the continuation, which a running tool holds open.
    const turn = session.runTurn({ prompt: "next" });
    await advance(50);
    expect(ends).toHaveLength(0);
    expect(hermes.method("session/prompt")).toHaveLength(0);
    hermes.update({ sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed" });
    expect((await playOut(turn)).text).toBe("turn reply");
    expect(texts).toEqual(["The build finished."]);
    expect(ends).toEqual([{ result: { text: "The build finished.", exitCode: 0, sessionId: SESSION } }]);
    await session.close();
  });

  it("lets the next turn go on after ten silent minutes when a tool's end never comes", async () => {
    fakeClock();
    const hermes = fakeHermes({ onPrompt: answer("turn reply") });
    const ends: unknown[] = [];
    const session = await open(hermes, {
      replyQuietMs: 30_000,
      onContinuation: () => ({ onEnd: (outcome) => ends.push(outcome) }),
    });
    hermes.update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "process: wait", kind: "execute" });
    const turn = session.runTurn({ prompt: "next" });
    await advance(9 * 60_000);
    // It is still at it, so the time counts from here.
    hermes.update({ sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "in_progress" });
    await advance(9 * 60_000);
    expect(ends).toHaveLength(0);
    await advance(2 * 60_000);
    expect(ends).toHaveLength(1);
    expect((await playOut(turn)).text).toBe("turn reply");
    await session.close();
  });

  it("hands an inter-turn agent_thought_chunk to onContinuation and streams it to onThinkingDelta", async () => {
    const hermes = fakeHermes({ onPrompt: answer("turn reply") });
    const thinking: string[] = [];
    const ends: unknown[] = [];
    const session = await open(hermes, {
      replyQuietMs: 15,
      onContinuation: () => ({
        onThinkingDelta: (delta) => thinking.push(delta),
        onEnd: (outcome) => ends.push(outcome),
      }),
    });
    hermes.update({
      content: { text: "checking background task", type: "text" },
      messageId: "bg",
      sessionUpdate: "agent_thought_chunk",
    });
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    expect(thinking).toEqual(["checking background task"]);
    await session.close();
  });

  it("lets a turn waiting on a continuation stop on its own signal or deadline", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, { replyQuietMs: 10, onContinuation: () => ({}) });
    hermes.update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "process: wait" });
    await tick();
    await expect(session.runTurn({ prompt: "next", timeoutMs: 20 })).rejects.toBeInstanceOf(TimeoutError);
    const controller = new AbortController();
    const waiting = session.runTurn({ prompt: "next", signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(AbortError);
    expect(hermes.method("session/prompt")).toHaveLength(0);
    hermes.update({ sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed" });
    expect((await session.runTurn({ prompt: "now" })).text).toBe("ok");
    await session.close();
  });

  it("gives the session to the turn that waited, whenever another is asked for", async () => {
    // At every step from the continuation's end to the waiting turn's prompt.
    for (let steps = 0; steps < 12; steps += 1) {
      const hermes = fakeHermes({
        onPrompt: (message, fake) => {
          answer(`to ${promptText(message)}`)(message, fake);
        },
      });
      let late: Promise<unknown> | undefined;
      const session = await open(hermes, {
        replyQuietMs: 10,
        onContinuation: () => ({
          onEnd() {
            late = (async () => {
              for (let step = 0; step < steps; step += 1) await Promise.resolve();
              return session.runTurn({ prompt: "late" });
            })().catch((error: unknown) => error);
          },
        }),
      });
      hermes.update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "process: wait" });
      await tick();
      const waiting = session.runTurn({ prompt: "waiting" });
      hermes.update({ sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed" });
      expect((await waiting).text).toBe("to waiting");
      expect(await late).toMatchObject({ code: "busy" });
      await session.close();
    }
  });

  it("refuses a second turn or compaction while one waits on a continuation", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, { replyQuietMs: 10, onContinuation: () => ({}) });
    hermes.update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "process: wait" });
    await tick();
    const waiting = session.runTurn({ prompt: "next" });
    await expect(session.compact()).rejects.toMatchObject({ code: "busy" });
    await expect(session.runTurn({ prompt: "third" })).rejects.toMatchObject({ code: "busy" });
    hermes.update({ sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed" });
    expect((await waiting).text).toBe("ok");
    expect(hermes.method("session/prompt")).toHaveLength(1);
    await session.close();
  });

  it("declines an approval with no turn open unless continuations are taken", async () => {
    const asked = vi.fn(async () => "allow_once");
    const hermes = fakeHermes();
    const session = await open(hermes, { onPermissionRequest: asked });
    hermes.ask("perm-bg", "session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "perm-check-9", title: "delete: rm -rf x", kind: "execute" },
      options: [
        { optionId: "allow_once", kind: "allow_once" },
        { optionId: "deny", kind: "reject_once" },
      ],
    });
    await vi.waitFor(() =>
      expect(hermes.requests.some((m) => m.id === "perm-bg" && m.method === undefined)).toBe(true),
    );
    expect(asked).not.toHaveBeenCalled();
    expect(hermes.requests.find((m) => m.id === "perm-bg" && m.method === undefined)?.result).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
    await session.close();
  });

  it("asks the session, not the next turn, about a model switch made to put settings back", async () => {
    const sessionAsked: string[] = [];
    const turnAsked: string[] = [];
    const hermes = fakeHermes({ confirmModel: (model) => model === "openai-codex:gpt-5.5", onPrompt: answer("ok") });
    const session = await open(hermes, {
      onPermissionRequest: async (request) => (sessionAsked.push(request.toolCall.name), "allow_once"),
    });
    await session.runTurn({ prompt: "one", model: "anthropic:claude-haiku-5-5" });
    await session.runTurn({
      prompt: "two",
      onPermissionRequest: async (request) => (turnAsked.push(request.toolCall.name), "deny"),
    });
    expect(sessionAsked).toEqual(["ModelSwitch"]);
    expect(turnAsked).toEqual([]);
    expect(hermes.config.model).toBe("openai-codex:gpt-5.5");
    await session.close();
  });

  it("takes background output again once Hermes confirmed a cancel", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        fake.respond(fake.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
        return true;
      },
    });
    const started = vi.fn(() => ({}));
    const session = await open(hermes, { replyQuietMs: 10, onContinuation: started });
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal }).catch(() => {});
    await tick();
    controller.abort();
    await turn;
    hermes.update({
      content: { text: "The build finished.", type: "text" },
      messageId: "bg",
      sessionUpdate: "agent_message_chunk",
    });
    await tick();
    expect(started).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("drops output with no turn open when nobody takes continuations", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes);
    hermes.update({ content: { text: "stray", type: "text" }, messageId: "bg", sessionUpdate: "agent_message_chunk" });
    expect((await session.runTurn({ prompt: "go" })).text).toBe("ok");
    await session.close();
  });
});
