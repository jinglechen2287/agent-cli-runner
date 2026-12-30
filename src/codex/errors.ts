/**
 * Codex's failures as typed errors: what a turn error is about, and one shape
 * for whatever else can go wrong on the way to a turn's end.
 */
import { CodexTurnError, isTypedError, type ProviderTurnErrorOptions } from "../errors.js";
import { readFailure } from "../failure-kind.js";
import { errorMessage, optionalRecord, withoutUndefined } from "../internal.js";
import { jsonRpcErrorKind } from "../jsonrpc-errors.js";
import { JsonRpcError, processExit, ProcessExitedError } from "../jsonrpc-process.js";
import { decodeCodexFailure, type CodexFailureReport, type CodexTurn } from "./stream.js";

/** The `codexErrorInfo` names, as of Codex 0.180, that are about a limit or a
 * sign-in. A name that isn't here leaves it to the HTTP status and message. */
const ERROR_INFO: Readonly<Record<string, Pick<ProviderTurnErrorOptions, "kind" | "retryable">>> = {
  usageLimitExceeded: { kind: "usage_limit" },
  rateLimitExceeded: { kind: "usage_limit" },
  apiKeySpendLimitExceeded: { kind: "usage_limit" },
  projectSpendLimitExceeded: { kind: "usage_limit" },
  organizationSpendLimitExceeded: { kind: "usage_limit" },
  gatewaySpendLimitExceeded: { kind: "usage_limit" },
  // The session's own budget, which waiting doesn't refill.
  sessionBudgetExceeded: { kind: "usage_limit", retryable: false },
  unauthorized: { kind: "auth_required" },
};

/** What a failure is about. `rpcCode` is the JSON-RPC code of a refusal. */
function classify(
  message: string,
  { code, httpStatus }: CodexFailureReport,
  rpcCode?: unknown,
): ProviderTurnErrorOptions {
  const known = code !== undefined && Object.hasOwn(ERROR_INFO, code) ? ERROR_INFO[code] : undefined;
  const read = readFailure(message, { kind: known?.kind ?? jsonRpcErrorKind(rpcCode), status: httpStatus, name: code });
  return {
    ...(code !== undefined ? { code } : {}),
    // After the message: a spent budget can come back as a bad request too.
    ...(read.kind === undefined && code === "badRequest" ? { kind: "invalid_request" } : withoutUndefined({ ...read })),
    ...known,
  };
}

/** The error for a turn Codex failed. */
export function codexTurnFailure(
  message: string,
  report: CodexFailureReport,
  options: ProviderTurnErrorOptions = {},
): CodexTurnError {
  return new CodexTurnError(message, { ...classify(message, report, options.code), ...options });
}

/** The error for a turn that ended without completing, as far as Codex says why. */
export function codexUnfinishedTurn({ error, status }: CodexTurn): CodexTurnError {
  return codexTurnFailure(error.message ?? `Codex turn ${status ?? "failed"}`, error);
}

/** Why an app-server that nobody asked to stop is gone, as a typed error. */
export function codexExit(error: Error): Error {
  const { message } = error;
  return isTypedError(error) ? error : new CodexTurnError(message, processExit(error));
}

/** Any failure of a run, a turn or an opening as a typed error: a request
 * Codex refused, or an app-server that went away, is a CodexTurnError with
 * the original as its `cause`. */
function codexRequestError(error: unknown): Error {
  if (isTypedError(error)) return error;
  if (error instanceof ProcessExitedError) return codexExit(error);
  const message = errorMessage(error);
  const code = optionalRecord(error)?.code;
  const options = {
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    cause: error,
  };
  // Only Codex's own answer is read for what it is about: an exit's message
  // quotes whatever stderr held.
  return error instanceof JsonRpcError
    ? codexTurnFailure(message, decodeCodexFailure(error.data), options)
    : new CodexTurnError(message, options);
}

/** `work`, rejecting only as {@link codexRequestError} does. */
export async function withCodexErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw codexRequestError(error);
  }
}
