import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCodexAppServerSession,
  type CodexAppServerSession,
  type CreateCodexAppServerSessionOptions,
} from "../src/index.js";
import { fakeClock, playOut } from "./helpers/clock.js";
import { fakeCodex, THREAD, tick, type FakeCodex, type FakeCodexOptions } from "./helpers/fake-codex.js";
import type { RpcMessage } from "./helpers/fake-child.js";

afterEach(() => vi.useRealTimers());

/** A session that archives, on an app-server that answers its turns. */
async function open(options: FakeCodexOptions = {}, extra: Partial<CreateCodexAppServerSessionOptions> = {}) {
  const codex = fakeCodex({ onTurn: (server) => server.reply("Done"), ...options });
  const onArchiveError = vi.fn();
  const session = await createCodexAppServerSession({
    cwd: "/tmp/project",
    archive: true,
    onArchiveError,
    spawnFn: codex.spawnFn,
    ...extra,
  });
  return { codex, session, onArchiveError };
}

/** Takes `thread/archive` over. */
const onArchive = (handle: (codex: FakeCodex, id: RpcMessage["id"]) => void): FakeCodexOptions => ({
  onRequest(message, codex) {
    if (message.method !== "thread/archive") return false;
    handle(codex, message.id);
    return true;
  },
});

describe("CodexAppServerSession archive", () => {
  it("archives the thread before the app-server goes", async () => {
    const { codex, session } = await open();
    await session.runTurn({ prompt: "hi" });
    await session.close();
    expect(codex.params("thread/archive")).toEqual({ threadId: THREAD });
    expect(codex.methods.slice(-2)).toEqual(["turn/start", "thread/archive"]);
    expect(codex.child.kill).toHaveBeenCalledTimes(1);
  });

  it("sends one archive to two closes, which share a promise, and refuses a turn once closing", async () => {
    const { codex, session } = await open(onArchive(() => {}));
    await session.runTurn({ prompt: "hi" });
    const first = session.close();
    const second = session.close();
    expect(second).toBe(first);
    expect(session.closed).toBe(true);
    await expect(session.runTurn({ prompt: "again" })).rejects.toThrow(/closed/);
    codex.respond((await codex.received("thread/archive")).id, {});
    await first;
    expect(codex.method("thread/archive")).toHaveLength(1);
    expect(codex.method("turn/start")).toHaveLength(1);
  });

  it("ends the running turn before it archives, and reports nothing more of it", async () => {
    const { codex, session } = await open({ ...onArchive(() => {}), onTurn: () => {} });
    const onAssistantText = vi.fn();
    let reason: Error | undefined;
    session.onClose((error) => {
      reason = error;
    });
    const outcome = session.runTurn({ prompt: "hi", onAssistantText }).catch((error: unknown) => error);
    await codex.received("turn/start");
    await tick();
    const closing = session.close();
    const { id } = await codex.received("thread/archive");
    codex.reply("Too late");
    const ended = await outcome;
    expect(ended).toMatchObject({ name: "CodexTurnError", code: "session_closed" });
    codex.respond(id, {});
    await closing;
    expect(onAssistantText).not.toHaveBeenCalled();
    expect(reason).toBe(ended);
    expect(codex.params("turn/interrupt")).toEqual({ threadId: THREAD, turnId: "turn-1" });
  });

  it.each(["runTurn", "compact"] as const)(
    "starts nothing for a %s whose own onMcpStatus closes the session",
    async (start) => {
      const { codex, session } = await open();
      await session.runTurn({ prompt: "hi" });
      codex.notify("mcpServer/startupStatus/updated", { threadId: THREAD, name: "docs", status: "ready" });
      await tick();
      const sent = codex.methods.length;
      const closing: Array<Promise<void>> = [];
      let reason: Error | undefined;
      session.onClose((error) => {
        reason = error;
      });
      const onMcpStatus = () => void closing.push(session.close());
      const error = await session[start]({ prompt: "again", onMcpStatus }).catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ name: "CodexTurnError", code: "session_closed" });
      await Promise.all(closing);
      expect(error).toBe(reason);
      expect(codex.methods.slice(sent)).toEqual(["thread/archive"]);
    },
  );

  it("still archives when the running turn's start has yet to be acknowledged", async () => {
    const { codex, session, onArchiveError } = await open({ onRequest: (message) => message.method === "turn/start" });
    const outcome = expect(session.runTurn({ prompt: "hi" })).rejects.toMatchObject({ code: "session_closed" });
    await codex.received("turn/start");
    await session.close();
    await outcome;
    expect(codex.params("thread/archive")).toEqual({ threadId: THREAD });
    expect(onArchiveError).not.toHaveBeenCalled();
  });

  it("closes anyway when the archive fails, and names the thread", async () => {
    const { codex, session, onArchiveError } = await open(
      onArchive((server, id) => server.fail(id, { code: -32600, message: "no rollout found" })),
    );
    await session.runTurn({ prompt: "hi" });
    await session.close();
    expect(onArchiveError).toHaveBeenCalledWith(THREAD, expect.any(Error));
    expect(codex.child.kill).toHaveBeenCalled();
  });

  it("closes within its bound when the archive is never answered", async () => {
    fakeClock();
    const { session, onArchiveError } = await open(
      onArchive(() => {}),
      { archiveTimeoutMs: 50 },
    );
    await session.runTurn({ prompt: "hi" });
    const closingAt = Date.now();
    await playOut(session.close());
    expect(Date.now() - closingAt).toBe(50);
    expect(onArchiveError).toHaveBeenCalledWith(THREAD, expect.any(Error));
  });

  it("names the thread when the app-server is gone before close", async () => {
    const { codex, session, onArchiveError } = await open();
    await session.runTurn({ prompt: "hi" });
    codex.exit(1);
    await tick();
    await session.close();
    expect(codex.methods).not.toContain("thread/archive");
    expect(onArchiveError).toHaveBeenCalledWith(THREAD, expect.any(Error));
  });

  it("tells a failed archive once, when its callback closes the session again", async () => {
    let session: CodexAppServerSession | undefined;
    const onArchiveError = vi.fn(() => {
      void session?.close();
    });
    const opened = await open({}, { onArchiveError });
    session = opened.session;
    await session.runTurn({ prompt: "hi" });
    opened.codex.exit(1);
    await tick();
    await session.close();
    expect(onArchiveError).toHaveBeenCalledTimes(1);
  });

  it("names the thread when its turn was sent but never acknowledged", async () => {
    fakeClock();
    const { session, onArchiveError } = await open({ onRequest: (message) => message.method === "turn/start" });
    await expect(playOut(session.runTurn({ prompt: "hi", timeoutMs: 50 }))).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await session.close();
    expect(onArchiveError).toHaveBeenCalledWith(THREAD, expect.any(Error));
  });

  it("archives nothing when the only turn was stopped before it was sent", async () => {
    const { codex, session, onArchiveError } = await open();
    await expect(session.runTurn({ prompt: "hi", signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "AbortError",
    });
    await session.close();
    expect(codex.methods).toEqual(["initialize", "initialized", "thread/start"]);
    expect(onArchiveError).not.toHaveBeenCalled();
  });

  it("archives nothing for a thread that never ran a turn", async () => {
    const { codex, session, onArchiveError } = await open();
    await session.close();
    expect(codex.methods).not.toContain("thread/archive");
    expect(onArchiveError).not.toHaveBeenCalled();
  });

  it("archives nothing without the option", async () => {
    const { codex, session } = await open({}, { archive: false });
    await session.runTurn({ prompt: "hi" });
    await session.close();
    expect(codex.methods).not.toContain("thread/archive");
  });

  it("names the thread when the app-server exits, before the host closes the session", async () => {
    const { codex, session, onArchiveError } = await open();
    await session.runTurn({ prompt: "hi" });
    codex.exit(1);
    await tick();
    expect(onArchiveError).toHaveBeenCalledWith(THREAD, expect.any(Error));
  });
});

