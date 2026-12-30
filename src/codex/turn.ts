/**
 * One Codex turn on an app-server thread, from opening the thread to
 * settling. Starting it is turn-start.ts, what its app-server sends
 * turn-feed.ts, which events are the turn's turn-gate.ts, what they do to it
 * turn-dispatch.ts, what they tell the host turn-events.ts, and stopping and
 * steering turn-control.ts.
 */
import { callbacksUntil } from "../callbacks.js";
import { CodexTurnError, runnerFailure, TimeoutError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import type { RunLimits } from "../run-limits.js";
import { settledWithin } from "../timing.js";
import type { AgentCallbacks, RunResult } from "../types.js";
import type { CodexAppServerClient } from "./client.js";
import { withCodexErrors } from "./errors.js";
import type { CodexAppServerTurnOptions } from "./options.js";
import { homeOfClient, threadVacated } from "./registry.js";
import { openCodexThread, type CodexThreadRequest, type OpenedCodexThread } from "./thread.js";
import { createCodexTurnControl, ENDING_GRACE_MS, type CodexTurnControl } from "./turn-control.js";
import { createCodexTurnDispatch, type CodexTurnDispatch } from "./turn-dispatch.js";
import { createCodexTurnEvents, type CodexTurnEvents } from "./turn-events.js";
import { onCodexTurnEvent } from "./turn-feed.js";
import { createCodexTurnGate, type CodexTurnGate } from "./turn-gate.js";
import { startCodexTurn } from "./turn-start.js";

/** What a session knows of the turn it is running, and may do to it. */
export interface RunningCodexTurn {
  /** The host's, silent once the turn is over. */
  callbacks: AgentCallbacks;
  /** Fires as it is being stopped or is over. */
  stopped: AbortSignal;
  /** Its id, once Codex has acknowledged it, or undefined when it ends without one. */
  turnId: Promise<string | undefined>;
  steer(prompt: string): Promise<void>;
  /** End the turn with `error`, unless it was already being stopped, which is
   * its reason then. Interrupts it if it is known, and reports no more of it. */
  end(error: Error): void;
}

/** Links turns that share one thread: a reused session can see late
 * notifications from any earlier turn before the next `turn/start` is acked,
 * and latching onto one would misattribute events across turns. */
export interface TurnContinuity {
  previousTurnIds?: ReadonlySet<string>;
  onTurnId?: (turnId: string) => void;
  /** Handed the turn when it starts, and undefined when it is over. */
  onRunning?: (turn: RunningCodexTurn | undefined) => void;
  /** Told as `turn/start` is sent, acknowledged or not. */
  onTurnStartSent?: () => void;
}

/** What one turn is given, whichever way its thread came about. */
type CodexTurnRunOptions = CodexAppServerTurnOptions &
  RunLimits & {
    /** The folder the turn works in, unless its `turnCwd` says otherwise. */
    cwd: string;
  };

/** Whose an app-server's client is. */
export type CodexClientOwnership =
  /** The run's or its session's own. `retire` closes it when a turn may be
   * running that nobody watches, since Codex confirmed neither its start nor
   * its stop, or for the error that the runner itself failed with. */
  | { kind: "owned"; retire: (why: "start" | "stop" | Error) => void }
  /** The host's, which may be running other threads' turns on it. The runner
   * never closes it. */
  | { kind: "borrowed" };

/** What a turn runs on. */
export interface CodexTurnContext {
  client: CodexAppServerClient;
  ownership: CodexClientOwnership;
  /** A session's thread, already open, or how the turn opens its own. */
  thread: OpenedCodexThread | CodexThreadRequest;
  /** Why a session closed, when `error` is what its client failed with then. */
  whyClosed?: (error: unknown) => Error | undefined;
  continuity?: TurnContinuity;
  /** Takes a thread for the turn alone, or throws because another turn runs
   * there. Absent for a session's turn. `ThreadClaims` says who claims when. */
  claimThread?: (threadId: string) => void;
  /** `turn/start` with the prompt, or `thread/compact/start`, whose reply
   * names no turn: then the turn is the one `turn/started` names. */
  start: "turn" | "compact";
}

/** `turn/start`'s parameters: the prompt, and every override the turn sets. */
function turnStartParams(opts: CodexTurnRunOptions, threadId: string): Record<string, unknown> {
  return {
    threadId,
    input: [
      { type: "text", text: opts.prompt, text_elements: [] },
      ...(opts.imagePaths ?? []).map((path) => ({ type: "localImage", path })),
    ],
    cwd: opts.turnCwd ?? opts.cwd,
    ...withoutUndefined({
      model: opts.model,
      effort: opts.effort,
      serviceTier: opts.serviceTier,
      sandboxPolicy: opts.sandboxPolicy,
    }),
  };
}

/** Run a turn, whose limits the caller has checked. Every failure leaves here as a typed error, whatever it was. */
export function runCodexAppServerTurn(opts: CodexTurnRunOptions, context: CodexTurnContext): Promise<RunResult> {
  return withCodexErrors(async () => {
    try {
      return await runTurn(opts, context);
    } catch (error) {
      throw context.whyClosed?.(error) ?? error;
    }
  });
}

/** A turn's parts, connected to each other. */
interface WiredTurn {
  gate: CodexTurnGate;
  control: CodexTurnControl;
  callbacks: AgentCallbacks;
  events: CodexTurnEvents;
  dispatch: CodexTurnDispatch;
  threadOpened(thread: OpenedCodexThread): void;
  /** Runs what takes in `what` Codex sent. The runner's own failure there leaves
   * the turn half told, so that is the end of it. */
  takeIn(what: string, work: () => void): void;
  /** Closes a client that is owned. */
  retireClient(why: "start" | "stop" | Error): void;
}

function wireTurn(
  opts: CodexTurnRunOptions,
  { client, thread, ownership, continuity, start }: CodexTurnContext,
): WiredTurn {
  const retireClient = (why: "start" | "stop" | Error): void => {
    if (ownership.kind === "owned") ownership.retire(why);
  };
  const opened = "threadId" in thread ? thread : undefined;
  const request = "threadId" in thread ? undefined : thread;
  let model = opts.model ?? opened?.model;
  const gate = createCodexTurnGate({
    threadId: opened?.threadId ?? (request?.kind === "ordinary" ? request.resumeSessionId : undefined),
    previousTurnIds: continuity?.previousTurnIds,
  });
  const control = createCodexTurnControl(client, gate, opts, () => retireClient("stop"));
  const callbacks = callbacksUntil(() => control.over, opts);
  const events = createCodexTurnEvents({
    callbacks,
    compactionTrigger: start === "compact" ? "manual" : "auto",
    model: () => model,
    contextWindow: opts.contextWindow,
  });
  const dispatch = createCodexTurnDispatch({ control, events, toolless: request?.kind === "isolated-fork" });
  gate.listen({
    deliver(event) {
      // Events still held for a turn that is over, or in the same read, go nowhere.
      if (!control.over) dispatch.take(event);
    },
    fail: dispatch.fail,
  });
  return {
    gate,
    control,
    callbacks,
    events,
    dispatch,
    threadOpened(now) {
      gate.threadOpened(now.threadId);
      if (request) model = now.model;
    },
    takeIn(what, work) {
      try {
        work();
      } catch (cause) {
        const failure = runnerFailure("codex", what, cause);
        void control.sendInterrupt();
        control.settleError(failure);
        retireClient(failure);
      }
    },
    retireClient,
  };
}

/** Hands the turn what its app-server sends, and the session the turn, until
 * the returned function is called. */
function connectTurn(
  { gate, control, callbacks, dispatch, takeIn }: WiredTurn,
  { client, ownership, continuity }: CodexTurnContext,
): () => void {
  const removers = [
    onCodexTurnEvent(client, (method, read) => takeIn(method, () => gate.receive(read()))),
    client.onClose(dispatch.fail),
    // Nothing says which thread a line of stderr is about. What a borrowed
    // client's app-server writes is its owner's to listen for, on the client.
    ...(ownership.kind === "owned" ? [client.onStderr((chunk) => callbacks.onStderr?.(chunk))] : []),
  ];
  continuity?.onRunning?.({
    callbacks,
    stopped: control.stopped,
    turnId: control.turnId,
    steer: control.steer,
    end(error) {
      void control.sendInterrupt();
      control.settleError(error);
    },
  });
  return () => {
    continuity?.onRunning?.(undefined);
    for (const remove of removers) remove();
  };
}

/** Nothing more goes out for a run that was stopped or is out of time. */
function assertRunning(control: CodexTurnControl): void {
  const interruption = control.whyStopped();
  if (interruption) throw interruption;
}

/** Opens the thread of a run that has no session. */
async function openThread(
  request: CodexThreadRequest,
  control: CodexTurnControl,
  { client, claimThread }: CodexTurnContext,
): Promise<OpenedCodexThread> {
  const open = async (): Promise<OpenedCodexThread> => {
    if (request.kind === "ordinary" && request.resumeSessionId) {
      await threadVacated(homeOfClient(client), request.resumeSessionId, control.stopped);
      // Stopped as the wait ended: a thread taken now would not be let go.
      assertRunning(control);
      // Before Codex hears of it: resuming could change the settings of the turn that runs.
      claimThread?.(request.resumeSessionId);
    }
    return openCodexThread(client, request, {
      assertRunning: () => assertRunning(control),
      withinTimeout: control.withinTimeout,
    });
  };
  try {
    const thread = await Promise.race([
      open(),
      control.finished.then(() => {
        throw new CodexTurnError("Codex turn settled before its thread opened");
      }),
    ]);
    // Codex names a new thread only now. A fork is a copy of its own, whoever
    // works on the thread it was made from.
    if (request.kind === "ordinary") claimThread?.(thread.threadId);
    return thread;
  } catch (error) {
    // The wait was capped at the run's own limit: say it was that.
    if (error instanceof TimeoutError) assertRunning(control);
    throw error;
  }
}

/** Settles a turn that its start was answered as completed, for which no
 * event is sure to follow, from what is known by then. */
async function settleAcknowledged(
  { control, events, takeIn }: WiredTurn,
  start: CodexTurnContext["start"],
): Promise<void> {
  await settledWithin(control.finished, ENDING_GRACE_MS);
  if (control.over || control.interruption) return;
  takeIn("the end of a turn", () => {
    events.flush();
    if (events.finalText || start === "compact") control.settleOk();
    else
      control.settleError(
        new CodexTurnError("Codex said that the turn completed, but not with what", { code: "turn_result_missing" }),
      );
  });
}

async function runTurn(opts: CodexTurnRunOptions, context: CodexTurnContext): Promise<RunResult> {
  const { client, thread: source, continuity, start } = context;
  const turn = wireTurn(opts, context);
  const { gate, control, callbacks, events, dispatch } = turn;
  const disconnect = connectTurn(turn, context);
  try {
    // 1. Open the thread, unless the session already has.
    const thread = "threadId" in source ? source : await openThread(source, control, context);
    const { threadId } = thread;
    turn.threadOpened(thread);
    callbacks.onSessionId?.(threadId);
    // Stopped by now (by onSessionId, say): send no turn that nothing would
    // watch.
    assertRunning(control);
    // Failed or ended by now: nothing may start on the thread.
    if (control.over) await control.finished;

    // 2. Start the turn, or the compaction.
    const completed = await startCodexTurn({
      client,
      gate,
      control,
      ...(start === "compact"
        ? { method: "thread/compact/start", params: { threadId } }
        : { method: "turn/start", params: turnStartParams(opts, threadId) }),
      retireClient: () => turn.retireClient("start"),
      fail: (error) => turn.takeIn("turn/start", () => dispatch.fail(error)),
      onSent: () => continuity?.onTurnStartSent?.(),
      onAcknowledged: (acknowledged) =>
        turn.takeIn("turn/start", () => {
          // Before what was held, which may already end the turn.
          dispatch.listed(acknowledged);
          gate.replay();
        }),
    });

    // 3. Wait for it to settle.
    if (completed) await settleAcknowledged(turn, start);
    await control.finished;
    return {
      // Codex's words on a compaction are no answer to anything.
      text: start === "compact" ? "" : events.finalText.trim(),
      exitCode: 0,
      sessionId: threadId,
      ...withoutUndefined({ usage: events.latestUsage }),
    };
  } finally {
    // A turn that was stopped has yet to settle, and may hold items that its
    // host hasn't heard of. It rejects with the reason it was stopped for, even
    // when the runner fails here, which then closes the session.
    if (!control.over) turn.takeIn("the end of a stopped turn", () => events.flush({ cutOff: true }));
    control.dispose();
    disconnect();
    if (gate.turnId) continuity?.onTurnId?.(gate.turnId);
  }
}
