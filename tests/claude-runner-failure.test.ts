/** What a failure of the runner's own code does to a Claude turn and its CLI. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { assistant, EXECUTABLE, makeFakeQuery, result, startSession } from "./helpers/fake-claude.js";

const fault = vi.hoisted((): { on?: "handle" | "finish"; error: Error } => ({ error: new Error("bad state") }));

vi.mock("../src/claude/messages.js", async (original) => {
  const { createClaudeTurnReader, ...others } = await original<typeof import("../src/claude/messages.js")>();
  return {
    ...others,
    createClaudeTurnReader(...given: Parameters<typeof createClaudeTurnReader>) {
      const reader = createClaudeTurnReader(...given);
      const { handle, finish } = reader;
      return Object.assign(reader, {
        handle(message: unknown) {
          if (fault.on === "handle") throw fault.error;
          handle(message);
        },
        finish() {
          if (fault.on === "finish") throw fault.error;
          return finish();
        },
      });
    },
  };
});

afterEach(() => {
  delete fault.on;
});

const FAILURE = { name: "ProviderTurnError", provider: "claude", code: "internal_error", cause: fault.error };

describe("a Claude turn the runner fails on", () => {
  it("rejects with the reason when a tool's input nests too deep to be copied for the host", async () => {
    let input: unknown[] = [];
    for (let depth = 0; depth < 100_000; depth += 1) input = [input];
    const query = makeFakeQuery();
    const session = await startSession(query);
    const turn = session.runTurn({ prompt: "go", onToolUse: vi.fn() });
    query.emit({
      ...assistant(""),
      message: { content: [{ type: "tool_use", id: "call-1", name: "Docs", input: { deep: input } }] },
    });
    await expect(turn).rejects.toMatchObject({ ...FAILURE, cause: expect.any(Error) });
    expect(session.closed).toBe(true);
  });

  it.each([
    ["as it reads a message", "handle"],
    ["as it settles the turn", "finish"],
  ] as const)("rejects with the reason and stops the CLI, when it fails %s", async (_when, on) => {
    const query = makeFakeQuery();
    const child = makeFakeChild({ exitOnKill: true });
    const session = await startSession(query, { spawnFn: fakeSpawn(child) });
    query.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    const reasons: Error[] = [];
    session.onClose((error) => reasons.push(error));
    fault.on = on;
    const turn = session.runTurn({ prompt: "go" });
    query.emit(assistant("Done."));
    query.emit(result("Done."));
    await expect(turn).rejects.toMatchObject(FAILURE);
    expect(reasons).toEqual([expect.objectContaining(FAILURE)]);
    await vi.waitFor(() => expect(child.signalCode).not.toBeNull());
    await session.close();
    // Closed for good, and the host can still read why.
    await expect(session.runTurn({ prompt: "more" })).rejects.toMatchObject({ code: "closed", cause: FAILURE });
  });
});
