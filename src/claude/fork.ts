/**
 * Lasting forks of Claude Code sessions, and deleting one. A run's
 * `forkSessionId` makes a throwaway copy that answers once and keeps nothing;
 * these keep the copy, and run no turn to make it.
 */
import { resolve } from "node:path";
import { AbortError, isTypedError, ProviderTurnError } from "../errors.js";
import { errorMessage } from "../internal.js";
import { claudeSessionKey, claudeSessions } from "./registry.js";
import { loadClaudeSdk } from "./sdk.js";

/** `work`, rejecting with a typed error whatever the Agent SDK threw. */
async function withClaudeErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw isTypedError(error) ? error : new ProviderTurnError("claude", errorMessage(error), { cause: error });
  }
}

/** Copy a Claude Code session under new ids, as a session of its own that
 * `resumeSessionId` continues. `cwd` is the directory the session was kept
 * for. Reads and writes the session files where the CLI keeps them, under
 * this process's `CLAUDE_CONFIG_DIR` (or the default). Answers the copy's id. */
export async function forkClaudeSession(sessionId: string, options: { cwd: string }): Promise<string> {
  const dir = resolve(options.cwd);
  const { sessionId: forked } = await withClaudeErrors(async () =>
    (await loadClaudeSdk()).forkSession(sessionId, { dir }),
  );
  return forked;
}

/** Delete a Claude Code session kept for `cwd` — say, a fork no one took up.
 * It looks where {@link forkClaudeSession} does. Refuses a session that has a
 * turn running in this process, with code `session_busy`, and waits for one
 * that is closing. When `signal` fires before the delete itself, this rejects
 * with `AbortError` and deletes nothing. */
export async function deleteClaudeSession(
  sessionId: string,
  options: { cwd: string; signal?: AbortSignal },
): Promise<void> {
  const { signal } = options;
  const dir = resolve(options.cwd);
  const release = await claudeSessions.reserve(claudeSessionKey(sessionId), "delete", signal);
  try {
    await withClaudeErrors(async () => {
      const { deleteSession } = await loadClaudeSdk();
      if (signal?.aborted) throw new AbortError();
      await deleteSession(sessionId, { dir });
    });
  } finally {
    release();
  }
}
