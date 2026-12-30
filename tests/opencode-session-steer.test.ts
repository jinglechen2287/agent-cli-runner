import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpencodeSession } from "../src/index.js";
import { fakeOpencode, tick } from "./helpers/fake-opencode.js";

afterEach(() => vi.useRealTimers());

async function steering(answer: (id: number | string, agent: ReturnType<typeof fakeOpencode>) => void) {
  const agent = fakeOpencode({
    onRequest(message, self) {
      if (message.method !== "_session/steering") return false;
      answer(message.id!, self);
      return true;
    },
  });
  const session = await createOpencodeSession({ cwd: "/tmp/project", spawnFn: agent.spawnFn, env: {} });
  const turn = session.runTurn({ prompt: "go" });
  turn.catch(() => {});
  await vi.waitFor(() => expect(agent.method("session/prompt")).toHaveLength(1));
  return { agent, session, turn };
}

describe("an OpenCode steer", () => {
  it("is rejected when OpenCode refuses it, for the host to send as the next turn", async () => {
    const { session } = await steering((id, agent) => agent.fail(id, { code: -32000, message: "no" }));
    await expect(session.steer({ prompt: "more" })).rejects.toMatchObject({ name: "SteerRejectedError" });
    await session.close();
  });

  it("has an unknown outcome when OpenCode never answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { agent, session } = await steering(() => {}).catch((error: unknown) => {
      throw error;
    });
    const outcome = expect(session.steer({ prompt: "more" })).rejects.toMatchObject({
      name: "SteerOutcomeUnknownError",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;
    agent.exit();
    await tick();
  });

  it("has an unknown outcome when OpenCode exits before it answers", async () => {
    const { session } = await steering((_id, agent) => agent.exit());
    await expect(session.steer({ prompt: "more" })).rejects.toMatchObject({ name: "SteerOutcomeUnknownError" });
  });
});
