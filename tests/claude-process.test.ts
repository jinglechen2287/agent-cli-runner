import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeProcess } from "../src/claude/process.js";
import { MissingCliError, MissingFolderError } from "../src/errors.js";
import { createClaudeSession } from "../src/index.js";
import { SIGTERM_GRACE_MS } from "../src/process.js";
import { fakeClock, rest, watch } from "./helpers/clock.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { EXECUTABLE, makeFakeQuery, result, startSession } from "./helpers/fake-claude.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createClaudeSession process", () => {
  it("spawns the CLI as a process-group leader and kills its tree on close", async () => {
    const fake = makeFakeQuery();
    const child = makeFakeChild({ exitOnKill: true });
    const spawnFn = vi.fn(fakeSpawn(child));
    const session = await startSession(fake, { spawnFn });
    const controller = new AbortController();
    const spawned = fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: ["--output-format", "stream-json"],
      cwd: "/tmp/proj",
      env: { PATH: "/usr/bin" },
      signal: controller.signal,
    });
    const [command, args, spawnOptions] = spawnFn.mock.calls[0]!;
    expect(command).toBe(EXECUTABLE);
    expect(args).toEqual(["--output-format", "stream-json"]);
    expect(spawnOptions).toMatchObject({
      cwd: "/tmp/proj",
      env: { PATH: "/usr/bin" },
      detached: process.platform !== "win32",
    });
    expect(spawned.stdin).toBe(child.stdin);
    expect(spawned.stdout).toBe(child.stdout);
    // No pid on the fake, so the group kill falls back to the child itself.
    spawned.kill("SIGTERM");
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    await session.close();
    expect(child.kill).toHaveBeenCalledTimes(2);
  });

  it.each(["later", "already"])("lets a CLI end by itself when the SDK gives up on it, if it has %s", async (when) => {
    fakeClock();
    const child = makeFakeChild();
    const cli = createClaudeProcess({ cwd: "/tmp/proj", spawnFn: fakeSpawn(child), onStderr: () => {} });
    const controller = new AbortController();
    if (when === "already") controller.abort();
    cli.spawn({ command: EXECUTABLE, args: [], env: {}, signal: controller.signal });
    controller.abort();
    expect(vi.mocked(child.kill).mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(SIGTERM_GRACE_MS);
    expect(vi.mocked(child.kill).mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    child.exit(null, "SIGKILL");
    child.closePipes();
    await cli.kill();
  });

  it("routes stderr to the active turn", async () => {
    const fake = makeFakeQuery();
    const child = makeFakeChild({ exitOnKill: true });
    const session = await startSession(fake, { spawnFn: fakeSpawn(child) });
    fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    const stderr: string[] = [];
    const turn = session.runTurn({ prompt: "one", onStderr: (chunk) => stderr.push(chunk) });
    child.stderr.write("warning: something\n");
    await vi.waitFor(() => expect(stderr).toEqual(["warning: something\n"]));
    fake.emit(result("done"));
    await turn;
  });

  it("includes the stderr tail when the CLI exits mid-turn", async () => {
    const fake = makeFakeQuery();
    const child = makeFakeChild({ exitOnKill: true });
    const session = await startSession(fake, { spawnFn: fakeSpawn(child) });
    fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    const turn = session.runTurn({ prompt: "one" });
    child.stderr.write("Error: invalid model\n");
    await rest();
    fake.end();
    await expect(turn).rejects.toThrow("Claude process exited: Error: invalid model");
  });
});

describe("a Claude CLI that exits", () => {
  it("rejects the turn with the exit code", async () => {
    const fake = makeFakeQuery();
    const child = makeFakeChild();
    const session = await startSession(fake, { spawnFn: fakeSpawn(child) });
    fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    const turn = session.runTurn({ prompt: "one" });
    child.exit(3);
    child.closePipes();
    fake.fail(new Error("Claude Code process exited with code 3"));
    await expect(turn).rejects.toMatchObject({ name: "ProviderTurnError", code: "process_exited", exitCode: 3 });
  });
});

