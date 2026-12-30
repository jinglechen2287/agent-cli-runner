/**
 * Which Hermes home and profile a call is about: how a viewer on it starts,
 * what names its sessions in this process, and how one is deleted. A session, a
 * model listing, a copy and a delete all ask here, so that none of them starts,
 * names or deletes on another account.
 */
import { isMissingExecutable } from "../process.js";
import type { Removal } from "../acp/lifecycle.js";
import { childEnv } from "../child-env.js";
import { AbortError, HermesTurnError, MissingCliError, runTimedOut } from "../errors.js";
import { execCli, isTimeoutError, type ExecCliResult } from "../exec-cli.js";
import { withAbsoluteFolder } from "../folders.js";
import { errorMessage, withoutUndefined } from "../internal.js";
import type { SessionKey } from "../session-registry.js";
import { sleep } from "../timing.js";
import type { SpawnFn } from "../types.js";
import { hermesProfileArgs, startHermesAcp, type StartedHermesAcp } from "./client.js";
import type { HermesExec } from "./options.js";
import { assertHermesSessionId, hermesSessionKey, hermesSessions } from "./registry.js";

export interface HermesAccountOptions {
  env: NodeJS.ProcessEnv;
  profile?: string | undefined;
  spawnFn?: SpawnFn | undefined;
  /** Runs the `hermes` CLI for deletes, in place of `spawnFn`. */
  exec?: HermesExec | undefined;
}

interface HermesStart {
  cwd: string;
  executablePath: string | undefined;
  signal: AbortSignal | undefined;
  yolo?: boolean | undefined;
}

interface HermesDelete {
  executablePath: string | undefined;
  signal?: AbortSignal | undefined;
  /** Bounds each attempt. */
  timeoutMs?: number;
}

export function hermesAccount(given: HermesAccountOptions) {
  // A viewer runs in the session's folder, and a delete in this process's.
  const account = { ...given, env: withAbsoluteFolder(given.env, "HERMES_HOME") };
  const { env, profile, spawnFn } = account;
  const removesWhile: Removal["while"] = "stopped";
  return {
    registry: hermesSessions,
    key: (sessionId: string): SessionKey => hermesSessionKey({ profile, env }, sessionId),
    start: ({ cwd, ...start }: HermesStart): Promise<StartedHermesAcp> =>
      startHermesAcp({ cwd, env, ...withoutUndefined({ ...start, profile, spawnFn }) }),
    /** Hermes refuses to delete a session its viewer still has open. */
    removesWhile,
    /** Delete a session, for a caller that already holds it. */
    remove: (sessionId: string, options: HermesDelete): Promise<void> =>
      deleteReserved(sessionId, { ...account, ...options }),
  };
}

export const HERMES_DELETE_TIMEOUT_MS = 30_000;
/** Waits between delete attempts while Hermes still counts the session as
 * active: a viewer that just closed lets go of it a moment later. */
const DELETE_RETRY_MS = [250, 500, 1_000, 2_000];

type DeleteReservedOptions = HermesAccountOptions & HermesDelete;

/** `execCli` on `executablePath` (default `hermes`). */
function defaultHermesExec(executablePath = "hermes", spawnFn?: SpawnFn): HermesExec {
  return (args, options) => execCli(executablePath, args, { ...options, ...withoutUndefined({ spawnFn }) });
}

/** The delete itself, for a caller that already holds the session. */
async function deleteReserved(sessionId: string, options: DeleteReservedOptions): Promise<void> {
  assertHermesSessionId(sessionId, { full: true });
  const { profile, executablePath, spawnFn, signal, timeoutMs = HERMES_DELETE_TIMEOUT_MS } = options;
  const exec = options.exec ?? defaultHermesExec(executablePath, spawnFn);
  const env = childEnv("hermes", options.env);
  const args = [...hermesProfileArgs(profile), "sessions", "delete", sessionId, "--yes"];
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) throw new AbortError();
    let result: ExecCliResult;
    try {
      result = await exec(args, { env, timeoutMs, ...withoutUndefined({ signal }) });
    } catch (error) {
      if (signal?.aborted) throw new AbortError();
      if (isTimeoutError(error)) throw runTimedOut("hermes", timeoutMs);
      if (isMissingExecutable(error)) throw new MissingCliError("hermes");
      throw new HermesTurnError(`Could not run hermes sessions delete ${sessionId}: ${errorMessage(error)}`, {
        cause: error,
        sessionId,
      });
    }
    // A host's own `exec` may not listen to the signal.
    if (signal?.aborted) throw new AbortError();
    const output = `${result.stdout}\n${result.stderr}`.trim();
    if (result.exitCode === 0) {
      if (output.includes(`'${sessionId}'`)) return;
      throw new HermesTurnError(`Hermes did not confirm deleting session ${sessionId}: ${output || "no output"}`, {
        sessionId,
      });
    }
    if (/^No session '/m.test(output)) {
      throw new HermesTurnError(`Hermes has no session ${sessionId}`, {
        kind: "invalid_request",
        code: "session_not_found",
        sessionId,
      });
    }
    const busy = /Cannot delete active session|queued or running turn|session_busy/i.test(output);
    const delay = DELETE_RETRY_MS[attempt];
    if (busy && delay !== undefined) {
      await sleep(delay, signal);
      continue;
    }
    if (busy) {
      throw new HermesTurnError(`Hermes session ${sessionId} is still active, so it was not deleted`, {
        kind: "invalid_request",
        code: "session_busy",
        sessionId,
      });
    }
    throw new HermesTurnError(
      `Hermes did not delete session ${sessionId}: ${output || `exit code ${result.exitCode}`}`,
      {
        sessionId,
        exitCode: result.exitCode,
      },
    );
  }
}
