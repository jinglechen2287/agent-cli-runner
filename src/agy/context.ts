/**
 * The size of an agy conversation's context: what agy measured of it, what a
 * run says of it, and what a compaction made of it.
 *
 * agy 1.5 sends no word of a /compact, so a run that finishes has compacted
 * unless agy says otherwise. The size agy reports meanwhile can't tell: it
 * still counts the history that the summary replaced.
 */
import { withTurnText } from "../acp/errors.js";
import { acpFinalUsage, acpUsage, type AcpContext } from "../acp/items.js";
import { forgetUsage } from "../acp/output.js";
import { AgyTurnError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import type { TokenUsage } from "../usage.js";
import { classifyAgyTurnOutcome, hasAgyWarningBanner } from "./outcome.js";
import type { Run } from "./run.js";

export interface AgyContext {
  /** agy measured the context, during `run` if one is under way. Answers what the host may hear of it. */
  read(run: Run | undefined, reading: AcpContext): TokenUsage | undefined;
  /** agy said how a compaction went. */
  compactionReported(run: Run | undefined, status: unknown): void;
  /** A /compact is about to go out. */
  compactionStarts(run: Run): void;
  /** A /compact run is done: settle what it did to the size. Answers why it
   * didn't compact, if so. `clean`: agy's log shows its prompt ended well. */
  settleCompaction(run: Run, clean: boolean): AgyTurnError | undefined;
  /** The run's usage, with what agy counted for its prompt. */
  finalUsage(run: Run): TokenUsage | undefined;
}

export function createAgyContext({ model }: { model: () => string | undefined }): AgyContext {
  /** The size agy last measured. `unknown` once a compaction has replaced the
   * history it counted and agy has measured nothing since: a run reports no
   * usage then, since a snapshot without a size would say the context is empty.
   * Before agy's first measurement it is not unknown in this sense, and a run's
   * response counts still come through. */
  let measured: { usage?: TokenUsage; unknown: boolean } = { unknown: false };

  /** Take word of how a run's compaction went. Answers whether that is news: a
   * /compact compacts once, so a second word of it measured nothing new. */
  const noteCompaction = ({ context }: Run, status: "completed" | "failed"): boolean => {
    if (context.compaction === "completed" || (status === "failed" && context.compaction !== undefined)) return false;
    context.compaction = status;
    return true;
  };

  /** Why a /compact run didn't compact, or undefined when it did. A quota
   * warning in place of a summary leaves the history as it was. A summary may
   * also quote such a warning: `clean` means the step log shows the model
   * answering without an error, so the warning is a quote. Otherwise the warning
   * counts: keeping the old size is the safer mistake. */
  const compactionFailure = (run: Run, clean: boolean): AgyTurnError | undefined => {
    if (run.context.compaction === "completed") return undefined;
    const { said } = run.at.prompt;
    const refused = !clean && hasAgyWarningBanner(said);
    if (run.context.compaction === undefined && !refused) return undefined;
    const warning = refused ? classifyAgyTurnOutcome("end_turn", undefined, new Date(), said)?.error : undefined;
    return withTurnText(warning ?? new AgyTurnError("agy could not compact the conversation"), run.lastMessage);
  };

  return {
    read(run, reading) {
      const usage = acpUsage(reading, model());
      if (run?.kind === "compact" && run.context.compaction !== "completed") {
        // Before /compact goes out, a reading is the size before it. After that
        // it is kept until the run ends, which decides whether it counts.
        if (run.at.phase === "preparing") measured = { usage, unknown: false };
        else run.context.usage = usage;
        return undefined;
      }
      measured = { usage, unknown: false };
      if (run) run.context.usage = usage;
      return usage;
    },

    compactionReported(run, status) {
      const compact = run?.kind === "compact" ? run : undefined;
      if (compact && (status === "failed" || status === "cancelled")) noteCompaction(compact, "failed");
      if (status !== "completed" || (compact && !noteCompaction(compact, "completed"))) return;
      const before = compact ? compact.context.before : measured.usage?.contextTokens;
      // What agy measured before counts the history just replaced.
      measured = { unknown: true };
      if (!run) return;
      delete run.context.usage;
      forgetUsage(run);
      run.callbacks.onCompaction?.({
        trigger: compact ? "manual" : "auto",
        ...withoutUndefined({ preTokens: before }),
      });
    },

    compactionStarts(run) {
      if (measured.usage) run.context.before = measured.usage.contextTokens;
      run.callbacks.onCompactionStart?.({ trigger: "manual" });
    },

    settleCompaction(run, clean) {
      const failure = compactionFailure(run, clean);
      // The history, and its size, stay as they were.
      if (failure) return failure;
      const { context } = run;
      const announced = context.compaction === "completed";
      const { before } = context;
      const after = context.usage?.contextTokens;
      const dropped = before !== undefined && after !== undefined && after < before;
      // A reading counts only if agy took it after saying it compacted, or it
      // shows the drop. The next prompt measures the new history.
      if (!announced && !dropped) delete context.usage;
      measured = { unknown: !context.usage, ...withoutUndefined({ usage: context.usage }) };
      if (announced) return undefined;
      noteCompaction(run, "completed");
      run.callbacks.onCompaction?.({
        trigger: "manual",
        ...withoutUndefined({ preTokens: before, postTokens: dropped ? after : undefined }),
      });
      return undefined;
    },

    finalUsage(run) {
      // A /compact run's own reading counts only if settleCompaction kept it.
      const compact = run.kind === "compact";
      const usage = compact ? run.context.usage : (run.context.usage ?? measured.usage);
      if (!usage && (compact || measured.unknown)) return undefined;
      const { answer } = run.at.prompt;
      return acpFinalUsage(usage, answer && "response" in answer ? answer.response.usage : undefined, model());
    },
  };
}
