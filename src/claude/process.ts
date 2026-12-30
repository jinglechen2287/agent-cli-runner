/** The CLI process under a Claude session, which the Agent SDK asks for. */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import type { SpawnedProcess, SpawnOptions as SdkSpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { isTypedError, ProviderTurnError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import { createChunkDecoder } from "../text-stream.js";
import { signalProcessTree, spawnCli, spawnFailure, superviseChild, type ChildSupervisor } from "../process.js";
import type { SpawnFn } from "../types.js";

/** Most of the stderr tail kept for a process-exit error. */
const STDERR_TAIL_CHARS = 2_000;

/** The SDK's view of a spawned CLI: its pipes, its state, and a kill that
 * reaches the process tree. */
function toSpawnedProcess(child: ChildProcess): SpawnedProcess {
  if (!child.stdin || !child.stdout) {
    throw new Error("Claude process was spawned without stdio pipes");
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  return {
    stdin,
    stdout,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill(signal) {
      signalProcessTree(child, signal);
      return true;
    },
    on: child.on.bind(child) as SpawnedProcess["on"],
    once: child.once.bind(child) as SpawnedProcess["once"],
    off: child.off.bind(child) as SpawnedProcess["off"],
  };
}

export interface ClaudeProcess {
  /** The CLI ran, whether or not it still does. */
  readonly started: boolean;
  /** The SDK's `spawnClaudeCodeProcess`. */
  spawn(options: SdkSpawnOptions): SpawnedProcess;
  /** Why the CLI ended: why it could not start, else why its output could not
   * be read or `cause`, with the tail of its stderr. */
  exitError(cause?: unknown): Error;
  /** Terminate the process tree. Resolves once it is gone or given up on, at
   * once when there is none. */
  kill(): Promise<void>;
}

export function createClaudeProcess(options: {
  cwd: string;
  spawnFn: SpawnFn | undefined;
  onStderr(text: string): void;
}): ClaudeProcess {
  let current: { child: ChildProcess; supervisor: ChildSupervisor } | undefined;
  /** Why the latest child never started, once it is known. */
  let startFailure: unknown;
  /** Why the latest child's output could not be read. */
  let outputError: Error | undefined;
  let stderrTail = "";

  return {
    get started() {
      return current !== undefined && startFailure === undefined;
    },
    spawn(spawnOptions) {
      // A process-group leader (POSIX), so killing the session reaches tool
      // children (a running Bash) as well as the CLI.
      const cwd = spawnOptions.cwd ?? options.cwd;
      let child: ChildProcess;
      try {
        child = spawnCli({
          cli: "claude",
          spawnFn: options.spawnFn ?? nodeSpawn,
          command: spawnOptions.command,
          args: spawnOptions.args,
          cwd,
          env: spawnOptions.env,
        });
      } catch (error) {
        // Kept as well: the SDK may answer with an error of its own.
        startFailure = error;
        throw error;
      }
      const supervisor = superviseChild(child, {
        unref: true,
        onOutputError(error) {
          outputError = error;
        },
      });
      current = { child, supervisor };
      startFailure = undefined;
      outputError = undefined;
      // Known before the SDK, which listens after this, says it in its own words.
      child.on("error", (error) => {
        if (child.pid === undefined) startFailure = spawnFailure(error, "claude", cwd);
      });
      // Always drained: an unread stderr pipe would eventually block the CLI.
      const stderr = createChunkDecoder((text) => {
        stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
        options.onStderr(text);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => stderr.push(chunk));
      child.stderr?.on("end", () => stderr.flush());
      // The SDK aborts right after it asks a CLI to end: the CLI still gets its time to.
      const { signal } = spawnOptions;
      const stop = (): void => supervisor.stop();
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
      void supervisor.ended.then(() => signal.removeEventListener("abort", stop));
      return toSpawnedProcess(child);
    },
    exitError(cause) {
      const why = startFailure ?? outputError ?? cause;
      if (isTypedError(why)) return why;
      const detail = why instanceof Error ? why.message : "Claude process exited";
      const tail = stderrTail.trim();
      const exitCode = current?.child.exitCode ?? undefined;
      return new ProviderTurnError("claude", tail && !detail.includes(tail) ? `${detail}: ${tail}` : detail, {
        ...withoutUndefined({ exitCode, cause: why }),
        code: "process_exited",
      });
    },
    async kill() {
      current?.supervisor.stop();
      await current?.supervisor.ended;
    },
  };
}
