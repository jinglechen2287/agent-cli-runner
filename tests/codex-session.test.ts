import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexAppServerSession, runCodex } from "../src/index.js";
import { advance, fakeClock, playOut, rest, watch } from "./helpers/clock.js";
import { fakeCodex, tick, THREAD, type FakeCodex } from "./helpers/fake-codex.js";

afterEach(() => vi.useRealTimers());

const cwd = "/tmp/project";
/** Answers every turn with "Done" and its number. */
const answering = (codex: FakeCodex): void => codex.reply(codex.turnId.replace("turn-", "Done "));
const turnParams = (codex: FakeCodex) => codex.method("turn/start").map(({ params }) => params);

describe("a Codex session's thread and turns", () => {
  it("opens a thread once and reuses it for sequential turns", async () => {
    const codex = fakeCodex({ model: "gpt-initial", onTurn: answering, exitOnKill: false });
    const session = await createCodexAppServerSession({
      cwd,
      model: "gpt-initial",
      appendSystemPrompt: "project rules",
      dangerouslyBypassApprovalsAndSandbox: true,
      spawnFn: codex.spawnFn,
    });
    const first = await session.runTurn({ prompt: "one", model: "gpt-one", serviceTier: "priority" });
    const second = await session.runTurn({
      prompt: "two",
      model: "gpt-two",
      effort: "medium",
      serviceTier: null,
    });

    expect(session.threadId).toBe(THREAD);
    expect(session.closed).toBe(false);
    expect(first).toMatchObject({ text: "Done 1", sessionId: THREAD });
    expect(second).toMatchObject({ text: "Done 2", sessionId: THREAD });
    expect(codex.methods).toEqual(["initialize", "initialized", "thread/start", "turn/start", "turn/start"]);
    expect(turnParams(codex)).toEqual([
      expect.objectContaining({ threadId: THREAD, model: "gpt-one", serviceTier: "priority" }),
      expect.objectContaining({ threadId: THREAD, model: "gpt-two", effort: "medium", serviceTier: null }),
    ]);
    expect(codex.child.kill).not.toHaveBeenCalled();

    const closing = watch(session.close());
    await Promise.resolve();
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(closing.settled).toBe(false);
    codex.exit();
    await closing.promise;
  });

  it("resumes a thread only once before running later turns", async () => {
    const codex = fakeCodex({ onTurn: answering });
    const session = await createCodexAppServerSession({
      cwd,
      resumeSessionId: "thread-resumed",
      spawnFn: codex.spawnFn,
    });
    await session.runTurn({ prompt: "one" });
    await session.runTurn({ prompt: "two" });
    expect(codex.methods).toEqual(["initialize", "initialized", "thread/resume", "turn/start", "turn/start"]);
    await session.close();
  });

  it("forwards a per-turn sandboxPolicy override in turn/start", async () => {
    const codex = fakeCodex({ onTurn: answering });
    const session = await createCodexAppServerSession({
      cwd,
      dangerouslyBypassApprovalsAndSandbox: true,
      spawnFn: codex.spawnFn,
    });
    await session.runTurn({ prompt: "plan it", sandboxPolicy: { type: "readOnly", networkAccess: true } });
    await session.runTurn({ prompt: "build it", sandboxPolicy: { type: "dangerFullAccess" } });
    await session.runTurn({ prompt: "no override" });

    const [plan, build, plain] = turnParams(codex);
    expect(plan).toMatchObject({ threadId: THREAD, sandboxPolicy: { type: "readOnly", networkAccess: true } });
    expect(build).toMatchObject({ threadId: THREAD, sandboxPolicy: { type: "dangerFullAccess" } });
    expect(plain).not.toHaveProperty("sandboxPolicy");
    await session.close();
  });

  it("takes the next turn after refusing one whose options can't be copied", async () => {
    const codex = fakeCodex({ onTurn: answering });
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    const sandboxPolicy = new Proxy({ type: "readOnly" as const }, {});
    await expect(session.runTurn({ prompt: "one", sandboxPolicy })).rejects.toMatchObject({
      name: "CodexTurnError",
      kind: "invalid_request",
    });
    await expect(session.runTurn({ prompt: "two" })).resolves.toMatchObject({ text: "Done 1" });
    await session.close();
  });

  it("moves one turn to turnCwd and returns the next to the session cwd", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        // The first turn fails: the cwd still has to come back afterwards.
        if (message.method !== "turn/start" || server.turnId !== "turn-1") return false;
        server.ackTurn(message.id, "turn-1", "failed");
        return true;
      },
      onTurn: answering,
    });
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    await expect(session.runTurn({ prompt: "draw it", turnCwd: "/tmp/canvas" })).rejects.toMatchObject({
      name: "CodexTurnError",
    });
    await session.runTurn({ prompt: "draw more", turnCwd: "/tmp/canvas" });
    await session.runTurn({ prompt: "build it" });
    expect(turnParams(codex).map((params) => params?.cwd)).toEqual([
      resolve("/tmp/canvas"),
      resolve("/tmp/canvas"),
      resolve(cwd),
    ]);
    await session.close();
  });

  it.each([
    ["thread/start", {}],
    ["thread/resume", { resumeSessionId: "thread-old" }],
  ])("sends config overrides on %s", async (method, options) => {
    const config = { mcp_servers: { "agent-remote": { url: "http://127.0.0.1:1/mcp" } } };
    const codex = fakeCodex();
    const session = await createCodexAppServerSession({ cwd, config, ...options, spawnFn: codex.spawnFn });
    expect(codex.params(method)).toMatchObject({ cwd: resolve(cwd), config });
    await session.close();
  });

  it("leaves config out of the thread request when none is given", async () => {
    const codex = fakeCodex();
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    expect(codex.params("thread/start")).not.toHaveProperty("config");
    await session.close();
  });
});

