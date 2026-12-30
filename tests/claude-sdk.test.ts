import { afterEach, expect, it, vi } from "vitest";
import type * as Runner from "../src/index.js";
import { EXECUTABLE, makeFakeQuery, result } from "./helpers/fake-claude.js";

const SDK = "@anthropic-ai/claude-agent-sdk";
const options = { cwd: "/tmp/project", executablePath: EXECUTABLE };

/** The library as a host first loads it. */
const load = (): Promise<typeof Runner> => {
  vi.resetModules();
  return import("../src/index.js");
};

afterEach(() => vi.doUnmock(SDK));

it("loads the Agent SDK once a session needs it, and runs its query()", async () => {
  const fake = makeFakeQuery();
  let loads = 0;
  vi.doMock(SDK, () => {
    loads += 1;
    return { query: fake.queryFn };
  });
  const { createClaudeSession } = await load();
  expect(loads).toBe(0);
  const session = await createClaudeSession(options);
  expect(loads).toBe(1);
  const turn = session.runTurn({ prompt: "go" });
  fake.emit(result("Done."));
  await expect(turn).resolves.toMatchObject({ text: "Done." });
  await session.close();
});

it("rejects with a typed error when the Agent SDK can't be loaded", async () => {
  vi.doMock(SDK, () => {
    throw new Error("no such package");
  });
  const { createClaudeSession, forkClaudeSession } = await load();
  const failure = { name: "ProviderTurnError", provider: "claude", cause: expect.any(Error) };
  await expect(createClaudeSession(options)).rejects.toMatchObject(failure);
  await expect(forkClaudeSession("s1", { cwd: "/tmp/project" })).rejects.toMatchObject(failure);
});