describe("the archive of a thread that two sessions have open", () => {
  /** Two sessions on one thread. The first has run a turn. */
  async function openTwo(first: FakeCodexOptions = {}, second: FakeCodexOptions = {}) {
    const a = await open(first);
    await a.session.runTurn({ prompt: "hi" });
    const b = await open(second, { resumeSessionId: THREAD });
    return { a, b };
  }

  it("is left out while the other session runs a turn, and the session closes all the same", async () => {
    const { a, b } = await openTwo({}, { onTurn: () => {} });
    const turn = b.session.runTurn({ prompt: "more" });
    await b.codex.received("turn/start");
    await a.session.close();
    expect(a.codex.method("thread/archive")).toHaveLength(0);
    expect(a.onArchiveError.mock.calls).toEqual([[THREAD, expect.objectContaining({ code: "session_busy" })]]);
    expect(a.codex.child.kill).toHaveBeenCalled();
    b.codex.reply("Done");
    await expect(turn).resolves.toMatchObject({ text: "Done" });
    await b.session.close();
  });

  it("keeps the thread from the other session until it is over", async () => {
    const { a, b } = await openTwo(onArchive(() => {}));
    const closing = a.session.close();
    const { id } = await a.codex.received("thread/archive");
    await expect(b.session.runTurn({ prompt: "more" })).rejects.toMatchObject({ code: "session_busy" });
    a.codex.respond(id, {});
    await closing;
    await expect(b.session.runTurn({ prompt: "more" })).resolves.toMatchObject({ text: "Done" });
    await b.session.close();
  });

  it("waits for the other session when that is closing too", async () => {
    const { a, b } = await openTwo(onArchive(() => {}));
    await b.session.runTurn({ prompt: "more" });
    const first = a.session.close();
    const second = b.session.close();
    const { id } = await a.codex.received("thread/archive");
    await tick();
    expect(b.codex.method("thread/archive")).toHaveLength(0);
    a.codex.respond(id, {});
    await Promise.all([first, second]);
    expect(b.codex.method("thread/archive")).toHaveLength(1);
    expect(b.onArchiveError).not.toHaveBeenCalled();
  });
});
