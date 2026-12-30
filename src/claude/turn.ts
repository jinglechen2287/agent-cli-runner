/** One running turn of a Claude session: its life, its translator and its timers. */
import { MCP_STATUS_POLL_LIMIT_MS, type McpStatusTurn } from "./mcp-status.js";
import type { ClaudeTurnReader } from "./messages.js";
import type { RunLimits } from "../run-limits.js";
import { createClock, type Clock } from "../timing.js";
import { createTurnLife, type TurnControls, type TurnState } from "../turn-life.js";
import type { AgentCallbacks, RunResult } from "../types.js";

export interface ClaudeTurn extends McpStatusTurn, TurnState<RunResult> {
  readonly translator: ClaudeTurnReader;
  /** Started by {@link ClaudeSession.compact}. */
  readonly compact: boolean;
  /** A compaction's result is in, and the CLI is counting what is left. It
   * is still the active turn until that ends. */
  measuring: boolean;
  /** Start watching the turn's limits, once the session can carry out a stop:
   * one may come before this returns. */
  watchLimits(): void;
  /** The wait for the CLI's follow-up `result`, started again by whatever shows
   * that the CLI is at it. The CLI's own pipes keep the process open meanwhile. */
  readonly followUp: Clock;
  /** What an interrupted turn has left to end in. */
  readonly interruptGrace: Clock;
  /** End the turn. It ends once, on the first outcome. */
  end: TurnControls<RunResult>["end"];
}

export interface ClaudeTurnParams {
  translator: ClaudeTurnReader;
  callbacks: AgentCallbacks;
  compact: boolean;
  /** Already checked: see `checkLimits`. */
  limits: RunLimits;
  /** The signal fired or the time ran out, whichever came first. `error` is
   * what the turn is to end with. */
  onInterrupt(error: Error): void;
  /** The turn is settling. */
  onSettle(): void;
  /** `followUp` ran out. */
  onSilence(): void;
  /** `interruptGrace` ran out. */
  onGraceOver(): void;
}

export function createClaudeTurn(params: ClaudeTurnParams): ClaudeTurn {
  const { translator, callbacks, compact, limits, onInterrupt, onSettle } = params;
  const { turn, controls } = createTurnLife<RunResult>();
  const followUp = createClock(params.onSilence);
  const interruptGrace = createClock(params.onGraceOver);

  return Object.assign(turn, {
    translator,
    callbacks,
    compact,
    measuring: false,
    mcpPollDeadline: Date.now() + MCP_STATUS_POLL_LIMIT_MS,
    watchLimits() {
      controls.watch("claude", limits, (error) => {
        if (controls.interrupt(error)) onInterrupt(error);
      });
    },
    followUp,
    interruptGrace,
    end(outcome) {
      if (!controls.decide(outcome)) return false;
      followUp.stop();
      interruptGrace.stop();
      onSettle();
      controls.settle();
      return true;
    },
  } satisfies Omit<ClaudeTurn, keyof TurnState<RunResult>>);
}
