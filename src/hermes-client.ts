/**
 * Starts `hermes acp` (Hermes Agent 0.23's Agent Client Protocol viewer) and
 * runs its handshake. The viewer forwards everything to the profile's gateway
 * daemon, which it starts when none is running and which outlives it: closing
 * the viewer's process tree leaves the gateway and its sessions in place.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { resolve } from "node:path";
import { version } from "../package.json";
import { AbortError, HermesTurnError } from "./errors.js";
import { isRecord, raceTimeout } from "./internal.js";
import { startJsonRpcProcess, type JsonRpcClient } from "./jsonrpc-process.js";
import type { SpawnFn } from "./types.js";

/** The oldest Hermes this library drives: the first gateway release. */
export const HERMES_MIN_VERSION = "0.23.5";

export interface StartHermesAcpOptions {
  executablePath?: string;
  /** A Hermes profile (`hermes -p <profile>`); the default profile without it. */
  profile?: string;
  /** Start the viewer with `hermes --yolo`, which a new session takes as
   * "skip dangerous-command approvals". */
  yolo?: boolean;
  cwd: string;
  /** The child's whole environment. */
  env: Record<string, string>;
  spawnFn?: SpawnFn;
  /** Gives up on starting: closes the process and rejects with AbortError. */
  signal?: AbortSignal;
}

export interface HermesAgentInfo {
  version: string;
  /** initialize's `agentCapabilities`. */
  capabilities: Record<string, unknown>;
}

export interface StartedHermesAcp {
  client: JsonRpcClient;
  whenExited: Promise<void>;
  agent: HermesAgentInfo;
}

const INITIALIZE_TIMEOUT_MS = 90_000;
const CLIENT_INFO = { name: "agent-cli-runner", title: "Agent CLI Runner", version };
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The arguments `hermes` takes for an ACP viewer. */
export function hermesAcpArgs(options: Pick<StartHermesAcpOptions, "profile" | "yolo">): string[] {
  return [...hermesProfileArgs(options.profile), ...(options.yolo ? ["--yolo"] : []), "acp"];
}

/** `-p <profile>`, checked against Hermes's own profile name rule. */
export function hermesProfileArgs(profile: string | undefined): string[] {
  if (profile === undefined) return [];
  if (!PROFILE.test(profile)) {
    throw new HermesTurnError(`"${profile}" is not a Hermes profile name`, { kind: "invalid_request", code: "invalid_profile" });
  }
  return ["-p", profile];
}

/** `executablePath` with a relative path made absolute against `cwd`, so a
 * process started elsewhere (a temp folder, a cleanup) runs the same Hermes.
 * A bare command name stays a `PATH` lookup. */
export function hermesExecutable(cwd: string, executablePath: string | undefined): string | undefined {
  return executablePath && /[\\/]/.test(executablePath) ? resolve(cwd, executablePath) : executablePath;
}

/** Whether `version` is at least `minimum`, comparing major.minor.patch. */
export function versionAtLeast(value: string, minimum: string): boolean {
  const parse = (text: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number);
  const have = parse(value);
  const want = parse(minimum);
  if (!have || !want) return false;
  for (let index = 0; index < 3; index += 1) {
    if (have[index]! !== want[index]!) return have[index]! > want[index]!;
  }
  return true;
}

/** Whether `capabilities[group][name]` is advertised. */
export function hasHermesCapability(capabilities: Record<string, unknown>, group: string, name: string): boolean {
  const section = capabilities[group];
  return isRecord(section) && (section[name] === true || isRecord(section[name]));
}

/** Where a request failed: before any prompt reached Hermes, or after one did. */
export type HermesRequestPhase = "open" | "prompt";

/** The reason Hermes put in a -32603 error's `data.details`. */
function details(error: Error): string | undefined {
  const data = (error as Error & { data?: unknown }).data;
  return isRecord(data) && typeof data.details === "string" ? data.details : undefined;
}

const USAGE_LIMIT = /\b429\b|rate.?limit|quota|usage limit|too many requests|billing|credits? (?:are )?exhausted|insufficient (?:credits|balance|funds)/i;
const AUTH = /\b401\b|\b403\b|unauthori[sz]ed|sign(?:ing)? in again|log ?in again|refresh token|not logged in|api key|authenticat(?:e|ion) (?:failed|required)|credentials? (?:are )?(?:missing|invalid|expired)/i;
const GATEWAY_START = /Gateway could not start|no local fallback|Gateway inaccessible|Gateway (?:starting|stopped|draining|restarting)/i;
const OUTCOME_UNKNOWN = /Gateway disconnected|turn outcome is unknown|unknown_execution|do not resend/i;

export interface HermesErrorContext {
  phase: HermesRequestPhase;
  sessionId?: string;
  /** What the turn said before it failed: Hermes sends a failed turn's
   * error as message text, then fails the prompt with `admitted_turn_failed`. */
  text?: string;
}

