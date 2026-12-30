import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AbortError, TimeoutError } from "../src/errors.js";
import { deleteOpencodeSession, forkOpencodeSession } from "../src/opencode/fork.js";
import { createOpencodeSession } from "../src/opencode/session.js";
import { FORK, fakeOpencode, SESSION } from "./helpers/fake-opencode.js";

describe("forkOpencodeSession", () => {
  it("copies a session into a new one that is kept", async () => {
    const opencode = fakeOpencode();
    const id = await forkOpencodeSession(SESSION, { cwd: "/tmp/project", spawnFn: opencode.spawnFn });
    expect(id).toBe(FORK);
    expect(opencode.method("session/fork")[0]?.params).toEqual({
      sessionId: SESSION,
      cwd: resolve("/tmp/project"),
      mcpServers: [],
    });
    expect(opencode.method("session/close")[0]?.params).toEqual({ sessionId: FORK });
    expect(opencode.method("session/delete")).toHaveLength(0);
    expect(opencode.child.kill).toHaveBeenCalled();
  });

  it("refuses a source with a turn running in this process", async () => {
    const source = fakeOpencode();
    const session = await createOpencodeSession({ cwd: "/tmp/project", spawnFn: source.spawnFn });
    const turn = session.runTurn({ prompt: "busy" });
    turn.catch(() => {});
    try {
      const forker = fakeOpencode();
      await expect(
        forkOpencodeSession(SESSION, { cwd: "/tmp/project", spawnFn: forker.spawnFn }),
      ).rejects.toMatchObject({ code: "session_busy" });
      expect(forker.requests).toHaveLength(0);
    } finally {
      await session.close();
    }
  });

  it("holds the source while it forks, so a turn can't start on it meanwhile", async () => {
    const source = fakeOpencode();
    const session = await createOpencodeSession({ cwd: "/tmp/project", spawnFn: source.spawnFn });
    let answerFork: (() => void) | undefined;
    const forker = fakeOpencode({
      onRequest(message, fake) {
        if (message.method !== "session/fork") return false;
        answerFork = () => fake.respond(message.id, { sessionId: FORK, configOptions: [] });
        return true;
      },
    });
    try {
      const forking = forkOpencodeSession(SESSION, { cwd: "/tmp/project", spawnFn: forker.spawnFn });
      await vi.waitFor(() => expect(answerFork).toBeDefined());
      await expect(session.runTurn({ prompt: "now" })).rejects.toMatchObject({ code: "session_busy" });
      answerFork!();
      expect(await forking).toBe(FORK);
    } finally {
      await session.close();
    }
  });

  it("stops a fork the caller aborts once OpenCode has started", async () => {
    const forker = fakeOpencode({ onRequest: (message) => message.method === "session/fork" });
    const controller = new AbortController();
    const forking = forkOpencodeSession(SESSION, {
      cwd: "/tmp/project",
      spawnFn: forker.spawnFn,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(forker.method("session/fork")).toHaveLength(1));
    controller.abort();
    await expect(forking).rejects.toBeInstanceOf(AbortError);
    expect(forker.child.kill).toHaveBeenCalled();
  });

  it("returns a copy that was already known when the caller aborted", async () => {
    const controller = new AbortController();
    const forker = fakeOpencode({
      onRequest(message, fake) {
        if (message.method !== "session/close") return false;
        controller.abort();
        fake.respond(message.id, {});
        return true;
      },
    });
    expect(
      await forkOpencodeSession(SESSION, { cwd: "/tmp/project", spawnFn: forker.spawnFn, signal: controller.signal }),
    ).toBe(FORK);
    expect(controller.signal.aborted).toBe(true);
    expect(forker.child.kill).toHaveBeenCalled();
  });

  it("hands OpenCode an absolute folder", async () => {
    const opencode = fakeOpencode();
    await forkOpencodeSession(SESSION, { cwd: "project", spawnFn: opencode.spawnFn });
    expect(opencode.method("session/fork")[0]?.params).toMatchObject({ cwd: resolve("project") });
  });

  it("refuses an OpenCode that cannot fork", async () => {
    const opencode = fakeOpencode({ without: ["fork"] });
    await expect(
      forkOpencodeSession(SESSION, { cwd: "/tmp/project", spawnFn: opencode.spawnFn }),
    ).rejects.toMatchObject({ code: "fork_unsupported" });
  });
});

describe("deleteOpencodeSession", () => {
  it("deletes a saved session", async () => {
    const opencode = fakeOpencode();
    await deleteOpencodeSession(SESSION, { cwd: "/tmp/project", spawnFn: opencode.spawnFn });
    expect(opencode.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION });
  });
});

describe.each([
  { name: "forkOpencodeSession", call: forkOpencodeSession, method: "session/fork" },
  { name: "deleteOpencodeSession", call: deleteOpencodeSession, method: "session/delete" },
])("the time limit of $name", ({ call, method }) => {
  it("starts nothing with none left", async () => {
    const opencode = fakeOpencode();
    await expect(
      call(SESSION, { cwd: "/tmp/project", spawnFn: opencode.spawnFn, timeoutMs: 0 }),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(opencode.requests).toHaveLength(0);
  });

  it("stops an OpenCode that doesn't answer in time", async () => {
    const opencode = fakeOpencode({ onRequest: (message) => message.method === method });
    await expect(
      call(SESSION, { cwd: "/tmp/project", spawnFn: opencode.spawnFn, timeoutMs: 100 }),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(opencode.method(method)).toHaveLength(1);
    expect(opencode.child.kill).toHaveBeenCalled();
  });
});
