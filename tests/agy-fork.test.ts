import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteAgySession, forkAgySession } from "../src/agy/fork.js";
import { createAgySession } from "../src/agy/session.js";
import { AbortError, TimeoutError } from "../src/errors.js";
import { writeSubagent } from "./helpers/agy-brain.js";
import { fakeAgy, FORK, SESSION, tick } from "./helpers/fake-agy.js";

const homes: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** agy's data folder in a home of its own, holding a conversation for each id. */
function dataFolder(...ids: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "agy-fork-"));
  homes.push(dir);
  const root = join(dir, ".gemini", "antigravity-cli");
  mkdirSync(join(root, "conversations"), { recursive: true });
  for (const id of ids) {
    mkdirSync(join(root, "brain", id), { recursive: true });
    writeFileSync(join(root, "conversations", `${id}.db`), "");
  }
  return { dir, root, kept: () => readdirSync(join(root, "conversations")).sort() };
}

const sent = (agy: ReturnType<typeof fakeAgy>, method: string) =>
  agy.requests.filter((message) => message.method === method);

describe("forkAgySession", () => {
  it("copies a session into a new one that is kept", async () => {
    const { dir, kept } = dataFolder(SESSION, FORK);
    const agy = fakeAgy();
    expect(await forkAgySession(SESSION, { cwd: "/tmp/project", spawnFn: agy.spawnFn, env: { HOME: dir } })).toBe(FORK);
    expect(sent(agy, "session/fork")[0]?.params).toEqual({
      sessionId: SESSION,
      cwd: resolve("/tmp/project"),
      mcpServers: [],
    });
    expect(sent(agy, "session/close")[0]?.params).toEqual({ sessionId: FORK });
    expect(agy.child.kill).toHaveBeenCalled();
    expect(kept()).toEqual([`${SESSION}.db`, `${FORK}.db`].sort());
  });

  it("refuses an agy that can't fork, and a copy named by the source's own id", async () => {
    const { dir, kept } = dataFolder(SESSION);
    const options = { cwd: "/tmp/project", env: { HOME: dir } };
    await expect(
      forkAgySession(SESSION, { ...options, spawnFn: fakeAgy({ fork: false }).spawnFn }),
    ).rejects.toMatchObject({ code: "fork_unsupported" });
    await expect(
      forkAgySession(SESSION, { ...options, spawnFn: fakeAgy({ forkId: SESSION }).spawnFn }),
    ).rejects.toMatchObject({ name: "AgyTurnError", code: "fork_failed" });
    expect(kept()).toEqual([`${SESSION}.db`]);
  });

  it("returns a copy that was already known when the caller aborted", async () => {
    const { dir, kept } = dataFolder(SESSION, FORK);
    const controller = new AbortController();
    const agy = fakeAgy({
      onRequest(message) {
        if (message.method === "session/close") controller.abort();
        return false;
      },
    });
    expect(
      await forkAgySession(SESSION, {
        cwd: "/tmp/project",
        spawnFn: agy.spawnFn,
        signal: controller.signal,
        env: { HOME: dir },
      }),
    ).toBe(FORK);
    expect(controller.signal.aborted).toBe(true);
    expect(kept()).toEqual([`${SESSION}.db`, `${FORK}.db`].sort());
  });

  it("deletes the copy when the caller aborts while agy makes it", async () => {
    const { dir, kept } = dataFolder(SESSION, FORK);
    const controller = new AbortController();
    const agy = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/fork") return false;
        void tick()
          .then(() => {
            controller.abort();
            return tick();
          })
          .then(() => fake.respond(message.id, { sessionId: FORK }));
        return true;
      },
    });
    await expect(
      forkAgySession(SESSION, {
        cwd: "/tmp/project",
        spawnFn: agy.spawnFn,
        signal: controller.signal,
        env: { HOME: dir },
      }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(kept()).toEqual([`${SESSION}.db`]);
  });

  it("starts nothing with no time left, and deletes a copy that comes too late", async () => {
    const { dir, kept } = dataFolder(SESSION, FORK);
    const options = { cwd: "/tmp/project", env: { HOME: dir } };
    const idle = fakeAgy();
    await expect(forkAgySession(SESSION, { ...options, spawnFn: idle.spawnFn, timeoutMs: 0 })).rejects.toBeInstanceOf(
      TimeoutError,
    );
    expect(idle.requests).toHaveLength(0);

    const slow = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/fork") return false;
        setTimeout(() => fake.respond(message.id, { sessionId: FORK }), 200);
        return true;
      },
    });
    await expect(forkAgySession(SESSION, { ...options, spawnFn: slow.spawnFn, timeoutMs: 100 })).rejects.toBeInstanceOf(
      TimeoutError,
    );
    expect(kept()).toEqual([`${SESSION}.db`]);
  });

  it("gives up on an agy that never answers an aborted fork", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { dir } = dataFolder(SESSION);
    const waiting = fakeAgy({ onRequest: (message) => message.method === "session/fork" });
    const second = new AbortController();
    const forking = forkAgySession(SESSION, {
      cwd: "/tmp/project",
      spawnFn: waiting.spawnFn,
      signal: second.signal,
      env: { HOME: dir },
    });
    forking.catch(() => {});
    await vi.waitFor(() => expect(sent(waiting, "session/fork")).toHaveLength(1));
    second.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(forking).rejects.toBeInstanceOf(AbortError);
  });

  it("looks in the app data folder it is given", async () => {
    const agy = fakeAgy();
    await forkAgySession(SESSION, { cwd: "/tmp/project", spawnFn: agy.spawnFn, appDataDir: "other-agy" });
    expect(agy.launch?.args).toEqual(expect.arrayContaining(["--app-data-dir", "other-agy"]));
  });
});

