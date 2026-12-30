/** A Claude turn's compactions: each one's start, and how it ended. */
import type { ClaudeCompactBoundaryLine, ClaudeStatusLine } from "./stream.js";
import { withoutUndefined } from "../internal.js";
import { toTokenCount } from "../usage.js";
import type { AgentCallbacks, CompactionFailureInfo, CompactionInfo, CompactionStartInfo } from "../types.js";

/** A token count the CLI reported, or undefined when it reported none. */
function optionalTokenCount(value: number | undefined): number | undefined {
  const count = toTokenCount(value);
  return count > 0 ? count : undefined;
}

export interface ClaudeCompactions {
  /** The conversation was compacted during this turn. */
  readonly compacted: boolean;
  /** Why the latest attempt ended without compacting, unless one has worked since. */
  readonly failure: string | undefined;
  /** A `status` line: `compacting` opens a compaction, and null closes it,
   * saying whether it failed. */
  status(line: ClaudeStatusLine): void;
  /** A `compact_boundary` line: the history has been replaced. */
  boundary(line: ClaudeCompactBoundaryLine): void;
}

/** `turnTrigger` is what started any compaction the CLI doesn't explain. */
export function createClaudeCompactions(
  callbacks: AgentCallbacks,
  turnTrigger: CompactionInfo["trigger"],
): ClaudeCompactions {
  let compacted = false;
  /** The CLI said it is compacting and has not yet said it stopped. */
  let compacting = false;
  let failure: string | undefined;

  return {
    get compacted() {
      return compacted;
    },
    get failure() {
      return failure;
    },
    status(line) {
      if (line.status === "compacting") {
        if (compacting) return;
        compacting = true;
        const info: CompactionStartInfo = { trigger: turnTrigger };
        callbacks.onCompactionStart?.(info);
        return;
      }
      if (line.status !== null || !compacting) return;
      compacting = false;
      // A success is told by the boundary that follows. Anything else ended
      // the attempt without compacting: it failed, or the CLI gave up on it
      // (a PreCompact hook blocked it, or it was skipped), and no boundary
      // will come.
      if (line.compact_result === "success") return;
      const error = line.compact_error;
      failure = error || "Claude ended the compaction without compacting";
      const info: CompactionFailureInfo = { trigger: turnTrigger, ...(error ? { error } : {}) };
      callbacks.onCompactionFailed?.(info);
    },
    boundary({ compact_metadata: metadata }) {
      const preTokens = optionalTokenCount(metadata.pre_tokens);
      const postTokens = optionalTokenCount(metadata.post_tokens);
      compacted = true;
      compacting = false;
      failure = undefined;
      const info: CompactionInfo = {
        // The CLI names it; when it doesn't, the turn does, as the start did.
        trigger: metadata.trigger === "auto" || metadata.trigger === "manual" ? metadata.trigger : turnTrigger,
        ...withoutUndefined({ preTokens, postTokens }),
      };
      callbacks.onCompaction?.(info);
    },
  };
}
