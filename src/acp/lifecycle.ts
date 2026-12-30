/**
 * Starting an agent and opening a session on it, undoing an open that failed,
 * and putting away what a session leaves when it closes.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AbortError } from "../errors.js";
import { executableFrom } from "../executable.js";
import { errorMessage, safeCallback } from "../internal.js";
import type { JsonRpcClient } from "../jsonrpc-process.js";
import type { AgentProvider } from "../providers.js";
import type { SessionKey, SessionRegistry } from "../session-registry.js";
import type { AcpConnection } from "./client.js";
import { holdConversation, type SessionConversation } from "./conversation.js";
import type { SessionSource } from "./open.js";

/** How what the agent saved of a session is deleted. */
export interface Removal {
  /** Whether that needs the agent, or needs it gone. */
  while: "running" | "stopped";
  remove: (sessionId: string) => Promise<void>;
}

/** Stop the agent and delete the conversation, if that is the session's own, in
 * the order the removal needs. */
export async function stopAndDiscard(
  stop: () => Promise<void>,
  conversation: SessionConversation | undefined,
  removal: Removal | undefined,
): Promise<void> {
  if (removal?.while === "running") await conversation?.discard(removal.remove);
  await stop();
  if (removal?.while === "stopped") await conversation?.discard(removal.remove);
}

/** The folder a session runs in. */
export interface SessionFolder {
  cwd: string;
  /** Delete the folder if it was made for the session. The caller's own is left alone. */
  remove(): Promise<void>;
}

/** The caller's `cwd`, or a new temp folder for a session that is to have none
 * of it. `diagnose` hears of one that could not be deleted. */
export async function sessionFolder(
  cwd: string,
  tempPrefix: string | undefined,
  diagnose: (message: string) => void = () => {},
): Promise<SessionFolder> {
  if (tempPrefix === undefined) return { cwd: resolve(cwd), remove: async () => {} };
  const made = await mkdtemp(join(tmpdir(), tempPrefix));
  return {
    cwd: made,
    remove: () =>
      rm(made, { recursive: true, force: true }).catch((error: unknown) =>
        diagnose(`Could not delete the temp folder ${made}: ${errorMessage(error)}`),
      ),
  };
}

export interface OpenOnConnectionOptions<Agent, Session> {
  /** Gives up on opening. */
  signal: AbortSignal | undefined;
  folder: SessionFolder;
  connect: (cwd: string) => Promise<AcpConnection<Agent>>;
  /** Hears the signal instead of having the client closed at once. */
  onAbort?: (connection: AcpConnection<Agent>) => void;
  open: (connection: AcpConnection<Agent>) => Promise<Session>;
  /** What `open` answers counts though the signal fired meanwhile, such as the
   * id of a copy that nobody else knows. A session whose process is stopped doesn't. */
  outlivesAbort?: boolean;
  /** Undoes an open that failed, which must stop the process. Only stops it, unless given. The folder goes after. */
  abandon?: (connection: AcpConnection<Agent>, aborted: boolean) => Promise<void>;
}

/** Start an agent in `folder` and open a session on it. An abort or a failure
 * leaves neither the process nor anything it made behind. */
