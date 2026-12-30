/**
 * The subagents an OpenCode session has started. Each runs in a child session
 * of its own, which OpenCode reports without always saying which `subagent`
 * call started it: a call names its child only once it finishes. Until then a
 * child is matched to the calls still waiting, in launch order, and what it
 * does is held back while that match is a guess.
 */
import { createBacklog, type Backlog } from "../backlog.js";
import { isTerminalAgentStatus } from "../background-agents.js";
import { isRecord } from "../internal.js";
import type { BackgroundAgentInfo, BackgroundAgentStatus } from "../types.js";

/** How much of what a child does is held back until its parent call is known. */
const DEFERRED_LIMITS = { maxEntries: 1_000, maxSize: 16 * 1024 * 1024 };

const CHILD_SESSION_META = "opencode/child-session";

/** The child session OpenCode tagged an update or a tool call with. */
export function childMeta(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const meta = isRecord(value._meta) ? value._meta[CHILD_SESSION_META] : undefined;
  return isRecord(meta) ? meta : undefined;
}

/** A child and its parent can use the same ACP call id, so calls are kept per
 * session. The public id stays as the provider sent it. */
export const callKey = (owner: string, id: string): string => JSON.stringify([owner, id]);

export interface OpencodeChild {
  info: BackgroundAgentInfo;
  parentSessionId: string;
  /** Its parent call is known for sure: the call named it, or it was the
   * only call waiting. Until then its tool updates wait in `deferred`, so
   * none goes out tied to a guess. */
  confirmed: boolean;
  deferred: Backlog<Record<string, unknown>>;
  /** A call has given it more work, and its status is still that of the work before. */
  assigned: boolean;
  /** When it last set to work, counted over all the children. */
  begun: number;
}

/** What a `subagent` call says about the child it launches. */
export type LaunchDetails = Pick<BackgroundAgentInfo, "agentType" | "description">;

export interface OpencodeChildren {
  get(sessionId: string): OpencodeChild | undefined;
  /** A subagent still runs: one that reported in and has not ended, one its
   * call named that has not reported in yet, or one that was given more work. */
  active(): boolean;
  /** Those subagents, as a diagnostic names them. */
  describeActive(): string[];
  /** Mark every running subagent as cut short. */
  interrupt(): void;
  /** What a `subagent` call of `owner`'s says so far about the child it launches. */
  describeLaunch(owner: string, callId: string, details: LaunchDetails): void;
  /** Such a call has started and names no child yet. */
  awaitChild(owner: string, callId: string): void;
  /** Such a call sends more work to a child that is already there. */
  followsUp(owner: string, callId: string): void;
  /** Such a call has finished, and left the child at work in the background.
   * One that this process never heard of isn't waited for: OpenCode sends no updates for it. */
  assigned(owner: string, callId: string, childId: string): void;
  /** Such a call failed, so no child of its own will come. One that was matched
   * to it by guess is matched to the next that waits. */
  launchFailed(owner: string, callId: string): void;
  /** No more of what a child does can be held back: go by the match there is.
   * Answers what was held. */
  settleFor(child: OpencodeChild): HeldUpdates | undefined;
  /** A finished `subagent` call named its child. Answers the updates that
   * were held back until that was known. */
  name(owner: string, callId: string, childId: string): HeldUpdates | undefined;
  /** The child an update is about, made known by its first one. */
  reported(params: Record<string, unknown>): { child: OpencodeChild; isNew: boolean } | undefined;
  /** Take in the status OpenCode reports of a child. Answers whether it is news. */
  setStatus(child: OpencodeChild, status: BackgroundAgentStatus): boolean;
  /** The turn is over, and its unmatched calls are forgotten. Answers the
   * updates still held back, to go out with the best guess there is. */
  endTurn(): HeldUpdates[];
}

/** Tool updates of a child, held back while its parent call was a guess. */
export interface HeldUpdates {
  child: OpencodeChild;
  updates: Array<Record<string, unknown>>;
}

export interface OpencodeChildrenOptions {
  /** The session's own id: the parent of a child that names none. */
  sessionId: () => string;
  /** Tell the host where a subagent stands. */
  emit: (info: BackgroundAgentInfo) => void;
}

/** What is known of a `subagent` call. */
interface Launch {
  details: LaunchDetails;
  followUp: boolean;
  /** How often a child had set to work when the call was first heard of. */
  since: number;
}

const running = (child: OpencodeChild): boolean => child.assigned || !isTerminalAgentStatus(child.info.status);

