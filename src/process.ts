/**
 * Child-process plumbing shared by every runner: launching a CLI, telling when
 * it is over, and stopping its whole process tree. `exec-cli.ts` runs one to
 * completion.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { MissingCliError, MissingFolderError } from "./errors.js";
import { launchCommand, systemProgram, type LaunchCommand } from "./executable.js";
import { createDeferred, type Deferred } from "./timing.js";
import type { AgentProvider } from "./providers.js";
import type { SpawnFn } from "./types.js";

export const SIGTERM_GRACE_MS = 2000;

const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

export const isMissingExecutable = (error: unknown): boolean => hasCode(error, "ENOENT");

/** Why a CLI could not start. Node says ENOENT for a missing program and for a
 * missing working folder alike, so the folder is looked at. */
export function spawnFailure<E>(error: E, cli: AgentProvider, cwd: string): E | MissingCliError | MissingFolderError {
  return isMissingExecutable(error) ? missingCli(cli, cwd) : error;
}

/** What to say of a CLI that was not found. Without the folder it was to run
 * in, that is what is missing. */
export function missingCli(cli: AgentProvider, cwd: string): MissingCliError | MissingFolderError {
  return statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
    ? new MissingCliError(cli)
    : new MissingFolderError(cwd);
}

/** The command line for `spawnFn` to run. A host's or a test's own spawn is
 * asked for a CLI by its name, installed or not. Node's never is on Windows
 * (see {@link launchCommand}). */
export const launchFor = (
  spawnFn: SpawnFn,
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string | undefined,
): LaunchCommand => launchCommand(command, args, env, { cwd, replacedSpawn: spawnFn !== nodeSpawn });

interface SpawnCliOptions {
  /** Names the CLI in a MissingCliError. */
  cli: AgentProvider;
  spawnFn: SpawnFn;
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Spawn a CLI with piped stdio through {@link launchCommand}. Off Windows it
 * leads its own process group, so stopping it reaches the shells and tools it
 * started as well. A spawn that throws says why, as {@link spawnFailure} does. */
export function spawnCli(options: SpawnCliOptions): ChildProcess {
  try {
    const launch = launchFor(options.spawnFn, options.command, options.args, options.env, options.cwd);
    return options.spawnFn(launch.command, launch.args, {
      ...launch.options,
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      // A host with no console of its own would flash one on Windows.
      windowsHide: true,
    });
  } catch (error) {
    throw spawnFailure(error, options.cli, options.cwd);
  }
}

/** How long the last output of a CLI that exited may take to be read, while
 * something it started still holds its pipes. */
const EXIT_DRAIN_MS = 500;

/** Stop listening to a child, whose pipes would otherwise keep this process
 * open. They end first: a reader waiting for that would never hear of it. */
export function releaseOutput(child: ChildProcess): void {
  for (const stream of [child.stdout, child.stderr]) {
    stream?.push(null);
    stream?.destroy();
  }
}

/** How often the process group of a CLI that was stopped is looked at for what is left in it. */
const GROUP_POLL_MS = 20;

/** Whether the process group that `child` led has anyone left in it. No new
 * process gets the id of a group with members, so a group watched since its
 * leader exited is still that one. */
function groupLives(child: ChildProcess): boolean {
  if (child.pid === undefined || process.platform === "win32") return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    // Its members are there, but not ours to signal.
    return hasCode(error, "EPERM");
  }
}

/** How a child process was done with. */
export type ChildEnd =
  | { kind: "exited"; code: number | null; signal: NodeJS.Signals | null }
  /** It never started. */
  | { kind: "failed"; error: Error }
  /** It, or something it started, outlived every signal, and was left. */
  | { kind: "abandoned" };

export interface ChildSupervisor {
  /** Settles once, when nothing more is to come from the child. */
  readonly ended: Promise<ChildEnd>;
  readonly over: boolean;
  /** Terminate the child and what it started, once, as {@link terminateTree} does. */
  stop(first?: NodeJS.Signals): void;
}

/** Watches a child until it is done with, which is the same for every CLI:
 *
 * - It exited and its output was read. What it started can hold its pipes for
 *   ever, and `close` then never comes, so a short time after the exit they
 *   are let go. Not while it is being stopped, since the SIGKILL is still to
 *   reach what holds them.
 * - It never started.
 * - It was stopped, and nothing is left in its process group either, or that
 *   has been sent its SIGKILL. What it started may ignore SIGTERM and hold none
 *   of its pipes. A CLI that exits by itself may leave a daemon on purpose, so
 *   then nobody looks.
 * - It was stopped, and termination gave up.
 *
 * A child whose output can't be read is stopped. */
