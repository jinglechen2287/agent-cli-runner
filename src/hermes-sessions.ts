/**
 * Copying and deleting saved Hermes sessions outside a running session. A
 * copy goes through a short-lived `hermes acp`; ACP has no delete, so a
 * delete runs `hermes sessions delete`, which writes Hermes's session store
 * directly (the gateway may stay up).
 */
import { resolve } from "node:path";
import { AbortError, HermesTurnError } from "./errors.js";
import { hermesProfileArgs, hermesRequestError, startHermesAcp } from "./hermes-client.js";
import { errorMessage, isRecord } from "./internal.js";
import { childEnv, execCli, type ExecCliResult } from "./process.js";
import { createSessionRegistry } from "./session-registry.js";
import type { SpawnFn } from "./types.js";

/** Runs the `hermes` CLI with `args` to completion. Swappable for tests. */
export type HermesExec = (
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<ExecCliResult>;

/** `execCli` on `executablePath` (default `hermes`). */
export function defaultHermesExec(executablePath = "hermes"): HermesExec {
  return (args, options) => execCli(executablePath, args, options);
}

/** A session's key in the registry: its profile and id, since each
 * profile keeps its own sessions. */
export function hermesSessionKey(profile: string | undefined, sessionId: string): string {
  return `${profile ?? "default"}\u0000${sessionId}`;
}

const idOf = (key: string) => key.slice(key.indexOf("\u0000") + 1);

export function hermesSessionBusyError(sessionId: string): HermesTurnError {
  return new HermesTurnError(`Hermes session ${sessionId} is busy`, { kind: "invalid_request", code: "session_busy", sessionId });
}

/** Hermes sessions open in this process, so a fork or delete can refuse
 * one with a turn running. */
export const hermesSessions = createSessionRegistry((key) => hermesSessionBusyError(idOf(key)));

/** Something that names a Hermes session; Hermes resolves odd ids itself. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,}$/;
/** The whole id Hermes gives an ACP session. Hermes also deletes by a unique
 * prefix, so a delete takes nothing shorter. */
const FULL_SESSION_ID = /^local-[0-9a-f]{64}$/;

export function assertHermesSessionId(sessionId: string, { full = false }: { full?: boolean } = {}): void {
  if (!(full ? FULL_SESSION_ID : SESSION_ID).test(sessionId)) {
    throw new HermesTurnError(
      full ? `"${sessionId}" is not a whole Hermes session id (local-<64 hex>)` : `"${sessionId}" is not a Hermes session id`,
      { kind: "invalid_request", code: "invalid_session_id" },
    );
  }
}

export interface HermesSessionToolOptions {
  /** The folder the copy runs in, normally the session's own. Forks only. */
  cwd?: string;
  /** The Hermes profile the session belongs to. */
  profile?: string;
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  signal?: AbortSignal;
  /** Bounds the whole operation. Default 60 s for a fork, 30 s per delete attempt. */
  timeoutMs?: number;
  /** Runs the `hermes` CLI; see {@link HermesExec}. */
  exec?: HermesExec;
}

const FORK_TIMEOUT_MS = 60_000;
const DELETE_TIMEOUT_MS = 30_000;
/** Waits between delete attempts while Hermes still counts the session as
 * active: a viewer that just closed lets go of it a moment later. */
const DELETE_RETRY_MS = [250, 500, 1_000, 2_000];

/** Copy a saved session into a new one that carries on, and return its id.
 * Fork only an idle session. A source open in this process with a turn
 * running is refused, and no turn can start on it until the fork is done. */
export async function forkHermesSession(sessionId: string, options: HermesSessionToolOptions & { cwd: string }): Promise<string> {
  assertHermesSessionId(sessionId);
  // A listener added now would never hear an abort that already happened.
  if (options.signal?.aborted) throw new AbortError();
  const release = hermesSessions.reserve(hermesSessionKey(options.profile, sessionId));
  const cwd = resolve(options.cwd);
  const timeoutMs = options.timeoutMs ?? FORK_TIMEOUT_MS;
  const controller = new AbortController();
  const stop = () => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, timeoutMs);
  deadline.unref?.();
  try {
    const started = await startHermesAcp({
      cwd,
      env: childEnv("hermes", options.env ?? process.env),
      signal: controller.signal,
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
      ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
    });
    const close = () => started.client.close();
    controller.signal.addEventListener("abort", close, { once: true });
    try {
      let forked: unknown;
      try {
        forked = await started.client.request("session/fork", { sessionId, cwd, mcpServers: [] }, timeoutMs);
      } catch (error) {
        throw hermesRequestError(error, "Hermes could not fork the session", { phase: "open", sessionId });
      }
      const id = isRecord(forked) && typeof forked.sessionId === "string" ? forked.sessionId : "";
      if (!id) throw new HermesTurnError(`Hermes returned no session id for the fork of ${sessionId}`, { sessionId });
      return id;
    } finally {
      controller.signal.removeEventListener("abort", close);
      started.client.close();
      await started.whenExited;
    }
  } catch (error) {
    if (options.signal?.aborted) throw new AbortError();
    if (controller.signal.aborted) throw new HermesTurnError(`Forking Hermes session ${sessionId} timed out`, { code: "timeout", sessionId });
    throw error;
  } finally {
    clearTimeout(deadline);
    options.signal?.removeEventListener("abort", stop);
    release();
  }
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((done) => {
  // One way out, whichever comes first, leaving no timer or listener behind.
  const finish = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", finish);
    done();
  };
  const timer = setTimeout(finish, ms);
  signal?.addEventListener("abort", finish, { once: true });
});

