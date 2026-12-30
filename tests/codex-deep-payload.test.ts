/** A tool call that the runner can't copy for the host, since its input nests too deep. */
import { describe, expect, it, vi } from "vitest";
import { createCodexAppServerSession, runCodex } from "../src/index.js";
import { fakeSpawn, makeFakeChild, type FakeChild } from "./helpers/fake-child.js";
import { fakeCodex, THREAD } from "./helpers/fake-codex.js";

const DEPTH = 100_000;
const FAILURE = { name: "CodexTurnError", code: "internal_error", cause: expect.any(Error) };

/** Writes `message` with the string "deep" in it replaced by the nested input,
 * which JSON.stringify can't write either. */
const write = (child: FakeChild, message: unknown): void => {
  child.stdout.write(`${JSON.stringify(message).replace('"deep"', `${"[".repeat(DEPTH)}${"]".repeat(DEPTH)}`)}\n`);
};

const call = {
  type: "mcpToolCall",
  id: "call-1",
  server: "docs",
  tool: "read",
  arguments: "deep",
  status: "inProgress",
};

describe("a tool call that can't be copied for the host", () => {
  it.each([
    [
      "an event tells of",
      (child: FakeChild) =>
        write(child, { method: "item/started", params: { threadId: THREAD, turnId: "turn-1", item: call } }),
    ],
    [
      "only the ended turn lists",
      (child: FakeChild) =>
        write(child, {
          method: "turn/completed",
          params: { threadId: THREAD, turn: { id: "turn-1", status: "completed", items: [call] } },
        }),
    ],
  ])("fails a turn when %s it", async (_what, tell) => {
    const codex = fakeCodex({ onTurn: ({ child }) => tell(child) });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(session.runTurn({ prompt: "x", onToolUse: vi.fn() })).rejects.toMatchObject(FAILURE);
    expect(session.closed).toBe(true);
  });

  it("fails a turn whose acknowledgement lists it", async () => {
    const codex = fakeCodex({
      onRequest(message, { child }) {
        if (message.method !== "turn/start") return false;
        write(child, { id: message.id, result: { turn: { id: "turn-1", status: "completed", items: [call] } } });
        return true;
      },
    });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(session.runTurn({ prompt: "x", onToolUse: vi.fn() })).rejects.toMatchObject(FAILURE);
    expect(session.closed).toBe(true);
  });

  it("fails an isolated run", async () => {
    const child = makeFakeChild({ exitOnKill: true });
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child), onToolUse: vi.fn() });
    write(child, { type: "item.started", item: { ...call, type: "mcp_tool_call" } });
    await expect(run).rejects.toMatchObject(FAILURE);
  });
});

describe("a tool call that nests too deep to be copied", () => {
  it("is no trouble to a turn whose host takes no tool calls", async () => {
    const codex = fakeCodex({
      onTurn(server) {
        const { id: _id, ...unnamed } = call;
        for (const method of ["item/started", "item/completed"]) {
          write(server.child, { method, params: { threadId: THREAD, turnId: "turn-1", item: unnamed } });
        }
        server.say("Done");
        server.endTurn();
      },
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn })).resolves.toMatchObject({
      text: "Done",
    });
  });
});
