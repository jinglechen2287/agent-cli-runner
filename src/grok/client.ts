/**
 * Starts `grok agent stdio` (Grok Build's Agent Client Protocol server), runs
 * its handshake, and opens conversations on it. It signs in with the login the
 * CLI has cached.
 */
import { resolve } from "node:path";
import { acpCapabilities, connectAcp, type AcpConnection } from "../acp/client.js";
import { acpRequestError } from "../acp/errors.js";
import { openAcpSession, type OpenedAcpSession, type SessionSource, type OpeningClient } from "../acp/open.js";
import { childEnv } from "../child-env.js";
import { GrokTurnError, type ProviderTurnErrorOptions } from "../errors.js";
import { isRecord, optionalNumber } from "../internal.js";
import { JsonRpcError } from "../jsonrpc-peer.js";
import type { StartGrokAcpOptions } from "./options.js";

export interface GrokAgentInfo {
  /** initialize's `agentCapabilities`. */
  capabilities: Record<string, unknown>;
}

export type StartedGrokAcp = AcpConnection<GrokAgentInfo>;

const REQUEST_TIMEOUT_MS = 30_000;
const CACHED_LOGIN = "cached_token";

/** The arguments `grok` takes for a private ACP server. */
function grokAcpArgs(options: Pick<StartGrokAcpOptions, "model" | "effort" | "appendSystemPrompt">): string[] {
  const { model, effort, appendSystemPrompt } = options;
  return [
    "--no-auto-update",
    "--no-memory",
    ...(appendSystemPrompt ? [`--rules=${appendSystemPrompt}`] : []),
    "agent",
    "--no-leader",
    ...(model && model !== "default" ? ["--model", model] : []),
    ...(effort ? ["--reasoning-effort", effort] : []),
    "stdio",
  ];
}

const SIGN_IN = "Sign in to Grok Build.";

function loginError(cause?: unknown): GrokTurnError {
  return new GrokTurnError(SIGN_IN, { kind: "auth_required", cause });
}

export const grokTurnError = (message: string, options?: ProviderTurnErrorOptions) =>
  new GrokTurnError(message, options);

/** A Grok failure as the session's typed error, with the original as its `cause`. */
export function grokRequestError(error: unknown): Error {
  return acpRequestError(error, {
    fallback: "Grok Build could not complete the request.",
    create: grokTurnError,
    // Grok answers with HTTP statuses as codes. A 403 or a word about a key may
    // be about a model or a team, which Grok's own message says better.
    read: ({ code }) => ({ status: optionalNumber(code), message: code === 401 ? SIGN_IN : undefined }),
  });
}

/** Spawn `grok agent stdio`, initialize it and sign in with the cached
 * login. Any failure closes the process. */
export async function startGrokAcp(options: StartGrokAcpOptions): Promise<StartedGrokAcp> {
  return connectAcp({
    cli: "grok",
    label: "Grok Build",
    command: options.executablePath || "grok",
    args: grokAcpArgs(options),
    cwd: resolve(options.cwd),
    env: childEnv("grok", options.env),
    spawnFn: options.spawnFn,
    signal: options.signal,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    protocolVersion: 1,
    clientCapabilities: { mcp: { http: true } },
    initializeTimeoutMs: REQUEST_TIMEOUT_MS,
    timedOut: (step) => new GrokTurnError(`Grok Build ${step} timed out`, { code: "timeout" }),
    toError: grokRequestError,
    handshake: async (initialized, client, step) => {
      if (initialized.protocolVersion !== 1 || !isRecord(initialized.agentCapabilities)) {
        throw new GrokTurnError("Unsupported Grok ACP version.", { kind: "unsupported", code: "unsupported_protocol" });
      }
      const methods = Array.isArray(initialized.authMethods) ? initialized.authMethods : [];
      if (!methods.some((method) => isRecord(method) && method.id === CACHED_LOGIN)) throw loginError();
      await step(
        "authenticate",
        client.request("authenticate", { methodId: CACHED_LOGIN, _meta: { headless: true } }, null),
        REQUEST_TIMEOUT_MS,
      );
      return { capabilities: acpCapabilities(initialized) };
    },
  });
}

/** Open a Grok conversation: a new one or a saved one. */
export async function openGrokConversation(
  { client, agent: { capabilities } }: { client: OpeningClient } & Pick<StartedGrokAcp, "agent">,
  source: SessionSource,
  params: Record<string, unknown>,
): Promise<OpenedAcpSession> {
  const conversation = await openAcpSession(client, {
    source,
    label: "Grok Build",
    capabilities,
    params,
    timeoutMs: REQUEST_TIMEOUT_MS,
    resumeMethod: "session/load",
    canResume: capabilities.loadSession === true,
    fail: grokTurnError,
    toError: (error) =>
      source.kind === "resume" &&
      error instanceof JsonRpcError &&
      /session (?:not found|does not exist)/i.test(error.message)
        ? grokTurnError("Grok session not found.", { kind: "invalid_request", code: "session_not_found", cause: error })
        : grokRequestError(error),
  });
  const answered = conversation.opened.sessionId;
  if (answered && answered !== conversation.sessionId) {
    throw grokTurnError("Grok loaded another session than the one asked for.", { code: "wrong_session" });
  }
  return conversation;
}
