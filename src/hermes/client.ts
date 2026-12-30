/**
 * Starts `hermes acp` (Hermes Agent 0.23's Agent Client Protocol viewer) and
 * runs its handshake. The viewer forwards everything to the profile's gateway
 * daemon, which it starts when none is running and which outlives it: closing
 * the viewer's process tree leaves the gateway and its sessions in place.
 */
import { acpAgentInfo, acpCapabilities, connectAcp, type AcpConnection } from "../acp/client.js";
import { hasCapability } from "../acp/config.js";
import { acpRequestError } from "../acp/errors.js";
import { openAcpSession, type OpenedAcpSession, type SessionSource, type OpeningClient } from "../acp/open.js";
import { childEnv } from "../child-env.js";
import { HermesTurnError } from "../errors.js";
import { isRecord, withoutUndefined } from "../internal.js";
import { jsonRpcErrorKind } from "../jsonrpc-errors.js";
import { JsonRpcError } from "../jsonrpc-process.js";
import { versionAtLeast } from "../semver.js";
import type { CliLaunchOptions } from "../types.js";

/** The oldest Hermes this library drives: the first gateway release. */
export const HERMES_MIN_VERSION = "0.23.5";

export interface StartHermesAcpOptions extends CliLaunchOptions {
  /** A Hermes profile (`hermes -p <profile>`); the default profile without it. */
  profile?: string;
  /** Start the viewer with `hermes --yolo`, which a new session takes as
   * "skip dangerous-command approvals". */
  yolo?: boolean;
  cwd: string;
  /** Base environment for the child. */
  env: NodeJS.ProcessEnv;
  /** Gives up on starting: closes the process and rejects with AbortError. */
  signal?: AbortSignal;
}

export interface HermesAgentInfo {
  version: string;
  /** initialize's `agentCapabilities`. */
  capabilities: Record<string, unknown>;
}

export type StartedHermesAcp = AcpConnection<HermesAgentInfo>;

const INITIALIZE_TIMEOUT_MS = 90_000;
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The arguments `hermes` takes for an ACP viewer. */
export function hermesAcpArgs(options: Pick<StartHermesAcpOptions, "profile" | "yolo">): string[] {
  return [...hermesProfileArgs(options.profile), ...(options.yolo ? ["--yolo"] : []), "acp"];
}

/** `-p <profile>`, checked against Hermes's own profile name rule. */
export function hermesProfileArgs(profile: string | undefined): string[] {
  if (profile === undefined) return [];
  if (!PROFILE.test(profile)) {
    throw new HermesTurnError(`"${profile}" is not a Hermes profile name`, {
      kind: "invalid_request",
      code: "invalid_profile",
    });
  }
  return ["-p", profile];
}

/** Where a request failed: before any prompt reached Hermes, or after one did. */
export type HermesRequestPhase = "open" | "prompt";

/** The reason Hermes put in a -32603 error's `data.details`. */
function details(error: Error): string | undefined {
  const data = error instanceof JsonRpcError ? error.data : undefined;
  return isRecord(data) && typeof data.details === "string" ? data.details : undefined;
}

