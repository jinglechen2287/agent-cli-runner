/**
 * Whether an OpenCode turn is over. OpenCode answers the prompt while its
 * subagents still run, makes the parent reply again as each one finishes, and
 * marks no end to that reply, so it is told by quiet time. Every place that
 * could end a turn asks here, with everything that might still hold it.
 */

/** What has just happened that may end the turn. */
export type OpencodeOccasion =
  /** The prompt has answered, and ended well. */
  | "answered"
  /** The run failed, or the host stopped it. */
  | "failed"
  /** A subagent or the parent of a held turn did something, or a question of theirs was asked or answered. */
  | "heard"
  /** The wait that a held turn was in has passed without a sign of work. */
  | "silent";

/** What a held turn waits for, each for a time of its own. */
export type OpencodeWait =
  /** The host's answer to a question, which may take any time. */
  | "host"
  /** A sign from the subagents or the parent's tools, which still run: `subagentHoldMs`. */
  | "work"
  /** The parent's reply to the last subagent that ended: a minute. */
  | "reply"
  /** More of the reply that the parent has begun: `replyQuietMs`. */
  | "reply-end";

/** What is still under way. */
export interface OpencodeStanding {
  readonly kind: "turn" | "compact";
  /** What the turn waits for. Undefined while it isn't held. */
  readonly awaiting: OpencodeWait | undefined;
  /** Subagents still run. */
  readonly agents: boolean;
  /** The parent's own tool calls are open. */
  readonly tools: boolean;
  /** The host has yet to answer a question. */
  readonly asking: boolean;
  /** The parent has written or done something since the turn was held and the last subagent ended. */
  readonly replied: boolean;
  /** A shell command of the turn's still runs in the background. */
  readonly backgroundShell: boolean;
}

/** What an occasion can come to. */
export interface OpencodeSteps {
  answered:
    /** End the turn, and keep the session for the next. */
    | "settle"
    /** End the turn and its process, which would go on into the next turn:
     * OpenCode replies again by itself when a background command exits. */
    | "settle-and-close"
    /** Keep the turn open for its subagents. */
    | "hold";
  failed: "settle" | "settle-and-close";
  /** Start this wait, in place of the one that runs. */
  heard: OpencodeWait;
  silent:
    /** The parent has said what it had to say. A late reply can't reach the
     * next turn, which resumes the session from disk. */
    | "settle-and-close"
    /** Fail the turn: what it was held for has stalled. */
    | "time-out";
}

const STEPS: { readonly [Occasion in OpencodeOccasion]: (turn: OpencodeStanding) => OpencodeSteps[Occasion] } = {
  answered(turn) {
    if (turn.kind === "turn" && turn.agents) return "hold";
    return turn.backgroundShell ? "settle-and-close" : "settle";
  },
  failed: (turn) =>
    turn.awaiting !== undefined || turn.agents || turn.backgroundShell ? "settle-and-close" : "settle",
  heard(turn) {
    if (turn.asking) return "host";
    if (turn.agents || turn.tools) return "work";
    return turn.replied ? "reply-end" : "reply";
  },
  silent: (turn) => (turn.awaiting === "work" ? "time-out" : "settle-and-close"),
};

export const nextStep = <Occasion extends OpencodeOccasion>(
  occasion: Occasion,
  turn: OpencodeStanding,
): OpencodeSteps[Occasion] => STEPS[occasion](turn);
