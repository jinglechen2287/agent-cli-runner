/**
 * agy reports an upstream API failure (a quota, a rate limit, a broken
 * conversation) as a chat message and a plain `end_turn`. Its session log
 * ends that turn with an error step, so after each prompt the session reads
 * the steps the prompt added and classifies the last one. The
 * step types and the patterns are from T3 Code (github.com/pingdotgg/t3code).
 */
import { AgyTurnError } from "../errors.js";
import { readFailure } from "../failure-kind.js";
import { withoutUndefined } from "../internal.js";
import { isoTime } from "../timing.js";

/** CORTEX_STEP_TYPE_ERROR_MESSAGE in agy's trajectory. */
export const AGY_ERROR_STEP_TYPE = 17;
/** CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn. */
export const AGY_PLANNER_RESPONSE_STEP_TYPE = 15;
/** Tool call step type in agy's trajectory; never ends a completed turn cleanly. */
export const AGY_TOOL_CALL_STEP_TYPE = 132;

// The Go harness's rendering of a Google API error.
const API_ERROR = /Error (\d{3}), Message: (.+?), Status: ([A-Z_]+)/s;
// agy 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const ANCHORED_STATUS_ERROR = /^([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b|\\?"reason\\?"\s*:\s*\\?"QUOTA_EXHAUSTED\\?"/;
// Claude rejects a saved thinking block without a valid signature. It sits in
// agy's history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]+)|\\?"quotaResetTimeStamp\\?"\s*:\s*\\?"([^"\\]+)\\?"/;
const RESET_DELAY =
  /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])|\\?"quotaResetDelay\\?"\s*:\s*\\?"((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)\\?"/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])|\\?"retryDelay\\?"\s*:\s*\\?"((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)\\?"/;
// agy 1.5 may state the reset only in the human message: "... Resets in 2h46m19s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
// agy's streamed warning line for quota limits ("Individual quota reached.", "Third-party quota reached.").
const WARNING_QUOTA_REACHED = /^(?:[\w-]+\s+)?quota reached\./i;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

/** The newest step a prompt added. */
export interface AgyLastStep {
  /** Step index (`idx`) in agy's `steps` table, when available. */
  index?: number;
  type: number;
  payload: Uint8Array | null;
  /** The model answered (a planner-response step) within the prompt. */
  reachedModel: boolean;
}

export interface AgyTurnOutcome {
  error: AgyTurnError;
  /** When set, the session can resend this prompt once inside the same turn. */
  resumeWith?: "continue";
  source: "steps-db" | "stop-reason" | "warning-text";
  stepIndex?: number;
}

function firstCapture(match: RegExpExecArray | null): string | undefined {
  return match?.[1] ?? match?.[2];
}

function resetAtFrom(text: string, now: Date): string | undefined {
  const timestamp = firstCapture(RESET_TIMESTAMP.exec(text));
  if (timestamp !== undefined && !Number.isNaN(Date.parse(timestamp))) return timestamp;
  const delay =
    firstCapture(RESET_DELAY.exec(text)) ?? firstCapture(RETRY_DELAY.exec(text)) ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  if (!Number.isFinite(delayMs) || delayMs <= 0) return undefined;
  return isoTime(now.getTime() + delayMs);
}

/** STATUS_ERROR's groups reordered to API_ERROR's: HTTP status, message,
 * status name. */
function statusError(text: string, anchored = false): readonly [string, string, string, string] | null {
  const match = (anchored ? ANCHORED_STATUS_ERROR : STATUS_ERROR).exec(text);
  return match === null ? null : [match[0], match[2]!, match[3]!, match[1]!];
}

/** Text whose final non-empty line is one of agy's `⚠ ` error banners: the
 * banner's own words, and what comes before it. */
function trailingBanner(text: string): { warning: string; before: string } | undefined {
  const trimmed = text.trimEnd();
  const lastBreak = trimmed.lastIndexOf("\n");
  const warning = /^⚠\s+(.+)$/.exec(trimmed.slice(lastBreak + 1).trim())?.[1];
  if (!warning || !(statusError(warning, true) || WARNING_QUOTA_REACHED.test(warning))) return undefined;
  return { warning, before: trimmed.slice(0, Math.max(0, lastBreak)).trimEnd() };
}

