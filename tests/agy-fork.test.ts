import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteAgySession, forkAgySession } from "../src/agy-fork.js";
import { AbortError } from "../src/errors.js";
import { writeSubagent } from "./helpers/agy-brain.js";
import { fakeAgy, FORK, SESSION } from "./helpers/fake-agy.js";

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

const sent = (agy: ReturnType<typeof fakeAgy>, method: string) => agy.requests.filter((message) => message.method === method);

describe("forkAgySession", () => {
  it("copies a session into a new one that is kept", async () => {
    const { dir, kept } = dataFolder(SESSION, FORK);
    const agy = fakeAgy();
    expect(await forkAgySession(SESSION, { cwd: "/tmp/project", spawnFn: agy.spawnFn, env: { HOME: dir } })).toBe(FORK);
    expect(sent(agy, "session/fork")[0]?.params).toEqual({ sessionId: SESSION, cwd: resolve("/tmp/project"), mcpServers: [] });
    expect(sent(agy, "session/close")[0]?.params).toEqual({ sessionId: FORK });
    expect(agy.child.kill).toHaveBeenCalled();
    expect(kept()).toEqual([`${SESSION}.db`, `${FORK}.db`].sort());
  });

  it("refuses an agy that can't fork, and a copy named by the source's own id", async () => {
    const { dir, kept } = dataFolder(SESSION);
    const options = { cwd: "/tmp/project", env: { HOME: dir } };
    await expect(forkAgySession(SESSION, { ...options, spawnFn: fakeAgy({ fork: false }).spawnFn })).rejects.toMatchObject({ code: "fork_unsupported" });
    await expect(forkAgySession(SESSION, { ...options, spawnFn: fakeAgy({ forkId: SESSION }).spawnFn })).rejects.toThrow();
    expect(kept()).toEqual([`${SESSION}.db`]);
  });

  it("stops a fork the caller aborts, and drops a copy agy had already made", async () => {
    const { dir, root, kept } = dataFolder(SESSION, FORK);
    const controller = new AbortController();
    const agy = fakeAgy({
      onRequest(message) {
        if (message.method !== "session/close") return false;
        controller.abort();
        return true;
      },
    });
    await expect(forkAgySession(SESSION, { cwd: "/tmp/project", spawnFn: agy.spawnFn, signal: controller.signal, env: { HOME: dir } }))
      .rejects.toBeInstanceOf(AbortError);
    expect(kept()).toEqual([`${SESSION}.db`]);

    // Aborted while agy is making the copy: its answer names what to delete.
    writeFileSync(join(root, "conversations", `${FORK}.db`), "");
    const third = new AbortController();
    const slow = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/fork") return false;
        setTimeout(() => third.abort(), 5);
        setTimeout(() => fake.respond(message.id, { sessionId: FORK }), 20);
        return true;
      },
    });
    await expect(forkAgySession(SESSION, { cwd: "/tmp/project", spawnFn: slow.spawnFn, signal: third.signal, env: { HOME: dir } }))
      .rejects.toBeInstanceOf(AbortError);
    expect(kept()).toEqual([`${SESSION}.db`]);
  });

  it("gives up on an agy that never answers an aborted fork", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { dir } = dataFolder(SESSION);
    const waiting = fakeAgy({ onRequest: (message) => message.method === "session/fork" });
    const second = new AbortController();
    const forking = forkAgySession(SESSION, { cwd: "/tmp/project", spawnFn: waiting.spawnFn, signal: second.signal, env: { HOME: dir } });
    forking.catch(() => {});
    await vi.waitFor(() => expect(sent(waiting, "session/fork")).toHaveLength(1));
    second.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(forking).rejects.toBeInstanceOf(AbortError);
  });

  it("looks in the app data folder it is given", async () => {
    const agy = fakeAgy();
    let args: readonly string[] = [];
    const spawnFn = ((_command: string, argv: readonly string[]) => { args = argv; return agy.child; }) as never;
    await forkAgySession(SESSION, { cwd: "/tmp/project", spawnFn, appDataDir: "other-agy" });
    expect(args).toEqual(expect.arrayContaining(["--app-data-dir", "other-agy"]));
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
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says when a file can't be removed", async () => {
    const { dir, root } = dataFolder(FORK);
    chmodSync(join(root, "conversations"), 0o500);
    try {
      await expect(deleteAgySession(FORK, { env: { HOME: dir } })).rejects.toThrow();
      expect(existsSync(join(root, "brain", FORK))).toBe(false);
    } finally {
      chmodSync(join(root, "conversations"), 0o700);
    }
  });
});
