/** What a failure of the runner's own code does to a turn and its app-server. */
import { describe, expect, it, vi } from "vitest";
import { createCodexAppServerClient, createCodexAppServerSession, runCodex } from "../src/index.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { fakeCodex } from "./helpers/fake-codex.js";

const broken = new Error("bad state");

vi.mock("../src/codex/turn-events.js", async (original) => {
  const { createCodexTurnEvents } = await original<typeof import("../src/codex/turn-events.js")>();
  return {
    createCodexTurnEvents(options: Parameters<typeof createCodexTurnEvents>[0]) {
      const events = createCodexTurnEvents(options);
      return {
        ...events,
        report() {
          throw broken;
        },
        flush() {
          throw broken;
        },
      };
    },
  };
});

vi.mock("../src/codex/items.js", async (original) => ({
  ...(await original<typeof import("../src/codex/items.js")>()),
  codexTokenUsage() {
    throw broken;
  },
}));

const FAILURE = { name: "CodexTurnError", code: "internal_error", cause: broken };

describe("a turn whose event the runner fails on", () => {
  it("rejects with the reason, and closes the session", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.say("Hello") });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    const onClose = vi.fn();
    session.onClose(onClose);
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject(FAILURE);
    expect(onClose.mock.calls).toEqual([[expect.objectContaining(FAILURE)]]);
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("is interrupted on a client that a host passed, which stays open", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.say("Hello") });
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", appServerClient: client })).rejects.toMatchObject(FAILURE);
    expect(codex.methods).toContain("turn/interrupt");
    expect(codex.child.kill).not.toHaveBeenCalled();
    client.close();
  });
});

describe("an isolated run whose output the runner fails on", () => {
  const usage = JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });

  it("rejects with the reason, and stops the process", async () => {
    const child = makeFakeChild({ exitOnKill: true });
    const onAssistantText = vi.fn();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child), onAssistantText });
    child.stdout.write(`${usage}\n`);
    child.stdout.write(
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "After" } })}\n`,
    );
    await expect(run).rejects.toMatchObject(FAILURE);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(onAssistantText).not.toHaveBeenCalled();
  });

  it("rejects with the reason when it is the last line, which nothing ends", async () => {
    const child = makeFakeChild();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child) });
    child.stdout.end(usage);
    await new Promise((resolve) => child.stdout.once("end", resolve));
    child.exit(0);
    child.closePipes();
    await expect(run).rejects.toMatchObject(FAILURE);
  });
});
