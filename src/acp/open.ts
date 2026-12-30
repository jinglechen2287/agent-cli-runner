/**
 * Which conversation an ACP session opens on, and having the agent open it.
 */
import { isRecord } from "../internal.js";
import type { JsonRpcClient } from "../jsonrpc-process.js";
import { hasCapability } from "./config.js";

export type SessionSource =
  | { kind: "new" }
  /** Goes on in a saved conversation. */
  | { kind: "resume"; sessionId: string }
  /** A copy of a saved conversation. */
  | { kind: "fork"; sessionId: string };

/** What a session's options say it opens on. An empty id names nothing.
 * `conflict` makes the error for options that name both. */
export function sessionSource(
  options: { resumeSessionId?: string | undefined; forkSessionId?: string | undefined },
  conflict: () => Error,
): SessionSource {
  const { resumeSessionId, forkSessionId } = options;
  if (resumeSessionId && forkSessionId) throw conflict();
  if (resumeSessionId) return { kind: "resume", sessionId: resumeSessionId };
  if (forkSessionId) return { kind: "fork", sessionId: forkSessionId };
  return { kind: "new" };
}

/** All that opening a conversation takes of a client. */
export type OpeningClient = {
  request(method: string, params: Record<string, unknown>, timeoutMs: number | null): Promise<unknown>;
};

export interface OpenAcpSessionOptions {
  source: SessionSource;
  /** Names the agent in errors, e.g. "OpenCode". */
  label: string;
  /** initialize's `agentCapabilities`. */
  capabilities: Record<string, unknown>;
  /** The request's `cwd`, `mcpServers` and `_meta`. */
  params: Record<string, unknown>;
  /** How long the agent may take, or null when the caller stops it itself. */
  timeoutMs: number | null;
  resumeMethod: "session/resume" | "session/load";
  /** Whether this agent resumes, when that takes more than one capability to say. */
  canResume?: boolean;
  /** A provider error of the runner's own making. */
  fail: (message: string, options: { kind?: "unsupported"; code: string }) => Error;
  /** The provider's typed error for a request that failed. */
  toError: (error: unknown) => Error;
}

export interface OpenedAcpSession {
  sessionId: string;
  /** What the agent answered: its config options, modes and the like. */
  opened: Record<string, unknown>;
}

/** Open a conversation: a new one, a saved one, or a copy of a saved one. A
 * copy that comes back under its source's id is refused, since deleting the
 * copy later would delete the source. */
export async function openAcpSession(client: OpeningClient, options: OpenAcpSessionOptions): Promise<OpenedAcpSession> {
  const { source, label, capabilities, params, fail } = options;
  const can = (name: string): boolean => hasCapability(capabilities, "sessionCapabilities", name);
  let method = "session/new";
  if (source.kind === "resume") {
    if (!(options.canResume ?? can("resume"))) {
      throw fail(`This ${label} cannot resume sessions`, { kind: "unsupported", code: "resume_unsupported" });
    }
    method = options.resumeMethod;
  } else if (source.kind === "fork") {
    if (!can("fork"))
      throw fail(`This ${label} cannot fork sessions`, { kind: "unsupported", code: "fork_unsupported" });
    method = "session/fork";
  }
  let answer: unknown;
  try {
    answer = await client.request(
      method,
      {
        ...(source.kind === "new" ? {} : { sessionId: source.sessionId }),
        ...params,
      },
      options.timeoutMs,
    );
  } catch (error) {
    throw options.toError(error);
  }
  const opened = isRecord(answer) ? answer : {};
  if (source.kind === "resume") return { sessionId: source.sessionId, opened };
  const { sessionId } = opened;
  if (typeof sessionId !== "string" || !sessionId) {
    throw fail(`${label} did not return a session id`, {
      code: source.kind === "fork" ? "fork_failed" : "open_failed",
    });
  }
  if (source.kind === "fork" && sessionId.toLowerCase() === source.sessionId.toLowerCase()) {
    throw fail(`${label} did not return a session id of the fork's own`, { code: "fork_failed" });
  }
  return { sessionId, opened };
}

const CLOSE_TIMEOUT_MS = 2_000;

/** Have the agent close a conversation, where it can, before its process is
 * stopped. Answers whether it did. */
export async function closeAcpSession(
  client: JsonRpcClient,
  capabilities: Record<string, unknown>,
  sessionId: string,
): Promise<boolean> {
  if (!hasCapability(capabilities, "sessionCapabilities", "close")) return false;
  return client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS).then(
    () => true,
    () => false,
  );
}
