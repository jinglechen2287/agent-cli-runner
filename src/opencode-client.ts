/**
 * Starts `opencode acp` (OpenCode 2.x's Agent Client Protocol server) and runs
 * its handshake. Each process starts its own private OpenCode server, so
 * closing the process tree stops all of its work.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { version } from "../package.json";
import { AbortError, OpencodeTurnError } from "./errors.js";
import { isRecord, raceTimeout } from "./internal.js";
import { startJsonRpcProcess, type JsonRpcClient } from "./jsonrpc-process.js";
import type { SpawnFn } from "./types.js";

export interface StartOpencodeAcpOptions {
  executablePath?: string;
  cwd: string;
  /** The child's whole environment, from {@link opencodeChildEnv}. */
  env: Record<string, string>;
  spawnFn?: SpawnFn;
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

export interface StartedOpencodeAcp {
  client: JsonRpcClient;
  whenExited: Promise<void>;
  agent: OpencodeAgentInfo;
}

const INITIALIZE_TIMEOUT_MS = 60_000;
const SUPPORTED_MAJOR = 2;
const CLIENT_INFO = { name: "agent-cli-runner", title: "Agent CLI Runner", version };
/** Subagent work arrives as `opencode/session/child_update` notifications. */
export const CHILD_SESSION_UPDATES = "opencode/child-session-updates";

/** Whether `capabilities[group][name]` is advertised. */
export function hasCapability(capabilities: Record<string, unknown>, group: string, name: string): boolean {
  const section = capabilities[group];
  return isRecord(section) && (section[name] === true || isRecord(section[name]));
}

/** An OpenCode RPC failure as the session's typed error. OpenCode puts the
 * upstream HTTP status, and for rate limits the wait, in the error's `data`;
 * the message is the fallback. */
export function opencodeRequestError(error: unknown, fallback: string, now = Date.now()): Error {
  if (error instanceof OpencodeTurnError || error instanceof AbortError) return error;
  if (!(error instanceof Error)) return new OpencodeTurnError(fallback, { cause: error });
  const { code, data } = error as Error & { code?: unknown; data?: unknown };
  const details = isRecord(data) ? data : {};
  const status = typeof details.status === "number" ? details.status : undefined;
  const message = error.message || fallback;
  const text = message.toLowerCase();
  const codeOption = typeof code === "number" || typeof code === "string" ? { code } : {};
  const retryAfterMs = typeof details.retryAfterMs === "number" && details.retryAfterMs > 0 ? details.retryAfterMs : undefined;
  if (status === 429 || /\b429\b|rate.?limit|quota|usage limit|too many requests|insufficient (credits|balance)/.test(text)) {
    return new OpencodeTurnError(message, {
      kind: "usage_limit",
      retryable: true,
      ...codeOption,
      ...(retryAfterMs !== undefined ? { resetAt: new Date(now + retryAfterMs).toISOString() } : {}),
      cause: error,
    });
  }
  if (status === 401 || status === 403 || /\b401\b|\b403\b|unauthori[sz]ed|auth(entication)? required|api key|opencode auth login|not logged in/.test(text)) {
    return new OpencodeTurnError(message, { kind: "auth_required", ...codeOption, cause: error });
  }
  if (code === -32601) return new OpencodeTurnError(message, { kind: "unsupported", code, cause: error });
  if (code === -32602) return new OpencodeTurnError(message, { kind: "invalid_request", code, cause: error });
  if (codeOption.code === undefined) return error;
  return new OpencodeTurnError(message, { ...codeOption, cause: error });
}

/** The major version of a version string, when it has one. */
function majorVersion(value: string | undefined): number | undefined {
  const match = value ? /(\d+)\.\d+\.\d+/.exec(value) : null;
  return match ? Number(match[1]) : undefined;
}

/** Spawn `opencode acp` and initialize it. Any failure closes the process. */
export async function startOpencodeAcp(options: StartOpencodeAcpOptions): Promise<StartedOpencodeAcp> {
  const { client, whenExited } = startJsonRpcProcess({
    cli: "opencode",
    label: "opencode acp",
    spawnFn: options.spawnFn ?? nodeSpawn,
    command: options.executablePath || "opencode",
    args: ["acp"],
    cwd: options.cwd,
    env: options.env,
    jsonrpcField: true,
  });
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (options.signal?.aborted) throw new AbortError();
    const initialized = await raceTimeout(
      [client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { compaction: {} },
          _meta: { [CHILD_SESSION_UPDATES]: true },
        },
        clientInfo: CLIENT_INFO,
      }, null)],
      INITIALIZE_TIMEOUT_MS,
      () => new OpencodeTurnError("opencode acp initialize timed out", { code: "timeout" }),
    );
    const result = isRecord(initialized) ? initialized : {};
    const agentInfo = isRecord(result.agentInfo) ? result.agentInfo : {};
    const agentVersion = typeof agentInfo.version === "string" ? agentInfo.version : undefined;
    if (majorVersion(agentVersion) !== SUPPORTED_MAJOR) {
      throw new OpencodeTurnError(
        `OpenCode ${agentVersion ?? "of an unknown version"} is not supported: this library needs OpenCode 2.x (npm install -g @opencode/cli)`,
        { kind: "unsupported", code: "unsupported_version" },
      );
    }
    const meta = isRecord(result._meta) ? result._meta : {};
    const steering = isRecord(meta.steering) && meta.steering.supported === true;
    return {
      client,
      whenExited,
      agent: {
        ...(agentVersion ? { version: agentVersion } : {}),
        capabilities: isRecord(result.agentCapabilities) ? result.agentCapabilities : {},
        steering,
      },
    };
  } catch (error) {
    client.close();
    if (options.signal?.aborted) throw new AbortError();
    throw opencodeRequestError(error, "opencode acp failed to start");
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
