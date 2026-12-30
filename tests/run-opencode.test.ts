import { describe, expect, it } from "vitest";
import { AbortError } from "../src/errors.js";
import { runOpencode } from "../src/opencode/one-shot.js";
import { answer, fakeOpencode, SESSION } from "./helpers/fake-opencode.js";

describe("runOpencode", () => {
  it("opens a session, runs one turn and closes the session", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("hello") });
    const texts: string[] = [];
    const result = await runOpencode({
      prompt: "Say hello",
      cwd: "/tmp/project",
      spawnFn: opencode.spawnFn,
      model: "opencode/big-pickle",
      onAssistantText: (text) => texts.push(text),
    });
    expect(result).toMatchObject({ text: "hello", exitCode: 0, sessionId: SESSION });
    expect(texts).toEqual(["hello"]);
    expect(opencode.method("session/close")).toHaveLength(1);
    expect(opencode.child.kill).toHaveBeenCalled();
  });

  it("rejects at once for a signal that already fired", async () => {
    const opencode = fakeOpencode();
    const controller = new AbortController();
    controller.abort();
    await expect(
      runOpencode({ prompt: "a", cwd: "/tmp", spawnFn: opencode.spawnFn, signal: controller.signal }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(opencode.requests).toHaveLength(0);
  });

  it("forwards onThinkingDelta to the session turn", async () => {
    const opencode = fakeOpencode({
      onPrompt: (message, fake) => {
        fake.update({
          sessionUpdate: "agent_thought_chunk",
          messageId: "m1:reasoning",
          content: { type: "text", text: "hmm" },
        });
        answer("hello")(message, fake);
      },
    });
    const thinking: string[] = [];
    await runOpencode({
      prompt: "Say hello",
      cwd: "/tmp/project",
      spawnFn: opencode.spawnFn,
      onThinkingDelta: (delta) => thinking.push(delta),
    });
    expect(thinking).toEqual(["hmm"]);
  });
});
