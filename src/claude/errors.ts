/** Why a Claude turn failed, as far as Claude Code says. */
import { ProviderTurnError, type ProviderTurnErrorKind } from "../errors.js";
import { readFailure } from "../failure-kind.js";
import { withoutUndefined } from "../internal.js";
import { isoTime } from "../timing.js";

/** The API errors Claude Code names, as of 2.1.327, that say what to do about
 * them. Any other leaves it to the HTTP status and the message. */
const API_ERROR_KINDS: ReadonlyMap<string | undefined, ProviderTurnErrorKind> = new Map([
  ["rate_limit", "usage_limit"],
  ["billing_error", "usage_limit"],
  ["authentication_failed", "auth_required"],
  ["oauth_org_not_allowed", "auth_required"],
  ["cloud_credential_error", "auth_required"],
  ["invalid_request", "invalid_request"],
  ["model_not_found", "invalid_request"],
]);

export interface ClaudeFailureReport {
  /** What Claude Code answered with in place of `errors`. Never the model's
   * last words, which can be about anything. */
  result: string | undefined;
  /** The messages of an error `result`. */
  errors: string[];
  /** The `result`'s subtype, unless that is `success`. */
  subtype: string | undefined;
  /** The API error the last message stood for. */
  apiError: string | undefined;
  /** The HTTP status the API failed with. */
  apiStatus: number | undefined;
  /** When the usage limit in force resets, in seconds since the epoch. */
  limitResetsAt: number | undefined;
  /** The model's last words. */
  said: string | undefined;
}

/** The error for a turn Claude Code failed. */
export function claudeTurnFailure(report: ClaudeFailureReport): ProviderTurnError {
  const { result, errors, subtype, apiStatus, limitResetsAt, said } = report;
  const apiError = report.apiError === "unknown" ? undefined : report.apiError;
  // Any other subtype is the reason itself, such as error_max_turns.
  const unexplained = subtype === undefined || subtype === "error_during_execution";
  const message = unexplained ? errors.join("\n") || result : undefined;
  const read = readFailure(message ?? "", { kind: API_ERROR_KINDS.get(apiError), status: apiStatus, name: apiError });
  const kind = read.kind ?? (apiStatus === 400 ? "invalid_request" : "provider_error");
  const resetsAt = kind === "usage_limit" && limitResetsAt !== undefined ? limitResetsAt * 1_000 : 0;
  const code = apiError ?? subtype ?? apiStatus;
  const reason = errors.join("\n").trim() || result?.trim();
  return new ProviderTurnError("claude", reason || `Claude Code failed the turn${code ? `: ${code}` : ""}`, {
    kind,
    retryable: read.retryable,
    ...withoutUndefined({
      code,
      // One in the past is a limit's that has reset since.
      resetAt: resetsAt > Date.now() ? isoTime(resetsAt) : undefined,
      text: said,
    }),
  });
}

/** The error for a compaction the host asked for that came to nothing. */
export function claudeCompactionFailure(reason: string): ProviderTurnError {
  const { kind = "provider_error", retryable } = readFailure(reason);
  return new ProviderTurnError("claude", reason, { kind, retryable, code: "compaction_failed" });
}
