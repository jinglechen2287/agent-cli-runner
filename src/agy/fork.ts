/**
 * Copying and deleting saved agy sessions outside a running session. agy
 * copies through a short-lived `agy acp`; it has no call that deletes, so a
 * delete removes the conversation's files.
 */
import { closeAcpSession } from "../acp/open.js";
import { ownOptions } from "../own-options.js";
import { onShortLivedAgent } from "../acp/short-lived.js";
import { AbortError, AgyTurnError } from "../errors.js";
import { errorMessage, withoutUndefined } from "../internal.js";
import type { SpawnFn } from "../types.js";
import { closeOnAbort, openAgySession, startAgyAcp } from "./client.js";
import { removeAgyConversationFiles } from "./files.js";
import { agyDataPlace, isAgyId } from "./paths.js";
import { agySessionKey, agySessions } from "./registry.js";

/** Where agy keeps the session: its own folder, unless the environment `geminiDir` or `appDataDir` names another. */
export interface AgySessionFolder {
  env?: NodeJS.ProcessEnv;
  /** agy's `--gemini-dir`. */
  geminiDir?: string;
  /** agy's `--app-data-dir`, joined beneath the gemini dir. */
  appDataDir?: string;
}

export interface ForkAgySessionOptions extends AgySessionFolder {
  /** The folder agy runs in, normally the session's own. */
  cwd: string;
  executablePath?: string;
  spawnFn?: SpawnFn;
  signal?: AbortSignal;
  /** Bounds the fork, 60 s by default. Past it, or with 0 before anything
   * starts, it rejects with TimeoutError. */
  timeoutMs?: number;
}

export interface DeleteAgySessionOptions extends AgySessionFolder {
  /** Gives up before any file is removed, and rejects with AbortError. */
  signal?: AbortSignal;
}

const FORK_TIMEOUT_MS = 60_000;

/** Copy a saved session into a new one that carries on, and return its id. Needs agy 1.5.23. The
 * source may have a turn running. A fork stopped while agy makes the copy waits a few seconds for
 * its id, deletes it and rejects. Once the copy is known, nothing loses it. */
export async function forkAgySession(sessionId: string, options: ForkAgySessionOptions): Promise<string> {
  assertAgyId(sessionId);
  const { signal, timeoutMs = FORK_TIMEOUT_MS, cwd, executablePath, spawnFn, ...place } = ownOptions(options);
  const { data } = agyDataPlace(place);
  let copy: string | undefined;
  let opening: ReturnType<typeof closeOnAbort> | undefined;
  return onShortLivedAgent({
    provider: "agy",
    limits: { timeoutMs, ...withoutUndefined({ signal }) },
    cwd,
    async connect(folder, stop) {
      const connection = await startAgyAcp({
        cwd: folder,
        signal: stop,
        ...data,
        ...withoutUndefined({ executablePath, spawnFn }),
      });
      opening = closeOnAbort(connection.client);
      return connection;
    },
    onAbort: () => opening?.abort(),
    async use(connection, folder, stop) {
      const fork = openAgySession(connection, { kind: "fork", sessionId }, { cwd: folder, mcpServers: [] }, null);
      ({ sessionId: copy } = await (opening?.holdFor(fork) ?? fork));
      // Stopped while agy made the copy: it goes again.
      if (stop.aborted) throw new AbortError();
      await closeAcpSession(connection.client, connection.agent.capabilities, copy);
      return copy;
    },
    async abandon(connection) {
      await connection.stop();
      if (copy) await deleteAgySession(copy, data).catch(() => {});
    },
  });
}

/** Delete a saved session, such as a copy nothing took up: its conversation, brain and annotation
 * files. Its subagents' conversations stay, since a copy's records may name its source's. Refuses
 * one with a turn running in this process, and rejects when a file can't be removed. */
export async function deleteAgySession(sessionId: string, options: DeleteAgySessionOptions = {}): Promise<void> {
  assertAgyId(sessionId);
  const { root } = agyDataPlace(options);
  const release = await agySessions.reserve(agySessionKey(root, sessionId), "delete", options.signal);
  try {
    if (options.signal?.aborted) throw new AbortError();
    await removeAgyConversationFiles(root, sessionId);
  } catch (error) {
    if (error instanceof AbortError) throw error;
    throw new AgyTurnError(`Could not delete all of agy session ${sessionId}: ${errorMessage(error)}`, {
      code: "delete_failed",
      cause: error,
    });
  } finally {
    release();
  }
}

/** The id names files, so one that isn't agy's kind reaches none. */
function assertAgyId(sessionId: string): void {
  if (!isAgyId(sessionId))
    throw new AgyTurnError(`"${sessionId}" is not an agy session id`, {
      kind: "invalid_request",
      code: "invalid_session_id",
    });
}
