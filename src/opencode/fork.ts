/**
 * Copying and deleting saved OpenCode sessions outside a running session,
 * each through a short-lived `opencode acp` of its own.
 */
import { hasCapability } from "../acp/config.js";
import { closeAcpSession } from "../acp/open.js";
import { ownOptions } from "../own-options.js";
import { onShortLivedAgent } from "../acp/short-lived.js";
import { OpencodeTurnError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import type { CliLaunchOptions } from "../types.js";
import { opencodeAccount } from "./account.js";
import { opencodeRequestError, openOpencodeConversation, type StartedOpencodeAcp } from "./client.js";
import { opencodeLaunch } from "./config.js";

export interface OpencodeSessionToolOptions extends CliLaunchOptions {
  /** The folder OpenCode runs in, normally the session's own. */
  cwd: string;
  signal?: AbortSignal;
  /** Bounds the call as a whole, 60 s by default. Past it, or with 0 before
   * anything starts, it rejects with TimeoutError. */
  timeoutMs?: number;
}

const TIMEOUT_MS = 60_000;

/** Run `use` on an `opencode acp` of its own, holding `sessionId` against new
 * turns in this process the whole time. An abort or the time limit rejects,
 * though a change OpenCode already made stays made. */
function withOpencode<T>(
  sessionId: string,
  options: OpencodeSessionToolOptions,
  purpose: "copy" | "delete",
  use: (started: StartedOpencodeAcp, cwd: string) => Promise<T>,
): Promise<T> {
  const { cwd, env, executablePath, spawnFn, signal, timeoutMs = TIMEOUT_MS } = ownOptions(options);
  const account = opencodeAccount({ env, cwd, launch: opencodeLaunch({ role: "session" }), spawnFn });
  return onShortLivedAgent({
    provider: "opencode",
    limits: { timeoutMs, ...withoutUndefined({ signal }) },
    cwd,
    reserve: (stop) => account.registry.reserve(account.key(sessionId), purpose, stop),
    connect: (folder, stop) => account.start({ cwd: folder, executablePath }, stop),
    use,
  });
}

/** Copy a saved session into a new one that carries on, and return its id.
 * Fork only an idle session: OpenCode copies a turn that is still running,
 * and the copy runs that turn's unfinished tool call again on its first turn.
 * A source open in this process with a turn running is refused, and no turn
 * can start on it until the fork is done. */
export async function forkOpencodeSession(sessionId: string, options: OpencodeSessionToolOptions): Promise<string> {
  return withOpencode(sessionId, options, "copy", async ({ client, agent }, cwd) => {
    const { sessionId: id } = await openOpencodeConversation(
      client,
      agent,
      { kind: "fork", sessionId },
      { cwd, mcpServers: [] },
      null,
    );
    await closeAcpSession(client, agent.capabilities, id);
    return id;
  });
}

/** Delete a saved session. A session open in this process with a turn
 * running is refused, and no turn can start on it meanwhile. */
export async function deleteOpencodeSession(sessionId: string, options: OpencodeSessionToolOptions): Promise<void> {
  await withOpencode(sessionId, options, "delete", async ({ client, agent }) => {
    if (!hasCapability(agent.capabilities, "sessionCapabilities", "delete")) {
      throw new OpencodeTurnError("This OpenCode cannot delete sessions", {
        kind: "unsupported",
        code: "delete_unsupported",
      });
    }
    try {
      await client.request("session/delete", { sessionId }, null);
    } catch (error) {
      throw opencodeRequestError(error, "OpenCode could not delete the session");
    }
  });
}
