/**
 * What an `opencode acp` runs as, and which saved sessions are its own: how the
 * process starts, what names a session in this process, and how one that this
 * process made is deleted. A session, a model listing and a copy all ask here,
 * so that none of them starts, names or deletes by another environment.
 */
import type { Removal } from "../acp/lifecycle.js";
import { errorMessage, safeCallback, withoutUndefined } from "../internal.js";
import { JsonRpcError, type JsonRpcClient } from "../jsonrpc-process.js";
import type { SessionKey } from "../session-registry.js";
import { startDeadline } from "../timing.js";
import type { SpawnFn } from "../types.js";
import { startOpencodeAcp, type StartedOpencodeAcp } from "./client.js";
import { opencodeChildEnv, type OpencodeLaunch } from "./config.js";
import { opencodeSessionKey, opencodeSessions } from "./registry.js";

export interface OpencodeAccountOptions {
  env: NodeJS.ProcessEnv;
  /** The caller's folder, which a relative `OPENCODE_CONFIG` is found from. */
  cwd: string;
  /** The config each process starts with. */
  launch: OpencodeLaunch;
  spawnFn?: SpawnFn | undefined;
}

/** Where a process runs, and which CLI it is. */
interface OpencodePlace {
  cwd: string;
  executablePath: string | undefined;
}

interface AccountRemoval extends Pick<RemoveOpencodeSessionInput, "sessionId" | "onDiagnostic"> {
  client: JsonRpcClient | undefined;
  /** Where to start another process, when `client` can't be reached. */
  place: OpencodePlace;
}

export function opencodeAccount({ env: base, cwd: from, launch, spawnFn }: OpencodeAccountOptions) {
  const env = opencodeChildEnv(base, launch, { cwd: from });
  const start = (
    { cwd, executablePath }: OpencodePlace,
    signal: AbortSignal | undefined,
  ): Promise<StartedOpencodeAcp> =>
    startOpencodeAcp({ cwd, env, ...withoutUndefined({ signal, executablePath, spawnFn }) });
  const removesWhile: Removal["while"] = "running";
  return {
    registry: opencodeSessions,
    key: (sessionId: string): SessionKey => opencodeSessionKey(sessionId, env),
    start,
    /** OpenCode deletes a session itself, so it has to run. */
    removesWhile,
    /** Delete a session that this process made. */
    remove: ({ client, place, ...session }: AccountRemoval): Promise<void> =>
      removeOpencodeSession({ ...session, ...withoutUndefined({ client }), start: (signal) => start(place, signal) }),
  };
}

/** Bounds each of the two ways to delete a session that this process made. */
const CLEANUP_TIMEOUT_MS = 10_000;

interface RemoveOpencodeSessionInput {
  sessionId: string;
  /** The session's own client, while it is still alive. */
  client?: JsonRpcClient;
  /** Starts an `opencode acp` for cleanup; `signal` gives up on it. */
  start: (signal: AbortSignal) => Promise<StartedOpencodeAcp>;
  onDiagnostic?: (message: string) => void;
}

/** Delete a session this process created, through `client` while it lives, and
 * through a fresh `opencode acp` when that can't be reached. Bounded, and never throws. */
export async function removeOpencodeSession({
  sessionId,
  client,
  start,
  onDiagnostic,
}: RemoveOpencodeSessionInput): Promise<void> {
  const note = (message: string) => safeCallback(() => onDiagnostic?.(message));
  /** Answers whether the request reached OpenCode, whatever that made of it. */
  const remove = async (through: JsonRpcClient): Promise<boolean> => {
    try {
      await through.request("session/delete", { sessionId }, CLEANUP_TIMEOUT_MS);
    } catch (error) {
      if (!(error instanceof JsonRpcError)) return false;
      note(`OpenCode did not delete session ${sessionId}: ${errorMessage(error)}`);
    }
    return true;
  };
  if (client && (await remove(client))) return;
  const deadline = startDeadline(CLEANUP_TIMEOUT_MS);
  try {
    // Aborting closes a process that starts too late, so none is left behind.
    const fresh = await start(deadline.signal);
    if (!(await remove(fresh.client))) note(`Could not reach OpenCode to delete session ${sessionId}`);
    // The caller deletes the folder it runs in next, which Windows refuses
    // while the process still holds it.
    await fresh.stop();
  } catch (error) {
    note(`Could not delete OpenCode session ${sessionId}: ${errorMessage(error)}`);
  } finally {
    deadline.dispose();
  }
}