/** Delete one saved session by its whole id (`local-<64 hex>`), with
 * `hermes sessions delete <id> --yes`. While Hermes still counts the session
 * as active or running a turn, it tries again a few times, then rejects with
 * `session_busy`. */
export async function deleteHermesSession(sessionId: string, options: HermesSessionToolOptions = {}): Promise<void> {
  assertHermesSessionId(sessionId, { full: true });
  if (options.signal?.aborted) throw new AbortError();
  const release = hermesSessions.reserve(hermesSessionKey(options.profile, sessionId));
  try {
    await deleteReserved(sessionId, options);
  } finally {
    release();
  }
}

/** The delete itself, for a caller that already holds the session. */
export async function deleteReserved(sessionId: string, options: HermesSessionToolOptions): Promise<void> {
  assertHermesSessionId(sessionId, { full: true });
  const exec = options.exec ?? defaultHermesExec(options.executablePath);
  const env = childEnv("hermes", options.env ?? process.env);
  const args = [...hermesProfileArgs(options.profile), "sessions", "delete", sessionId, "--yes"];
  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) throw new AbortError();
    let result: ExecCliResult;
    try {
      result = await exec(args, { env, timeoutMs: options.timeoutMs ?? DELETE_TIMEOUT_MS });
    } catch (error) {
      throw new HermesTurnError(`Could not run hermes sessions delete ${sessionId}: ${errorMessage(error)}`, { cause: error, sessionId });
    }
    const output = `${result.stdout}\n${result.stderr}`.trim();
    if (result.exitCode === 0) {
      if (output.includes(`'${sessionId}'`)) return;
      throw new HermesTurnError(`Hermes did not confirm deleting session ${sessionId}: ${output || "no output"}`, { sessionId });
    }
    if (/^No session '/m.test(output)) {
      throw new HermesTurnError(`Hermes has no session ${sessionId}`, { kind: "invalid_request", code: "session_not_found", sessionId });
    }
    const busy = /Cannot delete active session|queued or running turn|session_busy/i.test(output);
    const delay = DELETE_RETRY_MS[attempt];
    if (busy && delay !== undefined) {
      await sleep(delay, options.signal);
      continue;
    }
    if (busy) {
      throw new HermesTurnError(`Hermes session ${sessionId} is still active, so it was not deleted`, {
        kind: "invalid_request",
        code: "session_busy",
        sessionId,
      });
    }
    throw new HermesTurnError(`Hermes did not delete session ${sessionId}: ${output || `exit code ${result.exitCode}`}`, {
      sessionId,
      exitCode: result.exitCode,
    });
  }
}
