import { stat } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AbortError } from "../src/errors.js";
import { createDeferred } from "../src/timing.js";
import { fakeClock, playOut, rest } from "./helpers/clock.js";
import { answer, fakeOpencode, tick } from "./helpers/fake-opencode.js";
import { open, subagentCall } from "./helpers/opencode-session.js";

// So a test can hold back what a turn reads of its image.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, stat: vi.fn(real.stat) };
});

beforeEach(fakeClock);
afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCode session lifecycle", () => {
  it("closes the session when OpenCode writes output with no turn open, but not for metadata", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("done") });
    const session = await open(opencode);
    await playOut(session.runTurn({ prompt: "a" }));
    opencode.update({ sessionUpdate: "session_info_update", title: "Title" });
    opencode.update({ sessionUpdate: "usage_update", used: 1, size: 2 });
    await tick();
    expect(session.closed).toBe(false);
    opencode.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "late",
      content: { type: "text", text: "late" },
    });
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("leaves the next turn alone when an aborted one's image fails to load afterwards", async () => {
    const reading = createDeferred();
    const image = createDeferred<never>();
    vi.mocked(stat).mockImplementationOnce(() => {
      reading.resolve();
      return image.promise;
    });
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const controller = new AbortController();
    const first = session.runTurn({ prompt: "look", imagePaths: ["/pictures/slow.png"], signal: controller.signal });
    await reading.promise;
    controller.abort();
    await expect(first).rejects.toBeInstanceOf(AbortError);
    const agents: string[] = [];
    const second = session.runTurn({ prompt: "delegate", onBackgroundAgentUpdate: (info) => agents.push(info.status) });
    await opencode.received("session/prompt");
    await rest();
    image.reject(new Error("the disk went away"));
    await rest();
    expect(agents).toEqual(["running"]);
    expect(session.closed).toBe(false);
    opencode.childUpdate({ type: "status", status: "completed" });
    opencode.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "m9",
      content: { type: "text", text: "Done." },
    });
    await expect(playOut(second)).resolves.toMatchObject({ text: "Done." });
  });

  it("tells onClose why it closed a session itself", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("done") });
    const session = await open(opencode);
    const reasons: Error[] = [];
    session.onClose((error) => reasons.push(error));
    await playOut(session.runTurn({ prompt: "a" }));
    opencode.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "late",
      content: { type: "text", text: "late" },
    });
    await vi.waitFor(() => expect(reasons).toHaveLength(1));
    expect(reasons[0]).toMatchObject({ code: "unexpected_output" });
    // One subscribed after the close hears the same reason.
    session.onClose((error) => reasons.push(error));
    expect(reasons[1]).toBe(reasons[0]);
  });
});
