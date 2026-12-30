/** What a Claude turn comes to, from its last words and its `result`s. */
import { claudeCompactionFailure, claudeTurnFailure } from "./errors.js";
import { resultFailed, type ClaudeResultLine } from "./stream.js";
import type { ProviderTurnError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import type { TokenUsage } from "../usage.js";

/** What a Claude turn produced once its `result` arrived (or the stream ended
 * without one). */
export interface ClaudeTurnOutcome {
  /** The result text, else the last parent assistant message, trimmed. */
  text: string;
  sessionId?: string;
  usage?: TokenUsage;
  /** The `result` reported a failed turn. */
  isError: boolean;
  /** The error `result`'s messages, when it carried any. */
  errors: string[];
  /** What a session rejects the turn with, when it failed. */
  failure?: ProviderTurnError;
}

export interface ClaudeOutcomeReader {
  /** A message of the parent's: its text, if it has any, and the API error that
   * it stands for, if it stands for one. */
  message(text: string | undefined, apiError: string | undefined): void;
  /** A `result` of the turn's: its own, or the answer to something that came after that. */
  result(line: ClaudeResultLine): void;
  /** What it comes to as things stand. `limitResetsAt`: when the usage limit
   * in force resets, in seconds since the epoch. `notCompacted`: why a turn
   * that was to compact did not. */
  read(known: {
    sessionId: string | undefined;
    usage: TokenUsage | undefined;
    limitResetsAt: number | undefined;
    notCompacted: string | undefined;
  }): ClaudeTurnOutcome;
}

export function createClaudeOutcomeReader(): ClaudeOutcomeReader {
  /** The turn's latest `result`. */
  let lastResult: ClaudeResultLine | undefined;
  /** The API error the parent's last message stood for: one the model went on
   * after is over. */
  let lastApiError: string | undefined;
  let lastAssistantText: string | undefined;
  /** The same, without the API errors that stand in the model's place. */
  let said: string | undefined;
  let resultText: string | undefined;

  return {
    message(text, apiError) {
      lastApiError = apiError;
      lastAssistantText = text ?? lastAssistantText;
      if (apiError === undefined) said = text ?? said;
    },
    result(line) {
      // A follow-up that answers a notification with nothing to add leaves
      // the turn's last words in place.
      if (line.result !== undefined && (!lastResult || line.result)) resultText = line.result;
      lastResult = line;
    },
    read({ sessionId, usage, limitResetsAt, notCompacted }) {
      // An error result carries its reasons in `errors`, not `result`; the
      // last assistant message would read as if the turn had succeeded.
      const failed = lastResult && resultFailed(lastResult) ? lastResult : undefined;
      // The CLI answers a /compact that failed with an ordinary result.
      if (!failed && notCompacted !== undefined) {
        return {
          text: notCompacted,
          ...withoutUndefined({ sessionId, usage }),
          isError: true,
          errors: [notCompacted],
          failure: claudeCompactionFailure(notCompacted),
        };
      }
      const errors = lastResult?.errors ?? [];
      const text = (failed && errors.length > 0 ? errors.join("\n") : (resultText ?? lastAssistantText ?? "")).trim();
      const failure =
        failed &&
        claudeTurnFailure({
          result: failed.result,
          errors,
          subtype: failed.subtype === "success" ? undefined : failed.subtype,
          apiError: lastApiError,
          apiStatus: failed.api_error_status,
          limitResetsAt,
          said,
        });
      return {
        text,
        ...withoutUndefined({ sessionId, usage, failure }),
        isError: failed !== undefined,
        errors,
      };
    },
  };
}
