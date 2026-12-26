/**
 * Copying and deleting saved OpenCode sessions outside a running session,
 * each through a short-lived `opencode acp` of its own.
 */
import { resolve } from "node:path";
import { AbortError, OpencodeTurnError } from "./errors.js";
import { isRecord } from "./internal.js";
import { hasCapability } from "./acp-config.js";
import { opencodeRequestError, startOpencodeAcp, type StartedOpencodeAcp } from "./opencode-client.js";
import { opencodeChildEnv, opencodeLaunch } from "./opencode-config.js";
import { reserveOpencodeSession } from "./opencode-session.js";
import type { SpawnFn } from "./types.js";

export interface OpencodeSessionToolOptions {
  /** The folder OpenCode runs in, normally the session's own. */
  cwd: string;
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  signal?: AbortSignal;
}

const REQUEST_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 2_000;

/** Run `use` on a short-lived `opencode acp`, holding `sessionId` against
 * new turns in this process the whole time. The signal stays live through
 * `use`: aborting closes the process and rejects with AbortError, though a
 * change OpenCode already made stays made. */
async function withOpencode<T>(
  sessionId: string,
  options: OpencodeSessionToolOptions,
  use: (started: StartedOpencodeAcp, cwd: string) => Promise<T>,
): Promise<T> {
  const cwd = resolve(options.cwd);
  const release = reserveOpencodeSession(sessionId);
  try {
    const started = await startOpencodeAcp({
      cwd,
      env: opencodeChildEnv(options.env ?? process.env, opencodeLaunch({ role: "session" })),
      ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const abort = () => started.client.close();
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      if (options.signal?.aborted) throw new AbortError();
      const result = await use(started, cwd);
      if (options.signal?.aborted) throw new AbortError();
      return result;
    } catch (error) {
      throw options.signal?.aborted ? new AbortError() : error;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      started.client.close();
      await started.whenExited;
    }
  } finally {
    release();
  }
}

/** Copy a saved session into a new one that carries on, and return its id.
 * Fork only an idle session: OpenCode copies a turn that is still running,
 * and the copy runs that turn's unfinished tool call again on its first turn.
 * A source open in this process with a turn running is refused, and no turn
 * can start on it until the fork is done. */
export async function forkOpencodeSession(sessionId: string, options: OpencodeSessionToolOptions): Promise<string> {
  return withOpencode(sessionId, options, async ({ client, agent }, cwd) => {
    if (!hasCapability(agent.capabilities, "sessionCapabilities", "fork")) {
      throw new OpencodeTurnError("This OpenCode cannot fork sessions", { kind: "unsupported", code: "fork_unsupported" });
    }
    let forked: unknown;
    try {
      forked = await client.request("session/fork", { sessionId, cwd, mcpServers: [] }, REQUEST_TIMEOUT_MS);
    } catch (error) {
      throw opencodeRequestError(error, "OpenCode could not fork the session");
    }
    const id = isRecord(forked) && typeof forked.sessionId === "string" ? forked.sessionId : undefined;
    if (!id) throw new OpencodeTurnError("OpenCode did not return the fork's session id");
    if (hasCapability(agent.capabilities, "sessionCapabilities", "close")) {
      await client.request("session/close", { sessionId: id }, CLOSE_TIMEOUT_MS).catch(() => {});
    }
    return id;
  });
}

/** Delete a saved session. A session open in this process with a turn
 * running is refused, and no turn can start on it meanwhile. */
export async function deleteOpencodeSession(sessionId: string, options: OpencodeSessionToolOptions): Promise<void> {
  await withOpencode(sessionId, options, async ({ client, agent }) => {
    if (!hasCapability(agent.capabilities, "sessionCapabilities", "delete")) {
      throw new OpencodeTurnError("This OpenCode cannot delete sessions", { kind: "unsupported", code: "delete_unsupported" });
    }
    try {
      await client.request("session/delete", { sessionId }, REQUEST_TIMEOUT_MS);
    } catch (error) {
      throw opencodeRequestError(error, "OpenCode could not delete the session");
    }
  });
}
