/**
 * Copying and deleting saved Hermes sessions outside a running session. A
 * copy goes through a short-lived `hermes acp`; ACP has no delete, so a
 * delete runs `hermes sessions delete`, which writes Hermes's session store
 * directly (the gateway may stay up).
 */
import { ownOptions } from "../own-options.js";
import { onShortLivedAgent } from "../acp/short-lived.js";
import { withoutUndefined } from "../internal.js";
import { openWithin } from "../run-limits.js";
import type { CliLaunchOptions } from "../types.js";
import { HERMES_DELETE_TIMEOUT_MS, hermesAccount } from "./account.js";
import { openHermesConversation } from "./client.js";
import type { HermesExec } from "./options.js";
import { assertHermesSessionId } from "./registry.js";

interface SavedHermesSessionOptions extends CliLaunchOptions {
  /** The Hermes profile the session belongs to. */
  profile?: string;
  /** Gives up, and rejects with AbortError. What Hermes had already done stays done. */
  signal?: AbortSignal;
}

export interface ForkHermesSessionOptions extends SavedHermesSessionOptions {
  /** The folder the copy runs in, normally the session's own. */
  cwd: string;
  /** Bounds the fork as a whole, 60 s by default. Past it, or with 0 before
   * anything starts, it rejects with TimeoutError. */
  timeoutMs?: number;
}

export interface DeleteHermesSessionOptions extends SavedHermesSessionOptions {
  /** Bounds each attempt, 30 s by default, and the wait before the first for a
   * session that is closing. Past it, or with 0 before anything starts, the
   * delete rejects with TimeoutError. */
  timeoutMs?: number;
  /** Runs the `hermes` CLI, in place of `spawnFn`; see {@link HermesExec}. */
  exec?: HermesExec;
}

const FORK_TIMEOUT_MS = 60_000;

/** Copy a saved session into a new one that carries on, and return its id.
 * Fork only an idle session. A source open in this process with a turn
 * running is refused, and no turn can start on it until the fork is done.
 * Stopping Hermes afterwards doesn't count against `timeoutMs`. */
export async function forkHermesSession(sessionId: string, options: ForkHermesSessionOptions): Promise<string> {
  assertHermesSessionId(sessionId);
  const { cwd, profile, executablePath, spawnFn, env, signal, timeoutMs = FORK_TIMEOUT_MS } = ownOptions(options);
  const account = hermesAccount({ env, profile, spawnFn });
  return onShortLivedAgent({
    provider: "hermes",
    limits: { timeoutMs, ...withoutUndefined({ signal }) },
    cwd,
    reserve: (stop) => account.registry.reserve(account.key(sessionId), "copy", stop),
    connect: (folder, stop) => account.start({ cwd: folder, executablePath, signal: stop }),
    async use({ client, agent }, folder) {
      const copy = await openHermesConversation(
        client,
        agent,
        { kind: "fork", sessionId },
        { cwd: folder, mcpServers: [] },
        null,
      );
      return copy.sessionId;
    },
  });
}

/** Delete one saved session by its whole id (`local-<64 hex>`), with
 * `hermes sessions delete <id> --yes`. While Hermes still counts the session
 * as active or running a turn, it tries again a few times, then rejects with
 * `session_busy`. */
export async function deleteHermesSession(sessionId: string, options: DeleteHermesSessionOptions = {}): Promise<void> {
  assertHermesSessionId(sessionId, { full: true });
  const {
    env,
    profile,
    executablePath,
    spawnFn,
    exec,
    signal,
    timeoutMs = HERMES_DELETE_TIMEOUT_MS,
  } = ownOptions(options);
  const account = hermesAccount({ env, profile, spawnFn, exec });
  const { opened: release, gaveUp } = await openWithin(
    "hermes",
    { ...withoutUndefined({ signal }), timeoutMs },
    (stop) => account.registry.reserve(account.key(sessionId), "delete", stop),
  );
  try {
    if (gaveUp) throw gaveUp;
    await account.remove(sessionId, { executablePath, signal, timeoutMs });
  } finally {
    release();
  }
}
