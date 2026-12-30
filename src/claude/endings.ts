/** Ending a Claude turn: `standing.ts` decides whether it is over, and this
 * carries out the decision and keeps the timers. */
import { measureClaudeContext } from "./context.js";
import type { ClaudeTurnOutcome } from "./outcome.js";
import {
  CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS,
  CLAUDE_FOLLOW_UP_GRACE_MS,
  CLAUDE_INTERRUPT_GRACE_MS,
  CLAUDE_STEER_GRACE_MS,
  type ClaudeQuery,
  type CreateClaudeSessionOptions,
} from "./options.js";
import { nextStep, type ClaudeStanding } from "./standing.js";
import type { ClaudeTurn } from "./turn.js";
import type { ClaudeSessionState } from "./usage.js";
import { ProviderTurnError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import type { TokenUsage } from "../usage.js";

export interface ClaudeEndingsOptions {
  runtime: ClaudeQuery;
  session: ClaudeSessionState;
  graces: Pick<
    CreateClaudeSessionOptions,
    "interruptGraceMs" | "followUpGraceMs" | "absorbedFollowUpGraceMs" | "steerGraceMs"
  >;
  active: () => ClaudeTurn | undefined;
  /** The active turn is over: the session may start another. */
  release: () => void;
  closeBecause: (reason: string) => void;
  /** The runner itself failed as it settled the turn. */
  failed: (error: unknown) => void;
}

export interface ClaudeEndings {
  /** The turn has read another message: settle it once it is done. */
  check(turn: ClaudeTurn): void;
  /** The turn's signal fired, or its time ran out: end it with `error`.
   * `unread`: the CLI never saw its prompt. */
  stop(turn: ClaudeTurn, error: Error, unread: boolean): void;
  /** The CLI was silent for the whole of the turn's `followUp` wait. */
  silent(turn: ClaudeTurn): void;
}

const INTERRUPTED = "Claude session closed after an interrupted turn";

export function createClaudeEndings(options: ClaudeEndingsOptions): ClaudeEndings {
  const { runtime, session, graces, active, release, closeBecause, failed } = options;
  const interruptGraceMs = graces.interruptGraceMs ?? CLAUDE_INTERRUPT_GRACE_MS;
  const followUpGraceMs = graces.followUpGraceMs ?? CLAUDE_FOLLOW_UP_GRACE_MS;
  const absorbedFollowUpGraceMs = graces.absorbedFollowUpGraceMs ?? CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS;
  const steerGraceMs = graces.steerGraceMs ?? CLAUDE_STEER_GRACE_MS;

  const standingOf = (turn: ClaudeTurn, unread = false): ClaudeStanding => ({
    ...turn.translator.progress,
    stopping: turn.interruption !== undefined,
    measuring: turn.measuring,
    unread,
  });

  const finish = (turn: ClaudeTurn, outcome: ClaudeTurnOutcome, measured?: TokenUsage): void => {
    const step = nextStep("settled", standingOf(turn));
    switch (step) {
      case "interrupted":
        // Rejects the turn as well, with the reason it was stopped for.
        closeBecause(INTERRUPTED);
        return;
      case "steer-lost":
        release();
        turn.end({
          error: new ProviderTurnError("claude", "Claude never answered the input sent with steer()", {
            code: "steer_unanswered",
            ...(outcome.text ? { text: outcome.text } : {}),
          }),
        });
        closeBecause("Claude session closed with a steer unanswered");
        return;
      case "end":
      case "end-and-close":
        release();
        turn.end(
          outcome.failure
            ? { error: outcome.failure }
            : {
                result: {
                  // The CLI's words on a compaction that worked are no answer to anything.
                  text: turn.compact ? "" : outcome.text,
                  exitCode: 0,
                  ...withoutUndefined({ sessionId: outcome.sessionId, usage: measured ?? outcome.usage }),
                },
              },
        );
        if (step === "end-and-close") closeBecause("Claude left background tasks running at the end of a turn");
        return;
      default:
        step satisfies never;
    }
  };

  /** Nobody waits for this, so what it throws ends the turn here. */
  const settle = (turn: ClaudeTurn): void => void settling(turn).catch(failed);

  const settling = async (turn: ClaudeTurn): Promise<void> => {
    if (active() !== turn || turn.measuring) return;
    const outcome = turn.translator.finish();
    const unmeasured = turn.compact && turn.translator.compacted && !outcome.isError && !outcome.usage;
    if (turn.interruption || !unmeasured) return finish(turn, outcome);
    // A compaction makes no request whose usage would say what is left, so
    // the turn asks the CLI to count it before handing the result back. It
    // stays the active turn meanwhile: no other turn starts, and a stop or
    // a close still ends it.
    turn.measuring = true;
    const usage = await measureClaudeContext(runtime, session);
    // Stopped or closed while counting: already settled.
    if (active() !== turn) return;
    if (usage) turn.callbacks.onUsage?.(usage);
    // That callback may have stopped it.
    if (active() === turn) finish(turn, outcome, usage);
  };

  return {
    check(turn) {
      // One of its callbacks may have ended it, and a wait would outlive it.
      if (turn.over) return;
      const step = nextStep("read", standingOf(turn));
      switch (step) {
        case "settle":
          settle(turn);
          return;
        case "hold":
          turn.followUp.stop();
          return;
        // Any message shows that the CLI is still at it, so each one starts the
        // wait again: only silence ends it.
        case "await-steer":
          turn.followUp.start(steerGraceMs);
          return;
        case "await-answer":
          turn.followUp.start(followUpGraceMs);
          return;
        case "await-absorbed":
          turn.followUp.start(absorbedFollowUpGraceMs);
          return;
        case "leave":
          return;
        default:
          step satisfies never;
      }
    },
    stop(turn, error, unread) {
      const step = nextStep("stopped", standingOf(turn, unread));
      switch (step) {
        case "end":
          release();
          turn.end({ error });
          return;
        case "close":
          closeBecause(INTERRUPTED);
          return;
        case "interrupt-and-close":
          runtime.interrupt().catch(() => {});
          closeBecause(INTERRUPTED);
          return;
        case "interrupt":
          runtime.interrupt().catch(() => {});
          turn.followUp.stop();
          // A process that never writes the interrupted `result` is wedged, and goes.
          turn.interruptGrace.start(interruptGraceMs);
          return;
        default:
          step satisfies never;
      }
    },
    silent(turn) {
      if (nextStep("silent", standingOf(turn)) === "settle") settle(turn);
    },
  };
}
