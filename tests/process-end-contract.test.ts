/** What every way of running a CLI promises about its process going away. */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeProcess } from "../src/claude/process.js";
import { runIsolatedCodex } from "../src/codex/exec.js";
import { execCli } from "../src/exec-cli.js";
import { startJsonRpcProcess } from "../src/jsonrpc-process.js";
import { SIGTERM_GRACE_MS } from "../src/process.js";
import type { SpawnFn } from "../src/types.js";
import { advance, fakeClock, rest, watch, type Watched } from "./helpers/clock.js";
import { fakeSpawn, makeFakeChild, type FakeChild } from "./helpers/fake-child.js";

interface Running {
  /** Settles once the process is done with. */
  stop(): Promise<unknown>;
  /** What the operation fails with, once it has. */
  failure(): Promise<unknown>;
}

/** Runs a CLI whose process `spawnFn` starts. */
type Start = (spawnFn: SpawnFn) => Running;

const PATHS: ReadonlyArray<{ path: string; start: Start }> = [
  {
    path: "execCli",
    start(spawnFn) {
      const controller = new AbortController();
      const run = execCli("cli", [], {
        cwd: tmpdir(),
        env: {},
        timeoutMs: 60_000,
        signal: controller.signal,
        spawnFn,
      }).catch((error: unknown) => error);
      return {
        stop() {
          controller.abort();
          return run;
        },
        failure: () => run,
      };
    },
  },
  {
    path: "startJsonRpcProcess",
    start(spawnFn) {
      const { client, stop } = startJsonRpcProcess({
        cli: "agy",
        label: "agy acp",
        command: "agy",
        args: ["acp"],
        cwd: tmpdir(),
        env: {},
        spawnFn,
      });
      return { stop, failure: () => new Promise((resolve) => client.onClose(resolve)) };
    },
  },
  {
    path: "createClaudeProcess",
    start(spawnFn) {
      const cli = createClaudeProcess({ cwd: tmpdir(), spawnFn, onStderr: () => {} });
      cli.spawn({ command: "claude", args: [], env: {}, signal: new AbortController().signal });
      return { stop: cli.kill, failure: async () => cli.exitError() };
    },
  },
  {
    path: "runIsolatedCodex",
    start(spawnFn) {
      const controller = new AbortController();
      const run = runIsolatedCodex({
        prompt: "x",
        cwd: tmpdir(),
        env: {},
        signal: controller.signal,
        spawnFn,
      }).catch((error: unknown) => error);
      return {
        stop() {
          controller.abort();
          return run;
        },
        failure: () => run,
      };
    },
  },
];

const released = (child: FakeChild): boolean => child.stdout.destroyed && child.stderr.destroyed;

describe.each(PATHS)("the process under $path", ({ start }) => {
  let child: FakeChild;
  let running: Running;
  const stop = (): Watched<unknown> => watch(running.stop());
  beforeEach(() => {
    fakeClock();
    child = makeFakeChild();
    running = start(fakeSpawn(child));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is done with once it exits and its pipes close, with no SIGKILL", async () => {
    const stopped = stop();
    child.exit(0);
    child.closePipes();
    await rest();
    expect(stopped.settled).toBe(true);
    await advance(3 * SIGTERM_GRACE_MS);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("is let go of when it exits by itself and something it started holds its pipes", async () => {
    child.exit(0);
    await advance(SIGTERM_GRACE_MS);
    expect(released(child)).toBe(true);
    const stopped = stop();
    await rest();
    expect(stopped.settled).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("is killed after the grace period though it exited, while something it started holds its pipes", async () => {
    const stopped = stop();
    child.exit(null, "SIGTERM");
    await advance(SIGTERM_GRACE_MS - 1);
    expect(stopped.settled).toBe(false);
    await advance(1);
    expect(child.kill).toHaveBeenCalledTimes(2);
    expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
    child.closePipes();
    await rest();
    expect(stopped.settled).toBe(true);
  });

  it("is stopped with what it started when it exited just before", async () => {
    child.exit(0);
    const stopped = stop();
    await rest();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(stopped.settled).toBe(false);
    child.closePipes();
    await rest();
    expect(stopped.settled).toBe(true);
  });

  it("is given up on when no signal ends it, and keeps nothing open", async () => {
    const stopped = stop();
    await advance(2 * SIGTERM_GRACE_MS - 1);
    expect(stopped.settled).toBe(false);
    await advance(1);
    expect(stopped.settled).toBe(true);
    expect(released(child)).toBe(true);
    expect(child.unref).toHaveBeenCalled();
  });

  it("is done with at once when it never started", async () => {
    child.emit("error", Object.assign(new Error("spawn cli EACCES"), { code: "EACCES" }));
    const stopped = stop();
    await rest();
    expect(stopped.settled).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each(["stdout", "stderr"] as const)("is stopped when its %s breaks, which is why it failed", async (pipe) => {
    const broken = new Error("read EIO");
    child[pipe].destroy(broken);
    await rest();
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    child.exit(0);
    child.closePipes();
    await rest();
    const failure = await running.failure();
    expect(failure).toBeInstanceOf(Error);
    expect([failure, (failure as Error).cause]).toContain(broken);
  });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.each(PATHS)("a worker that outlives the process under $path", ({ start }) => {
  let folder: string;
  let ready: string;
  const worker = (): number => Number(readFileSync(ready, "utf8"));
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "process-end-"));
    ready = join(folder, "worker");
  });
  afterEach(() => {
    // Signalling pid 0 would reach the test runner itself.
    if (existsSync(ready) && worker() > 0 && alive(worker())) process.kill(worker(), "SIGKILL");
    rmSync(folder, { recursive: true, force: true });
  });

  // On Windows no signal is ignored, but there a console program refuses to be
  // asked, and only a forced stop of the tree reaches the worker.
  it("is gone once the process was stopped, though it ignores SIGTERM and holds no pipe", async () => {
    // Says its pid only once it is deaf to SIGTERM, in one step.
    const deaf = [
      "const fs = require('node:fs');",
      "process.on('SIGTERM', () => {});",
      "setInterval(() => {}, 1000);",
      "fs.writeFileSync(process.argv[1] + '.part', String(process.pid));",
      "fs.renameSync(process.argv[1] + '.part', process.argv[1]);",
    ].join(" ");
    const cli = [
      "const [, deaf, ready] = process.argv;",
      // Windows ends a Node process's children with it, unless they are detached.
      "const detached = process.platform === 'win32';",
      "require('node:child_process').spawn(process.execPath, ['-e', deaf, ready], { stdio: 'ignore', detached });",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const running = start((_command, _args, options) =>
      spawn(process.execPath, ["-e", cli, deaf, ready], { ...options, env: process.env }),
    );
    let began: number;
    try {
      await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10_000 });
    } finally {
      began = performance.now();
      await running.stop();
    }
    expect(performance.now() - began).toBeLessThan(2 * SIGTERM_GRACE_MS);
    await vi.waitFor(() => expect(alive(worker())).toBe(false), {
      timeout: process.platform === "win32" ? 2_000 : 500,
    });
  }, 20_000);
});
