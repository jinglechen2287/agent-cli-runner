/**
 * What each event of a turn's does to it: which one starts, settles or fails
 * it, and which only reports on it.
 */
import { CodexTurnError } from "../errors.js";
import { codexTurnFailure, codexUnfinishedTurn } from "./errors.js";
import { turnEnded, type CodexTurn } from "./stream.js";
import type { CodexItem } from "./stream-items.js";
import { forbiddenForkItem } from "./thread.js";
import type { CodexTurnControl } from "./turn-control.js";
import type { CodexTurnEvents } from "./turn-events.js";
import type { OwnCodexEvent } from "./turn-gate.js";

export interface CodexTurnDispatchOptions {
  control: CodexTurnControl;
  events: CodexTurnEvents;
  /** The turn may start nothing beyond a message or reasoning. */
  toolless: boolean;
}

export interface CodexTurnDispatch {
  /** Takes each event the gate says is the turn's. */
  take(event: OwnCodexEvent): void;
  /** Takes in the items the turn lists, in its events or in the answer to its
   * start. Codex may tell of one nowhere else. */
  listed(turn: CodexTurn): void;
  /** Ends the turn with `error`, after what it still has to report. */
  fail(error: Error): void;
}

export function createCodexTurnDispatch({ control, events, toolless }: CodexTurnDispatchOptions): CodexTurnDispatch {
  const fail = (error: Error): void => {
    try {
      // First, since a turn that is over reports nothing more.
      events.flush({ cutOff: true });
    } finally {
      control.settleError(error);
    }
  };

  /** A forked side run that reports anything beyond a message or reasoning,
   * a tool, a subagent or whatever a later Codex adds, is stopped and fails:
   * its config turns every tool off, so one running means isolation did not
   * hold. Nothing after that is reported, and the turn can no longer end well. */
  const checkItem = (item: CodexItem): void => {
    const forbidden = toolless && forbiddenForkItem(item);
    if (!forbidden) return;
    void control.sendInterrupt();
    control.settleError(new CodexTurnError(`A forked side run tried to use ${forbidden}`));
  };

  const listed = (turn: CodexTurn): void => {
    turn.items.forEach(checkItem);
    // Events still tell how those of a running turn go on.
    if (turnEnded(turn)) events.listed(turn.items);
  };

  const take = (event: OwnCodexEvent): void => {
    switch (event.method) {
      case "turn/started":
        listed(event.turn);
        void control.carryOutStop();
        return;
      case "item/started":
      case "item/completed":
        if (event.item) checkItem(event.item);
        events.report(event);
        return;
      case "error":
        fail(codexTurnFailure(`Codex error: ${event.error.message ?? "Codex turn failed"}`, event.error));
        return;
      case "turn/completed":
        listed(event.turn);
        events.flush({ cutOff: event.turn.status !== "completed" });
        if (event.turn.status === "completed") control.settleOk();
        else control.settleError(codexUnfinishedTurn(event.turn));
        return;
      default:
        events.report(event);
    }
  };

  return { take, listed, fail };
}