describe("deleteAgySession", () => {
  it("deletes a conversation's own files, and not those of a subagent its records name", async () => {
    const { dir, root, kept } = dataFolder(FORK, "child-1");
    writeSubagent(root, FORK, "child-1");
    await deleteAgySession(FORK, { env: { HOME: dir } });
    expect(kept()).toEqual(["child-1.db"]);
    expect(existsSync(join(root, "brain", FORK))).toBe(false);
    expect(existsSync(join(root, "brain", "child-1"))).toBe(true);
  });

  it.skipIf(process.platform === "win32").each(["brain", "conversations", "annotations"])(
    "deletes nothing through a %s folder that links elsewhere",
    async (folder) => {
      const { dir, root } = dataFolder(FORK);
      const outside = join(dir, "outside");
      mkdirSync(join(outside, FORK), { recursive: true });
      writeFileSync(join(outside, `${FORK}.db`), "");
      writeFileSync(join(outside, `${FORK}.pbtxt`), "");
      rmSync(join(root, folder), { recursive: true, force: true });
      symlinkSync(outside, join(root, folder));
      await expect(deleteAgySession(FORK, { env: { HOME: dir } })).rejects.toThrow(/symbolic link/);
      expect(readdirSync(outside).sort()).toEqual([FORK, `${FORK}.db`, `${FORK}.pbtxt`].sort());
    },
  );

  it.skipIf(process.platform === "win32")(
    "deletes a link in place of the conversation's file, and leaves what it leads to",
    async () => {
      const { dir, root, kept } = dataFolder(FORK);
      const outside = join(dir, "elsewhere.db");
      writeFileSync(outside, "");
      rmSync(join(root, "conversations", `${FORK}.db`));
      symlinkSync(outside, join(root, "conversations", `${FORK}.db`));
      await deleteAgySession(FORK, { env: { HOME: dir } });
      expect(kept()).toEqual([]);
      expect(existsSync(outside)).toBe(true);
    },
  );

  it("refuses a session with a turn running in this process", async () => {
    const { dir, kept } = dataFolder(SESSION);
    const agy = fakeAgy();
    const session = await createAgySession({ cwd: dir, spawnFn: agy.spawnFn, env: { HOME: dir }, stepReader: null });
    const ended = session.runTurn({ prompt: "go" }).catch(() => {});
    await expect(deleteAgySession(SESSION, { env: { HOME: dir } })).rejects.toMatchObject({ code: "session_busy" });
    expect(kept()).toEqual([`${SESSION}.db`]);
    await session.close();
    await ended;
    await deleteAgySession(SESSION, { env: { HOME: dir } });
    expect(kept()).toEqual([]);
  });

  it("stops waiting for a session that is closing when the caller aborts", async () => {
    const { dir, kept } = dataFolder(SESSION);
    const agy = fakeAgy({ onRequest: (message) => message.method === "session/close" });
    const session = await createAgySession({ cwd: dir, spawnFn: agy.spawnFn, env: { HOME: dir }, stepReader: null });
    const closing = session.close();
    const controller = new AbortController();
    const deleting = deleteAgySession(SESSION, { env: { HOME: dir }, signal: controller.signal });
    controller.abort();
    await expect(deleting).rejects.toBeInstanceOf(AbortError);
    expect(kept()).toEqual([`${SESSION}.db`]);
    await closing;
  });

  it("refuses an id that could name something else", async () => {
    await expect(deleteAgySession("../elsewhere")).rejects.toMatchObject({
      kind: "invalid_request",
      code: "invalid_session_id",
    });
  });

  it("looks in the gemini folder it is given", async () => {
    const { dir, kept } = dataFolder(FORK);
    await deleteAgySession(FORK, { geminiDir: join(dir, ".gemini"), env: {} });
    expect(kept()).toEqual([]);
  });

  it("looks in the app data folder it is given", async () => {
    const { dir, kept } = dataFolder(FORK);
    await deleteAgySession(FORK, { geminiDir: join(dir, ".gemini"), appDataDir: "other-agy", env: {} });
    expect(kept()).toEqual([`${FORK}.db`]);
  });

  // Windows ignores a folder's mode, and root ignores every mode.
  it("deletes nothing when it is aborted right after the call, and lets go of the session", async () => {
    const { dir, kept } = dataFolder(FORK);
    const controller = new AbortController();
    const deleting = deleteAgySession(FORK, { env: { HOME: dir }, signal: controller.signal });
    controller.abort();
    await expect(deleting).rejects.toBeInstanceOf(AbortError);
    expect(kept()).toEqual([`${FORK}.db`]);
    await deleteAgySession(FORK, { env: { HOME: dir } });
    expect(kept()).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says when a file can't be removed", async () => {
    const { dir, root } = dataFolder(FORK);
    chmodSync(join(root, "conversations"), 0o500);
    try {
      await expect(deleteAgySession(FORK, { env: { HOME: dir } })).rejects.toMatchObject({
        name: "AgyTurnError",
        code: "delete_failed",
      });
      expect(existsSync(join(root, "brain", FORK))).toBe(false);
    } finally {
      chmodSync(join(root, "conversations"), 0o700);
    }
  });
});
