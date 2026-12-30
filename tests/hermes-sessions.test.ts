import { resolve } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AbortError, MissingCliError, TimeoutError } from "../src/errors.js";
import { deleteHermesSession, forkHermesSession } from "../src/hermes/fork.js";
import type { HermesExec } from "../src/hermes/options.js";
import { createHermesSession } from "../src/hermes/session.js";
import { SIGTERM_GRACE_MS } from "../src/process.js";
import type { SpawnFn } from "../src/types.js";
import { fakeClock, playOut } from "./helpers/clock.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { answer, fakeHermes, FORK, SESSION, tick } from "./helpers/fake-hermes.js";

afterEach(() => {
  vi.useRealTimers();
});

const ok = (id: string) => ({ stdout: `Deleted session '${id}'.\n`, stderr: "", exitCode: 0 });

describe("forkHermesSession", () => {
  it("copies a session through a short-lived viewer and returns the copy's id", async () => {
    const hermes = fakeHermes();
    const id = await forkHermesSession(SESSION, {
      cwd: "/tmp/project",
      spawnFn: hermes.spawnFn,
      env: {},
      profile: "work",
    });
    expect(id).toBe(FORK);
    expect(hermes.method("session/fork")[0]?.params).toEqual({
      sessionId: SESSION,
      cwd: resolve("/tmp/project"),
      mcpServers: [],
    });
    expect(hermes.child.kill).toHaveBeenCalled();
  });

  it("starts nothing for an already-aborted fork", async () => {
    const hermes = fakeHermes();
    const spawnFn = vi.fn(hermes.spawnFn);
    const controller = new AbortController();
    controller.abort();
    await expect(
      forkHermesSession(SESSION, { cwd: "/tmp", spawnFn, env: {}, signal: controller.signal }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("starts nothing when it has no time at all", async () => {
    const hermes = fakeHermes();
    await expect(
      forkHermesSession(SESSION, { cwd: "/tmp", spawnFn: hermes.spawnFn, env: {}, timeoutMs: 0 }),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(hermes.launch).toBeUndefined();
  });

  it.each(["initialize", "session/fork"])(
    "rejects with TimeoutError when its time passes during %s, and stops the viewer",
    async (silent) => {
      fakeClock();
      const started = Date.now();
      const hermes = fakeHermes({ onRequest: ({ method }) => method === silent });
      const fork = forkHermesSession(SESSION, { cwd: "/tmp", spawnFn: hermes.spawnFn, env: {}, timeoutMs: 5_000 });
      await expect(playOut(fork)).rejects.toBeInstanceOf(TimeoutError);
      expect(Date.now() - started).toBe(5_000);
      expect(hermes.child.kill).toHaveBeenCalled();
    },
  );

  it("answers with the copy's id though its time passes while Hermes is stopped", async () => {
    fakeClock();
    const started = Date.now();
    const hermes = fakeHermes();
    // It ignores SIGTERM, and goes only when it is killed.
    hermes.child.kill.mockImplementation((signal: NodeJS.Signals) => {
      if (signal !== "SIGKILL") return true;
      hermes.child.exit(null, signal);
      hermes.child.closePipes();
      return true;
    });
    const fork = forkHermesSession(SESSION, { cwd: "/tmp", spawnFn: hermes.spawnFn, env: {}, timeoutMs: 1_000 });
    await expect(playOut(fork)).resolves.toBe(FORK);
    expect(Date.now() - started).toBe(SIGTERM_GRACE_MS);
  });

  it("names a missing source", async () => {
    await expect(
      forkHermesSession(SESSION, { cwd: "/tmp", spawnFn: fakeHermes({ missing: true }).spawnFn, env: {} }),
    ).rejects.toMatchObject({ code: "session_not_found" });
  });

  it("refuses a source with a turn running in this process", async () => {
    const hermes = fakeHermes();
    const session = await createHermesSession({ cwd: "/tmp", spawnFn: hermes.spawnFn, env: {} });
    const turn = session.runTurn({ prompt: "slow" });
    await tick();
    await expect(
      forkHermesSession(SESSION, { cwd: "/tmp", spawnFn: fakeHermes().spawnFn, env: {} }),
    ).rejects.toMatchObject({ code: "session_busy" });
    answer("ok")(hermes.method("session/prompt")[0]!, hermes);
    await turn;
    await session.close();
  });
});

describe("a session that is still closing", () => {
  /** A session that is closing, whose viewer takes 1,000 ms to go. */
  async function closing() {
    const hermes = fakeHermes();
    const session = await createHermesSession({ cwd: "/tmp", spawnFn: hermes.spawnFn, env: { HOME: "/tmp/home" } });
    const { kill } = hermes.child;
    hermes.child.kill = Object.assign((signal?: NodeJS.Signals) => {
      setTimeout(() => kill(signal), 1_000);
      return true;
    }, kill);
    fakeClock();
    void session.close();
  }

  it("counts against a fork's time limit", async () => {
    await closing();
    const other = fakeHermes();
    const fork = forkHermesSession(SESSION, {
      cwd: "/tmp",
      env: { HOME: "/tmp/home" },
      spawnFn: other.spawnFn,
      timeoutMs: 100,
    });
    await expect(playOut(fork)).rejects.toBeInstanceOf(TimeoutError);
    expect(other.requests).toHaveLength(0);
  });

  it("counts against a delete's time limit", async () => {
    await closing();
    const started = Date.now();
    const exec = vi.fn(async () => ok(SESSION));
    const deleted = deleteHermesSession(SESSION, { env: { HOME: "/tmp/home" }, exec, timeoutMs: 100 });
    await expect(playOut(deleted)).rejects.toBeInstanceOf(TimeoutError);
    expect(Date.now() - started).toBe(100);
    expect(exec).not.toHaveBeenCalled();
  });

  it("doesn't keep an aborted fork or delete waiting", async () => {
    await closing();
    const controller = new AbortController();
    const options = { cwd: "/tmp", env: { HOME: "/tmp/home" }, signal: controller.signal };
    const exec = vi.fn(async () => ok(SESSION));
    const work = [
      forkHermesSession(SESSION, { ...options, spawnFn: fakeHermes().spawnFn }),
      deleteHermesSession(SESSION, { ...options, exec }),
    ];
    const outcomes = work.map((each) => expect(each).rejects.toBeInstanceOf(AbortError));
    controller.abort();
    await Promise.all(outcomes);
    expect(exec).not.toHaveBeenCalled();
  });

  it("is waited for by a delete, which goes by the options it was given", async () => {
    const hermes = fakeHermes();
    const session = await createHermesSession({
      cwd: "/tmp",
      spawnFn: hermes.spawnFn,
      env: { HOME: "/tmp/home" },
      profile: "work",
    });
    const closed = session.close();
    const ran: Array<{ args: readonly string[]; home: string | undefined }> = [];
    const options = {
      profile: "work",
      env: { HOME: "/tmp/home" } as NodeJS.ProcessEnv,
      exec: (async (args, { env }) => {
        ran.push({ args, home: env.HOME });
        return ok(SESSION);
      }) satisfies HermesExec,
    };
    const deleted = deleteHermesSession(SESSION, options);
    options.profile = "private";
    options.env.HOME = "/tmp/other";
    await deleted;
    await closed;
    expect(ran).toMatchObject([{ home: "/tmp/home" }]);
    expect(ran[0]?.args).toContain("work");
  });

  it("is deleted where it was looked for, though this process's environment changes meanwhile", async () => {
    vi.stubEnv("HERMES_HOME", resolve("/tmp/hermes-a"));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const homes: Array<string | undefined> = [];
    const deleted = deleteHermesSession(SESSION, {
      exec: async (_args, { env }) => {
        homes.push(env.HERMES_HOME);
        return ok(SESSION);
      },
    });
    vi.stubEnv("HERMES_HOME", "/tmp/hermes-b");
    await deleted;
    expect(homes).toEqual([resolve("/tmp/hermes-a")]);
  });
});

describe("a relative HERMES_HOME", () => {
  it("is one folder for the viewer, which runs in the session's, and for the delete", async () => {
    const hermes = fakeHermes();
    const homes: Array<string | undefined> = [];
    const env = { HERMES_HOME: "accounts/work" };
    const session = await createHermesSession({
      cwd: "/tmp",
      env,
      ephemeral: true,
      spawnFn: (command, args, options) => {
        homes.push(options.env?.HERMES_HOME);
        return hermes.spawnFn(command, args, options);
      },
      exec: async (_args, options) => {
        homes.push(options.env.HERMES_HOME);
        return ok(SESSION);
      },
    });
    await session.close();
    expect(homes).toEqual([resolve("accounts/work"), resolve("accounts/work")]);
    expect(env).toEqual({ HERMES_HOME: "accounts/work" });
  });
});

describe("deleteHermesSession", () => {
  it("runs hermes through the spawnFn it is given", async () => {
    const child = makeFakeChild();
    const ran: Array<readonly string[]> = [];
    const spawnFn: SpawnFn = (command, args, options) => {
      ran.push(args);
      setImmediate(() => {
        child.stdout.write(`Deleted session '${SESSION}'.\n`);
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return fakeSpawn(child)(command, args, options);
    };
    await deleteHermesSession(SESSION, { spawnFn, env: {} });
    expect(ran).toEqual([["sessions", "delete", SESSION, "--yes"]]);
  });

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
    await expect(
      deleteHermesSession(SESSION, { exec: async () => ok(SESSION), profile: "work" }),
    ).rejects.toMatchObject({ code: "session_busy" });
    await deleteHermesSession(SESSION, { exec: async () => ok(SESSION), profile: "other" });
    answer("ok")(hermes.method("session/prompt")[0]!, hermes);
    await turn;
    await session.close();
  });

  it("locks a session per Hermes home", async () => {
    const hermes = fakeHermes();
    const home = resolve("/tmp/hermes-a");
    const session = await createHermesSession({ cwd: "/tmp", spawnFn: hermes.spawnFn, env: { HERMES_HOME: home } });
    const turn = session.runTurn({ prompt: "slow" });
    await tick();
    const exec: HermesExec = async () => ok(SESSION);
    await expect(deleteHermesSession(SESSION, { exec, env: { HERMES_HOME: home } })).rejects.toMatchObject({
      code: "session_busy",
    });
    await deleteHermesSession(SESSION, { exec, env: { HERMES_HOME: resolve("/tmp/hermes-b") } });
    answer("ok")(hermes.method("session/prompt")[0]!, hermes);
    await turn;
    await session.close();
  });

  it("fails when Hermes deleted some other session than the one asked for", async () => {
    const exec: HermesExec = async () => ok("local-other");
    await expect(deleteHermesSession(SESSION, { exec })).rejects.toThrow("did not confirm");
  });

  it("names a stale id, as on a second delete", async () => {
    const exec: HermesExec = async () => ({
      stdout: `No session '${SESSION}'. Run: hermes sessions list to find the id.\n`,
      stderr: "",
      exitCode: 1,
    });
    await expect(deleteHermesSession(SESSION, { exec })).rejects.toMatchObject({ code: "session_not_found" });
  });

  it("tries again while Hermes still counts the session as active", async () => {
    let attempts = 0;
    const flaky: HermesExec = async () => {
      attempts += 1;
      return attempts < 2 ? { stdout: "Cannot delete active session: held\n", stderr: "", exitCode: 1 } : ok(SESSION);
    };
    await deleteHermesSession(SESSION, { exec: flaky });
    expect(attempts).toBe(2);
  });

  it("gives up with session_busy when Hermes still counts the session as active after the last try", async () => {
    fakeClock();
    const started = Date.now();
    const exec = vi.fn<HermesExec>(async () => ({
      stdout: "Cannot delete active session: held\n",
      stderr: "",
      exitCode: 1,
    }));
    await expect(playOut(deleteHermesSession(SESSION, { exec }))).rejects.toMatchObject({
      kind: "invalid_request",
      code: "session_busy",
      sessionId: SESSION,
    });
    expect(exec).toHaveBeenCalledTimes(5);
    expect(Date.now() - started).toBe(3_750);
  });

  it("runs nothing when it has no time at all", async () => {
    const exec = vi.fn<HermesExec>(async () => ok(SESSION));
    await expect(deleteHermesSession(SESSION, { exec, timeoutMs: 0 })).rejects.toBeInstanceOf(TimeoutError);
    expect(exec).not.toHaveBeenCalled();
  });

  it("rejects with TimeoutError when the command ran out of time, and with its own error when it was killed", async () => {
    const stopped =
      (killed: boolean): HermesExec =>
      async () => {
        throw Object.assign(new Error("hermes was stopped"), { killed, signal: "SIGTERM" });
      };
    await expect(deleteHermesSession(SESSION, { exec: stopped(true), timeoutMs: 5_000 })).rejects.toBeInstanceOf(
      TimeoutError,
    );
    await expect(deleteHermesSession(SESSION, { exec: stopped(false) })).rejects.toMatchObject({
      name: "HermesTurnError",
      sessionId: SESSION,
    });
  });

  it("hands its signal to the command, and rejects with AbortError when that stops it", async () => {
    const controller = new AbortController();
    const exec: HermesExec = (_args, { signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("killed")), { once: true });
        controller.abort();
        if (!signal) reject(new Error("no signal"));
      });
    await expect(deleteHermesSession(SESSION, { exec, signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
  });

  it("rejects with AbortError though the command ran to its end after the abort", async () => {
    const controller = new AbortController();
    const exec: HermesExec = async () => {
      controller.abort();
      return ok(SESSION);
    };
    await expect(deleteHermesSession(SESSION, { exec, signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
  });
});

it("says that hermes isn't installed when a delete can't start it", async () => {
  const missing = Object.assign(new Error("spawn hermes ENOENT"), { code: "ENOENT" });
  const deleted = deleteHermesSession(SESSION, {
    env: { HOME: "/tmp/no-hermes" },
    exec: () => Promise.reject(missing),
  });
  await expect(deleted).rejects.toBeInstanceOf(MissingCliError);
});