/** A Hermes RPC failure as the session's typed error. */
export function hermesRequestError(error: unknown, fallback: string, context: HermesErrorContext): Error {
  if (error instanceof HermesTurnError || error instanceof AbortError) return error;
  if (!(error instanceof Error)) return new HermesTurnError(fallback, { cause: error });
  const code = (error as Error & { code?: unknown }).code;
  const reason = details(error);
  const message = reason && reason !== "admitted_turn_failed" ? reason : error.message || fallback;
  const text = context.text?.trim();
  const base = {
    cause: error,
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
    ...(text ? { text } : {}),
  };
  if (reason === "not_found") {
    return new HermesTurnError(`Hermes has no session ${context.sessionId ?? ""}`.trim(), {
      ...base,
      kind: "invalid_request",
      code: "session_not_found",
    });
  }
  if (reason === "model_switch_cancelled") {
    return new HermesTurnError("Hermes did not switch the model: the switch was declined", {
      ...base,
      kind: "invalid_request",
      code: "model_refused",
    });
  }
  if (reason === "session_busy") {
    return new HermesTurnError(`Hermes session ${context.sessionId ?? ""} is busy`.trim(), {
      ...base,
      kind: "invalid_request",
      code: "session_busy",
    });
  }
  if (reason === "admitted_turn_failed") {
    const said = text || error.message;
    if (USAGE_LIMIT.test(said)) return new HermesTurnError(said, { ...base, kind: "usage_limit", code: "admitted_turn_failed" });
    if (AUTH.test(said)) return new HermesTurnError(said, { ...base, kind: "auth_required", code: "admitted_turn_failed" });
    return new HermesTurnError(said || "Hermes turn failed", { ...base, code: "admitted_turn_failed" });
  }
  if (OUTCOME_UNKNOWN.test(message) && context.phase === "prompt") {
    return new HermesTurnError(message, { ...base, code: "turn_outcome_unknown" });
  }
  if (GATEWAY_START.test(message) || OUTCOME_UNKNOWN.test(message)) {
    // Before a prompt was sent nothing ran, so trying again is safe.
    return new HermesTurnError(message, {
      ...base,
      code: context.phase === "open" ? "gateway_unavailable" : "turn_outcome_unknown",
      retryable: context.phase === "open",
    });
  }
  if (code === -32601) return new HermesTurnError(message, { ...base, kind: "unsupported", code });
  if (code === -32602) return new HermesTurnError(message, { ...base, kind: "invalid_request", code });
  if (typeof code !== "number") return error;
  return new HermesTurnError(message, { ...base, code: reason ?? code });
}

/** Spawn `hermes acp` and initialize it. Any failure closes the process. */
export async function startHermesAcp(options: StartHermesAcpOptions): Promise<StartedHermesAcp> {
  const args = hermesAcpArgs(options);
  // Nothing starts for a caller that already gave up.
  if (options.signal?.aborted) throw new AbortError();
  const { client, whenExited } = startJsonRpcProcess({
    cli: "hermes",
    label: "hermes acp",
    spawnFn: options.spawnFn ?? nodeSpawn,
    command: options.executablePath || "hermes",
    args,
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
          elicitation: { form: {} },
        },
        clientInfo: CLIENT_INFO,
      }, null)],
      INITIALIZE_TIMEOUT_MS,
      () => new HermesTurnError("hermes acp initialize timed out", { code: "timeout" }),
    );
    const result = isRecord(initialized) ? initialized : {};
    // ACP lets an agent answer with another version it speaks; this client speaks 1.
    if (result.protocolVersion !== 1) {
      throw new HermesTurnError(`Hermes chose ACP protocol ${String(result.protocolVersion)}, and this library speaks 1`, {
        kind: "unsupported",
        code: "unsupported_protocol",
      });
    }
    const agentInfo = isRecord(result.agentInfo) ? result.agentInfo : {};
    const name = typeof agentInfo.name === "string" ? agentInfo.name : undefined;
    const agentVersion = typeof agentInfo.version === "string" ? agentInfo.version : undefined;
    if (name !== "hermes-agent") {
      throw new HermesTurnError(`${name ?? "This program"} is not Hermes Agent`, { kind: "unsupported", code: "unsupported_agent" });
    }
    if (!agentVersion || !versionAtLeast(agentVersion, HERMES_MIN_VERSION) || agentVersion.startsWith("0.0.0")) {
      throw new HermesTurnError(
        `Hermes ${agentVersion ?? "of an unknown version"} is not supported: this library needs Hermes ${HERMES_MIN_VERSION} or newer (run \`hermes update\`)`,
        { kind: "unsupported", code: "unsupported_version" },
      );
    }
    return {
      client,
      whenExited,
      agent: {
        version: agentVersion,
        capabilities: isRecord(result.agentCapabilities) ? result.agentCapabilities : {},
      },
    };
  } catch (error) {
    client.close();
    if (options.signal?.aborted) throw new AbortError();
    throw hermesRequestError(error, "hermes acp failed to start", { phase: "open" });
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
