/**
 * agy reports an upstream API failure (a quota, a rate limit, a broken
 * conversation) as a chat message and a plain `end_turn`. Its session log
 * ends that turn with an error step, so after each prompt the session reads
 * the steps the prompt added and classifies the last one. Ported from T3
 * Code's AntigravityTurnOutcome: the step types and the regexes are T3's.
 */
import { pathToFileURL } from "node:url";
import { AgyTurnError } from "./errors.js";

/** CORTEX_STEP_TYPE_ERROR_MESSAGE in agy's trajectory. */
export const AGY_ERROR_STEP_TYPE = 17;
/** CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn. */
export const AGY_PLANNER_RESPONSE_STEP_TYPE = 15;
/** Tool call step type in agy's trajectory; never ends a completed turn cleanly. */
export const AGY_TOOL_CALL_STEP_TYPE = 132;
/** The harness error text leads the payload; a Go stack trace follows it. */
const MAX_ERROR_PAYLOAD_BYTES = 16_384;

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
const RESET_TIMESTAMP =
  /\bquotaResetTimeStamp:([^\s\]]+)|\\?"quotaResetTimeStamp\\?"\s*:\s*\\?"([^"\\]+)\\?"/;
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

/** Reads agy's per-session step log, `conversations/<sid>.db`. */
export interface AgyStepReader {
  /** The newest step index, or undefined when the log can't be read. */
  lastIndex(dbPath: string): number | undefined;
  /** The newest step after `index`, or undefined when there is none. */
  lastStepAfter(dbPath: string, index: number): AgyLastStep | undefined;
}

export interface LoadStepReaderOptions {
  /** Called when opening or querying agy's SQLite step log throws. */
  onError?: (op: "lastIndex" | "lastStepAfter", error: unknown) => void;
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
    firstCapture(RESET_DELAY.exec(text))
    ?? firstCapture(RETRY_DELAY.exec(text))
    ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  if (!Number.isFinite(delayMs) || delayMs <= 0) return undefined;
  const reset = new Date(now.getTime() + delayMs);
  return Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined;
}

/** STATUS_ERROR's groups reordered to API_ERROR's: HTTP status, message,
 * status name. */
function statusError(text: string, anchored = false): readonly [string, string, string, string] | null {
  const match = (anchored ? ANCHORED_STATUS_ERROR : STATUS_ERROR).exec(text);
  return match === null ? null : [match[0], match[2]!, match[3]!, match[1]!];
}

/** The warning text on the final non-empty line when it starts with `⚠ `. */
function trailingWarningLine(text: string): string | undefined {
  const trimmed = text.trimEnd();
  if (!trimmed) return undefined;
  const lastBreak = trimmed.lastIndexOf("\n");
  const line = (lastBreak === -1 ? trimmed : trimmed.slice(lastBreak + 1)).trim();
  const match = /^⚠\s+(.+)$/.exec(line);
  return match?.[1];
}

/** Whether `warning` (the text after `⚠ `) matches a known agy provider error banner. */
function isRecognizedAgyWarning(warning: string): boolean {
  return statusError(warning, true) !== null || WARNING_QUOTA_REACHED.test(warning);
}

/** Whether the final non-empty line of `text` is a recognized agy `⚠ ` error banner. */
export function hasAgyWarningBanner(text: string): boolean {
  const warning = trailingWarningLine(text);
  return warning !== undefined && isRecognizedAgyWarning(warning);
}

/** Removes a trailing recognized agy `⚠ ` error banner, returning remaining trimmed prose or `""`. */
export function stripTrailingAgyWarningBanner(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed) return "";
  const lastBreak = trimmed.lastIndexOf("\n");
  const line = (lastBreak === -1 ? trimmed : trimmed.slice(lastBreak + 1)).trim();
  const match = /^⚠\s+(.+)$/.exec(line);
  if (!match?.[1] || !isRecognizedAgyWarning(match[1])) return text;
  return lastBreak === -1 ? "" : trimmed.slice(0, lastBreak).trimEnd();
}

/** Builds an `AgyTurnError` from a parsed `[full, httpStatus, message, status]` tuple. */
function apiTurnError(
  apiError: readonly [string, string, string, string],
  text: string,
  stopReason: string,
  now: Date,
  extraRetryable = false,
): AgyTurnError {
  const [, httpStatus, message, status] = apiError;
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  const resetAt = resetAtFrom(text, now);
  return new AgyTurnError(message.trim(), {
    stopReason,
    kind: rateLimited ? "usage_limit" : "provider_error",
    ...(status ? { code: status } : {}),
    retryable: rateLimited || extraRetryable || Number(httpStatus) >= 500,
    ...(resetAt ? { resetAt } : {}),
  });
}

/** Fallback classifier for agy's streamed `⚠ ` line when SQLite could not confirm a clean turn ending. Never sets `resumeWith`. */
function classifyAgyWarningMessage(text: string, stopReason: string, now: Date): AgyTurnError | undefined {
  const warning = trailingWarningLine(text);
  if (warning === undefined) return undefined;
  const apiError = statusError(warning, true);
  if (apiError !== null) return apiTurnError(apiError, warning, stopReason, now);
  if (WARNING_QUOTA_REACHED.test(warning)) {
    const resetAt = resetAtFrom(warning, now);
    return new AgyTurnError(warning, {
      stopReason,
      kind: "usage_limit",
      code: "QUOTA_EXHAUSTED",
      retryable: true,
      ...(resetAt ? { resetAt } : {}),
    });
  }
  return undefined;
}

/** The failure and optional retry hint a prompt's stop reason, newest step, and
 * gated warning fallback describe, or undefined for a turn that succeeded. */
