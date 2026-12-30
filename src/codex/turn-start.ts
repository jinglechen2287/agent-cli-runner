/**
 * Starting a Codex turn: the request, the wait until the turn is known, and
 * what a start that failed leaves behind.
 */
import { CodexTurnError, TimeoutError } from "../errors.js";
import { JsonRpcError } from "../jsonrpc-process.js";
import { raceTimeout } from "../timing.js";
import { slowRequestTimeoutMs, type CodexAppServerClient } from "./client.js";
import { codexUnfinishedTurn } from "./errors.js";
import { answeredTurn, turnEnded, type CodexTurn } from "./stream.js";
import type { CodexTurnControl } from "./turn-control.js";
import type { CodexTurnGate } from "./turn-gate.js";

export interface CodexTurnStart {
  client: CodexAppServerClient;
  gate: CodexTurnGate;
  control: CodexTurnControl;
  /** `thread/compact/start`'s reply names no turn: then the turn is the one
   * `turn/started` names. */
  method: "turn/start" | "thread/compact/start";
  params: Record<string, unknown>;
  /** Closes the client, unless it is borrowed: a turn may be running on it that
   * nobody watches. */
  retireClient: () => void;
  /** Ends the turn, for a failure that the ack already reports. */
  fail: (error: CodexTurnError) => void;
  /** Told as the request is sent, answered or not. */
  onSent: () => void;
  /** Takes in the turn as the ack tells of it, and then what the gate held for it. */
  onAcknowledged: (turn: CodexTurn) => void;
}

/** The failure an ack already reports, whose turn may send nothing more, or
 * undefined for a turn that is running or completed. */
function ackFailure(turn: CodexTurn): CodexTurnError | undefined {
  return turnEnded(turn) && turn.status !== "completed" ? codexUnfinishedTurn(turn) : undefined;
}

/** Send the start and wait until the turn is known. From then on it can be
 * steered, and a stop that was waiting for its id is carried out. A turn the
 * ack says has failed settles here. Answers whether the ack says that it completed. */
export async function startCodexTurn(start: CodexTurnStart): Promise<boolean> {
  const { client, gate, control, method } = start;
  // Capped at what is left of the run's own limit, so a silent server cannot
  // outlive it.
  const timeoutMs = slowRequestTimeoutMs(client, "start a turn", control);
  const deadline = Date.now() + timeoutMs;
  gate.startSent();
  start.onSent();
  try {
    // Also raced against the turn: a stop, an error that is fatal to the
    // thread or a flood of events can end it while the ack is still pending,
    // and that reason should surface at once rather than after the request
    // times out.
    const ack = await Promise.race([
      client.request(method, start.params, timeoutMs),
      control.finished.then(() => {
        throw new CodexTurnError(`Codex turn settled before ${method} was acknowledged`);
      }),
    ]);
    const turn = answeredTurn(ack);
    const failure = ackFailure(turn);
    const turnId = turn.id;
    if (method === "turn/start" && !turnId) {
      // Nothing held is replayed: an older turn's end would pass for this one's.
      if (!failure) throw new CodexTurnError("Codex app-server did not return a turn ID");
      start.fail(failure);
      return false;
    }
    // After a compaction's reply, which names no turn, events pass straight
    // through the attribution gate, which still drops every earlier turn's.
    gate.acknowledged(turnId);
    start.onAcknowledged(turn);
    if (method === "thread/compact/start" && !gate.turnId) {
      await raceTimeout(
        [
          gate.latched,
          control.finished.then(() => {
            throw new CodexTurnError("Codex compaction settled before it started");
          }),
        ],
        Math.max(1, deadline - Date.now()),
        () => new TimeoutError("Codex app-server did not start the compaction"),
      );
    }
    // A steer waits for this, and a turn that is over takes none.
    if (!turnEnded(turn)) control.turnKnown();
    await control.carryOutStop();
    // No notification is sure to follow, so waiting for turn/completed could
    // hang forever.
    if (failure) start.fail(failure);
    return turn.status === "completed";
  } catch (error) {
    // The wait was capped at the run's own limit: say it was that.
    const interruption = error instanceof TimeoutError ? control.whyStopped() : control.interruption;
    // Codex's own refusal started nothing. After any other failure a turn may
    // be running that can't be trusted to unwind before the thread is reused:
    // interrupt it if it is known, and close an app-server that is ours to
    // close. A session then reports `closed`, and its host starts another.
    if (!(error instanceof JsonRpcError)) {
      if (!interruption) void control.sendInterrupt();
      start.retireClient();
    }
    throw interruption ?? error;
  }
}