describe("a turn after the Claude CLI exited", () => {
  it("is refused as closed, with why the CLI exited", async () => {
    const fake = makeFakeQuery();
    const child = makeFakeChild();
    const session = await startSession(fake, { spawnFn: fakeSpawn(child) });
    let reason: Error | undefined;
    session.onClose((error) => {
      reason = error;
    });
    fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    child.stderr.write("Error: invalid model\n");
    await rest();
    child.exit(3);
    child.closePipes();
    fake.fail(new Error("Claude Code process exited with code 3"));
    await vi.waitFor(() => expect(session.closed).toBe(true));
    const refused = await session.runTurn({ prompt: "one" }).catch((error: unknown) => error);
    expect(refused).toMatchObject({
      name: "SessionStateError",
      code: "closed",
      message: expect.stringContaining("invalid model"),
      cause: { name: "ProviderTurnError", code: "process_exited", exitCode: 3 },
    });
    expect((refused as Error).cause).toBe(reason);
  });

  it.each([
    ["is missing", "ENOENT", { name: "MissingCliError" }],
    ["may not be run", "EACCES", { name: "ProviderTurnError", code: "process_exited", cause: { code: "EACCES" } }],
  ])("says that the CLI %s when it never started, however late the turn comes", async (_name, code, expected) => {
    const fake = makeFakeQuery();
    const child = makeFakeChild();
    const session = await startSession(fake, { cwd: tmpdir(), spawnFn: fakeSpawn(child) });
    fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      cwd: tmpdir(),
      env: {},
      signal: new AbortController().signal,
    });
    child.emit("error", Object.assign(new Error(`spawn claude ${code}`), { code, syscall: "spawn claude" }));
    fake.fail(new Error("Failed to spawn"));
    await vi.waitFor(() => expect(session.closed).toBe(true));
    await expect(session.runTurn({ prompt: "one" })).rejects.toMatchObject(expected);
  });
});

describe("a Claude CLI that leaves something running", () => {
  it.skipIf(process.platform === "win32")(
    "ends its output for a reader, though what it left holds the pipes",
    async () => {
      const cli = createClaudeProcess({ cwd: tmpdir(), spawnFn: undefined, onStderr: () => {} });
      const script = [
        "const { spawn } = require('node:child_process');",
        "const left = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20_000)'], { stdio: ['ignore', 'inherit', 'inherit'] });",
        "process.stdout.write(`${left.pid}\\n`, () => process.exit(0));",
      ].join(" ");
      const spawned = cli.spawn({
        command: process.execPath,
        args: ["-e", script],
        env: { PATH: process.env.PATH },
        signal: new AbortController().signal,
      });
      let left = 0;
      try {
        // The Agent SDK reads the CLI like this, and only an end stops it.
        for await (const line of createInterface({ input: spawned.stdout.pipe(new PassThrough()) }))
          left = Number(line);
        expect(left).toBeGreaterThan(0);
        await cli.kill();
      } finally {
        if (left > 0) process.kill(left, "SIGKILL");
      }
    },
  );
});

describe("a Claude CLI whose output breaks", () => {
  it.each(["stdout", "stderr"] as const)(
    "fails the turn with the reason, through the Agent SDK itself, for its %s",
    async (pipe) => {
      const child = makeFakeChild({ exitOnKill: true });
      // A real child's pipes end with it, which is what the SDK waits for.
      child.once("close", () => child.stdout.push(null));
      const session = await createClaudeSession({
        cwd: tmpdir(),
        executablePath: EXECUTABLE,
        spawnFn: fakeSpawn(child),
      });
      const turn = session.runTurn({ prompt: "one" });
      const outcome = turn.catch((error: unknown) => error);
      await rest();
      const broken = new Error("read EIO");
      child[pipe].destroy(broken);
      expect(await outcome).toMatchObject({
        name: "ProviderTurnError",
        provider: "claude",
        code: "process_exited",
        cause: broken,
      });
      await session.close();
    },
  );
});

