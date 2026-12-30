import { describe, expect, it } from "vitest";
import { runHermes } from "../src/hermes/one-shot.js";
import { answer, fakeHermes, SESSION } from "./helpers/fake-hermes.js";

describe("runHermes", () => {
  it("opens a session, runs one turn and closes the viewer", async () => {
    const hermes = fakeHermes({ onPrompt: answer("hi") });
    const result = await runHermes({ prompt: "hello", cwd: "/tmp/project", spawnFn: hermes.spawnFn, env: {} });
    expect(result).toMatchObject({ text: "hi", exitCode: 0, sessionId: SESSION });
    expect(hermes.child.kill).toHaveBeenCalled();
  });

  it("counts opening the session against timeoutMs", async () => {
    // A gateway that never finishes opening the session.
    const hermes = fakeHermes({ onRequest: (message) => message.method === "session/new" });
    const { TimeoutError } = await import("../src/errors.js");
    await expect(
      runHermes({ prompt: "hi", cwd: "/tmp", spawnFn: hermes.spawnFn, env: {}, timeoutMs: 30 }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  it("answers approvals with the session's callback", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.ask("perm-1", "session/request_permission", {
          sessionId: SESSION,
          toolCall: { toolCallId: "perm-check-1", title: "recursive delete: rm -rf x", kind: "execute" },
          options: [
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        });
        setTimeout(() => answer("ok")(message, fake), 5);
      },
    });
    const asked: string[] = [];
    await runHermes({
      prompt: "clean",
      cwd: "/tmp",
      spawnFn: hermes.spawnFn,
      env: {},
      onPermissionRequest: async (request) => {
        asked.push(request.toolCall.name);
        return "allow_once";
      },
    });
    expect(asked).toEqual(["Bash"]);
  });

  it("forwards onThinkingDelta to the session turn", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.update({
          content: { text: "pondering", type: "text" },
          messageId: "m1",
          sessionUpdate: "agent_thought_chunk",
        });
        answer("hi")(message, fake);
      },
    });
    const thinking: string[] = [];
    await runHermes({
      prompt: "hello",
      cwd: "/tmp/project",
      spawnFn: hermes.spawnFn,
      env: {},
      onThinkingDelta: (delta) => thinking.push(delta),
    });
    expect(thinking).toEqual(["pondering"]);
  });
});
