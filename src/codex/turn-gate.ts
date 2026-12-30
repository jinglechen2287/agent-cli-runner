/**
 * Which notifications belong to a turn: the thread and turn ids it goes by,
 * the events held until `turn/start` is acknowledged, and the failures held
 * until the turn is known.
 */
import { BACKLOG_LIMITS, createBacklog, type BacklogLimits } from "../backlog.js";
import { CodexTurnError } from "../errors.js";
import { createDeferred } from "../timing.js";
import type { CodexTurnEvent } from "./stream.js";

type CodexErrorEvent = Extract<CodexTurnEvent, { method: "error" }>;

/** An event that is the turn's. An error that names no turn is of the whole
 * thread, and so of the turn that runs on it. */
export type OwnCodexEvent = (Exclude<CodexTurnEvent, CodexErrorEvent> & { turnId: string }) | CodexErrorEvent;

/** Ceiling on the failed turns whose errors are held while a compaction's own
 * turn is unknown. Past it the oldest is let go. */
const MAX_HELD_ERRORS = 100;

export interface CodexTurnGateOptions {
  /** The thread's id, when it is known before the thread opens. */
  threadId: string | undefined;
  /** Every earlier turn on the thread that this process ran. */
  previousTurnIds: ReadonlySet<string> | undefined;
  /** For tests, which can't send as much as is usually held until the ack. */
  held?: BacklogLimits;
}

export interface CodexTurnGateListener {
  /** Takes each event of the turn's, once it is known to be. An error is one
   * that ends the turn: Codex gets over any other by itself. */
  deliver: (event: OwnCodexEvent) => void;
  /** Fails the turn: Codex flooded events without acknowledging it. */
  fail: (error: CodexTurnError) => void;
}

export interface CodexTurnGate {
  readonly threadId: string | undefined;
  readonly turnId: string | undefined;
  /** Resolves once some event names this turn. */
  readonly latched: Promise<void>;
  /** Names who takes what comes through. Before that, nothing may arrive. */
  listen(listener: CodexTurnGateListener): void;
  threadOpened(threadId: string): void;
  /** `turn/start` is about to be sent: from here an event can be this turn's. */
  startSent(): void;
  /** The start was answered. Takes the turn id the answer names. Only a
   * compaction's answer may name none: then the next event of an unknown turn
   * does. */
  acknowledged(turnId: string | undefined): void;
  /** Delivers what was held until the answer. */
  replay(): void;
  /** Takes a notification off the wire, to deliver now or hold. */
  receive(event: CodexTurnEvent): void;
}

export function createCodexTurnGate({
  threadId: knownThreadId,
  previousTurnIds,
  held = BACKLOG_LIMITS,
}: CodexTurnGateOptions): CodexTurnGate {
  let threadId = knownThreadId;
  let turnId: string | undefined;
  let listener: CodexTurnGateListener | undefined;
  /** Set immediately before turn/start is sent. Turn-scoped notifications
   * arriving earlier cannot belong to this turn (the server cannot have
   * started what was not yet requested), so they are dropped — closing the
   * window where a trailing event from a prior turn on a reused thread could
   * latch a stale turn id, even when no previousTurnIds set is available. */
  let turnStartSent = false;
  /** Set once the turn/start ack has named the turn. Notifications arriving
   * in the send→ack window are buffered and replayed after the ack, so a
   * trailing event from a prior turn in that window can never latch a stale
   * turn id — the ack's id is authoritative before any event is interpreted. */
  let ackReceived = false;
  const preAckNotifications = createBacklog<CodexTurnEvent>(held);
  /** The fatal errors that arrived before the turn was identified, the first
   * of each turn they name. Held until another event names the turn, so a stale
   * turn's trailing failure cannot settle this run, nor take the place of this
   * turn's own. */
  const heldErrors = new Map<string, CodexErrorEvent>();
  const latched = createDeferred();
  const isPreviousTurn = (id: string): boolean => previousTurnIds?.has(id) ?? false;

  /** The first event of a turn nobody knows yet names this one. */
  const latch = (id: string): void => {
    turnId = id;
    latched.resolve();
    const own = heldErrors.get(id);
    heldErrors.clear();
    if (own) listener?.deliver(own);
  };

  const holdError = (id: string, event: CodexErrorEvent): void => {
    if (heldErrors.has(id)) return;
    heldErrors.set(id, event);
    if (heldErrors.size <= MAX_HELD_ERRORS) return;
    const [oldest] = heldErrors.keys();
    if (oldest !== undefined) heldErrors.delete(oldest);
  };

  /** Whether an event names this turn, which it does too when it is the first to name any. */
  const namesTurn = <Event extends CodexTurnEvent>(event: Event): event is Event & { turnId: string } => {
    const { turnId: named } = event;
    if (!turnStartSent || !named || isPreviousTurn(named)) return false;
    if (!turnId) latch(named);
    return named === turnId;
  };

  /** Whether an error ends this turn. One that names a turn never says which
   * turn this is, or the trailing failure of an aborted one on a reused thread
   * would end this one: it waits until another event has said. */
  const endsTurn = (event: CodexErrorEvent): boolean => {
    if (event.willRetry) return false;
    if (!event.turnId) return true;
    if (!turnStartSent || isPreviousTurn(event.turnId)) return false;
    if (!turnId) holdError(event.turnId, event);
    return event.turnId === turnId;
  };

  /** Decides whose an event is, once and for everything that takes it. */
  const attribute = (event: CodexTurnEvent): void => {
    // A shared client tells of its other threads too.
    if (event.threadId !== threadId) return;
    switch (event.method) {
      case "error":
        if (endsTurn(event)) listener?.deliver(event);
        return;
      case "thread/tokenUsage/updated":
        // Usage never says which turn this is either.
        if (turnId && namesTurn(event)) listener?.deliver(event);
        return;
      default:
        if (namesTurn(event)) listener?.deliver(event);
    }
  };

  return {
    get threadId() {
      return threadId;
    },
    get turnId() {
      return turnId;
    },
    latched: latched.promise,
    listen(next) {
      listener = next;
    },
    threadOpened(id) {
      threadId = id;
    },
    startSent() {
      turnStartSent = true;
    },
    acknowledged(id) {
      turnId = id ?? turnId;
      ackReceived = true;
    },
    replay() {
      // Replay the send→ack window in arrival order, now that events can be
      // attributed against the ack's authoritative turn id.
      for (const event of preAckNotifications.takeAll()) attribute(event);
    },
    receive(event) {
      // In the send→ack window no event's turn id can be verified yet, so hold
      // everything settle-capable or host-visible and replay it (in order) once
      // the ack names the turn. turn/started is exempt: it only latches the id
      // (which the ack overrides), and when the ack is lost it is the sole
      // source of the turn id the timeout path needs for its best-effort
      // turn/interrupt.
      // Only this thread's events are worth holding; a shared client's other
      // threads flow straight through, to be dropped.
      // An untagged error is thread-fatal and settles immediately — only
      // turn-tagged events wait for the ack to attribute them.
      const untaggedFatalError = event.method === "error" && !event.willRetry && !event.turnId;
      if (
        !turnStartSent ||
        ackReceived ||
        event.method === "turn/started" ||
        untaggedFatalError ||
        event.threadId !== threadId
      ) {
        attribute(event);
        return;
      }
      if (preAckNotifications.add(event)) return;
      // A server that floods events without ever acking turn/start is not
      // going to converge; fail the turn instead of buffering unboundedly.
      preAckNotifications.takeAll();
      listener?.fail(new CodexTurnError("Codex app-server flooded events without acknowledging turn/start"));
    },
  };
}
