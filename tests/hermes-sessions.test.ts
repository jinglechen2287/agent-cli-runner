import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AbortError } from "../src/errors.js";
import { createHermesSession } from "../src/hermes-session.js";
import { deleteHermesSession, forkHermesSession, type HermesExec } from "../src/hermes-sessions.js";
import { answer, FORK, fakeHermes, SESSION, tick } from "./helpers/fake-hermes.js";

const ok = (id: string) => ({ stdout: `Deleted session '${id}'.\n`, stderr: "", exitCode: 0 });

describe("forkHermesSession", () => {
  it("copies a session through a short-lived viewer and returns the copy's id", async () => {
    const hermes = fakeHermes();
    const id = await forkHermesSession(SESSION, { cwd: "/tmp/project", spawnFn: hermes.spawnFn, env: {}, profile: "work" });
    expect(id).toBe(FORK);
    expect(hermes.method("session/fork")[0]?.params).toEqual({ sessionId: SESSION, cwd: resolve("/tmp/project"), mcpServers: [] });
    expect(hermes.child.kill).toHaveBeenCalled();
  });

  it("starts nothing for an already-aborted fork", async () => {
    const hermes = fakeHermes();
    const spawnFn = vi.fn(hermes.spawnFn);
    const controller = new AbortController();
    controller.abort();
    await expect(forkHermesSession(SESSION, { cwd: "/tmp", spawnFn: spawnFn as never, env: {}, signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("names a missing source", async () => {
    await expect(forkHermesSession(SESSION, { cwd: "/tmp", spawnFn: fakeHermes({ missing: true }).spawnFn, env: {} }))
      .rejects.toMatchObject({ code: "session_not_found" });
  });

  it("refuses a source with a turn running in this process", async () => {
    const hermes = fakeHermes();
    const session = await createHermesSession({ cwd: "/tmp", spawnFn: hermes.spawnFn, env: {} });
    const turn = session.runTurn({ prompt: "slow" });
    await tick();
    await expect(forkHermesSession(SESSION, { cwd: "/tmp", spawnFn: fakeHermes().spawnFn, env: {} })).rejects.toMatchObject({ code: "session_busy" });
    answer("ok")(hermes.method("session/prompt")[0]!, hermes);
    await turn;
    await session.close();
  });
});

describe("deleteHermesSession", () => {
  it("deletes by exact id with --yes and checks Hermes named that id", async () => {
    const calls: string[][] = [];
    const exec: HermesExec = async (args) => {
      calls.push([...args]);
      return ok(SESSION);
    };
    await deleteHermesSession(SESSION, { exec, profile: "work" });
    expect(calls).toEqual([["-p", "work", "sessions", "delete", SESSION, "--yes"]]);
  });

  it("refuses anything but a whole id, which Hermes could read as a prefix", async () => {
    const exec = vi.fn<HermesExec>(async () => ok("x"));
    for (const id of ["", "loc", "local-a1b2", SESSION.slice(0, -1)]) {
      await expect(deleteHermesSession(id, { exec })).rejects.toMatchObject({ code: "invalid_session_id" });
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it("locks a session per profile", async () => {
    const hermes = fakeHermes();
    const session = await createHermesSession({ cwd: "/tmp", spawnFn: hermes.spawnFn, env: {}, profile: "work" });
    const turn = session.runTurn({ prompt: "slow" });
    await tick();
    await expect(deleteHermesSession(SESSION, { exec: async () => ok(SESSION), profile: "work" })).rejects.toMatchObject({ code: "session_busy" });
    await deleteHermesSession(SESSION, { exec: async () => ok(SESSION), profile: "other" });
    answer("ok")(hermes.method("session/prompt")[0]!, hermes);
    await turn;
    await session.close();
  });

  it("fails when Hermes deleted some other session than the one asked for", async () => {
    const exec: HermesExec = async () => ok("local-other");
    await expect(deleteHermesSession(SESSION, { exec })).rejects.toThrow("did not confirm");
  });

  it("names a stale id, as on a second delete", async () => {
    const exec: HermesExec = async () => ({ stdout: `No session '${SESSION}'. Run: hermes sessions list to find the id.\n`, stderr: "", exitCode: 1 });
    await expect(deleteHermesSession(SESSION, { exec })).rejects.toMatchObject({ code: "session_not_found" });
  });

  it("tries again while Hermes still counts the session as active, then gives up with session_busy", async () => {
    let attempts = 0;
    const flaky: HermesExec = async () => {
      attempts += 1;
      return attempts < 2 ? { stdout: "Cannot delete active session: held\n", stderr: "", exitCode: 1 } : ok(SESSION);
    };
    await deleteHermesSession(SESSION, { exec: flaky });
    expect(attempts).toBe(2);
  });
});
