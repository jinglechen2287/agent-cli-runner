/**
 * The runs of an ACP session, one at a time: starting them, letting output
 * with no turn become one, stopping them early, and ending each exactly once.
 * What a provider waits for before it ends one is its own.
 */
import { runnerFailure, SessionStateError } from "../errors.js";
import { safeCallback } from "../internal.js";
import type { JsonRpcClient } from "../jsonrpc-process.js";
import type { AgentProvider } from "../providers.js";
import { startedNow, type RunLimits } from "../run-limits.js";
import { createClock } from "../timing.js";
import type { RunResult } from "../types.js";
import type { SessionConversation } from "./conversation.js";
import { reportUsage } from "./output.js";
import { controlsOf, graceTimer, type AcpRun, type RunOutcome } from "./run.js";

/** What every part of a session shares. Providers add their own. */
export interface AcpSessionState<Run extends AcpRun> {
  sessionId: string;
  phase:
    /** Until the session is handed to the host. A failed open is undone from outside. */
    | "opening"
    | "open"
    /** It takes no turn after the one under way, and its process lives on until the host closes it. */
    | "spent"
    /** Its process can't be trusted with another turn, and goes. Until it has, it
     * may write to the conversation, on which no other session starts a turn either. */
    | "retiring"
    | "closed";
  /** The process is gone. */
  exited: boolean;
  /** The run under way. */
  run: Run | undefined;
  /** What the agent sends is no one's: it may still be of a prompt that was cancelled. */
  muted: boolean;
}

export function newSessionState<Run extends AcpRun>(sessionId: string): AcpSessionState<Run> {
  return { sessionId, phase: "opening", exited: false, run: undefined, muted: false };
}

/** The run that what the agent sends now belongs to. None once that run is being
 * stopped, nor while the next turn gets ready: the agent may still send what
 * it was doing for the cancelled prompt. */
export const outputRun = <Run extends AcpRun>(state: AcpSessionState<Run>): Run | undefined =>
  state.muted ? undefined : state.run;

/** Closes the session, for a reason its run and its `onClose` listeners hear when given. */
export type RequestClose = (reason?: Error) => void;

/** What the host does with output that belongs to no turn, when it takes any.
 * A callback that throws takes none. */
function continuationHandlers<Reason, Handlers>(
  onContinuation: ((start: { reason: Reason }) => Handlers | undefined) | undefined,
  reason: Reason,
): Handlers | undefined {
  try {
    return onContinuation?.({ reason });
  } catch {
    return undefined;
  }
}

/** What a provider adds as a run ends, in the order it is asked. The outcome is
 * decided before the first of them: the host may be called on the way, and may
 * close the session or start a turn from there without changing how this run ends.
 *
 * 1. `letGo`
 * 2. `readyToRestore`, on which the settings wait to go back. The run doesn't.
 * 3. The session is free for another run.
 * 4. `tellRest`
 * 5. The outcome is published. */
export interface RunEnding<Run extends AcpRun> {
  /** Let go of what waits on the run, and tell the host what was held back of it
   * until now. The session is still the run's. `current`: no other run has taken
   * over from it. */
  letGo?: (run: Run, current: boolean) => void;
  /** Settles when the agent can take back what the run changed of the session's
   * settings. At once, unless given. */
  readyToRestore?: (run: Run) => Promise<unknown> | undefined;
  /** Tell the host what else ended with the run. Another run may be under way by now. */
  tellRest?: (run: Run, outcome: RunOutcome) => void;
}

/** What a provider does for its runs. */
export interface AcpRunParts<Run extends AcpRun> {
  /** Cancel the run's prompt, where that takes more than telling the agent and waiting. */
  cancel?: (run: Run) => void;
  /** End a run that failed, or was stopped with no prompt out. Finishes it, unless given. */
  fail?: (run: Run, error: Error) => void;
  ending?: RunEnding<Run>;
  /** A turn takes over from a continuation. */
  takenOver?: (run: Run) => void;
}

