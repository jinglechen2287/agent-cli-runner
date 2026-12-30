import { describe, expect, it, vi } from "vitest";
import { AbortError, SteerRejectedError } from "../src/errors.js";
import { createHermesSession } from "../src/hermes/session.js";
import { answer, fakeHermes, promptText, SESSION, slashReply, tick } from "./helpers/fake-hermes.js";
import { fleet, open } from "./helpers/hermes-session.js";

describe("Hermes interrupts and steering", () => {
  it("starts nothing for an already-aborted open", async () => {
    const { spawned, spawnFn } = fleet();
    const controller = new AbortController();
    controller.abort();
    await expect(
      createHermesSession({ cwd: "/tmp", spawnFn, env: {}, signal: controller.signal }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(spawned).toHaveLength(0);
  });

  it("cancels a running prompt when the session closes, and waits for Hermes to answer", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "go" }).catch((error: unknown) => error);
    await tick();
    const closing = session.close();
    await vi.waitFor(() => expect(hermes.method("session/cancel")).toHaveLength(1));
    // The viewer waits for Hermes to answer the cancel before it stops.
    expect(hermes.child.kill).not.toHaveBeenCalled();
    hermes.respond(hermes.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
    await closing;
    expect(hermes.child.kill).toHaveBeenCalled();
    expect(await turn).toMatchObject({ code: "session_closed" });
  });

  it("keeps turn_outcome_unknown over the abort when the gateway drops during a cancel", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        fake.fail(fake.method("session/prompt")[0]!.id, {
          code: -32603,
          message: "Gateway disconnected; turn outcome is unknown. Resume the session",
        });
        return true;
      },
    });
    const session = await open(hermes);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    await tick();
    controller.abort();
    await expect(turn).rejects.toMatchObject({ code: "turn_outcome_unknown", sessionId: SESSION });
    await session.close();
  });

  it("ends an approval of the prompt that a steer replaces, and asks the next one's anew", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes);
    const asked: AbortSignal[] = [];
    const turn = session.runTurn({
      prompt: "go",
      onPermissionRequest: (_request, { signal }) => {
        asked.push(signal);
        return asked.length === 1 ? new Promise<string>(() => {}) : Promise.resolve("once");
      },
    });
    const ask = (id: string) =>
      hermes.ask(id, "session/request_permission", {
        sessionId: SESSION,
        toolCall: { toolCallId: id, title: "terminal: rm x", kind: "execute" },
        options: [
          { optionId: "once", kind: "allow_once" },
          { optionId: "deny", kind: "reject_once" },
        ],
      });
    const first = await hermes.received("session/prompt");
    ask("ask-1");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    const steered = session.steer({ prompt: "instead" });
    await vi.waitFor(() =>
      expect(hermes.reply("ask-1")?.result).toEqual({ outcome: { outcome: "selected", optionId: "deny" } }),
    );
    expect(asked[0]?.aborted).toBe(true);
    hermes.respond(first.id, { stopReason: "cancelled" });
    await steered;
    ask("ask-2");
    await vi.waitFor(() =>
      expect(hermes.reply("ask-2")?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } }),
    );
    answer("ok")(hermes.method("session/prompt")[1]!, hermes);
    await expect(turn).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });

  it("cancels a prompt once, though the turn is aborted and then its session closed", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal }).catch((error: Error) => error.name);
    const { id } = await hermes.received("session/prompt");
    controller.abort();
    const closing = session.close();
    await tick();
    expect(hermes.method("session/cancel")).toHaveLength(1);
    hermes.respond(id, { stopReason: "cancelled" });
    await closing;
    expect(await turn).toBe("AbortError");
  });

  it("gives up on a steer whose cancel goes unanswered", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes, { interruptGraceMs: 20 });
    const turn = session.runTurn({ prompt: "go" });
    await tick();
    const steer = expect(session.steer({ prompt: "instead" })).rejects.toBeInstanceOf(SteerRejectedError);
    await expect(turn).rejects.toMatchObject({ code: "cancel_unconfirmed" });
    await steer;
  });

  it("takes a steer to a slash command's reply as the turn's text", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        fake.update({
          content: { text: "partial", type: "text" },
          messageId: "m0",
          sessionUpdate: "agent_message_chunk",
        });
        fake.respond(fake.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
        return true;
      },
      onPrompt: (message, fake) => {
        if (promptText(message) === "/help") slashReply("Available commands:\n  /help\n")(message, fake);
      },
    });
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "write a story" });
    await tick();
    await session.steer({ prompt: "/help" });
    expect((await turn).text).toBe("Available commands:\n  /help");
    await session.close();
  });

  it("cancels on abort and rejects with AbortError once Hermes answers", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        const prompt = fake.method("session/prompt")[0]!;
        fake.respond(prompt.id, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(hermes);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    await tick();
    controller.abort();
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(hermes.method("session/cancel")).toHaveLength(1);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("stops the viewer and rejects with cancel_unconfirmed when the cancel goes unanswered", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes, { interruptGraceMs: 20 });
    const turn = session.runTurn({ prompt: "go", timeoutMs: 5 });
    await expect(turn).rejects.toMatchObject({ code: "cancel_unconfirmed", sessionId: SESSION });
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("steers by cancelling the prompt and sending the new text in the same turn", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        const prompt = fake.method("session/prompt")[0]!;
        fake.update({
          content: { text: "partial", type: "text" },
          messageId: "m0",
          sessionUpdate: "agent_message_chunk",
        });
        fake.respond(prompt.id, { stopReason: "cancelled" });
        return true;
      },
      onPrompt: (message, fake) => {
        if (promptText(message) === "do it in French") answer("bonjour")(message, fake);
      },
    });
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "say hello" });
    await tick();
    await session.steer({ prompt: "do it in French" });
    const result = await turn;
    expect(result.text).toBe("bonjour");
    expect(hermes.method("session/prompt").map(promptText)).toEqual(["say hello", "do it in French"]);
    await expect(session.steer({ prompt: "late" })).rejects.toBeInstanceOf(SteerRejectedError);
    await session.close();
  });
});