const GATEWAY_START =
  /Gateway could not start|no local fallback|Gateway inaccessible|Gateway (?:starting|stopped|draining|restarting)/i;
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
  const { phase } = context;
  const sessionId = context.sessionId || undefined;
  const text = context.text?.trim() || undefined;
  // One made where the session wasn't known, such as for a failure of the runner's own.
  if (error instanceof HermesTurnError) {
    return error.with(withoutUndefined({ sessionId: error.sessionId ?? sessionId, text: error.text ?? text }));
  }
  return acpRequestError(error, {
    fallback,
    create: (message, options) =>
      new HermesTurnError(message, { ...options, ...withoutUndefined({ sessionId, text }) }),
    read(answer) {
      const reason = details(answer);
      switch (reason) {
        case "not_found":
          return {
            message: `Hermes has no session ${sessionId ?? ""}`.trim(),
            kind: "invalid_request",
            code: "session_not_found",
          };
        case "model_switch_cancelled":
          return {
            message: "Hermes did not switch the model: the switch was declined",
            kind: "invalid_request",
            code: "model_refused",
          };
        case "session_busy":
          return {
            message: `Hermes session ${sessionId ?? ""} is busy`.trim(),
            kind: "invalid_request",
            code: "session_busy",
          };
        case "admitted_turn_failed":
          return { message: text || answer.message || "Hermes turn failed", code: reason };
        default:
          break;
      }
      const message = reason || answer.message || fallback;
      const unknownOutcome = OUTCOME_UNKNOWN.test(message);
      if (unknownOutcome || GATEWAY_START.test(message)) {
        // Before a prompt was sent nothing ran, so trying again is safe.
        return phase === "open"
          ? { message, kind: "provider_error", code: "gateway_unavailable", retryable: true }
          : { message, kind: "provider_error", code: "turn_outcome_unknown", retryable: false };
      }
      // A refusal of the request itself says so by its own code.
      return { message, code: jsonRpcErrorKind(answer.code) ? undefined : reason };
    },
  });
}

/** Spawn `hermes acp` and initialize it. Any failure closes the process. */
export async function startHermesAcp(options: StartHermesAcpOptions): Promise<StartedHermesAcp> {
  return connectAcp({
    cli: "hermes",
    label: "hermes acp",
    command: options.executablePath || "hermes",
    args: hermesAcpArgs(options),
    cwd: options.cwd,
    env: childEnv("hermes", options.env),
    spawnFn: options.spawnFn,
    signal: options.signal,
    // The viewer starts the gateway when none runs, and other viewers use it too.
    leavesDaemon: true,
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} },
    },
    initializeTimeoutMs: INITIALIZE_TIMEOUT_MS,
    timedOut: (step) => new HermesTurnError(`hermes acp ${step} timed out`, { code: "timeout" }),
    toError: (error) => hermesRequestError(error, "hermes acp failed to start", { phase: "open" }),
    handshake: (initialized) => {
      // ACP lets an agent answer with another version it speaks; this client speaks 1.
      if (initialized.protocolVersion !== 1) {
        throw new HermesTurnError(
          `Hermes chose ACP protocol ${String(initialized.protocolVersion)}, and this library speaks 1`,
          {
            kind: "unsupported",
            code: "unsupported_protocol",
          },
        );
      }
      const { name, version } = acpAgentInfo(initialized);
      if (name !== "hermes-agent") {
        throw new HermesTurnError(`${name ?? "This program"} is not Hermes Agent`, {
          kind: "unsupported",
          code: "unsupported_agent",
        });
      }
      if (!version || !versionAtLeast(version, HERMES_MIN_VERSION)) {
        throw new HermesTurnError(
          `Hermes ${version ?? "of an unknown version"} is not supported: this library needs Hermes ${HERMES_MIN_VERSION} or newer (run \`hermes update\`)`,
          { kind: "unsupported", code: "unsupported_version" },
        );
      }
      return { version, capabilities: acpCapabilities(initialized) };
    },
  });
}

/** Open a Hermes conversation: a new one, a saved one, or a copy of a saved one. */
export function openHermesConversation(
  client: OpeningClient,
  agent: HermesAgentInfo,
  source: SessionSource,
  params: Record<string, unknown>,
  timeoutMs: number | null,
): Promise<OpenedAcpSession> {
  const context = { phase: "open", ...(source.kind === "new" ? {} : { sessionId: source.sessionId }) } as const;
  return openAcpSession(client, {
    source,
    label: "Hermes",
    capabilities: agent.capabilities,
    params,
    timeoutMs,
    resumeMethod: "session/load",
    canResume:
      agent.capabilities.loadSession === true || hasCapability(agent.capabilities, "sessionCapabilities", "resume"),
    fail: (message, options) => new HermesTurnError(message, options),
    toError: (error) =>
      hermesRequestError(
        error,
        source.kind === "fork" ? "Hermes could not fork the session" : "Hermes could not open the session",
        context,
      ),
  });
}