describe("a Claude CLI that cannot start", () => {
  const MISSING_FOLDER = join(tmpdir(), "claude-no-such-folder", "project");
  const enoent = () => Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT", syscall: "spawn claude" });

  /** A session whose child has been spawned but has yet to say anything. */
  async function spawned(cwd: string) {
    const fake = makeFakeQuery();
    const child = makeFakeChild();
    const session = await startSession(fake, { cwd, spawnFn: fakeSpawn(child) });
    const { signal } = new AbortController();
    fake.options().spawnClaudeCodeProcess!({ command: EXECUTABLE, args: [], cwd, env: {}, signal });
    // The SDK listens for the child's error, and ends its stream with one of its own.
    child.once("error", (error: Error) => fake.fail(new Error(`Failed to spawn: ${error.message}`)));
    return { child, session };
  }

  it.each([
    ["the folder is missing", MISSING_FOLDER, MissingFolderError],
    ["the CLI is missing", tmpdir(), MissingCliError],
  ])("rejects the turn saying %s", async (_name, cwd, expected) => {
    const { child, session } = await spawned(cwd);
    const turn = session.runTurn({ prompt: "one" });
    child.emit("error", enoent());
    await expect(turn).rejects.toBeInstanceOf(expected);
    await expect(session.runTurn({ prompt: "two" })).rejects.toBeInstanceOf(expected);
  });

  it.each([
    ["error", enoent()],
    ["close", null],
  ])("closes without a grace period once the child reports %s", async (event, detail) => {
    // Nothing moves this clock, so a close that waits on a timer never settles.
    fakeClock();
    const { child, session } = await spawned(tmpdir());
    child.emit(event, detail);
    await session.close();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("rejects the turn as failed by Claude when the spawn is refused", async () => {
    const refused = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
    const spawnFn = () => {
      throw refused;
    };
    const run = async () => {
      const session = await createClaudeSession({ cwd: tmpdir(), executablePath: EXECUTABLE, spawnFn });
      return session.runTurn({ prompt: "one" });
    };
    await expect(run()).rejects.toMatchObject({
      name: "ProviderTurnError",
      provider: "claude",
      code: "process_exited",
      cause: refused,
    });
  });

  it.each([
    ["the folder is missing", MISSING_FOLDER, MissingFolderError],
    ["the CLI is missing", tmpdir(), MissingCliError],
  ])("rejects the turn saying %s when the spawn itself throws", async (_name, cwd, expected) => {
    const fake = makeFakeQuery();
    const session = await startSession(fake, {
      cwd,
      spawnFn: () => {
        throw enoent();
      },
    });
    const turn = session.runTurn({ prompt: "one" });
    const { signal } = new AbortController();
    // The Agent SDK may start the CLI only as it is read, and end its stream with an error of its own.
    try {
      fake.options().spawnClaudeCodeProcess!({ command: EXECUTABLE, args: [], cwd, env: {}, signal });
    } catch {
      fake.fail(new Error("Claude Code process never started"));
    }
    await expect(turn).rejects.toBeInstanceOf(expected);
  });

  it("tells a missing folder through the Agent SDK itself", async () => {
    const session = await createClaudeSession({ cwd: MISSING_FOLDER, executablePath: EXECUTABLE });
    await expect(session.runTurn({ prompt: "one" })).rejects.toBeInstanceOf(MissingFolderError);
    await session.close();
  });

  it("stops a CLI that was started by an opening that then fails", async () => {
    const child = makeFakeChild();
    let input: AsyncIterator<unknown> | undefined;
    const opening = watch(
      createClaudeSession({
        cwd: tmpdir(),
        executablePath: EXECUTABLE,
        spawnFn: fakeSpawn(child),
        queryFn({ prompt, options }) {
          input = prompt[Symbol.asyncIterator]();
          options.spawnClaudeCodeProcess!({
            command: EXECUTABLE,
            args: [],
            env: {},
            signal: new AbortController().signal,
          });
          throw new Error("the SDK gave up");
        },
      }),
    );
    const outcome = expect(opening.promise).rejects.toMatchObject({
      name: "ProviderTurnError",
      message: "the SDK gave up",
    });
    await rest();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    await expect(input!.next()).resolves.toMatchObject({ done: true });
    // On Windows a folder can't be deleted while a CLI still runs in it.
    expect(opening.settled).toBe(false);
    child.exit(null, "SIGTERM");
    child.closePipes();
    await outcome;
  });
});

describe("a running Claude CLI that reports an error", () => {
  it("still counts as one that started", async () => {
    const { child, session } = await spawnedWithPid();
    child.emit("error", new Error("kill EPERM"));
    child.exit(1);
    child.closePipes();
    await vi.waitFor(() => expect(session.closed).toBe(true));
    await expect(session.runTurn({ prompt: "one" })).rejects.toMatchObject({
      name: "SessionStateError",
      code: "closed",
    });
  });

  /** A session on a CLI whose pid no process has, so that no signal reaches one. */
  async function spawnedWithPid() {
    const fake = makeFakeQuery();
    const child = Object.assign(makeFakeChild({ exitOnKill: true }), { pid: 2 ** 30 });
    const session = await startSession(fake, { cwd: tmpdir(), spawnFn: fakeSpawn(child) });
    fake.options().spawnClaudeCodeProcess!({
      command: EXECUTABLE,
      args: [],
      cwd: tmpdir(),
      env: {},
      signal: new AbortController().signal,
    });
    child.once("exit", () => fake.fail(new Error("Claude Code process exited with code 1")));
    return { child, session };
  }
});
