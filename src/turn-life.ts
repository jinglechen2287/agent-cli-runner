/**
 * The life of one turn, on any provider: it runs, it may be stopped early, how
 * it ends is decided, and it is over. Whether and when each of those happens
 * is the provider's to say. That the first of each counts is decided here.
 */
import type { AgentProvider } from "./providers.js";
import { watchLimits, type LimitWatch, type RunLimits } from "./run-limits.js";
import { createDeferred } from "./timing.js";
import type { AbortError, TimeoutError } from "./errors.js";

/** How a turn ended. */
export type TurnOutcome<Result> = { result: Result; error?: never } | { error: Error; result?: never };

/** What anyone may read of a turn. */
export interface TurnState<Result> {
  /** It has settled: nothing more may be done or reported for it. */
  readonly over: boolean;
  /** Settles as the turn does. Its rejection counts as unhandled until someone waits on it. */
  readonly ended: Promise<Result>;
  /** Fires once the turn is being stopped, or is over. Whatever the turn waits
   * for, of the host or of the disk, ends with it. */
  readonly stopped: AbortSignal;
  /** Why the turn is being stopped, once it is. The first reason stands. */
  readonly interruption: Error | undefined;
}

/** What moves a turn on, for whoever runs it. */
export interface TurnControls<Result> {
  /** How the turn ends, once that is decided. */
  readonly outcome: TurnOutcome<Result> | undefined;
  /** The turn is to stop, for `reason`. False when it is being stopped already
   * or its end is decided, and nothing more is to be done. */
  interrupt(reason: Error): boolean;
  /** Decide how the turn ends. It is not over before `settle`, so that a host's
   * callback on the way there can neither end it again nor stop it. False when
   * that is decided already. */
  decide(outcome: TurnOutcome<Result>): boolean;
  /** Something of the runner's failed between `decide` and `settle`: a turn
   * that was to end well ends with `error`. One that had failed keeps its reason. */
  spoil(error: Error): void;
  /** End whatever still waits on the turn's behalf, which `settle` does at the latest. */
  stopWaiting(): void;
  /** The turn is over, with the outcome that was decided. Nothing without one. */
  settle(): void;
  /** Decide and settle at once. False when its end is decided already. */
  end(outcome: TurnOutcome<Result>): boolean;
  /** Call `stop` when the turn's signal fires or its time runs out, unless it
   * is over by then. For a limit already reached that is before this returns. */
  watch(provider: AgentProvider, limits: RunLimits, stop: (reason: AbortError | TimeoutError) => void): LimitWatch;
}

export interface TurnLife<Result> {
  /** An object of its own, which a provider can add to with `Object.assign`. */
  turn: TurnState<Result>;
  controls: TurnControls<Result>;
}

export function createTurnLife<Result>(): TurnLife<Result> {
  const done = createDeferred<Result>();
  const stopped = new AbortController();
  let interruption: Error | undefined;
  let decided: TurnOutcome<Result> | undefined;
  let watched: LimitWatch | undefined;

  const decide = (outcome: TurnOutcome<Result>): boolean => {
    if (decided) return false;
    decided = outcome;
    return true;
  };
  const spoil = (error: Error): void => {
    if (decided && !decided.error && !done.settled) decided = { error };
  };
  const stopWaiting = (): void => stopped.abort();
  const settle = (): void => {
    if (!decided || done.settled) return;
    watched?.dispose();
    stopWaiting();
    if (decided.error) done.reject(decided.error);
    else done.resolve(decided.result);
  };

  return {
    turn: {
      get over() {
        return done.settled;
      },
      ended: done.promise,
      stopped: stopped.signal,
      get interruption() {
        return interruption;
      },
    },
    controls: {
      get outcome() {
        return decided;
      },
      interrupt(reason) {
        if (decided || interruption) return false;
        interruption = reason;
        stopWaiting();
        return true;
      },
      decide,
      spoil,
      stopWaiting,
      settle,
      end(outcome) {
        if (!decide(outcome)) return false;
        settle();
        return true;
      },
      watch(provider, limits, stop) {
        const watch = watchLimits(provider, limits, stop);
        watched = watch;
        // Reached at once, the limit may have ended the turn before there was anything to dispose of.
        if (done.settled) watch.dispose();
        return watch;
      },
    },
  };
}