export async function openOnConnection<Agent, Session>(
  options: OpenOnConnectionOptions<Agent, Session>,
): Promise<Session> {
  const { signal, folder } = options;
  let connection: AcpConnection<Agent> | undefined;
  const abort = (): void => {
    if (!connection) return;
    if (options.onAbort) options.onAbort(connection);
    else connection.client.close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) throw new AbortError();
    connection = await options.connect(folder.cwd);
    if (signal?.aborted) throw new AbortError();
    const opened = await options.open(connection);
    if (signal?.aborted && !options.outlivesAbort) throw new AbortError();
    return opened;
  } catch (error) {
    if (connection) await (options.abandon?.(connection, signal?.aborted === true) ?? connection.stop());
    await folder.remove();
    throw signal?.aborted ? new AbortError() : error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** What of a session's options every provider opens one by. */
interface OpeningOptions {
  cwd: string;
  signal?: AbortSignal;
  executablePath?: string;
  isolated?: boolean;
  ephemeral?: boolean;
  onDiagnostic?: (message: string) => void;
}

/** Where a session runs, and what it has to put away. */
export interface SessionPlace<Agent> {
  /** The folder it runs in. */
  cwd: string;
  /** Found from the caller's folder, wherever the session runs. */
  executablePath: string | undefined;
  conversation: SessionConversation;
  diagnose: (message: string) => void;
  /** Stop the process, and delete the conversation and the folder that were
   * made for the session. */
  putAway(connection: AcpConnection<Agent>): Promise<void>;
}

export interface OpenOwnedSessionOptions<Agent, Session> {
  /** The session's options, no longer shared with the caller. */
  options: OpeningOptions;
  /** Names the agent in diagnostics, e.g. "OpenCode". */
  label: string;
  provider: AgentProvider;
  source: SessionSource;
  registry: SessionRegistry;
  /** A conversation's key in the registry. */
  key: (sessionId: string) => SessionKey;
  connect: (place: SessionPlace<Agent>) => Promise<AcpConnection<Agent>>;
  /** Hears the signal instead of having the client closed at once. */
  onAbort?: () => void;
  open: (connection: AcpConnection<Agent>, place: SessionPlace<Agent>) => Promise<Session>;
  /** How to delete a conversation the session made for itself. Needed by a
   * provider whose sessions can: a fork, or one that is ephemeral or isolated. */
  removal?: {
    while: Removal["while"];
    /** `client` is the agent's while that lives and the deletion needs it. */
    remove: (sessionId: string, place: SessionPlace<Agent>, client: JsonRpcClient | undefined) => Promise<void>;
  };
}

/** Open a session that owns its folder, its process and maybe its conversation.
 * A failure or an abort leaves nothing of what was made for it. */
export async function openOwnedSession<Agent, Session>(
  given: OpenOwnedSessionOptions<Agent, Session>,
): Promise<Session> {
  const { options, label, provider, source, registry, key, connect, onAbort, open, removal } = given;
  const { signal, isolated = false, ephemeral = false } = options;
  if (signal?.aborted) throw new AbortError();
  const diagnose = (message: string): void => safeCallback(() => options.onDiagnostic?.(message));
  const conversation = holdConversation({ label, source, isolated, ephemeral, registry, key, diagnose });
  try {
    const executablePath = executableFrom(options.cwd, options.executablePath);
    await conversation.vacant(signal);
    const folder = await sessionFolder(options.cwd, isolated ? `agent-cli-runner-${provider}-` : undefined, diagnose);
    /** Nothing more can be asked of the process. */
    let gone = false;
    const asksAgent = removal?.while === "running";
    const stopAndRemove = (connection: AcpConnection<Agent>): Promise<void> =>
      stopAndDiscard(
        connection.stop,
        conversation,
        removal && {
          while: removal.while,
          remove: (sessionId) => removal.remove(sessionId, place, asksAgent && !gone ? connection.client : undefined),
        },
      );
    const place: SessionPlace<Agent> = {
      cwd: folder.cwd,
      executablePath,
      conversation,
      diagnose,
      async putAway(connection) {
        await stopAndRemove(connection);
        await folder.remove();
      },
    };
    return await openOnConnection({
      signal,
      folder,
      async connect() {
        const connection = await connect(place);
        // Only such a process is the session's alone: another may outlive it, and the listener with it.
        if (asksAgent) {
          connection.client.onClose(() => {
            gone = true;
          });
        }
        return connection;
      },
      ...(onAbort ? { onAbort } : {}),
      open: (connection) => open(connection, place),
      abandon: stopAndRemove,
    });
  } catch (error) {
    conversation.letGo();
    throw error;
  }
}
