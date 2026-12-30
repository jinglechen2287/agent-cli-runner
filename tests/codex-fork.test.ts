import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortError, forkCodexThread, TimeoutError } from "../src/index.js";
import { fakeClock, playOut, rest } from "./helpers/clock.js";
import { fakeCodex, FORK, type FakeCodex } from "./helpers/fake-codex.js";
import type { RpcMessage } from "./helpers/fake-child.js";

afterEach(() => vi.useRealTimers());

/** An app-server whose answer to one method `handle` gives, or withholds. */
const onMethod = (method: string, handle: (codex: FakeCodex, message: RpcMessage) => void = () => {}) =>
  fakeCodex({
    onRequest(message, codex) {
      if (message.method !== method) return false;
      handle(codex, message);
      return true;
    },
  });

describe("lasting Codex forks", () => {
  const source = "codex-source";
  const cwd = "/work";

  it("forks the thread to be kept, answers its id, and closes the app-server", async () => {
    const codex = fakeCodex();
    await expect(forkCodexThread(source, { cwd, executablePath: "/bin/codex", spawnFn: codex.spawnFn })).resolves.toBe(
      FORK,
    );
    expect(codex.spawnFn).toHaveBeenCalledWith(
      "/bin/codex",
      ["app-server", "--stdio"],
      expect.objectContaining({ cwd: resolve("/work") }),
    );
    expect(codex.params("thread/fork")).toEqual({
      threadId: "codex-source",
      cwd: resolve("/work"),
      ephemeral: false,
      excludeTurns: true,
    });
    expect(codex.child.kill).toHaveBeenCalled();
  });

  it("sends app-server an absolute folder", async () => {
    const codex = fakeCodex();
    await forkCodexThread(source, { cwd: "some/project", spawnFn: codex.spawnFn });
    expect(codex.spawnFn.mock.calls[0]?.[2]).toMatchObject({ cwd: resolve("some/project") });
    expect(codex.params("thread/fork")).toMatchObject({ cwd: resolve("some/project") });
  });

  it("rejects, closing the app-server, when the fork fails or names no thread", async () => {
    const failing = onMethod("thread/fork", (codex, { id }) =>
      codex.fail(id, { code: -32600, message: "no rollout found" }),
    );
    await expect(forkCodexThread(source, { cwd, spawnFn: failing.spawnFn })).rejects.toThrow("no rollout found");
    expect(failing.child.kill).toHaveBeenCalled();

    const nameless = onMethod("thread/fork", (codex, { id }) => codex.respond(id, { thread: {} }));
    await expect(forkCodexThread(source, { cwd, spawnFn: nameless.spawnFn })).rejects.toThrow(/thread id/);
    expect(nameless.child.kill).toHaveBeenCalled();
  });

  it("rejects a fork that answers with the thread it was to copy", async () => {
    const same = onMethod("thread/fork", (codex, { id }) =>
      codex.respond(id, { thread: { id: source.toUpperCase() } }),
    );
    await expect(forkCodexThread(source, { cwd, spawnFn: same.spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
      code: "fork_failed",
    });
    expect(same.child.kill).toHaveBeenCalled();
  });

  it("answers the copy's id when it is aborted once Codex has made it", async () => {
    const controller = new AbortController();
    const codex = onMethod("thread/fork", (server, { id }) => {
      // Heard after the runner has, and before it gets to act on it.
      server.child.stdout.on("data", () => controller.abort());
      server.respond(id, { thread: { id: FORK } });
    });
    await expect(forkCodexThread(source, { cwd, signal: controller.signal, spawnFn: codex.spawnFn })).resolves.toBe(
      FORK,
    );
    expect(controller.signal.aborted).toBe(true);
    expect(codex.child.kill).toHaveBeenCalled();
  });

  it("stops at its deadline", async () => {
    fakeClock();
    const hung = onMethod("thread/fork");
    await expect(
      playOut(forkCodexThread(source, { cwd, timeoutMs: 20, spawnFn: hung.spawnFn })),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(hung.child.kill).toHaveBeenCalled();
  });

  it("gives starting the app-server and forking one deadline between them", async () => {
    fakeClock();
    const slow = fakeCodex({
      onRequest(message, codex) {
        if (message.id === undefined) return false;
        const answer = message.method === "initialize" ? {} : { thread: { id: "late" } };
        setTimeout(() => codex.respond(message.id, answer), 70);
        return true;
      },
    });
    await expect(
      playOut(forkCodexThread(source, { cwd, timeoutMs: 100, spawnFn: slow.spawnFn })),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(slow.methods).toContain("thread/fork");
    expect(slow.child.kill).toHaveBeenCalled();
  });

  it("stops at once when aborted while the app-server starts", async () => {
    // The clock stands still: the abort ends it, not the start's own timeout.
    fakeClock();
    const starting = onMethod("initialize");
    const controller = new AbortController();
    const forking = forkCodexThread(source, {
      cwd,
      timeoutMs: 5_000,
      signal: controller.signal,
      spawnFn: starting.spawnFn,
    });
    await rest();
    expect(starting.methods).toEqual(["initialize"]);
    controller.abort();
    await expect(forking).rejects.toBeInstanceOf(AbortError);
    expect(starting.child.kill).toHaveBeenCalled();
  });

  it("stops when aborted, before or during the fork", async () => {
    const hung = onMethod("thread/fork");
    const controller = new AbortController();
    const forking = forkCodexThread(source, { cwd, signal: controller.signal, spawnFn: hung.spawnFn });
    await hung.received("thread/fork");
    controller.abort();
    await expect(forking).rejects.toBeInstanceOf(AbortError);
    expect(hung.child.kill).toHaveBeenCalled();

    const unused = fakeCodex();
    await expect(
      forkCodexThread(source, { cwd, signal: AbortSignal.abort(), spawnFn: unused.spawnFn }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(unused.spawnFn).not.toHaveBeenCalled();
  });
});
