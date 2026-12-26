/**
 * Copying and deleting saved agy sessions outside a running session. agy
 * copies through a short-lived `agy acp`; it has no call that deletes, so a
 * delete removes the conversation's files.
 */
import { resolve } from "node:path";
import { hasCapability } from "./acp-config.js";
import { closeOnAbort, requestAgyFork, startAgyAcp } from "./agy-client.js";
import { agyDataRoot } from "./agy-paths.js";
import { removeAgyConversationFiles } from "./agy-session.js";
import { AbortError } from "./errors.js";
import type { SpawnFn } from "./types.js";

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
}

const FORK_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 2_000;

/** Copy a saved session into a new one that carries on, and return its id. Needs agy 1.5.23. An aborted fork deletes the copy once agy has named it, and waits a few seconds for that. */
export async function forkAgySession(sessionId: string, options: ForkAgySessionOptions): Promise<string> {
  const { signal, geminiDir, appDataDir } = options;
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd);
  const started = await startAgyAcp({
    cwd,
    env,
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
    ...(signal ? { signal } : {}),
    ...(geminiDir ? { geminiDir } : {}),
    ...(appDataDir ? { appDataDir } : {}),
  });
  const abort = closeOnAbort(started.client, signal);
  let copy: string | undefined;
  try {
    if (signal?.aborted) throw new AbortError();
    copy = (await abort.holdFor(requestAgyFork(started, sessionId, { cwd, mcpServers: [] }, FORK_TIMEOUT_MS))).sessionId;
    if (signal?.aborted) throw new AbortError();
    if (hasCapability(started.agent.capabilities, "sessionCapabilities", "close")) {
      await started.client.request("session/close", { sessionId: copy }, CLOSE_TIMEOUT_MS).catch(() => {});
    }
    if (signal?.aborted) throw new AbortError();
    return copy;
  } catch (error) {
    if (!signal?.aborted) throw error;
    started.client.close();
    await started.whenExited;
    if (copy) await deleteAgySession(copy, options).catch(() => {});
    throw new AbortError();
  } finally {
    abort.dispose();
    started.client.close();
    await started.whenExited;
  }
}

/** Delete a saved session no process has open, such as a copy nothing took up: its conversation, brain and annotation files. Its subagents' conversations stay, since a copy's records may name its source's. Rejects when a file can't be removed. */
export async function deleteAgySession(sessionId: string, options: AgySessionFolder = {}): Promise<void> {
  await removeAgyConversationFiles(agyDataRoot({ geminiDir: options.geminiDir, appDataDir: options.appDataDir, env: options.env ?? process.env }), sessionId);
}
