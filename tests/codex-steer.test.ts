import { describe, expect, it, vi } from "vitest";
import {
  createCodexAppServerSession,
  SteerRejectedError,
  type CreateCodexAppServerSessionOptions,
} from "../src/index.js";
import { fakeCodex, THREAD, tick, type FakeCodex, type FakeCodexOptions } from "./helpers/fake-codex.js";

/** A session whose turn stays in progress until the test completes it. */
async function steerable(options: FakeCodexOptions = {}, extra: Partial<CreateCodexAppServerSessionOptions> = {}) {
  const codex = fakeCodex(options);
  const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn, ...extra });
  return { codex, session };
}

/** Leaves `turn/start` for the test to answer. */
const heldAck: FakeCodexOptions = { onRequest: (message) => message.method === "turn/start" };

describe("CodexAppServerSession.steer", () => {
  it("steers the running turn with the expected turn id", async () => {
    const { codex, session } = await steerable();
    const onToolUse = vi.fn();
    const onAssistantText = vi.fn();
    const turn = session.runTurn({ prompt: "one", onToolUse, onAssistantText });
    await codex.received("turn/start");
    await session.steer({ prompt: "also two" });
    const input = [{ type: "text", text: "also two", text_elements: [] }];
    expect(codex.params("turn/steer")).toEqual({ threadId: THREAD, expectedTurnId: "turn-1", input });
    // The steered input comes back as a userMessage item; it is the user's
    // words, not a tool call or a reply.
    codex.itemCompleted({ type: "userMessage", id: "u2", clientId: null, content: input });
    codex.reply("Done");
    await expect(turn).resolves.toMatchObject({ text: "Done" });
    expect(onToolUse).not.toHaveBeenCalled();
    expect(onAssistantText).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("waits for the turn id before steering", async () => {
    const { codex, session } = await steerable(heldAck);
    const turn = session.runTurn({ prompt: "one" });
    const { id } = await codex.received("turn/start");
    const steered = session.steer({ prompt: "early" });
    await tick();
    expect(codex.methods).not.toContain("turn/steer");
    codex.ackTurn(id);
    await steered;
    expect(codex.params("turn/steer")).toMatchObject({ expectedTurnId: "turn-1" });
    codex.reply("Done");
    await turn;
    await session.close();
  });

  it.each(["completed", "failed"])(
    "sends no steer that waited for a turn whose start is answered as %s",
    async (status) => {
      const { codex, session } = await steerable(heldAck);
      const turn = session.runTurn({ prompt: "one" }).catch(() => {});
      const { id } = await codex.received("turn/start");
      const steered = expect(session.steer({ prompt: "early" })).rejects.toBeInstanceOf(SteerRejectedError);
      codex.ackTurn(id, "turn-1", status, status === "failed" ? { message: "no" } : undefined);
      await tick();
      codex.endTurn("turn-1", status);
      await steered;
      await turn;
      expect(codex.methods).not.toContain("turn/steer");
      await session.close();
    },
  );

  it("rejects a steer the app-server refuses", async () => {
    const { codex, session } = await steerable({
      onRequest(message, server) {
        if (message.method !== "turn/steer") return false;
        server.fail(message.id, { code: -32600, message: "no active turn to steer" });
        return true;
      },
    });
    const turn = session.runTurn({ prompt: "one" });
    await codex.received("turn/start");
    await expect(session.steer({ prompt: "late" })).rejects.toBeInstanceOf(SteerRejectedError);
    codex.reply("Done");
    await turn;
    await session.close();
  });

  it.each([
    ["app-server exits", (codex: FakeCodex) => codex.exit(1)],
    ["nothing answers it in time", () => {}],
  ])("says that a sent steer may have been taken when %s", async (_name, then) => {
    const { codex, session } = await steerable(
      { onRequest: (message) => message.method === "turn/steer" },
      { requestTimeoutMs: 30 },
    );
    const turn = session.runTurn({ prompt: "one" }).catch(() => {});
    await codex.received("turn/start");
    const steered = expect(session.steer({ prompt: "also two" })).rejects.toMatchObject({
      name: "SteerOutcomeUnknownError",
      cause: expect.any(Error),
    });
    await codex.received("turn/steer");
    then(codex);
    await steered;
    await session.close();
    await turn;
  });

  it("rejects a steer with no turn running", async () => {
    const { codex, session } = await steerable();
    await expect(session.steer({ prompt: "hello" })).rejects.toBeInstanceOf(SteerRejectedError);
    const turn = session.runTurn({ prompt: "one" });
    await codex.received("turn/start");
    codex.reply("Done");
    await turn;
    await expect(session.steer({ prompt: "after" })).rejects.toBeInstanceOf(SteerRejectedError);
    await session.close();
  });

  it("rejects a steer waiting on a turn whose start the app-server refuses", async () => {
    const { codex, session } = await steerable(heldAck);
    const turn = session.runTurn({ prompt: "one" });
    const { id } = await codex.received("turn/start");
    const steered = session.steer({ prompt: "early" });
    codex.fail(id, { code: -32602, message: "unknown model" });
    await expect(turn).rejects.toThrow("unknown model");
    await expect(steered).rejects.toBeInstanceOf(SteerRejectedError);
    await session.close();
  });

  it("rejects a steer waiting on a turn that settles without an id", async () => {
    const { codex, session } = await steerable(heldAck);
    const turn = session.runTurn({ prompt: "one" });
    await codex.received("turn/start");
    const steered = session.steer({ prompt: "early" });
    codex.failTurn({ message: "boom" }, { turnId: undefined });
    await expect(turn).rejects.toThrow("boom");
    await expect(steered).rejects.toBeInstanceOf(SteerRejectedError);
    await session.close();
  });
});
