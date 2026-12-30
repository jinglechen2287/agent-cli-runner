/**
 * Whether a Claude turn is over. The CLI writes a `result` for the prompt, and
 * further ones for what comes after it: a steer it takes up as a turn of its
 * own, and the report of each subagent that ends later. Every place that could
 * end a turn asks here, with everything that might still hold it.
 */

/** What has just happened that may end the turn. */
export type ClaudeOccasion =
  /** A message of the CLI's has been read. */
  | "read"
  /** The CLI was silent for the whole wait that an earlier step started. */
  | "silent"
  /** The host has stopped the turn, or its time ran out. */
  | "stopped"
  /** The turn ends now, one way or another. */
  | "settled";

/** What the turn's own messages say is still under way. */
export interface ClaudeProgress {
  /** The turn's own `result` has arrived. */
  resultSeen: boolean;
  /** The prompt or a steer is unanswered. */
  inputOwed: boolean;
  /** Subagents of the turn's still run. */
  agents: boolean;
  /** Tasks of the turn's still run: subagents, background shells or Monitors. */
  tasks: boolean;
  /** Where the answers stand to subagents that ended after the turn's own result. */
  reports:
    | "answered"
    | "owed"
    /** Every report that is left landed while the CLI was answering another, and
     * the CLI is answering nothing now. It opens each queued answer at once, so
     * if none opens, the last answer took those reports in between tool rounds. */
    | "perhaps-answered";
  /** Past the turn's own result, the CLI has started on a further answer and
   * hasn't written that answer's `result` yet. */
  answering: boolean;
}

export interface ClaudeStanding extends ClaudeProgress {
  /** The host has stopped the turn, or its time ran out. */
  stopping: boolean;
  /** The turn is a compaction that is done, and the CLI is counting what is left. */
  measuring: boolean;
  /** The prompt was taken back before the CLI saw it. */
  unread: boolean;
}

/** What an occasion can come to. */
export interface ClaudeSteps {
  read:
    /** End the turn with what it has. */
    | "settle"
    /** Wait without a limit: something is at work that says when it is done. */
    | "hold"
    /** Wait for the CLI to take up a steer, as long as `steerGraceMs`. */
    | "await-steer"
    /** Wait for the answer to a report, as long as `followUpGraceMs` in silence. */
    | "await-answer"
    /** Wait for an answer that may never come, as long as `absorbedFollowUpGraceMs`. */
    | "await-absorbed"
    /** Another wait is running, which ends the turn. */
    | "leave";
  silent: "settle" | "leave";
  stopped:
    /** Interrupt the CLI, whose `result` for that ends the turn. */
    | "interrupt"
    /** Interrupt the CLI, which is idle and will write no `result`: the session goes now. */
    | "interrupt-and-close"
    /** There is nothing to interrupt: the session goes now. */
    | "close"
    /** End the turn alone: nothing in the CLI needs stopping. */
    | "end";
  settled:
    /** Give the host the result, or the error the CLI failed the turn with. */
    | "end"
    /** As "end". A task left running would wake the CLI between turns. */
    | "end-and-close"
    /** Reject for the host's stop. The CLI would hand the stopped request to
     * the model again with the next prompt, so the session goes. */
    | "interrupted"
    /** Reject for the steer nobody answered. The CLI may answer it yet, and not
     * in the next turn, so the session goes. */
    | "steer-lost";
}

/** Whether the turn has all the answers it is owed, and no subagent that will want another. */
export const allAnswered = (turn: ClaudeProgress): boolean =>
  turn.resultSeen && !turn.inputOwed && !turn.agents && turn.reports === "answered";

const STEPS: { readonly [Occasion in ClaudeOccasion]: (turn: ClaudeStanding) => ClaudeSteps[Occasion] } = {
  read(turn) {
    if (turn.measuring) return "leave";
    // The result of an interrupted turn is its last: nothing answers what it still waits for.
    if (allAnswered(turn) || (turn.stopping && turn.resultSeen && !turn.answering)) return "settle";
    if (turn.stopping) return "leave";
    if (!turn.resultSeen || turn.agents) return "hold";
    // Once the CLI has started on an answer, its tools may run in silence for
    // longer than any wait, as in any other turn. Ended before that, the turn
    // would leave the rest of the answer to the next one.
    if (turn.answering) return "hold";
    if (turn.inputOwed) return "await-steer";
    return turn.reports === "perhaps-answered" ? "await-absorbed" : "await-answer";
  },
  silent: (turn) => (turn.measuring ? "leave" : "settle"),
  stopped(turn) {
    if (turn.measuring) return "end";
    if (turn.unread) return "close";
    return turn.resultSeen && !turn.answering ? "interrupt-and-close" : "interrupt";
  },
  settled(turn) {
    if (turn.stopping) return "interrupted";
    if (turn.inputOwed) return "steer-lost";
    return turn.tasks ? "end-and-close" : "end";
  },
};

export const nextStep = <Occasion extends ClaudeOccasion>(
  occasion: Occasion,
  turn: ClaudeStanding,
): ClaudeSteps[Occasion] => STEPS[occasion](turn);