export interface AcpRuns<Run extends AcpRun> {
  /** Throws unless a turn can start now. A continuation is no obstacle. */
  assertFree(): void;
  /** Give the session to the turn that `begin` starts, once `obstacle` finds
   * nothing left to wait for. The turn keeps its place meanwhile: any other is
   * refused until `begin` has put its run in place. */
  admit(obstacle: () => Promise<void> | undefined, begin: () => Promise<RunResult>): Promise<RunResult>;
  /** Whether a run is under way, waits to start, or has retired the process that closes next. */
  busy(): boolean;
  /** Make `run` the one under way, taking over from a continuation, and wait for its end. */
  start(run: Run, limits: RunLimits, prepare: () => Promise<void>): Promise<RunResult>;
  /** A run for output that belongs to no turn, when the host takes it. */
  startContinuation<Reason, Handlers extends { onEnd?: Run["onEnd"] }>(
    onContinuation: ((start: { reason: Reason }) => Handlers | undefined) | undefined,
    reason: Reason,
    newRun: (handlers: Handlers) => Run,
  ): Run | undefined;
  /** Send a prompt of the run's, with no timer of its own, and hand over the
   * agent's answer. A failure while reading that ends the run like any other.
   * Sends nothing for a run that is over or being stopped, whatever its caller
   * waited for. */
  sendPrompt(
    run: Run,
    prompt: ReadonlyArray<Record<string, unknown>>,
    answered: (response: unknown, error?: unknown) => void | Promise<void>,
  ): void;
  /** Cancel what the agent does and close the session, for a run that did what it may not. */
  refuse(reason: Error): void;
  /** End a run. It settles once, on the first outcome. */
  finish(run: Run, outcome: RunOutcome): void;
  /** End a run whose process can't be trusted with another: the session takes no
   * more turns from before the host hears of the end, and closes after it. */
  retire(run: Run, outcome: RunOutcome, reason?: Error): void;
  /** The session takes no more turns than the one under way, and is none the worse for it. */
  spend(): void;
  /** The process can't be trusted with another turn. No other starts on the
   * session, nor on its conversation, until the caller has closed it. */
  distrust(): void;
  /** The agent won't answer the prompts a run has out. */
  giveUpPrompts(run: Run): void;
  /** Stop a run early: cancel its prompt, and give the agent the grace period to answer. */
  interrupt(run: Run, reason: Error): void;
}

export interface AcpRunsOptions<Run extends AcpRun> {
  provider: AgentProvider;
  /** Names the agent in errors, e.g. "OpenCode". */
  label: string;
  client: JsonRpcClient;
  state: AcpSessionState<Run>;
  /** How long a cancelled prompt may take to answer before the process is stopped. */
  interruptGraceMs: number;
  /** How long after answering a cancelled prompt the agent may still send of it.
   * What it sends by itself after that is output again. Undefined for an agent
   * that sends nothing by itself: then that is so once the next prompt is out. */
  trailingOutputMs?: number | undefined;
  toError: (error: unknown) => Error;
  parts: () => AcpRunParts<Run>;
  /** Put back what a turn changed of the session's settings, on a process that lives on. */
  restoreSettings: (run: Run) => void;
  conversation?: SessionConversation;
  requestClose: RequestClose;
  /** Throws when the session has closed, or has a turn `active`. */
  assertOpen: (active: Run | undefined) => void;
}

/** The outcome as the host gets it. It is theirs to keep and change, while a
 * session may still count from the usage it was made of. */
function hostsOutcome({ result, error }: RunOutcome): RunOutcome {
  if (error) return { error };
  return { result: { ...result, text: result.text.trim(), ...(result.usage ? { usage: { ...result.usage } } : {}) } };
}

/** Drops what the agent still sends of a prompt that was cancelled, for as long
 * as it may be sending that. */
function createMute(state: Pick<AcpSessionState<AcpRun>, "muted" | "run">, trailingOutputMs: number | undefined) {
  /** The agent has had its time to end what it was sending. */
  let over = false;
  const lift = (): void => {
    // A run that gets ready hears nothing before its own prompt is out.
    if (over && !state.run) state.muted = false;
  };
  const trailing = createClock(() => {
    over = true;
    lift();
  });
  return {
    /** A prompt was cancelled. */
    begin(): void {
      state.muted = true;
      over = false;
      trailing.stop();
    },
    /** The agent has answered every prompt that was cancelled. */
    cancelAnswered(): void {
      if (trailingOutputMs === 0) over = true;
      else if (trailingOutputMs !== undefined) trailing.start(trailingOutputMs);
    },
    /** A run has let go of the session. */
    lift,
    /** A prompt goes out: what the agent sends from here on is of that. */
    end(): void {
      trailing.stop();
      state.muted = false;
    },
  };
}

