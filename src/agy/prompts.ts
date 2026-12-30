/** An agy run's prompts: sending one, and reading from agy's answer and its step log how it ended.
 * What comes of that is conductor.ts's to decide. */
import { stoppedShort, withTurnText } from "../acp/errors.js";
import type { AcpSession } from "../acp/session.js";
import { AgyTurnError } from "../errors.js";
import { optionalString } from "../internal.js";
import type { JsonRpcClient } from "../jsonrpc-process.js";
import { agyRequestError, agyTurnError } from "./client.js";
import type { AgyTurnOutcome } from "./outcome.js";
import { flush, type PromptStart, type Run } from "./run.js";
import type { AgyStepLog } from "./step-log.js";

export type PromptBlocks = ReadonlyArray<Record<string, unknown>>;

/** What an answer of agy's comes to for the run. */
export type PromptOutcome =
  /** Another prompt of the run's is still out, which has replaced this one or was sent before it. */
  | { kind: "pending" }
  /** The run no longer waits for it: it is over, or goes on without. */
  | { kind: "late" }
  /** The run was being stopped, for this reason. */
  | { kind: "stopped"; reason: Error }
  /** agy answered with an error, or stopped short. */
  | { kind: "rejected"; error: Error }
  /** `clean`: the log shows the model answering, so a warning in its text is only quoted. */
  | { kind: "well"; clean: boolean }
  /** It failed in passing: go on with this text once more in the same turn, from the step after `index`. */
  | { kind: "retry"; text: string; index: number }
  /** agy said it ended, and its log or its stop reason that it failed. */
  | { kind: "failed"; error: AgyTurnError };

/** Ended as far as agy says, which only its log can tell for sure. */
type Ended = "end_turn" | "refusal";

export interface AgyPrompts {
  /** The newest step in agy's log, which a prompt's own come after. */
  lastStep(run: Run): Promise<number | undefined>;
  /** Send a prompt of the run's: its own, a steer, or a retry. */
  send(run: Run, prompt: PromptBlocks, start: PromptStart, answered: (outcome: PromptOutcome) => Promise<void>): void;
  /** Whether agy's log shows a whole reply to the prompt that is open, as far as can be told. */
  replied(run: Run): Promise<boolean>;
  /** Cancel a prompt that only commands keep open, so that agy answers it. */
  release(run: Run): void;
  /** How a prompt ended whose cancel agy never answered. */
  endUnanswered(run: Run): Promise<PromptOutcome>;
}

export interface AgyPromptsOptions {
  client: JsonRpcClient;
  session: Pick<AcpSession<Run>, "state" | "sendPrompt">;
  stepLog: AgyStepLog;
  /** A turn that failed in passing may be sent again: not one that keeps nothing. */
  mayRetry: boolean;
}

/** `error`, carrying what agy said in the run. */
const runError = (run: Run, error: AgyTurnError): AgyTurnError => withTurnText(error, run.lastMessage);

/** What agy's last answer to a run's prompts says. */
function lastAnswer(run: Run): Ended | { error: Error } {
  const { answer, release } = run.at.prompt;
  if (release?.acknowledged) return "end_turn";
  if (!answer || "error" in answer) {
    const failure = answer?.error ?? agyTurnError("agy answered no prompt");
    return { error: failure instanceof AgyTurnError ? runError(run, failure) : failure };
  }
  const stopReason = optionalString(answer.response.stopReason) ?? "";
  if (stopReason === "end_turn" || stopReason === "refusal") return stopReason;
  return { error: stoppedShort("agy", stopReason, run.lastMessage, agyTurnError) };
}

export function createAgyPrompts({ client, session, stepLog, mayRetry }: AgyPromptsOptions): AgyPrompts {
  const { state } = session;

  /** The retry of a 404 from the API past the point where the model had answered,
   * which passes. Undefined for any other failure, or one that can't be told apart
   * from the retry's own. */
  const retryOf = async (run: Run, { resumeWith, stepIndex }: AgyTurnOutcome): Promise<PromptOutcome | undefined> => {
    if (!resumeWith || !mayRetry || run.at.retried || run.kind !== "turn" || state.phase !== "open") return undefined;
    const index = stepIndex ?? (await stepLog.lastIndex(run.stopped));
    return index === undefined ? undefined : { kind: "retry", text: resumeWith, index };
  };

  /** Every prompt of the run is answered, or won't be: how the last one ended by `answer`. */
  const readEnd = async (run: Run, answer: (run: Run) => Ended | { error: Error }): Promise<PromptOutcome> => {
    run.progress.enter("checking");
    flush(run);
    // The host may have stopped it on hearing that.
    if (run.over) return { kind: "late" };
    if (run.interruption) return { kind: "stopped", reason: run.interruption };
    const ended = answer(run);
    if (typeof ended === "object") return { kind: "rejected", error: ended.error };
    const end = await stepLog.promptEnd(
      {
        stopReason: ended,
        index: run.at.stepIndex,
        said: run.at.prompt.said,
        compact: run.kind === "compact",
      },
      run.stopped,
    );
    // Without a prompt out, stopping the run has ended it.
    if (!end || run.over) return { kind: "late" };
    if (!end.outcome) return { kind: "well", clean: end.clean };
    return (await retryOf(run, end.outcome)) ?? { kind: "failed", error: runError(run, end.outcome.error) };
  };

  return {
    lastStep: (run) => stepLog.lastIndex(run.stopped),
    send(run, prompt, start, answered) {
      run.progress.promptSent(start);
      session.sendPrompt(run, prompt, async (response, error) => {
        run.progress.promptAnswered(
          start.steer,
          error === undefined ? { response } : { error: agyRequestError(error, "agy prompt failed") },
        );
        if (run.outstanding > 0) await answered({ kind: "pending" });
        else if (run.over || run.at.phase !== "prompting") await answered({ kind: "late" });
        else await answered(await readEnd(run, lastAnswer));
      });
    },
    replied: (run) => stepLog.replied(run.at.stepIndex),
    release(run) {
      run.progress.released();
      client.notify("session/cancel", { sessionId: state.sessionId });
    },
    endUnanswered: (run) => readEnd(run, () => "end_turn"),
  };
}
