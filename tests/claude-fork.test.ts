import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => ({
  forkSession: vi.fn(async (_id: string, _options?: { dir?: string }) => ({ sessionId: "claude-fork" })),
  deleteSession: vi.fn(async (_id: string, _options?: { dir?: string }) => {}),
}));
/** Runs while the Agent SDK is being loaded. */
let whileLoading = (): void => {};
vi.mock("../src/claude/sdk.js", async (original) => {
  const { loadClaudeSdk } = await original<typeof import("../src/claude/sdk.js")>();
  return {
    async loadClaudeSdk() {
      const loaded = await loadClaudeSdk();
      whileLoading();
      return loaded;
    },
  };
});
vi.mock("@anthropic-ai/claude-agent-sdk", async (original) => ({
  ...(await original<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  forkSession: sdk.forkSession,
  deleteSession: sdk.deleteSession,
}));

import { deleteClaudeSession, forkClaudeSession } from "../src/index.js";
import { rest } from "./helpers/clock.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { closingSession, EXECUTABLE, makeFakeQuery, result, startSession } from "./helpers/fake-claude.js";

describe("lasting Claude forks", () => {
  it("copies the session kept for the directory, and answers the copy's id", async () => {
    await expect(forkClaudeSession("claude-source", { cwd: "/work" })).resolves.toBe("claude-fork");
    expect(sdk.forkSession).toHaveBeenCalledWith("claude-source", { dir: resolve("/work") });
  });

  it("deletes a session kept for the directory", async () => {
    await deleteClaudeSession("claude-fork", { cwd: "/work" });
    expect(sdk.deleteSession).toHaveBeenCalledWith("claude-fork", { dir: resolve("/work") });
  });

  it("refuses to delete a session with a turn running here, and deletes it once the turn is over", async () => {
    const id = "33333333-3333-4333-8333-333333333333";
    const fake = makeFakeQuery();
    const session = await startSession(fake, { newSessionId: id });
    const turn = session.runTurn({ prompt: "one" });
    sdk.deleteSession.mockClear();
    await expect(deleteClaudeSession(id, { cwd: "/tmp/proj" })).rejects.toMatchObject({
      name: "ProviderTurnError",
      provider: "claude",
      kind: "invalid_request",
      code: "session_busy",
    });
    expect(sdk.deleteSession.mock.calls).toEqual([]);
    fake.emit(result("done"));
    await turn;
    await deleteClaudeSession(id, { cwd: "/tmp/proj" });
    expect(sdk.deleteSession).toHaveBeenCalledWith(id, { dir: resolve("/tmp/proj") });
    await session.close();
  });

  it("starts no turn on a session, and opens none, while it is being deleted", async () => {
    const id = "44444444-4444-4444-8444-444444444444";
    const resumed = { newSessionId: undefined, resumeSessionId: id };
    const fake = makeFakeQuery();
    const session = await startSession(fake, resumed);
    let deleted = (): void => {};
    sdk.deleteSession.mockClear();
    sdk.deleteSession.mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          deleted = done;
        }),
    );
    const deleting = deleteClaudeSession(id, { cwd: "/tmp/proj" });
    await vi.waitFor(() => expect(sdk.deleteSession).toHaveBeenCalled());
    const busy = { name: "ProviderTurnError", code: "session_busy" };
    await expect(session.runTurn({ prompt: "one" })).rejects.toMatchObject(busy);
    await expect(startSession(makeFakeQuery(), resumed)).rejects.toMatchObject(busy);
    deleted();
    await deleting;
    const turn = session.runTurn({ prompt: "two" });
    await fake.waitForPrompt(1);
    expect(fake.prompts).toEqual(["two"]);
    fake.emit(result("done"));
    await turn;
    await session.close();
  });

  it("runs one turn at a time on a session that is open twice", async () => {
    const id = "66666666-6666-4666-8666-666666666666";
    const resumed = { newSessionId: undefined, resumeSessionId: id };
    const [first, second] = [makeFakeQuery(), makeFakeQuery()];
    const [one, two] = [await startSession(first, resumed), await startSession(second, resumed)];
    const turn = one.runTurn({ prompt: "one" });
    await expect(two.runTurn({ prompt: "two" })).rejects.toMatchObject({ code: "session_busy" });
    first.emit(result("done"));
    await turn;
    const next = two.runTurn({ prompt: "two" });
    second.emit(result("done too"));
    await expect(next).resolves.toMatchObject({ text: "done too" });
    await Promise.all([one.close(), two.close()]);
  });

  it("waits for a session that is closing, so a host can go on from it or delete it at once", async () => {
    const id = "77777777-7777-4777-8777-777777777777";
    const [fake, next] = [makeFakeQuery(), makeFakeQuery()];
    const child = makeFakeChild();
    const session = await startSession(fake, { newSessionId: id, spawnFn: fakeSpawn(child) });
    fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    const work: Array<Promise<unknown>> = [];
    const done: string[] = [];
    session.onClose(() => {
      work.push(
        startSession(next, { newSessionId: undefined, resumeSessionId: id }).then(async (resumed) => {
          done.push("resumed");
          const turn = resumed.runTurn({ prompt: "and now" });
          next.emit(result("on it"));
          expect((await turn).text).toBe("on it");
          await resumed.close();
        }),
      );
    });
    const turn = session.runTurn({ prompt: "one" });
    turn.catch(() => {});
    const closed = session.close();
    await rest();
    expect(done).toEqual([]);
    child.exit(0);
    child.closePipes();
    await closed;
    await Promise.all(work);
    expect(done).toEqual(["resumed"]);
    await deleteClaudeSession(id, { cwd: "/tmp/proj" });
    expect(sdk.deleteSession).toHaveBeenCalledWith(id, { dir: resolve("/tmp/proj") });
  });

  it("stops waiting for a session that is closing once the delete is aborted", async () => {
    const id = "99999999-9999-4999-8999-999999999999";
    const old = await closingSession(id);
    sdk.deleteSession.mockClear();
    const controller = new AbortController();
    const deleting = deleteClaudeSession(id, { cwd: "/tmp/proj", signal: controller.signal });
    controller.abort();
    await expect(deleting).rejects.toMatchObject({ name: "AbortError" });
    expect(sdk.deleteSession.mock.calls).toEqual([]);
    await old.exit();
    await deleteClaudeSession(id, { cwd: "/tmp/proj" });
    expect(sdk.deleteSession).toHaveBeenCalledOnce();
  });

  it.each(["right after the call", "while the Agent SDK loads"])(
    "deletes nothing when it is aborted %s, and lets go of the session",
    async (when) => {
      const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      sdk.deleteSession.mockClear();
      const controller = new AbortController();
      if (when === "while the Agent SDK loads") whileLoading = () => controller.abort();
      const deleting = deleteClaudeSession(id, { cwd: "/tmp/proj", signal: controller.signal });
      if (when === "right after the call") controller.abort();
      await expect(deleting).rejects.toMatchObject({ name: "AbortError" });
      whileLoading = () => {};
      expect(sdk.deleteSession.mock.calls).toEqual([]);
      await deleteClaudeSession(id, { cwd: "/tmp/proj" });
      expect(sdk.deleteSession).toHaveBeenCalledOnce();
    },
  );

  it("refuses to delete a session that is still being opened", async () => {
    const id = "88888888-8888-4888-8888-888888888888";
    const old = await closingSession(id);
    sdk.deleteSession.mockClear();
    // Both wait for the old session to go, and the delete is first in line.
    const refused = expect(deleteClaudeSession(id, { cwd: "/tmp/proj" })).rejects.toMatchObject({
      code: "session_busy",
    });
    const opening = startSession(makeFakeQuery(), { newSessionId: undefined, resumeSessionId: id });
    await old.exit();
    await refused;
    expect(sdk.deleteSession).not.toHaveBeenCalled();
    await (await opening).close();
  });

  it.each([
    ["fork", () => forkClaudeSession("claude-source", { cwd: "/work" }), sdk.forkSession],
    ["delete", () => deleteClaudeSession("claude-source", { cwd: "/work" }), sdk.deleteSession],
  ])("rejects with a typed error when the Agent SDK can't %s", async (_name, work, mocked) => {
    const cause = new Error("Session claude-source not found");
    mocked.mockRejectedValueOnce(cause);
    await expect(work()).rejects.toMatchObject({ name: "ProviderTurnError", provider: "claude", cause });
  });

  it("copies a session with a turn running", async () => {
    const id = "55555555-5555-4555-8555-555555555555";
    const fake = makeFakeQuery();
    const session = await startSession(fake, { newSessionId: id });
    const turn = session.runTurn({ prompt: "one" });
    await expect(forkClaudeSession(id, { cwd: "/tmp/proj" })).resolves.toBe("claude-fork");
    fake.emit(result("done"));
    await turn;
    await session.close();
  });

  it("looks for a session of a relative directory where its session ran", async () => {
    await forkClaudeSession("claude-source", { cwd: "some/project" });
    await deleteClaudeSession("claude-fork", { cwd: "some/project" });
    expect(sdk.forkSession).toHaveBeenLastCalledWith("claude-source", { dir: resolve("some/project") });
    expect(sdk.deleteSession).toHaveBeenLastCalledWith("claude-fork", { dir: resolve("some/project") });
  });
});
