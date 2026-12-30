/**
 * One subagent of an agy session, and what each sighting in agy's files makes
 * of it. Pure: reading the files, the timers and telling the host are
 * subagents.ts's.
 */
import type { AgyChildState } from "./launches.js";
import type { BackgroundAgentInfo } from "../../types.js";

/** A subagent still missing from agy's files this long after its launch, or
 * after they stopped showing it, is given up on, so a changed file layout
 * cannot hold a turn forever. */
export const LOST_AGENT_MS = 120_000;

/** agy replies by itself when a subagent reports. Without a word of that for this
 * long the reply isn't coming, and the report alone ends the subagent. */
export const UNHEARD_REPORT_MS = 120_000;

export interface AgentState {
  info: BackgroundAgentInfo;
  /** Whether agy's files have shown it. */
  seen: boolean;
  /** When a read first missed one that had been seen, while it stays missing. */
  missingSince?: number;
  /** The end agy's files showed while the prompt still ran, as the host was
   * told of it. What the turn waits on doesn't change until agy answers. */
  preview?: BackgroundAgentInfo;
  /** When its report was first seen while its run is held for it. The subagent has
   * finished, but counts as running until agy has replied to that. */
  reportSeenAt?: number;
  /** Timestamp of the latest `send_message` its end already accounts for. */
  endedFollowUpAt?: number;
}

/** What to look for in a sighting. */
export type Sighting =
  /** While the prompt that launched it still runs: an end is only shown. */
  | "preview"
  /** While its run is held for it: a report waits for agy's own reply, which it
   * must not cut off, for as long as that may take. */
  | "held"
  /** Once agy has answered or replied: everything counts. */
  | "settled";

export interface Observed {
  state: AgentState;
  /** What the host is to hear, if anything changed. */
  told?: BackgroundAgentInfo;
}

const isRunning = ({ info }: AgentState): boolean => info.status === "running";

const latest = (state: AgentState, now: number): number =>
  Math.max(now, state.preview?.updatedAt ?? 0, state.info.updatedAt);

/** Without what only an ended subagent has. */
function asRunning(
  { endedAt: _endedAt, summary: _summary, ...info }: BackgroundAgentInfo,
  updatedAt: number,
): BackgroundAgentInfo {
  return { ...info, status: "running", updatedAt };
}

function endedInfo(state: AgentState, child: AgyChildState, now: number): BackgroundAgentInfo {
  const { info } = state;
  const status = child.state === "killed" ? "interrupted" : "completed";
  return {
    ...asRunning(info, latest(state, now)),
    status,
    ...(child.summary ? { summary: child.summary } : {}),
    endedAt: child.reportedAt ?? (info.status === status ? info.endedAt : undefined) ?? now,
  };
}

const sameEnd = (one: BackgroundAgentInfo, other: BackgroundAgentInfo): boolean =>
  one.status === other.status && one.summary === other.summary && one.endedAt === other.endedAt;

/** Whether the parent has written to it since the end already on record, so a
 * report that ages out of the inbox can't reopen one that has finished. */
const wokenSince = (state: AgentState, child: AgyChildState): boolean =>
  child.latestFollowUpAt !== undefined &&
  (state.endedFollowUpAt === undefined || child.latestFollowUpAt > state.endedFollowUpAt);

export function launchedAgent(info: BackgroundAgentInfo): AgentState {
  return { info, seen: false };
}

/** What agy's files show of a subagent: `child`, or nothing. */
export function observeAgent(
  state: AgentState,
  child: AgyChildState | undefined,
  sighting: Sighting,
  now: number,
): Observed {
  if (!child) {
    return { state: state.seen && state.missingSince === undefined ? { ...state, missingSince: now } : state };
  }
  const { missingSince: _missingSince, reportSeenAt, ...found } = state;
  const shown: AgentState = { ...found, seen: true };
  if (child.state === "running") {
    // A follow-up puts an ended one back to work, and takes back an end only shown.
    if ((isRunning(shown) && !shown.preview) || !wokenSince(shown, child)) return { state: shown };
    const { preview: _preview, endedFollowUpAt: _endedFollowUpAt, ...rest } = shown;
    const info = asRunning(shown.info, latest(shown, now));
    return { state: { ...rest, info }, told: info };
  }
  if (sighting === "held" && child.state !== "killed") {
    if (!isRunning(shown)) return { state: shown };
    const seenAt = reportSeenAt ?? now;
    if (now - seenAt < UNHEARD_REPORT_MS) return { state: { ...shown, reportSeenAt: seenAt } };
  }
  if (sighting === "preview" && !isRunning(shown)) return { state: shown };
  const { endedFollowUpAt: _endedFollowUpAt, ...open } = shown;
  const next: AgentState = {
    ...open,
    ...(child.latestFollowUpAt === undefined ? {} : { endedFollowUpAt: child.latestFollowUpAt }),
  };
  const ended = endedInfo(shown, child, now);
  if (sighting === "preview") {
    const known = shown.preview?.status === ended.status && shown.preview.summary === ended.summary;
    return known ? { state: next } : { state: { ...next, preview: ended }, told: ended };
  }
  const { preview: _preview, ...committed } = next;
  return sameEnd(shown.info, ended) ? { state: committed } : { state: { ...committed, info: ended }, told: ended };
}

/** Whether agy's files have shown nothing of a running subagent for too long. */
export function isLost(state: AgentState, now: number): boolean {
  const since = state.seen ? (state.missingSince ?? now) : state.info.startedAt;
  return isRunning(state) && now - since >= LOST_AGENT_MS;
}

export function failedAgent({ info, seen }: AgentState, now: number, error?: string): Observed {
  const failed: BackgroundAgentInfo = {
    ...info,
    status: "failed",
    ...(error ? { error } : {}),
    updatedAt: now,
    endedAt: now,
  };
  return { state: { info: failed, seen }, told: failed };
}

export function lostAgent(state: AgentState, now: number): Observed {
  return failedAgent(
    state,
    now,
    state.seen ? "agy's records of this subagent can no longer be read" : "agy left no record of this subagent",
  );
}

/** The session is over. One already shown as ended keeps that end: it was not cut short. */
export function interruptedAgent(state: AgentState, now: number): Observed {
  const info: BackgroundAgentInfo = state.preview
    ? { ...state.preview, updatedAt: now }
    : { ...state.info, status: "interrupted", updatedAt: now, endedAt: now };
  return { state: { ...state, info }, told: info };
}