/** Whether `text` ends in one of agy's error banners. */
export const hasAgyWarningBanner = (text: string): boolean => trailingBanner(text) !== undefined;

/** `text` without the error banner it ends in, if it does. */
export const stripTrailingAgyWarningBanner = (text: string): string =>
  text.trim() ? (trailingBanner(text)?.before ?? text) : "";

/** Builds an `AgyTurnError` from a parsed `[full, httpStatus, message, status]` tuple. */
function apiTurnError(
  apiError: readonly [string, string, string, string],
  text: string,
  stopReason: string,
  now: Date,
): AgyTurnError {
  const [, httpStatus, message, status] = apiError;
  const { kind, retryable } = readFailure(message, {
    kind: status === "RESOURCE_EXHAUSTED" ? "usage_limit" : undefined,
    status: Number(httpStatus),
  });
  return new AgyTurnError(message.trim(), {
    stopReason,
    retryable,
    ...withoutUndefined({ kind, code: status || undefined, resetAt: resetAtFrom(text, now) }),
  });
}

/** Fallback classifier for agy's streamed `⚠ ` line when the step log did not show a clean turn
 * ending, or nothing reads it. Never sets `resumeWith`. */
function classifyAgyWarningMessage(text: string, stopReason: string, now: Date): AgyTurnError | undefined {
  const warning = trailingBanner(text)?.warning;
  if (warning === undefined) return undefined;
  const apiError = statusError(warning, true);
  if (apiError !== null) return apiTurnError(apiError, warning, stopReason, now);
  // The other banner there is says that a quota is used up.
  const resetAt = resetAtFrom(warning, now);
  return new AgyTurnError(warning, {
    stopReason,
    kind: "usage_limit",
    code: "QUOTA_EXHAUSTED",
    retryable: true,
    ...(resetAt ? { resetAt } : {}),
  });
}

/** The failure and optional retry hint a prompt's stop reason, newest step, and
 * gated warning fallback describe, or undefined for a turn that succeeded. */
export function classifyAgyTurnOutcome(
  stopReason: string,
  step: AgyLastStep | undefined,
  now: Date,
  warningFallback?: string,
): AgyTurnOutcome | undefined {
  const errorText =
    step?.type === AGY_ERROR_STEP_TYPE ? new TextDecoder().decode(step.payload ?? new Uint8Array()) : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") {
    if (warningFallback === undefined) return undefined;
    const error = classifyAgyWarningMessage(warningFallback, stopReason, now);
    return error ? { error, source: "warning-text" } : undefined;
  }
  const source = errorText !== undefined ? "steps-db" : "stop-reason";
  const stepIndex = step?.index;
  const withMeta = (error: AgyTurnError, resumeWith?: "continue"): AgyTurnOutcome => ({
    error,
    source,
    ...(resumeWith ? { resumeWith } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
  });
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const base = { stopReason } as const;
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    const resetAt = resetAtFrom(text, now);
    const message = apiError?.[2]?.trim() || "You have reached your Antigravity quota for this period.";
    return withMeta(
      new AgyTurnError(message, {
        ...base,
        kind: "usage_limit",
        code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
        retryable: true,
        ...(resetAt ? { resetAt } : {}),
      }),
    );
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return withMeta(
      new AgyTurnError("Antigravity's saved conversation can no longer be sent to the model; start a fresh session.", {
        ...base,
        kind: "provider_error",
        code: "INVALID_THINKING_SIGNATURE",
        broken: true,
      }),
    );
  }
  if (apiError === null) {
    return withMeta(
      new AgyTurnError("Antigravity stopped this turn because of an error.", {
        ...base,
        kind: "provider_error",
      }),
    );
  }
  // A 404 before the model answered is an unknown or unentitled model; after,
  // a transient edge error.
  const transientNotFound = apiError[1] === "404" && step?.reachedModel === true;
  const error = apiTurnError([apiError[0], apiError[1]!, apiError[2]!, apiError[3]!], text, stopReason, now);
  return transientNotFound ? withMeta(error.with({ retryable: true }), "continue") : withMeta(error);
}

/** Whether agy answered a prompt with the error for a cancelled one. */
export const isCancelError = (error: Error): boolean =>
  error instanceof AgyTurnError && (error.code === -32800 || /^(?:request\s+)?cancell?ed$/i.test(error.message.trim()));