export function createOpencodeChildren(options: OpencodeChildrenOptions): OpencodeChildren {
  const children = new Map<string, OpencodeChild>();
  /** `subagent` calls not yet tied to a child session, per session that made them. */
  const waiting = new Map<string, string[]>();
  /** Child sessions a finished call named before the child showed up. */
  const named = new Map<string, { callId: string; details: LaunchDetails }>();
  /** This turn's `subagent` calls, per session that made them and call id. */
  const launches = new Map<string, Launch>();
  /** How often a child has set to work. */
  let begun = 0;
  const launchOf = (owner: string, callId: string): Launch =>
    launches.get(callKey(owner, callId)) ?? { details: {}, followUp: false, since: begun };
  const noteLaunch = (owner: string, callId: string, known: Partial<Launch>): void => {
    launches.set(callKey(owner, callId), { ...launchOf(owner, callId), ...known });
  };

  const emit = (child: OpencodeChild): void => options.emit({ ...child.info });

  const confirm = (child: OpencodeChild): HeldUpdates | undefined => {
    if (child.confirmed) return undefined;
    child.confirmed = true;
    return { child, updates: child.deferred.takeAll() };
  };

  const stopAwaiting = (owner: string, callId: string): void => {
    const queue = waiting.get(owner);
    const index = queue?.indexOf(callId) ?? -1;
    if (queue && index >= 0) queue.splice(index, 1);
  };

  const unreported = (): string[] => [...named.keys()].filter((id) => !children.has(id));

  const create = (id: string, params: Record<string, unknown>): OpencodeChild => {
    const parentSessionId = typeof params.parentSessionId === "string" ? params.parentSessionId : options.sessionId();
    const launch = named.get(id);
    const queue = waiting.get(parentSessionId) ?? [];
    // One call waiting is certain only if no earlier child took a guess.
    const guessing = [...children.values()].some(
      (other) => !other.confirmed && other.parentSessionId === parentSessionId,
    );
    const onlyCandidate = queue.length === 1 && !guessing;
    const callId = launch?.callId ?? queue.shift();
    if (launch) {
      stopAwaiting(parentSessionId, launch.callId);
      named.delete(id);
    }
    const details = launch?.details ?? (callId ? launchOf(parentSessionId, callId).details : {});
    const now = Date.now();
    return {
      parentSessionId,
      confirmed: launch !== undefined || onlyCandidate || callId === undefined,
      deferred: createBacklog(DEFERRED_LIMITS),
      assigned: false,
      begun: ++begun,
      info: {
        id,
        provider: "opencode",
        ...(callId ? { parentToolCallId: callId } : {}),
        ...details,
        ...(typeof params.title === "string" ? { description: params.title } : {}),
        status: "pending",
        startedAt: now,
        updatedAt: now,
      },
    };
  };

  return {
    get: (sessionId) => children.get(sessionId),
    active: () => [...children.values()].some(running) || unreported().length > 0,
    describeActive() {
      const reported = [...children.values()]
        .filter(running)
        .map((child) => `${child.info.id}(${child.assigned ? "given more work" : child.info.status})`);
      return [
        reported.length ? `active children: ${reported.join(", ")}` : "",
        unreported().length ? `unconfirmed children: ${unreported().join(", ")}` : "",
      ].filter(Boolean);
    },
    interrupt() {
      const now = Date.now();
      for (const child of children.values()) {
        if (!running(child)) continue;
        child.assigned = false;
        child.info = { ...child.info, status: "interrupted", updatedAt: now, endedAt: now };
        emit(child);
      }
    },
    awaitChild(owner, callId) {
      waiting.set(owner, [...(waiting.get(owner) ?? []), callId]);
    },
    describeLaunch: (owner, callId, details) => noteLaunch(owner, callId, { details }),
    followsUp(owner, callId) {
      noteLaunch(owner, callId, { followUp: true });
      stopAwaiting(owner, callId);
    },
    assigned(owner, callId, childId) {
      const child = children.get(childId);
      // It may have reported this work already, before the call's result came.
      if (child && !running(child) && child.begun <= launchOf(owner, callId).since) child.assigned = true;
    },
    launchFailed(owner, callId) {
      stopAwaiting(owner, callId);
      for (const child of children.values()) {
        if (child.confirmed || child.parentSessionId !== owner || child.info.parentToolCallId !== callId) continue;
        const { parentToolCallId: _failed, agentType: _type, ...info } = child.info;
        const next = waiting.get(owner)?.shift();
        child.info = next === undefined ? info : { ...info, ...launchOf(owner, next).details, parentToolCallId: next };
        emit(child);
      }
    },
    settleFor: confirm,
    name(owner, callId, childId) {
      stopAwaiting(owner, callId);
      const existing = children.get(childId);
      if (!existing) {
        named.set(childId, { callId, details: launchOf(owner, callId).details });
        return undefined;
      }
      const guessed = existing.info.parentToolCallId;
      if (guessed !== callId) {
        existing.info = { ...existing.info, ...launchOf(owner, callId).details, parentToolCallId: callId };
        // The call it was guessed against goes back to wait for its own child, unless it targeted an existing child.
        const taken = [...children.values()].some(
          (child) => child.parentSessionId === owner && child.info.parentToolCallId === guessed,
        );
        if (guessed && !taken && !launchOf(owner, guessed).followUp) {
          waiting.set(owner, [guessed, ...(waiting.get(owner) ?? [])]);
        }
        emit(existing);
      }
      return confirm(existing);
    },
    reported(params) {
      const id = params.childSessionId;
      if (typeof id !== "string") return undefined;
      const known = children.get(id);
      if (known) return { child: known, isNew: false };
      const child = create(id, params);
      children.set(id, child);
      return { child, isNew: true };
    },
    setStatus(child, status) {
      // The same status again is no news, unless it is of other work.
      if (status === child.info.status && !child.assigned) return false;
      if (isTerminalAgentStatus(child.info.status) && !isTerminalAgentStatus(status)) child.begun = ++begun;
      child.assigned = false;
      const now = Date.now();
      const { endedAt: _priorEndedAt, ...base } = child.info;
      child.info = { ...base, status, updatedAt: now, ...(isTerminalAgentStatus(status) ? { endedAt: now } : {}) };
      emit(child);
      return true;
    },
    endTurn() {
      const held = [...children.values()].flatMap((child) => confirm(child) ?? []);
      named.clear();
      waiting.clear();
      launches.clear();
      return held;
    },
  };
}
