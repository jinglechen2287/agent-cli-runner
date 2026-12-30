import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortError, MissingCliError } from "../src/errors.js";
import { createDeferred } from "../src/timing.js";
import { createLineSplitter } from "../src/text-stream.js";
import { execCli, ExecCliError } from "../src/exec-cli.js";
import { killWindowsTree, SIGTERM_GRACE_MS, spawnCli, superviseChild, terminateTree } from "../src/process.js";
import { childEnv, envValue, removeEnv } from "../src/child-env.js";
import { launchCommand, resolveExecutable, resolveRealPath } from "../src/executable.js";
import { advance, fakeClock, watch } from "./helpers/clock.js";
import { tick } from "./helpers/fake-acp.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";

const folders: string[] = [];
/** A temp folder that goes with the test. */
function tempFolder(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  folders.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(files: readonly string[]): string {
  const dir = tempFolder("resolve-exe-");
  for (const file of files) writeFileSync(join(dir, file), "");
  return dir;
}

describe("resolveExecutable on Windows", () => {
  it("finds a PATHEXT match and skips an extensionless script beside it", () => {
    const dir = makeDir(["codex", "codex.cmd"]);
    expect(resolveExecutable("codex", { PATH: dir, PATHEXT: ".EXE;.CMD" }, { platform: "win32" })).toBe(
      join(dir, "codex.cmd"),
    );
  });

  it("reads Path and PATHEXT whatever their case", () => {
    const dir = makeDir(["codex.cmd"]);
    expect(resolveExecutable("codex", { Path: dir, PathExt: ".cmd" }, { platform: "win32" })).toBe(
      join(dir, "codex.cmd"),
    );
  });

  it("searches directories in PATH order, then extensions in PATHEXT order", () => {
    const first = makeDir(["codex.cmd"]);
    const second = makeDir(["codex.exe"]);
    const both = makeDir(["codex.cmd", "codex.exe"]);
    const env = { PATHEXT: ".EXE;.CMD" };
    expect(resolveExecutable("codex", { ...env, PATH: `${first};${second}` }, { platform: "win32" })).toBe(
      join(first, "codex.cmd"),
    );
    expect(resolveExecutable("codex", { ...env, PATH: both }, { platform: "win32" })).toBe(join(both, "codex.exe"));
  });

  it("falls back to the default PATHEXT when the env sets none", () => {
    const dir = makeDir(["codex.cmd"]);
    expect(resolveExecutable("codex", { PATH: dir }, { platform: "win32" })).toBe(join(dir, "codex.cmd"));
  });

  it("takes a name that already has an extension as it is", () => {
    const dir = makeDir(["cli.js"]);
    expect(resolveExecutable("cli.js", { PATH: dir }, { platform: "win32" })).toBe(join(dir, "cli.js"));
  });

  it("checks a path in place, adding PATHEXT extensions", () => {
    const dir = makeDir(["codex.cmd"]);
    expect(resolveExecutable(join(dir, "codex"), { PATH: "" }, { platform: "win32" })).toBe(join(dir, "codex.cmd"));
  });

  it("returns undefined when nothing matches", () => {
    const dir = makeDir(["codex"]);
    expect(resolveExecutable("codex", { PATH: dir }, { platform: "win32" })).toBeUndefined();
    expect(resolveExecutable(join(dir, "missing"), { PATH: dir }, { platform: "win32" })).toBeUndefined();
  });

  it("resolves a relative path and relative PATH entries against cwd", () => {
    const cwd = makeDir([]);
    mkdirSync(join(cwd, "bin"));
    writeFileSync(join(cwd, "bin", "codex.cmd"), "");
    const options = { platform: "win32" as const, cwd };
    expect(resolveExecutable(join("bin", "codex"), { PATH: "" }, options)).toBe(join(cwd, "bin", "codex.cmd"));
    expect(resolveExecutable("codex", { PATH: "bin" }, options)).toBe(join(cwd, "bin", "codex.cmd"));
  });

  it("accepts quoted PATH entries, as Windows does", () => {
    const dir = makeDir(["codex.exe"]);
    expect(resolveExecutable("codex", { PATH: `"${dir}"` }, { platform: "win32" })).toBe(join(dir, "codex.exe"));
  });

  it("ignores directories named like the executable", () => {
    const dir = makeDir([]);
    mkdirSync(join(dir, "codex.exe"));
    expect(resolveExecutable("codex", { PATH: dir }, { platform: "win32" })).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("resolveExecutable off Windows", () => {
  it("resolves a relative path and relative PATH entries against cwd", () => {
    const cwd = makeDir([]);
    mkdirSync(join(cwd, "bin"));
    writeFileSync(join(cwd, "bin", "claude"), "#!/bin/sh\n");
    chmodSync(join(cwd, "bin", "claude"), 0o755);
    expect(resolveExecutable("bin/claude", { PATH: "" }, { cwd })).toBe(join(cwd, "bin", "claude"));
    expect(resolveExecutable("claude", { PATH: "bin" }, { cwd })).toBe(join(cwd, "bin", "claude"));
  });
});

describe("resolveRealPath", () => {
  it.skipIf(process.platform === "win32")("follows PATH and links to where a CLI really lives", async () => {
    const dir = makeDir([]);
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "claude-2.1"), "#!/bin/sh\n");
    chmodSync(join(dir, "claude-2.1"), 0o755);
    symlinkSync(join(dir, "claude-2.1"), join(dir, "bin", "claude"));
    const env = { PATH: join(dir, "bin") };
    expect(await resolveRealPath("claude", env, { platform: "linux" })).toBe(join(realpathSync(dir), "claude-2.1"));
    expect(await resolveRealPath("codex", env, { platform: "linux" })).toBeNull();
  });

  it("answers nothing on Windows, where PATH holds shims and not links", async () => {
    const dir = makeDir(["codex.cmd"]);
    expect(await resolveRealPath("codex", { PATH: dir }, { platform: "win32" })).toBeNull();
  });
});

describe("launchCommand", () => {
  it("leaves the command alone off Windows", () => {
    expect(launchCommand("codex", ["a b"], { PATH: "" }, { platform: "linux" })).toEqual({
      command: "codex",
      args: ["a b"],
      options: {},
    });
  });

  it("runs a resolved Windows binary directly", () => {
    const dir = makeDir(["codex.exe"]);
    expect(launchCommand("codex", ["app-server"], { PATH: dir }, { platform: "win32" })).toEqual({
      command: join(dir, "codex.exe"),
      args: ["app-server"],
      options: {},
    });
  });

  it("takes a Windows name that isn't on PATH as missing, also when the working folder has a program of that name", () => {
    const cwd = makeDir(["codex.exe"]);
    expect(() => launchCommand("codex", ["x"], { PATH: makeDir([]) }, { platform: "win32", cwd })).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
  });

  it("hands a spawn that replaces Node's the name as it is", () => {
    expect(launchCommand("codex", ["x"], { PATH: "" }, { platform: "win32", replacedSpawn: true })).toEqual({
      command: "codex",
      args: ["x"],
      options: {},
    });
  });

  it("finds cmd.exe where Windows is installed when nothing names it", () => {
    const dir = makeDir(["codex.cmd"]);
    vi.stubEnv("ComSpec", undefined);
    vi.stubEnv("SystemRoot", "D:\\Win");
    try {
      expect(launchCommand("codex", [], { PATH: dir }, { platform: "win32" }).command).toBe(
        "D:\\Win\\System32\\cmd.exe",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("routes a Windows batch file through cmd.exe with verbatim arguments", () => {
    const dir = makeDir(["codex.cmd"]);
    const launch = launchCommand("codex", ["app-server"], { PATH: dir, ComSpec: "C:\\cmd.exe" }, { platform: "win32" });
    expect(launch.command).toBe("C:\\cmd.exe");
    expect(launch.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(launch.args).toHaveLength(4);
    expect(launch.options).toEqual({ windowsVerbatimArguments: true });
  });

  it("refuses a line break that cmd.exe would cut the command at", () => {
    const dir = makeDir(["codex.cmd"]);
    expect(() => launchCommand("codex", ["a\nb"], { PATH: dir }, { platform: "win32" })).toThrow();
  });

  it.runIf(process.platform === "win32")("passes tricky arguments through an npm-style shim intact", () => {
    const dir = tempFolder("shim with space-");
    writeFileSync(join(dir, "echo.js"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
    writeFileSync(join(dir, "echo-args.cmd"), '@node "%~dp0echo.js" %*\r\n');
    const args = [
      "plain",
      "with space",
      'x"y&z',
      "a&b|c<d>e",
      "100%",
      "%PATH%",
      "trailing\\",
      'back\\"slash',
      "^caret",
      "!bang",
      "(paren)",
      "",
    ];
    const launch = launchCommand("echo-args", args, { PATH: dir }, { platform: "win32" });
    const output = execFileSync(launch.command, launch.args, {
      ...launch.options,
      encoding: "utf8",
      env: process.env,
    });
    expect(JSON.parse(output)).toEqual(args);
  });

  it.runIf(process.platform === "win32")(
    "stops the program a batch file started when its time runs out",
    async () => {
      const dir = tempFolder("shim-kill-");
      const pidFile = join(dir, "pid");
      writeFileSync(
        join(dir, "hang.js"),
        `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
          "setInterval(() => {}, 1000);\n",
      );
      writeFileSync(join(dir, "hang.cmd"), '@node "%~dp0hang.js" %*\r\n');
      const env = { ...process.env, PATH: `${dir};${process.env.PATH ?? ""}` };
      await expect(execCli("hang", [], { env, timeoutMs: 3_000 })).rejects.toMatchObject({ killed: true });
      const pid = Number(readFileSync(pidFile, "utf8"));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 2_000 });
    },
    15_000,
  );
});

describe("superviseChild", () => {
  it.runIf(process.platform === "win32")(
    "leaves the daemon of a CLI that may have started one",
    async () => {
      const pidFile = join(tempFolder("daemon-"), "pid");
      const cli = [
        "const { spawn } = require('node:child_process');",
        "const daemon = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });",
        "require('node:fs').writeFileSync(process.argv[1], String(daemon.pid));",
        "setInterval(() => {}, 1000);",
      ].join(" ");
      const child = spawn(process.execPath, ["-e", cli, pidFile], { stdio: "pipe" });
      const supervisor = superviseChild(child, { leavesDaemon: true, onOutputError: () => {} });
      try {
        await vi.waitFor(() => expect(Number(readFileSync(pidFile, "utf8"))).toBeGreaterThan(0), { timeout: 10_000 });
      } finally {
        supervisor.stop();
        await supervisor.ended;
      }
      const daemon = Number(readFileSync(pidFile, "utf8"));
      expect(() => process.kill(daemon, "SIGKILL")).not.toThrow();
    },
    20_000,
  );
});

describe("killWindowsTree", () => {
  const PID = 4321;
  /** Stops a child with a `taskkill` that does as `answers` says for each try, forced or not. */
  async function killed(
    signal: NodeJS.Signals,
    answers: { asked?: boolean; forced?: boolean | Error },
    child = makeFakeChild(),
  ) {
    const tried: string[] = [];
    // The fake has the parts of a ChildProcess that a kill uses.
    await killWindowsTree(Object.assign(child, { pid: PID }) as unknown as ChildProcess, signal, async (args) => {
      tried.push(args.join(" "));
      const answer = args.includes("/F") ? answers.forced : answers.asked;
      if (answer instanceof Error) throw answer;
      return answer === true;
    });
    return { tried, direct: child.kill.mock.calls };
  }
  const ASKED = `/pid ${PID} /T`;
  const FORCED = `/pid ${PID} /T /F`;

  it.each([
    ["asks the tree to stop", "SIGTERM", { asked: true }, [ASKED], []],
    [
      "forces the whole tree at once when a program in it refuses",
      "SIGTERM",
      { asked: false, forced: true },
      [ASKED, FORCED],
      [],
    ],
    ["forces the tree straight away for a SIGKILL", "SIGKILL", { forced: true }, [FORCED], []],
    [
      "stops the child alone when the tree can't be forced",
      "SIGTERM",
      { asked: false, forced: false },
      [ASKED, FORCED],
      [["SIGTERM"]],
    ],
    [
      "stops the child alone when there is no taskkill",
      "SIGKILL",
      { forced: new Error("spawn taskkill.exe ENOENT") },
      [FORCED],
      [["SIGKILL"]],
    ],
  ] as const)("%s", async (_what, signal, answers, tried, direct) => {
    expect(await killed(signal, answers)).toEqual({ tried, direct });
  });

  it("names no pid of a child that has exited, which another program may have by now", async () => {
    const child = makeFakeChild();
    child.exit(0);
    expect((await killed("SIGKILL", { forced: true }, child)).tried).toEqual([]);
  });
});

describe("createLineSplitter", () => {
  it("joins a line, and a character, split across chunks", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    const bytes = Buffer.from("h\u00e9llo\nwor");
    // The cut falls inside the two bytes of "\u00e9".
    splitter.push(bytes.subarray(0, 2));
    splitter.push(bytes.subarray(2));
    splitter.push("ld\nlast");
    expect(lines).toEqual(["h\u00e9llo", "world"]);
    splitter.flush();
    expect(lines).toEqual(["h\u00e9llo", "world", "last"]);
  });

  it("reads a chunk that arrives while it hands over a line in the same pass", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => {
      lines.push(line);
      if (line === "b") splitter.push("c\n");
    });
    splitter.push("a\nb\n");
    expect(lines).toEqual(["a", "b", "c"]);
  });

  it("says so once of a line that grows past the limit, and goes on with the next", () => {
    const lines: string[] = [];
    const onTooLong = vi.fn();
    const splitter = createLineSplitter((line) => lines.push(line), { onTooLong, maxChars: 8 });
    for (const chunk of ["12345678", "\n1234", "56789", "0123456789", "end\nnext\nla", "st"]) splitter.push(chunk);
    splitter.flush();
    expect(lines).toEqual(["12345678", "next", "last"]);
    expect(onTooLong.mock.calls).toEqual([[expect.any(Error)]]);
  });

  it.each([
    ["at once", ["123456789\nnext\n"]],
    ["with its last piece", ["12345678", "9\nnext\n"]],
  ])("says so of a line that passes the limit %s, its end included", (_, chunks) => {
    const lines: string[] = [];
    const onTooLong = vi.fn();
    const splitter = createLineSplitter((line) => lines.push(line), { onTooLong, maxChars: 8 });
    for (const chunk of chunks) splitter.push(chunk);
    expect(lines).toEqual(["next"]);
    expect(onTooLong).toHaveBeenCalledOnce();
  });

  it("emits every line of one chunk, in order", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    splitter.push("a\n\nb\nc\n");
    splitter.flush();
    expect(lines).toEqual(["a", "", "b", "c"]);
  });
});

describe("terminateTree", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends SIGTERM at once and SIGKILL after the grace period, then gives up", async () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    let done = false;
    void terminateTree(kill, createDeferred(), { graceMs: 100 }).then(() => {
      done = true;
    });
    expect(kill.mock.calls).toEqual([["SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(100);
    expect(kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(true);
  });

  it("resolves when the process exits, and escalates no further", async () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const exited = createDeferred();
    const stopping = terminateTree(kill, exited, { graceMs: 100 });
    exited.resolve();
    await stopping;
    await vi.advanceTimersByTimeAsync(500);
    expect(kill.mock.calls).toEqual([["SIGTERM"]]);
  });

  it("gives up one grace period after a SIGKILL that comes first", async () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    let done = false;
    void terminateTree(kill, createDeferred(), { first: "SIGKILL", graceMs: 100 }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    expect(kill.mock.calls).toEqual([["SIGKILL"]]);
  });

  it("still gives up when a signal cannot be sent", async () => {
    vi.useFakeTimers();
    const kill = vi.fn((signal: NodeJS.Signals) => {
      if (signal === "SIGKILL") throw new Error("kill ESRCH");
    });
    let done = false;
    void terminateTree(kill, createDeferred(), { graceMs: 100 }).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toBe(true);
  });

  it("stops the SIGKILL for an exit seen in the same tick as its timer", () => {
    vi.useFakeTimers();
    const kill = vi.fn();
    const exited = createDeferred();
    void terminateTree(kill, exited, { graceMs: 100 });
    exited.resolve();
    vi.advanceTimersByTime(100);
    expect(kill.mock.calls).toEqual([["SIGTERM"]]);
  });
});

describe("spawnCli", () => {
  it("spawns with piped stdio, in the given cwd and env, as a group leader off Windows", () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn(fakeSpawn(child));
    const spawned = spawnCli({
      cli: "codex",
      spawnFn,
      command: process.execPath,
      args: ["--version"],
      cwd: "/tmp",
      env: { PATH: "/usr/bin" },
    });
    expect(spawned).toBe(child);
    expect(spawnFn).toHaveBeenCalledWith(
      process.execPath,
      ["--version"],
      expect.objectContaining({
        cwd: "/tmp",
        env: { PATH: "/usr/bin" },
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      }),
    );
  });

  it("reports a binary the spawn could not find as a missing CLI", () => {
    const spawnFn = () => {
      throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    };
    expect(() =>
      spawnCli({
        cli: "codex",
        spawnFn,
        command: "codex",
        args: [],
        cwd: tmpdir(),
        env: {},
      }),
    ).toThrow(MissingCliError);
  });
});

describe("execCli", () => {
  it("resolves with the output and exit code of a command that fails", async () => {
    await expect(
      execCli(
        process.execPath,
        ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 3"],
        { env: process.env, timeoutMs: 10_000 },
      ),
    ).resolves.toEqual({ stdout: "out", stderr: "err", exitCode: 3 });
  });

  it("rejects a command that isn't there with ENOENT", async () => {
    await expect(execCli("/no/such/cli", [], { env: process.env, timeoutMs: 10_000 })).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.runIf(process.platform === "win32")(
    "runs no program of the working folder in place of one that isn't on PATH",
    async () => {
      const cwd = tempFolder("planted-");
      copyFileSync(process.execPath, join(cwd, "planted.exe"));
      await expect(
        execCli("planted", ["--version"], { cwd, env: process.env, timeoutMs: 10_000 }),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(() =>
        spawnCli({ cli: "codex", spawnFn: spawn, command: "planted", args: [], cwd, env: process.env }),
      ).toThrow(MissingCliError);
    },
  );

  it("stops a command that prints without end, and keeps what fits", async () => {
    const failure = await execCli(
      process.execPath,
      ["-e", "setInterval(() => process.stdout.write('x'.repeat(300_000)), 1)"],
      {
        env: process.env,
        timeoutMs: 30_000,
      },
    ).then(
      () => undefined,
      (error: { code?: string; stdout?: string }) => error,
    );
    expect(failure?.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    expect(failure?.stdout).toHaveLength(1_000_000);
  });

  it("gives a command that reads its input nothing to wait for", async () => {
    await expect(
      execCli(
        process.execPath,
        ["-e", "process.stdin.on('data', () => {}).on('end', () => process.stdout.write('read'))"],
        { env: process.env, timeoutMs: 5_000 },
      ),
    ).resolves.toMatchObject({ stdout: "read", exitCode: 0 });
  }, 15_000);

  it.skipIf(process.platform === "win32")(
    "answers for a command that exited, though what it started holds its output open",
    async () => {
      const script = [
        "const { spawn } = require('node:child_process');",
        "const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });",
        "process.stdout.write(String(worker.pid), () => process.exit(3));",
      ].join(" ");
      const outcome = await execCli(process.execPath, ["-e", script], { env: process.env, timeoutMs: 5_000 }).catch(
        (error: ExecCliError) => error,
      );
      const workerPid = Number(outcome.stdout);
      // Signalling pid 0 (an empty stdout) would reach the test runner itself.
      if (Number.isSafeInteger(workerPid) && workerPid > 0) process.kill(workerPid, "SIGKILL");
      expect(outcome).toMatchObject({ exitCode: 3, stdout: expect.stringMatching(/^\d+$/) });
    },
    15_000,
  );

  /** The outcome of `script`, timed out `graceMs` ago. The clock stands still
   * until the script says it is ready, by writing the file named in its first
   * argument, and until what it printed first has been read. */
  async function timedOut(script: string, graceMs = 0): Promise<ExecCliError | undefined> {
    fakeClock();
    const ready = join(tempFolder("exec-cli-"), "ready");
    const outcome = execCli(process.execPath, ["-e", script, ready], { env: process.env, timeoutMs: 1_000 }).then(
      () => undefined,
      (error: unknown) => {
        if (!(error instanceof ExecCliError)) throw error;
        return error;
      },
    );
    while (!existsSync(ready)) await tick();
    await advance(1_000 + graceMs);
    return outcome;
  }

  const READY = "require('node:fs').writeFileSync(process.argv[1], '')";

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the timeout of a command that never exits, whatever it is sent", async () => {
    fakeClock();
    const child = makeFakeChild();
    const outcome = watch(execCli("cli", [], { cwd: tmpdir(), env: {}, timeoutMs: 1_000, spawnFn: fakeSpawn(child) }));
    const failed = expect(outcome.promise).rejects.toMatchObject({ killed: true, stdout: "partial" });
    child.stdout.write("partial");
    await advance(1_000 + 2 * SIGTERM_GRACE_MS);
    expect(outcome.settled).toBe(true);
    await failed;
  });

  it("rejects a command it killed, carrying what it printed first", async () => {
    expect(
      await timedOut(`setInterval(() => {}, 1000); process.stdout.write('partial', () => { ${READY}; });`),
    ).toMatchObject({ killed: true, stdout: "partial" });
  });

  it.skipIf(process.platform === "win32")(
    "lets a command clean up on SIGTERM, and still reports the timeout",
    async () => {
      expect(
        await timedOut(
          [
            "process.on('SIGTERM', () => process.stdout.write('cleaned', () => process.exit(0)));",
            "setInterval(() => {}, 1000);",
            READY,
          ].join(" "),
        ),
      ).toMatchObject({ killed: true, stdout: "cleaned" });
    },
  );

  it.skipIf(process.platform === "win32")(
    "settles when something the command started holds its output open",
    async () => {
      // One grace period until the SIGKILL, and one more for the output to close.
      const failure = await timedOut(
        [
          "const { spawn } = require('node:child_process');",
          "const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });",
          "process.on('SIGTERM', () => {});",
          "setInterval(() => {}, 1000);",
          `process.stdout.write(String(worker.pid), () => { ${READY}; });`,
        ].join(" "),
        2 * SIGTERM_GRACE_MS,
      );
      const workerPid = Number(failure?.stdout);
      // Signalling pid 0 (an empty stdout) would reach the test runner itself.
      if (Number.isSafeInteger(workerPid) && workerPid > 0) {
        try {
          process.kill(workerPid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      expect(failure).toMatchObject({ killed: true });
      expect(workerPid).toBeGreaterThan(0);
    },
  );

  it.skipIf(process.platform === "win32")("kills a command that ignores SIGTERM at the timeout", async () => {
    expect(
      await timedOut(
        `process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 5000); ${READY};`,
        SIGTERM_GRACE_MS,
      ),
    ).toMatchObject({ killed: true, signal: "SIGKILL" });
  });
});

describe("execCli given a signal", () => {
  it("starts nothing once the signal has fired", async () => {
    const marker = join(tempFolder("exec-cli-"), "started");
    const script = "require('node:fs').writeFileSync(process.argv[1], '')";
    await expect(
      execCli(process.execPath, ["-e", script, marker], {
        env: process.env,
        timeoutMs: 10_000,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(existsSync(marker)).toBe(false);
  });

  it("stops the command and what it started, and rejects with AbortError", async () => {
    const ready = join(tempFolder("exec-cli-"), "ready");
    const controller = new AbortController();
    // Neither goes away by itself, and the worker holds the command's output open.
    const outcome = execCli(
      process.execPath,
      [
        "-e",
        [
          "const { spawn } = require('node:child_process');",
          "const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });",
          "setInterval(() => {}, 1000);",
          "require('node:fs').writeFileSync(process.argv[1], String(worker.pid));",
        ].join(" "),
        ready,
      ],
      { env: process.env, timeoutMs: 60_000, signal: controller.signal },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await vi.waitFor(() => expect(readFileSync(ready, "utf8")).toMatch(/^\d+$/), { timeout: 10_000 });
    } finally {
      controller.abort();
      await outcome;
    }
    const worker = Number(readFileSync(ready, "utf8"));
    try {
      expect(await outcome).toBeInstanceOf(AbortError);
      await vi.waitFor(() => expect(() => process.kill(worker, 0)).toThrow(), { timeout: 5_000 });
    } finally {
      try {
        process.kill(worker, "SIGKILL");
      } catch {
        // Already gone, as it should be.
      }
    }
  }, 30_000);
});

describe("environment names", () => {
  it("match in any case on Windows, and exactly elsewhere", () => {
    const env = { Opencode_Config: "file", PATH: "/bin" };
    expect(envValue(env, "OPENCODE_CONFIG", "win32")).toBe("file");
    expect(envValue(env, "OPENCODE_CONFIG", "linux")).toBeUndefined();
    removeEnv(env, "OPENCODE_CONFIG", "linux");
    expect(env).toEqual({ Opencode_Config: "file", PATH: "/bin" });
    removeEnv(env, "OPENCODE_CONFIG", "win32");
    expect(env).toEqual({ PATH: "/bin" });
  });

  it("read the spelling a Windows child would get when there are several", () => {
    // Node hands a child the first of them in sorted order.
    expect(envValue({ path: "c", Path: "b", PATH: "a" }, "Path", "win32")).toBe("a");
  });

  it("are stripped from a child's environment in any case on Windows", () => {
    const env = { Codex_Thread_Id: "parent", Keep: "1" };
    expect(childEnv("codex", env, "win32")).toEqual({ Keep: "1" });
    expect(childEnv("codex", env, "linux")).toEqual(env);
  });
});

describe("childEnv for agy", () => {
  it("strips agy's conversation variable and keeps the rest", () => {
    expect(childEnv("agy", { PATH: "/usr/bin", ANTIGRAVITY_CONVERSATION_ID: "parent", CODEX_THREAD_ID: "t" })).toEqual({
      PATH: "/usr/bin",
      CODEX_THREAD_ID: "t",
    });
  });
});

describe("childEnv for opencode", () => {
  it("strips the variables OpenCode sets in its own shells and keeps the rest", () => {
    expect(
      childEnv("opencode", {
        PATH: "/usr/bin",
        OPENCODE: "1",
        OPENCODE_CLIENT: "acp",
        OPENCODE_SESSION_ID: "ses_parent",
        OPENCODE_TERMINAL: "1",
        OPENCODE_CONFIG_CONTENT: "{}",
      }),
    ).toEqual({ PATH: "/usr/bin", OPENCODE_CONFIG_CONTENT: "{}" });
  });
});

describe("childEnv for hermes", () => {
  it("strips what the Hermes gateway sets for its tool shells, and keeps HERMES_HOME", () => {
    expect(
      childEnv("hermes", {
        PATH: "/usr/bin",
        HERMES_HOME: "/Users/me/.hermes/profiles/work",
        HERMES_SESSION_ID: "local-parent",
        HERMES_QUIET: "1",
        HERMES_AGENT: "true",
        HERMES_GATEWAY_SESSION: "1",
      }),
    ).toEqual({ PATH: "/usr/bin", HERMES_HOME: "/Users/me/.hermes/profiles/work" });
  });
});
