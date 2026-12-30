/** Running a CLI to completion. */
import { spawn as nodeSpawn } from "node:child_process";
import { AbortError } from "./errors.js";
import { launchFor, releaseOutput, superviseChild } from "./process.js";
import type { SpawnFn } from "./types.js";

export interface ExecCliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface ExecCliOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs: number;
  /** Stops the command and everything it started, and rejects with AbortError. */
  signal?: AbortSignal;
  spawnFn?: SpawnFn;
  /** Of an output that outgrows the buffer, keep the end and let the command go
   * on. For one that must not be cut short, such as an installer. */
  keepsEnd?: boolean;
}

const OUTPUT_TOO_LONG = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

/** A command that did not run to an exit of its own. Its fields are those of
 * the error that `execFile` rejects with. */
export class ExecCliError extends Error {
  override readonly name = "ExecCliError";
  /** What it printed first. */
  readonly stdout: string;
  readonly stderr: string;
  /** It ran out of time. */
  readonly killed: boolean;
  /** The signal that ended it, if one did. */
  readonly signal: NodeJS.Signals | null;
  /** The system's or Node's own code, such as ENOENT for a program that isn't there. */
  readonly code: string | undefined;

  constructor(
    message: string,
    output: Pick<ExecCliResult, "stdout" | "stderr">,
    {
      killed = false,
      signal = null,
      code,
      cause,
    }: {
      killed?: boolean;
      signal?: NodeJS.Signals | null;
      code?: string | undefined;
      cause?: Error;
    },
  ) {
    super(message, cause && { cause });
    this.stdout = output.stdout;
    this.stderr = output.stderr;
    this.killed = killed;
    this.signal = signal;
    this.code = code;
  }
}

/** Whether a command's error says that it ran out of time. A host's own runner
 * may be built on `execFile`, which also reports a kill for outgrowing its
 * buffer, and on some platforms ETIMEDOUT for a timeout. */
export function isTimeoutError(error: unknown): boolean {
  if (error instanceof ExecCliError) return error.killed;
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : undefined;
  if (code === OUTPUT_TOO_LONG) return false;
  return code === "ETIMEDOUT" || ("killed" in error && error.killed === true);
}

/** Whatever a command that failed had printed. A host's own runner need not say. */
export function printedBefore(error: unknown): string[] {
  if (!(error instanceof Error)) return [];
  const streams =
    error instanceof ExecCliError
      ? [error.stdout, error.stderr]
      : ["stdout" in error ? error.stdout : "", "stderr" in error ? error.stderr : ""];
  return streams.filter((stream): stream is string => typeof stream === "string" && stream !== "");
}

/** The most a command may print to one stream. */
const MAX_OUTPUT = 1_000_000;

/** Run a CLI to completion. Resolves with any exit code. Rejects with
 * AbortError when it was aborted, and with {@link ExecCliError} when it could
 * not start, its output could not be read, it outgrew the output buffer, ran
 * past its timeout or was killed. What a spawn throws goes through as it is.
 *
 * At the timeout or the abort a POSIX CLI gets SIGTERM, so it can stop what it
 * started, then SIGKILL after the grace period, so one that traps SIGTERM
 * cannot keep the promise pending. Whatever is left a grace period after that,
 * the run settles with what it printed. On Windows a CLI that refuses to stop
 * is forced to at once (see {@link killWindowsTree}). Outgrowing the buffer is
 * a SIGKILL straight away, unless `keepsEnd` is set.
 *
 * A CLI that exits by itself settles the run too, whatever it leaves running
 * (see {@link superviseChild}).
 *
 * With a `signal`, a POSIX CLI leads its own process group, so stopping it
 * reaches what it started. Without one it stays in ours and keeps the
 * terminal, where an installer's sudo may have to ask for a password. */
export async function execCli(
  executable: string,
  args: readonly string[],
  options: ExecCliOptions,
): Promise<ExecCliResult> {
  const { cwd, env, signal, timeoutMs, spawnFn = nodeSpawn, keepsEnd = false } = options;
  if (signal?.aborted) throw new AbortError();
  const launch = launchFor(spawnFn, executable, args, env, cwd);
  const ownGroup = signal !== undefined && process.platform !== "win32";
  const child = spawnFn(launch.command, launch.args, {
    ...launch.options,
    cwd,
    env,
    // Nothing is ever written to it, and a CLI that reads it must not wait. One
    // that asks for a password opens the terminal itself.
    stdio: ["ignore", "pipe", "pipe"],
    detached: ownGroup,
    windowsHide: true,
  });
  let outputError: Error | undefined;
  const supervisor = superviseChild(child, {
    ownGroup,
    onOutputError(error) {
      outputError = error;
    },
  });
  const output = { stdout: "", stderr: "" };
  /** Why the run was stopped, which decides its outcome however the CLI then
   * exits: one that handles SIGTERM may well exit 0. */
  let stopReason: "abort" | "timeout" | "output" | undefined;

  const stop = (reason: "abort" | "timeout" | "output"): void => {
    if (stopReason) return;
    stopReason = reason;
    supervisor.stop(reason === "output" ? "SIGKILL" : "SIGTERM");
  };
  for (const name of ["stdout", "stderr"] as const) {
    // Out of file handles, Node makes no streams and reports an error instead.
    child[name]?.setEncoding("utf8").on("data", (chunk: string) => {
      const printed = output[name] + chunk;
      if (keepsEnd) {
        output[name] = printed.slice(-MAX_OUTPUT);
        return;
      }
      output[name] = printed.slice(0, MAX_OUTPUT);
      if (stopReason || printed.length <= MAX_OUTPUT) return;
      stop("output");
      releaseOutput(child);
    });
  }

  const deadline = setTimeout(() => stop("timeout"), timeoutMs);
  const onAbort = (): void => stop("abort");
  signal?.addEventListener("abort", onAbort, { once: true });
  // It finished in time: only its last output is still to be read.
  child.once("exit", () => clearTimeout(deadline));
  const end = await supervisor.ended;
  clearTimeout(deadline);
  signal?.removeEventListener("abort", onAbort);

  if (stopReason === "abort") throw new AbortError();
  if (end.kind === "failed") {
    const { error } = end;
    const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
    throw new ExecCliError(error.message, output, { code, cause: error });
  }
  if (outputError) {
    throw new ExecCliError(`Could not read what ${executable} printed: ${outputError.message}`, output, {
      cause: outputError,
    });
  }
  if (stopReason === "output")
    throw new ExecCliError(`${executable} printed too much`, output, { code: OUTPUT_TOO_LONG });
  const { code, signal: endedBy } = end.kind === "exited" ? end : { code: null, signal: child.signalCode };
  if (stopReason === undefined && code !== null) return { ...output, exitCode: code };
  // A kill leaves no exit status.
  throw new ExecCliError(stopReason ? `${executable} timed out` : `${executable} was killed by ${endedBy}`, output, {
    killed: stopReason === "timeout",
    signal: endedBy,
  });
}