describe("opening a Codex session", () => {
  it("resolves a relative cwd once, for the process, the thread, its turns and the host", async () => {
    const codex = fakeCodex({ onTurn: answering });
    const session = await createCodexAppServerSession({ cwd: "some/project", spawnFn: codex.spawnFn });
    const absolute = resolve("some/project");
    expect(session.cwd).toBe(absolute);
    await runCodex({ prompt: "one", cwd: "some/project", appServerSession: session });
    expect(codex.spawnFn.mock.calls[0]?.[2]).toMatchObject({ cwd: absolute });
    expect(codex.params("thread/start")).toMatchObject({ cwd: absolute });
    expect(codex.params("turn/start")).toMatchObject({ cwd: absolute });
    await session.close();
  });

  it("runs a turn that says it doesn't bypass approvals, which is no change to the thread", async () => {
    const codex = fakeCodex({ onTurn: answering });
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    await expect(
      runCodex({ prompt: "one", cwd, appServerSession: session, dangerouslyBypassApprovalsAndSandbox: false }),
    ).resolves.toMatchObject({ exitCode: 0 });
    await session.close();
  });

  it("starts nothing for a signal that has already fired", async () => {
    const { spawnFn } = fakeCodex();
    await expect(createCodexAppServerSession({ cwd, signal: AbortSignal.abort(), spawnFn })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it.each(["initialize", "thread/start"])(
    "stops when aborted while %s is unanswered, once app-server has exited",
    async (stuck) => {
      const controller = new AbortController();
      const codex = fakeCodex({ exitOnKill: false, onRequest: ({ method }) => method === stuck });
      const opening = watch(createCodexAppServerSession({ cwd, signal: controller.signal, spawnFn: codex.spawnFn }));
      await codex.received(stuck);
      controller.abort();
      await rest();
      expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
      expect(opening.settled).toBe(false);
      codex.exit();
      await expect(opening.promise).rejects.toMatchObject({ name: "AbortError" });
    },
  );

  it("stays open when the signal fires after opening", async () => {
    const controller = new AbortController();
    const codex = fakeCodex({ onTurn: answering });
    const session = await createCodexAppServerSession({ cwd, signal: controller.signal, spawnFn: codex.spawnFn });
    controller.abort();
    await expect(session.runTurn({ prompt: "one" })).resolves.toMatchObject({ text: "Done 1" });
    await session.close();
  });
});

describe("a Codex session's end", () => {
  it("marks the session closed and notifies its owner when app-server exits", async () => {
    const codex = fakeCodex();
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    const onClose = vi.fn();
    session.onClose(onClose);
    codex.exit(9);
    await tick();
    expect(session.closed).toBe(true);
    expect(onClose).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("exited with code 9"),
      }),
    );
    await expect(session.runTurn({ prompt: "after crash" })).rejects.toThrow("session is closed");
  });

  it("tells the running turn how app-server exited, though the host closes the session as it hears of it", async () => {
    const codex = fakeCodex();
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    let reason: Error | undefined;
    session.onClose((error) => {
      reason = error;
      void session.close();
    });
    const failure = session.runTurn({ prompt: "one" }).catch((error: unknown) => error);
    await codex.received("turn/start");
    await rest();
    codex.exit(9);
    expect(await failure).toMatchObject({ code: "process_exited", exitCode: 9 });
    expect(await failure).toBe(reason);
  });

  it("reports no web call it still held for a page's address when the session closes", async () => {
    const codex = fakeCodex({ onTurn: () => {} });
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    const onToolUse = vi.fn();
    const turn = watch(session.runTurn({ prompt: "go", onToolUse }));
    await vi.waitFor(() => expect(codex.methods).toContain("turn/start"));
    codex.itemStarted({ type: "webSearch", id: "w1", query: "" });
    await rest();
    await session.close();
    await expect(turn.promise).rejects.toMatchObject({ code: "session_closed" });
    expect(onToolUse).not.toHaveBeenCalled();
  });

  it("stops the app-server when its input breaks", async () => {
    fakeClock();
    const codex = fakeCodex();
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    const onClose = vi.fn();
    session.onClose(onClose);
    const turn = session.runTurn({ prompt: "one" });
    const failure = turn.catch((error: unknown) => error);
    await codex.received("turn/start");
    codex.child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    const error = await playOut(failure);
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(error).toMatchObject({ name: "CodexTurnError", code: "process_exited" });
    expect(onClose.mock.calls).toEqual([[error]]);
    await session.close();
  });

  it("refuses to open when app-server exits right after opening the thread", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "thread/start") return false;
        server.respond(message.id, { thread: { id: THREAD } });
        server.exit(9);
        return true;
      },
    });
    await expect(createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
      code: "process_exited",
      exitCode: 9,
    });
  });

  it("force-kills app-server when graceful close does not exit", async () => {
    fakeClock();
    const codex = fakeCodex({ exitOnKill: false });
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    const closing = watch(session.close());
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
    await advance(2_100);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(closing.settled).toBe(false);
    await advance(2_100);
    expect(closing.settled).toBe(true);
  });

  it("gives a close made from an onClose handler the promise of the close that fired it", async () => {
    const codex = fakeCodex();
    const session = await createCodexAppServerSession({ cwd, spawnFn: codex.spawnFn });
    let inner: Promise<void> | undefined;
    session.onClose(() => {
      inner = session.close();
    });
    const outer = session.close();
    expect(inner).toBe(outer);
    await outer;
  });
});
