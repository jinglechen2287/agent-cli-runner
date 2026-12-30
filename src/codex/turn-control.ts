/**
 * How a turn ends early or takes more input: its outcome, the abort signal
 * and timeout that interrupt it, and steering.
 */
import type { CodexAppServerClient } from "./client.js";
import type { CodexTurnGate } from "./turn-gate.js";
import { CodexTurnError, runTimedOut, SteerOutcomeUnknownError, SteerRejectedError } from "../errors.js";
import { errorMessage } from "../internal.js";
import { JsonRpcError } from "../jsonrpc-process.js";
import type { RunLimits } from "../run-limits.js";
import { createDeferred, settledWithin } from "../timing.js";
import { createTurnLife, type TurnState } from "../turn-life.js";

/** How long a turn may take to report its end once it must be over: Codex
 * wouldn't interrupt it, or said that it completed. */
export const ENDING_GRACE_MS = 1_000;

/** The turn `ended` once it completed or failed. One that was being stopped
 * rejects with the reason, however it ended. */
export interface CodexTurnControl extends TurnState<void> {
  /** Settles once there is nothing more to wait for: as `ended` does or, for a
   * turn that is being stopped, with the reason once {@link carryOutStop} has
   * confirmed that or given up. At once for a stop that comes before Codex has
   * named the turn, which can't be asked to end it. */
  readonly finished: Promise<void>;
  settleOk(): void;
  settleError(error: Error): void;
  /** Tell Codex to stop the turn, once for each id it goes by. Answers whether
   * Codex took it: it may already be over. */
  sendInterrupt(): Promise<boolean>;
  /** Interrupt a turn that is being stopped, and wait until Codex confirms that
   * it has ended, by its answer or by the turn's end, or has had its time to.
   * Never rejects. Undefined when the turn isn't being stopped or has yet to
   * be named. */
  carryOutStop(): Promise<void> | undefined;
  /** Why the run may send nothing more: what stopped it, or a time limit that
   * has passed though its timer has yet to run, which this stops it for. */
  whyStopped(): Error | undefined;
  /** `ms`, or what is left of the run's timeout when that is shorter. */
  withinTimeout(ms: number): number;
  /** The start was acknowledged with a turn id. */
  turnKnown(): void;
  /** The turn's id, once {@link turnKnown}, or undefined when it ends without one. */
  readonly turnId: Promise<string | undefined>;
  /** Hand the running turn more input, once it is known. */
  steer(prompt: string): Promise<void>;
  /** The run is done with the turn, settled or not: it is over, and any steer still waiting is refused. */
  dispose(): void;
}

export function createCodexTurnControl(
  client: CodexAppServerClient,
  gate: Pick<CodexTurnGate, "threadId" | "turnId">,
  limits: RunLimits,
  /** Codex didn't confirm that a stopped turn ended: it may still be running. */
  onUnconfirmedStop: () => void,
): CodexTurnControl {
  const { turn, controls } = createTurnLife<void>();
  // Notification errors can arrive while a request response is still being
  // processed. Attach a handler immediately, and let the turn await the
  // original promise, so Node never treats that legitimate ordering as
  // unhandled.
  void turn.ended.catch(() => {});

  const finished = createDeferred();
  // As with `ended`: a stop that lands before anything waits for it (say,
  // from onSessionId) must not count as unhandled.
  void finished.promise.catch(() => {});

  /** Undefined when the run ends without one: a refused start, an ack naming no turn. */
  const knownId = createDeferred<string | undefined>();

  /** The turn is over. The stop came first if there was one, so it is the reason. */
  const settle = (error?: Error): void => {
    const reason = turn.interruption ?? error;
    if (!controls.end(reason ? { error: reason } : { result: undefined })) return;
    if (reason) finished.reject(reason);
    else finished.resolve();
  };

  let interrupted: { turnId: string; taken: Promise<boolean> } | undefined;
  const sendInterrupt = (): Promise<boolean> => {
    const { threadId, turnId } = gate;
    if (!threadId || !turnId) return Promise.resolve(false);
    if (interrupted?.turnId !== turnId) {
      const taken = client.request("turn/interrupt", { threadId, turnId }).then(
        () => true,
        () => false,
      );
      interrupted = { turnId, taken };
    }
    return interrupted.taken;
  };

  const stopNamedTurn = async (reason: Error): Promise<void> => {
    const ended = turn.ended.then(
      () => true,
      () => true,
    );
    // The turn's end says as much as the answer, which may come late or never.
    if (!turn.over && !(await Promise.race([sendInterrupt(), ended]))) {
      // Codex refuses to stop a turn that has just ended, whose end may still be on its way.
      await settledWithin(turn.ended, ENDING_GRACE_MS);
      if (!turn.over) onUnconfirmedStop();
    }
    finished.reject(reason);
  };

  const carryOutStop = (): Promise<void> | undefined =>
    turn.interruption && gate.threadId && gate.turnId ? stopNamedTurn(turn.interruption) : undefined;

  const interrupt = (reason: Error): void => {
    if (!controls.interrupt(reason)) return;
    // A turn without an id can't be interrupted, so there is nothing to wait
    // for. If its start was sent, startCodexTurn then closes an app-server that
    // is owned, and with it any turn that has started meanwhile.
    if (!carryOutStop()) finished.reject(reason);
  };

  const watch = controls.watch("codex", limits, interrupt);

  return Object.assign(turn, {
    finished: finished.promise,
    settleOk: () => settle(),
    settleError: settle,
    sendInterrupt,
    carryOutStop,
    whyStopped() {
      if (watch.left() === 0) interrupt(runTimedOut("codex", limits.timeoutMs));
      return turn.interruption;
    },
    withinTimeout(ms) {
      return Math.max(1, Math.min(ms, watch.left() ?? ms));
    },
    turnKnown() {
      knownId.resolve(gate.turnId);
    },
    turnId: knownId.promise,
    async steer(prompt) {
      if (turn.over || turn.interruption) throw new SteerRejectedError("Codex turn is already finishing");
      try {
        const known = await Promise.race([
          knownId.promise,
          finished.promise.then(() => {
            throw new SteerRejectedError("Codex turn ended before it could be steered");
          }),
        ]);
        if (!known) throw new SteerRejectedError("Codex turn ended before it could be steered");
      } catch (error) {
        if (error instanceof SteerRejectedError) throw error;
        throw new SteerRejectedError(`Codex turn ended before it could be steered: ${errorMessage(error)}`);
      }
      const { threadId, turnId } = gate;
      if (turn.over || turn.interruption || !threadId || !turnId) {
        throw new SteerRejectedError("Codex turn is already finishing");
      }
      try {
        await client.request("turn/steer", {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: prompt, text_elements: [] }],
        });
      } catch (error) {
        // Codex's own refusal: no active turn, a different one, or one that takes
        // no steering. The host sends the words as the next turn instead.
        if (error instanceof JsonRpcError) throw new SteerRejectedError(`Codex refused the steer: ${error.message}`);
        throw new SteerOutcomeUnknownError(`Codex did not say whether it took the steer: ${errorMessage(error)}`, {
          cause: error,
        });
      }
    },
    dispose() {
      knownId.resolve(undefined);
      settle(new CodexTurnError("The Codex run is over"));
    },
  } satisfies Omit<CodexTurnControl, keyof TurnState<void>>);
}