export function classifyAgyTurnOutcome(
  stopReason: string,
  step: AgyLastStep | undefined,
  now: Date,
  warningFallback?: string,
): AgyTurnOutcome | undefined {
  const errorText = step?.type === AGY_ERROR_STEP_TYPE
    ? new TextDecoder().decode(step.payload ?? new Uint8Array())
    : undefined;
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
    return withMeta(new AgyTurnError(message, {
      ...base,
      kind: "usage_limit",
      code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
      retryable: true,
      ...(resetAt ? { resetAt } : {}),
    }));
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return withMeta(new AgyTurnError(
      "Antigravity's saved conversation can no longer be sent to the model; start a fresh session.",
      { ...base, kind: "provider_error", code: "INVALID_THINKING_SIGNATURE", retryable: true, broken: true },
    ));
  }
  if (apiError === null) {
    return withMeta(new AgyTurnError("Antigravity stopped this turn because of an error.", {
      ...base,
      kind: "provider_error",
    }));
  }
  // A 404 before the model answered is an unknown or unentitled model; after,
  // a transient edge error.
  const transientNotFound = apiError[1] === "404" && step?.reachedModel === true;
  return withMeta(
    apiTurnError([apiError[0], apiError[1]!, apiError[2]!, apiError[3]!], text, stopReason, now, transientNotFound),
    transientNotFound ? "continue" : undefined,
  );
}

/** The failure a prompt's stop reason and newest step describe, or undefined
 * for a turn that succeeded. */
export function classifyAgyOutcome(
  stopReason: string,
  step: AgyLastStep | undefined,
  now: Date,
): AgyTurnError | undefined {
  return classifyAgyTurnOutcome(stopReason, step, now)?.error;
}

interface SqliteStatement {
  get(...parameters: unknown[]): Record<string, unknown> | undefined;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteDatabase;
}

let sqliteModule: Promise<SqliteModule | undefined> | undefined;

/** `node:sqlite`, loaded once: available on Node 22.5+ and Bun. */
function loadSqlite(): Promise<SqliteModule | undefined> {
  sqliteModule ??= import("node:sqlite").then(
    (module) => module as unknown as SqliteModule,
    () => undefined,
  );
  return sqliteModule;
}

/** The default step reader, on `node:sqlite`, or undefined on a runtime
 * without it: outcomes then come from the stop reason alone. */
export async function loadNodeSqliteStepReader(
  options: LoadStepReaderOptions = {},
): Promise<AgyStepReader | undefined> {
  const sqlite = await loadSqlite();
  return sqlite && nodeSqliteStepReader(sqlite, options);
}

/** Open agy's step log to read. agy closes it between writes, and SQLite then
 * deletes its -wal and -shm files. An older SQLite (the system 3.43 Bun uses
 * on macOS) can't open such a WAL database read-only, since that needs the
 * -shm it may not create. Opened read-write, it makes them as agy does, and
 * takes SQLite's locks, so it sees a write agy starts meanwhile; the reader
 * still only reads. `mode=rw` opens only a log that exists, never makes one. */
function openStepLog(sqlite: SqliteModule, file: string): SqliteDatabase {
  try {
    return readyStepLog(new sqlite.DatabaseSync(file, { readOnly: true }));
  } catch {
    const uri = pathToFileURL(file);
    uri.searchParams.set("mode", "rw");
    return readyStepLog(new sqlite.DatabaseSync(uri.href, { readOnly: false }));
  }
}

/** A log opened for reading, which throws here if it can't be read: some
 * SQLite builds open lazily and fail only on the first statement. */
function readyStepLog(database: SqliteDatabase): SqliteDatabase {
  try {
    // Fail immediately on an exclusive lock instead of blocking the event loop;
    // callers retry asynchronously with abortable backoff.
    database.exec("PRAGMA busy_timeout = 0");
    database.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

/** The step reader on a `node:sqlite` module. */
export function nodeSqliteStepReader(sqlite: SqliteModule, options: LoadStepReaderOptions = {}): AgyStepReader {
  const withSteps = <A>(
    op: "lastIndex" | "lastStepAfter",
    file: string,
    read: (database: SqliteDatabase) => A,
  ): A | undefined => {
    let database: SqliteDatabase;
    try {
      database = openStepLog(sqlite, file);
    } catch (error) {
      options.onError?.(op, error);
      return undefined;
    }
    try {
      const hasSteps = database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get() !== undefined;
      return hasSteps ? read(database) : undefined;
    } catch (error) {
      options.onError?.(op, error);
      return undefined;
    } finally {
      database.close();
    }
  };
  return {
    lastIndex(file) {
      return withSteps("lastIndex", file, (database) => {
        const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
        return typeof index === "number" ? index : -1;
      });
    },
    lastStepAfter(file, index) {
      return withSteps("lastStepAfter", file, (database) => {
        const row = database
          .prepare(
            `SELECT idx AS idx, step_type AS type, substr(step_payload, 1, ?) AS payload
             FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
          )
          .get(MAX_ERROR_PAYLOAD_BYTES, index);
        if (typeof row?.type !== "number") return undefined;
        const reachedModel = typeof row.idx === "number"
          ? database
            .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? LIMIT 1")
            .get(index, row.idx, AGY_PLANNER_RESPONSE_STEP_TYPE) !== undefined
          : database
            .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
            .get(index, AGY_PLANNER_RESPONSE_STEP_TYPE) !== undefined;
        return {
          ...(typeof row.idx === "number" ? { index: row.idx } : {}),
          type: row.type,
          payload: row.payload instanceof Uint8Array ? row.payload : null,
          reachedModel,
        };
      });
    },
  };
}