export function createAcpRuns<Run extends AcpRun>(options: AcpRunsOptions<Run>): AcpRuns<Run> {
  const { provider, label, client, state, parts, conversation, requestClose } = options;
  const isOpen = (): boolean => state.phase === "open";

  const mute = createMute(state, options.trailingOutputMs);

  const finish = (run: Run, given: RunOutcome): void => {
    const controls = controlsOf(run);
    if (!controls.decide(hostsOutcome(given))) return;
    let failure: Error | undefined;
    /** Take one step on the way to the end. None may keep the run from ending:
     * its host would wait for good. When one fails, what it left undone isn't
     * known, and the session takes no more turns. */
    const step = (work: () => void): void => {
      try {
        work();
      } catch (error) {
        failure ??= options.toError(runnerFailure(provider, "the end of a turn", error));
        controls.spoil(failure);
        distrust();
      }
    };
    const current = state.run === run;
    step(() => parts().ending?.letGo?.(run, current));
    if (run.kind !== "continuation" && state.phase !== "opening" && !state.exited)
      step(() => options.restoreSettings(run));
    if (run.interruption && state.muted && run.outstanding === 0) mute.cancelAnswered();
    // Free for another run before the host hears of anything.
    if (current) state.run = undefined;
    mute.lift();
    controls.stopWaiting();
    step(() => {
      const { outcome } = controls;
      if (outcome) parts().ending?.tellRest?.(run, outcome);
      if (outcome?.result?.usage) reportUsage(run, outcome.result.usage);
    });
    controls.settle();
    const { outcome } = controls;
    if (outcome) safeCallback(() => run.onEnd?.(outcome));
    if (failure) requestClose(failure);
  };

  const distrust = (): void => {
    if (isOpen() || state.phase === "spent") state.phase = "retiring";
  };

  const fail = (run: Run, error: Error): void => {
    const own = parts().fail;
    if (!own) {
      finish(run, { error });
      return;
    }
    try {
      own(run, error);
    } catch (failure) {
      finish(run, { error });
      requestClose(options.toError(runnerFailure(provider, "the end of a turn", failure)));
    }
  };

  const interrupt = (run: Run, reason: Error): void => {
    if (!controlsOf(run).interrupt(reason)) return;
    if (run.outstanding === 0) {
      fail(run, reason);
      return;
    }
    mute.begin();
    const { cancel } = parts();
    if (cancel) {
      cancel(run);
      return;
    }
    client.notify("session/cancel", { sessionId: state.sessionId });
    graceTimer(run, options.interruptGraceMs, () => requestClose(reason));
  };

  /** A turn has its place, and waits for what it can't start beside. */
  let waiting = false;

  const assertFree = (): void => {
    options.assertOpen(state.run?.kind === "continuation" ? undefined : state.run);
    if (waiting) throw new SessionStateError("busy", `${label} session already has a turn waiting to start`);
    if (!isOpen()) throw new SessionStateError("closed", `${label} session takes no more turns: open another to go on`);
    // A fork or delete holds it, or another handle on it has a turn running.
    conversation?.assertFree();
  };

  return {
    assertFree,
    busy: () => state.run !== undefined || waiting || state.phase === "retiring",

    async admit(obstacle, begin) {
      let wait = obstacle();
      if (wait) {
        waiting = true;
        try {
          for (; wait; wait = obstacle()) await wait;
        } finally {
          waiting = false;
        }
        // Nothing is awaited from here until `begin` has put its run in place.
        assertFree();
      }
      return begin();
    },

    start(run, limits, prepare) {
      const previous = state.run;
      if (previous?.kind !== "continuation") options.assertOpen(previous);
      // Taken before the continuation ends, so a turn its `onEnd` starts is refused.
      state.run = run;
      if (previous) parts().takenOver?.(previous);
      // Noted first, so that what the callback takes counts too.
      const started = startedNow(limits);
      run.callbacks.onSessionId?.(state.sessionId);
      controlsOf(run).watch(provider, started, (reason) => interrupt(run, reason));
      // Not at once, so a caller that stops the run as soon as it has started it
      // sends nothing. The run settles on its own result: a stop doesn't wait
      // for a request of `prepare`'s that the agent has yet to answer, and what
      // `prepare` still does then no longer counts.
      void Promise.resolve()
        .then(() => (run.over ? undefined : prepare()))
        .catch((error: unknown) => {
          if (!run.over) fail(run, options.toError(error));
        });
      return run.ended;
    },

    startContinuation(onContinuation, reason, newRun) {
      if (state.muted || !isOpen()) return undefined;
      const handlers = continuationHandlers(onContinuation, reason);
      if (!handlers) return undefined;
      const run = newRun(handlers);
      if (handlers.onEnd) run.onEnd = handlers.onEnd;
      if (state.run || !isOpen()) {
        // The host started a turn from the callback, or closed the session: there is nothing left to go on with.
        finish(run, { result: { text: "", exitCode: 0, sessionId: state.sessionId } });
        return undefined;
      }
      state.run = run;
      return run;
    },

    sendPrompt(run, prompt, answered) {
      if (!controlsOf(run).takesPrompts()) return;
      const count = controlsOf(run).countPrompt();
      mute.end();
      const hear = (response: unknown, error?: unknown): void | Promise<void> => {
        count();
        return answered(response, error);
      };
      client
        .request("session/prompt", { sessionId: state.sessionId, prompt }, null)
        .then(
          (response) => hear(response),
          (error: unknown) => hear(undefined, error),
        )
        .catch((error: unknown) => fail(run, options.toError(error)));
    },

    refuse(reason) {
      client.notify("session/cancel", { sessionId: state.sessionId });
      requestClose(reason);
    },

    retire(run, outcome, reason) {
      if (run.over) return;
      distrust();
      finish(run, outcome);
      requestClose(reason);
    },
    spend() {
      if (isOpen()) state.phase = "spent";
    },
    distrust,
    giveUpPrompts: (run) => controlsOf(run).forgetPrompts(),

    finish,
    interrupt,
  };
}