export function superviseChild(
  child: ChildProcess,
  {
    onOutputError,
    ownGroup = true,
    leavesDaemon = false,
    unref = false,
  }: {
    /** Its stdout or stderr broke before anything stopped it, which is why
     * what it was run for failed. Called at once, and at most once. */
    onOutputError: (error: Error) => void;
    /** It was started to lead its own process group, off Windows. False when it
     * is in ours, and only it may be signalled. */
    ownGroup?: boolean;
    /** It may have started a daemon that others use too. On Windows only the
     * child itself is stopped then: a daemon that left the process group
     * elsewhere is still in the tree there. */
    leavesDaemon?: boolean;
    /** Termination's timers don't keep this process open. */
    unref?: boolean;
  },
): ChildSupervisor {
  const ended = createDeferred<ChildEnd>();
  let stopping = false;
  let killed = false;
  let drain: ReturnType<typeof setTimeout> | undefined;
  const end = (how: ChildEnd): void => {
    if (ended.settled) return;
    clearTimeout(drain);
    ended.resolve(how);
  };
  const kill = (signal: NodeJS.Signals): void => {
    killed ||= signal === "SIGKILL";
    if (process.platform === "win32" ? !leavesDaemon : ownGroup) signalProcessTree(child, signal);
    else child.kill(signal);
  };
  const stop = (first?: NodeJS.Signals): void => {
    if (stopping || ended.settled) return;
    stopping = true;
    void terminateTree(kill, ended, { unref, ...(first ? { first } : {}) }).then(() => {
      if (ended.settled) return;
      releaseOutput(child);
      child.unref();
      end({ kind: "abandoned" });
    });
  };
  for (const stream of [child.stdout, child.stderr]) {
    // Stays for good: an error nobody listens for would crash the host.
    stream?.on("error", (error: Error) => {
      if (stopping || ended.settled) return;
      stop();
      onOutputError(error);
    });
  }
  child.on("error", (error) => {
    // One with a pid did start (a signal could not reach it, say), and lives on.
    if (child.pid === undefined) end({ kind: "failed", error });
  });
  child.once("exit", (code, signal) => {
    // After a wait the timer comes before the pipes are read: one more turn
    // lets a host that was busy meanwhile read them.
    drain = setTimeout(
      () =>
        setImmediate(() => {
          if (ended.settled || stopping) return;
          releaseOutput(child);
          end({ kind: "exited", code, signal });
        }),
      EXIT_DRAIN_MS,
    );
    if (unref) drain.unref?.();
  });
  child.once("close", (code, signal) => {
    const endWithGroup = (): void => {
      // Not unref'd: without the child, this process could exit before the SIGKILL.
      if (stopping && !killed && ownGroup && groupLives(child)) setTimeout(endWithGroup, GROUP_POLL_MS);
      else end({ kind: "exited", code, signal });
    };
    endWithGroup();
  });
  return {
    ended: ended.promise,
    get over() {
      return ended.settled;
    },
    stop,
  };
}

/** Sends the prompt on stdin and closes it, so it never appears in argv. */
export function writePrompt(child: ChildProcess, prompt: string): void {
  const stdin = child.stdin;
  if (!stdin) return;
  // EPIPE arrives when the child exits before draining stdin; the close
  // handler already reports that outcome.
  stdin.on("error", () => {});
  stdin.end(prompt);
}

/** Send the process `first` (SIGTERM) now, SIGKILL it after `graceMs` unless
 * that was the first already, and resolve once it has exited, or `graceMs`
 * after the SIGKILL, so a process that ignores even that (a zombie the OS has
 * not reaped) cannot hang the caller. An exit seen before the SIGKILL timer
 * fires stops it, even one in the same tick. */
export function terminateTree(
  kill: (signal: NodeJS.Signals) => void,
  exited: Pick<Deferred<unknown>, "promise" | "settled">,
  {
    first = "SIGTERM",
    graceMs = SIGTERM_GRACE_MS,
    unref = false,
  }: { first?: NodeJS.Signals; graceMs?: number; unref?: boolean } = {},
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const afterGrace = (next: () => void): void => {
    timer = setTimeout(next, graceMs);
    if (unref) timer.unref?.();
  };
  const send = (signal: NodeJS.Signals): void => {
    try {
      kill(signal);
    } catch {
      // The process may be gone already; its exit, or the give-up, settles this.
    }
  };
  const gaveUp = new Promise<void>((resolve) => {
    const killForGood = (): void => {
      send("SIGKILL");
      afterGrace(resolve);
    };
    if (first === "SIGKILL") return killForGood();
    send(first);
    afterGrace(() => {
      if (!exited.settled) killForGood();
    });
  });
  const stopped = Promise.race([exited.promise.then(() => {}), gaveUp]);
  const clear = (): void => clearTimeout(timer);
  stopped.then(clear, clear);
  return stopped;
}

/** Send `signal` to a child and everything it started. */
export function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid && process.platform === "win32") {
    void killWindowsTree(child, signal);
    return;
  }
  if (child.pid) {
    try {
      // Each CLI is spawned as a detached process-group leader. Signaling the
      // negative pid reaches its shell/tool descendants as well.
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to the direct child if the group is already unavailable.
    }
  }
  signalChild(child, signal);
}

/** Send `signal` to a child alone. */
function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    // The process may already have exited.
  }
}

/** Runs Windows's `taskkill`, and answers whether it stopped all it was to. */
export type Taskkill = (args: readonly string[]) => Promise<boolean>;

const runTaskkill: Taskkill = (args) =>
  new Promise((resolve, reject) => {
    const killer = nodeSpawn(systemProgram("taskkill.exe"), args, { stdio: "ignore", windowsHide: true });
    killer.once("error", reject);
    killer.once("exit", (code) => resolve(code === 0));
  });

/** Stop a child and what it started on Windows, which has no process groups:
 * `taskkill /T` finds the tree by who started whom, so it must run while the
 * child lives. A console program, as every CLI here is, can refuse to be
 * asked. The whole tree is forced at once then: killing the child alone, such
 * as the cmd.exe of a batch shim, would leave the CLI where no later kill
 * finds it. */
export async function killWindowsTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  taskkill: Taskkill = runTaskkill,
): Promise<void> {
  const stopTree = async (...force: string[]): Promise<boolean> => {
    // Another program may have the pid of a child that is gone.
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    return taskkill(["/pid", String(child.pid), "/T", ...force]).catch(() => false);
  };
  if (signal !== "SIGKILL" && (await stopTree())) return;
  if (!(await stopTree("/F"))) signalChild(child, signal);
}
