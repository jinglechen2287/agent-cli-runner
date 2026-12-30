/**
 * Starts `opencode acp` (OpenCode 2.x's Agent Client Protocol server) and runs
 * its handshake. Each process starts its own private OpenCode server, so
 * closing the process tree stops all of its work.
 */
import { acpAgentInfo, acpCapabilities, connectAcp, type AcpConnection } from "../acp/client.js";
import { acpRequestError } from "../acp/errors.js";
import { openAcpSession, type OpenedAcpSession, type SessionSource, type OpeningClient } from "../acp/open.js";
import { OpencodeTurnError, type OpencodeTurnErrorOptions } from "../errors.js";
import { isRecord, optionalNumber } from "../internal.js";
import { parseVersion } from "../semver.js";
import { isoTime } from "../timing.js";
import type { CliLaunchOptions } from "../types.js";
import { OPENCODE_MAJOR } from "./config.js";

export interface StartOpencodeAcpOptions extends CliLaunchOptions {
  cwd: string;
  /** The child's whole environment, from {@link opencodeChildEnv}. */
  env: Record<string, string>;
  /** Gives up on starting: closes the process and rejects with AbortError. */
  signal?: AbortSignal;
}

export interface OpencodeAgentInfo {
  version?: string;
  /** initialize's `agentCapabilities`. */
  capabilities: Record<string, unknown>;
  /** OpenCode takes `_session/steering` requests. */
  steering: boolean;
}

export type StartedOpencodeAcp = AcpConnection<OpencodeAgentInfo>;

const INITIALIZE_TIMEOUT_MS = 60_000;
/** Subagent work arrives as `opencode/session/child_update` notifications. */
const CHILD_SESSION_UPDATES = "opencode/child-session-updates";

/** OpenCode's own code for a used-up quota, since 2.6. The error's status and wait may be missing. */
const QUOTA_EXHAUSTED = -32003;

/** An OpenCode RPC failure as the session's typed error. OpenCode puts the
 * upstream HTTP status, and for rate limits the wait, in the error's `data`;
 * the message is the fallback. */
export function opencodeRequestError(error: unknown, fallback: string, now = Date.now()): Error {
  return acpRequestError(error, {
    fallback,
    create: opencodeTurnError,
    read({ code, data }) {
      const { status, retryAfterMs } = isRecord(data) ? data : {};
      return {
        kind: code === QUOTA_EXHAUSTED ? "usage_limit" : undefined,
        status: optionalNumber(status),
        resetAt: typeof retryAfterMs === "number" && retryAfterMs > 0 ? isoTime(now + retryAfterMs) : undefined,
      };
    },
  });
}

export const opencodeTurnError = (message: string, options?: OpencodeTurnErrorOptions) =>
  new OpencodeTurnError(message, options);

/** Spawn `opencode acp` and initialize it. Any failure closes the process. */
export async function startOpencodeAcp(options: StartOpencodeAcpOptions): Promise<StartedOpencodeAcp> {
  return connectAcp({
    cli: "opencode",
    label: "opencode acp",
    command: options.executablePath || "opencode",
    args: ["acp"],
    cwd: options.cwd,
    env: options.env,
    spawnFn: options.spawnFn,
    signal: options.signal,
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { compaction: {} },
      _meta: { [CHILD_SESSION_UPDATES]: true },
    },
    initializeTimeoutMs: INITIALIZE_TIMEOUT_MS,
    timedOut: (step) => new OpencodeTurnError(`opencode acp ${step} timed out`, { code: "timeout" }),
    toError: (error) => opencodeRequestError(error, "opencode acp failed to start"),
    handshake: (initialized) => {
      const { version } = acpAgentInfo(initialized);
      if (parseVersion(version ?? "")?.major !== OPENCODE_MAJOR) {
        throw new OpencodeTurnError(
          `OpenCode ${version ?? "of an unknown version"} is not supported: this library needs OpenCode 2.x (npm install -g @opencode/cli)`,
          { kind: "unsupported", code: "unsupported_version" },
        );
      }
      const meta = isRecord(initialized._meta) ? initialized._meta : {};
      return {
        ...(version ? { version } : {}),
        capabilities: acpCapabilities(initialized),
        steering: isRecord(meta.steering) && meta.steering.supported === true,
      };
    },
  });
}

/** Open an OpenCode conversation: a new one, a saved one, or a copy of a saved one. */
export function openOpencodeConversation(
  client: OpeningClient,
  agent: OpencodeAgentInfo,
  source: SessionSource,
  params: Record<string, unknown>,
  timeoutMs: number | null,
): Promise<OpenedAcpSession> {
  return openAcpSession(client, {
    source,
    label: "OpenCode",
    capabilities: agent.capabilities,
    params,
    timeoutMs,
    resumeMethod: "session/resume",
    fail: opencodeTurnError,
    toError: (error) =>
      opencodeRequestError(
        error,
        source.kind === "fork" ? "OpenCode could not fork the session" : "OpenCode could not open the session",
      ),
  });
}
