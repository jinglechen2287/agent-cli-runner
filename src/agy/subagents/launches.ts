/**
 * What the messages agy's agents leave in each other's inboxes say of a
 * subagent: who launched it, what it reported, and which of its launches each
 * report is of. Pure: child-inboxes.ts and children.ts read the files.
 */
import { isRecord } from "../../internal.js";
import { isAgyId } from "../paths.js";

type Message = Record<string, unknown>;

export interface AgyChildState {
  childId: string;
  /** `reported`: the subagent has sent the parent at least one message. */
  state: "running" | "reported" | "killed";
  /** The subagent's newest report. */
  summary?: string;
  reportedAt?: number;
  /** Timestamp of the newest parent `send_message` in this launch's span. */
  latestFollowUpAt?: number;
}

/** When a message was sent, or undefined for one that doesn't say. */
export function sentAt({ timestamp }: Message): number | undefined {
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(at) ? undefined : at;
}

/** Oldest first. One of unknown time comes before all others. */
const byTime = (one: { at: number | undefined }, other: { at: number | undefined }): number =>
  (one.at ?? 0) - (other.at ?? 0);

const LAUNCH_TOOL_NAMES = new Set(["invoke_subagent", "start_subagent"]);

/** The tool call of the sender's that sent a message. */
export function sendingCall(message: Message): { id: string; name?: string } | undefined {
  const tool = isRecord(message.sourceMetadata) ? message.sourceMetadata.tool : undefined;
  const toolCall = isRecord(tool) ? tool.toolCall : undefined;
  if (!isRecord(toolCall) || typeof toolCall.id !== "string") return undefined;
  return typeof toolCall.name === "string" ? { id: toolCall.id, name: toolCall.name } : { id: toolCall.id };
}

/** Whether `message`, in a subagent's inbox, is `parentId` launching it. */
export function isLaunch(message: Message, parentId: string): boolean {
  if (message.sender !== parentId) return false;
  const toolCall = sendingCall(message);
  return toolCall !== undefined && (toolCall.name === undefined || LAUNCH_TOOL_NAMES.has(toolCall.name));
}

/** The conversation a subagent's record is of. */
export function childIdOf(record: Message): string | undefined {
  const id = record.conversationId;
  return typeof id === "string" && isAgyId(id) ? id : undefined;
}

export interface ChildEvent {
  kind: "report" | "idle" | "canceled";
  content: string;
  at: number | undefined;
}

/** agy's own words of a subagent, in a message from "system". The id is quoted in some versions. */
const IDLE_NOTICE = /^Subagent ([\w-]+) has gone idle\.\s*(?:This was the subagent's most recent response:\s*)?/;
const CANCEL_NOTICE = /^Subagent (?:"([\w-]+)"|([\w-]+)) has been explicitly canceled/;

/** The subagent a message in the parent's inbox is from or about, and what it
 * says of it, if it is a report, idle notice, or explicit user-cancel notice.
 * agy 1.5 sends any of the three. */
export function childEvent(message: Message): { childId: string; event: ChildEvent } | undefined {
  const { sender, content } = message;
  if (typeof sender !== "string" || typeof content !== "string") return undefined;
  const at = sentAt(message);
  if (sender !== "system") return { childId: sender, event: { kind: "report", content, at } };
  const idle = IDLE_NOTICE.exec(content);
  if (idle?.[1])
    return { childId: idle[1], event: { kind: "idle", content: content.slice(idle[0].length).trim(), at } };
  const canceled = CANCEL_NOTICE.exec(content);
  const childId = canceled?.[1] ?? canceled?.[2];
  return childId === undefined ? undefined : { childId, event: { kind: "canceled", content: "", at } };
}

/** What is known of a subagent, to tell where each of its launches stands. */
export interface ChildHistory {
  /** When each of its launches was sent, by tool call id. */
  launches: ReadonlyMap<string, number | undefined>;
  /** When the parent sent it each `send_message`. */
  followUps: ReadonlySet<number>;
  /** agy's record says it was killed. */
  killed: boolean;
}

/** Where a launch stands. */
export type LaunchState = Pick<AgyChildState, "state" | "summary" | "reportedAt" | "latestFollowUpAt">;

/** The latest event of each kind, and of all. */
type Latest = Partial<Record<ChildEvent["kind"] | "any", ChildEvent>>;

const note = (latest: Latest, event: ChildEvent): void => {
  latest[event.kind] = event;
  latest.any = event;
};

/** Where each launch of a subagent stands. One can be launched again: each
 * launch owns the reports sent from its own message, or from its latest
 * follow-up `send_message`, up to the next launch. A launch of unknown time
 * leaves its side of a span open, and an event of unknown time falls in every
 * span, before all others. The launches, follow-ups and events are gone
 * through once, side by side, since there can be many of each. */
export function launchStates(
  { launches, followUps, killed }: ChildHistory,
  events: readonly ChildEvent[],
): Map<string, LaunchState> {
  const inOrder = [...launches].map(([id, at]) => ({ id, at })).sort(byTime);
  const spans = inOrder.map(({ id, at }, index) => ({
    id,
    from: at ?? Number.NEGATIVE_INFINITY,
    until: inOrder[index + 1]?.at ?? Number.POSITIVE_INFINITY,
    isNewest: index === inOrder.length - 1,
  }));
  const untimed: Latest = {};
  const timed: Array<{ at: number; event: ChildEvent }> = [];
  for (const event of events) {
    const { at } = event;
    if (at === undefined) note(untimed, event);
    else timed.push({ at, event });
  }
  timed.sort(byTime);
  const followedUp = [...followUps].sort((one, other) => one - other);

  // What came last before the end of the span that is looked at.
  const latest: Latest = {};
  let latestFollowUp: number | undefined;
  let nextEvent = 0;
  let nextFollowUp = 0;
  const states = new Map<string, LaunchState>(inOrder.map(({ id }) => [id, { state: "running" }]));
  // One with an open end takes in all there is, so it comes last here.
  for (const { id, from, until, isNewest } of spans.sort((one, other) =>
    one.until < other.until ? -1 : Number(one.until > other.until),
  )) {
    for (let next = timed[nextEvent]; next && next.at < until; next = timed[nextEvent]) {
      note(latest, next.event);
      nextEvent += 1;
    }
    for (let next = followedUp[nextFollowUp]; next !== undefined && next < until; next = followedUp[nextFollowUp]) {
      latestFollowUp = next;
      nextFollowUp += 1;
    }
    const followUp = latestFollowUp !== undefined && latestFollowUp >= from ? latestFollowUp : undefined;
    const own = (kind: keyof Latest): ChildEvent | undefined => {
      const event = latest[kind];
      return event?.at !== undefined && event.at >= (followUp ?? from) ? event : untimed[kind];
    };
    // The child's own words win; agy's idle notice stands in without them.
    const report = own("report") ?? own("idle");
    const last = own("any");
    const canceled = last?.kind === "canceled";
    // A kill applies to the child's newest launch; a trailing cancel notice
    // ends the launch in its current span even while the record stays ALIVE.
    const reportedAt = canceled ? last.at : report?.at;
    states.set(id, {
      state: canceled || (killed && isNewest) ? "killed" : report ? "reported" : "running",
      ...(report ? { summary: report.content } : {}),
      ...(reportedAt !== undefined ? { reportedAt } : {}),
      ...(followUp !== undefined ? { latestFollowUpAt: followUp } : {}),
    });
  }
  return states;
}
