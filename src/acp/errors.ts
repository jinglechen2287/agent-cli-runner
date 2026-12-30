/**
 * An ACP agent's failures as typed errors, read the same way for every
 * provider. What an agent says beyond the protocol is the provider's to read.
 */
import {
  isTypedError,
  ProviderTurnError,
  type ProviderTurnErrorKind,
  type ProviderTurnErrorOptions,
} from "../errors.js";
import { readFailure } from "../failure-kind.js";
import { optionalRecord, optionalString, withoutUndefined } from "../internal.js";
import { jsonRpcErrorKind } from "../jsonrpc-errors.js";
import { JsonRpcError, processExit, ProcessExitedError } from "../jsonrpc-process.js";
import type { AcpRun } from "./run.js";

/** What a provider reads in an error its agent answered with. Whatever is left
 * out is read from the error itself. */
export interface AcpFailureReport {
  message?: string | undefined;
  /** What the failure is about, where the agent has said so. */
  kind?: ProviderTurnErrorKind | undefined;
  /** The HTTP status upstream answered with. */
  status?: number | undefined;
  code?: ProviderTurnErrorOptions["code"] | undefined;
  /** When a usage limit resets. */
  resetAt?: string | undefined;
  /** Whether trying again may help, where that doesn't follow from the kind. */
  retryable?: boolean | undefined;
}

export interface AcpErrorOptions {
  /** The message of an error that has none. */
  fallback: string;
  /** The provider's own error for what was read, with the fields it adds. */
  create: (message: string, options: ProviderTurnErrorOptions) => ProviderTurnError;
  read?: (error: JsonRpcError) => AcpFailureReport;
}

/** A failed request as the provider's typed error, with the original as its
 * `cause`. Only what the agent answered is searched for a reason: a crash
 * leaves whatever it last wrote in its message, which may name a quota or a
 * login that has nothing to do with it. */
export function acpRequestError(error: unknown, { fallback, create, read }: AcpErrorOptions): Error {
  if (isTypedError(error)) return error;
  if (error instanceof ProcessExitedError) return create(error.message, processExit(error));
  if (!(error instanceof JsonRpcError))
    return create((error instanceof Error && error.message) || fallback, { cause: error });
  const report = read?.(error) ?? {};
  const message = report.message || error.message || fallback;
  const failure = readFailure(message, { kind: report.kind ?? jsonRpcErrorKind(error.code), status: report.status });
  return create(message, {
    cause: error,
    retryable: report.retryable ?? failure.retryable,
    ...withoutUndefined({
      kind: failure.kind,
      code: report.code ?? error.code,
      resetAt: failure.kind === "usage_limit" ? report.resetAt : undefined,
    }),
  });
}

/** `error` with what the agent said in the turn, unless it has that already. */
export function withTurnText<Failure extends { readonly text?: string; with(changes: { text: string }): Failure }>(
  error: Failure,
  text: string,
): Failure {
  return text && error.text === undefined ? error.with({ text }) : error;
}

/** The error for a prompt that ended with a stop reason other than `end_turn`. */
export function stoppedShort<Failure extends ProviderTurnError>(
  label: string,
  stopReason: string,
  text: string,
  create: (message: string, options: ProviderTurnErrorOptions) => Failure,
): Failure {
  const message =
    stopReason === "cancelled"
      ? `${label} cancelled the turn`
      : `${label} stopped the turn: ${stopReason || "no stop reason"}`;
  return create(message, { stopReason, ...(text ? { text } : {}) });
}

export interface PromptFailureOptions {
  label: string;
  create: (message: string, options: ProviderTurnErrorOptions) => ProviderTurnError;
  toError: (error: unknown) => Error;
  /** Whether a stop reason ends the turn well. `end_turn` alone does, unless given. */
  endsWell?: (stopReason: string) => boolean;
}

/** Why a prompt's answer fails its run, or undefined when it ended well. A
 * stop comes first, since the agent's answer is then only the echo of it. */
export function promptFailure(
  run: Pick<AcpRun, "interruption" | "lastMessage">,
  answer: { response: unknown; error?: unknown },
  options: PromptFailureOptions,
): Error | undefined {
  if (run.interruption) return run.interruption;
  if (answer.error !== undefined) {
    const failure = options.toError(answer.error);
    return failure instanceof ProviderTurnError ? withTurnText(failure, run.lastMessage) : failure;
  }
  const stopReason = optionalString(optionalRecord(answer.response)?.stopReason) ?? "";
  const { endsWell = (reason) => reason === "end_turn" } = options;
  return endsWell(stopReason) ? undefined : stoppedShort(options.label, stopReason, run.lastMessage, options.create);
}
