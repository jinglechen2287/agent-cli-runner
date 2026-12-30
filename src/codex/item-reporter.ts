/**
 * The messages and tool calls of one turn, as run callbacks: which id a call
 * goes by, that each is reported once, and which message is the answer.
 * Shared by the app-server and `codex exec`, so that both tell a host the same
 * of the same items. What only one of them reports stays with it.
 */
import { createToolCallLedger } from "../tool-calls.js";
import type { AgentCallbacks } from "../types.js";
import { createCodexItemTracker, type ToldItem } from "./item-tracker.js";
import { toldCall, toolResult, toolUse } from "./items.js";
import type { CodexCallItem, CodexItem, CodexWebItem } from "./stream-items.js";

/** Whether an item is reported here, as a message or a tool call. The rest tell
 * a host nothing, or are for exec.ts or turn-events.ts to report in its own way. A new kind fails to compile until it is here. */
const REPORTED = {
  agentMessage: true,
  commandExecution: true,
  fileChange: true,
  mcpToolCall: true,
  dynamicToolCall: true,
  webSearch: true,
  todoList: false,
  reasoning: false,
  contextCompaction: false,
  collabAgentToolCall: false,
  plan: false,
  userMessage: false,
  unknown: false,
} as const satisfies Record<CodexItem["type"], boolean>;

type ReportedType = {
  [Type in CodexItem["type"]]: (typeof REPORTED)[Type] extends true ? Type : never;
}[CodexItem["type"]];
export type CodexReportedItem = Extract<CodexItem, { type: ReportedType }>;

export const isReportedItem = (item: CodexItem): item is CodexReportedItem => REPORTED[item.type];

/** Tells the host of tool calls, each use and each result once. */
export interface CodexCallReporter {
  toolUse(id: string, item: CodexCallItem): void;
  toolResult(id: string, item: CodexCallItem): void;
}

export function createCodexCallReporter(callbacks: AgentCallbacks): CodexCallReporter {
  const calls = createToolCallLedger();
  return {
    toolUse(id, item) {
      if (calls.use(id)) callbacks.onToolUse?.(toolUse(id, item));
    },
    toolResult(id, item) {
      if (calls.result(id)) callbacks.onToolResult?.(toolResult(id, item));
    },
  };
}

export interface CodexItemReporterOptions {
  callbacks: AgentCallbacks;
  calls: CodexCallReporter;
  /** Takes the web calls, to hand them to `calls` later. Without it they are reported at once. */
  onWebCall?: (id: string, item: CodexWebItem, completed: boolean) => void;
}

export interface CodexItemReporter {
  /** The last message the host was told of, as it was written. Last in the order
   * the turn wrote them, which isn't always the order the host heard them in. */
  readonly finalText: string;
  /** Report an item that an event told of. */
  report(item: CodexReportedItem, completed: boolean): void;
  /** Take a list of what the turn, now over, consists of. */
  listed(items: readonly CodexItem[]): void;
  /** Report the messages and calls of each list taken, in its order. `ended`:
   * whether a call has its result. The list's other items go to `other`. */
  reportListed(how: { ended: (item: CodexItem) => boolean; other: (item: CodexItem) => void }): void;
}

/** A message the host was told of. */
interface Said {
  id: string;
  text: string;
}

/** A list of the turn's items, still to be reported. */
interface Listing {
  items: readonly CodexItem[];
}

const isSaid = (entry: Said | Listing): entry is Said => "text" in entry;

/** Whether an item is a message that says something: a blank one is no answer. */
const isAnswer = (item: CodexItem): boolean => item.type === "agentMessage" && Boolean(item.text?.trim());

const toldItem = (item: CodexReportedItem): ToldItem =>
  item.type === "agentMessage" ? { id: item.id, kind: item.type, identity: item.text } : toldCall(item);

export function createCodexItemReporter({ callbacks, calls, onWebCall }: CodexItemReporterOptions): CodexItemReporter {
  /** The messages in the order the turn wrote them. A list has its place among
   * them from when it came: what only it has was written before the events that
   * followed it. */
  let order: Array<Said | Listing> = [];
  const lists: Listing[] = [];
  /** The messages that only the list has which is being reported. */
  let missed: Said[] | undefined;
  /** Which message or call each event and list is about. */
  const tracker = createCodexItemTracker();

  /** `hostId`: what the host knows an item of a list by. */
  const report = (item: CodexReportedItem, completed: boolean, hostId?: string): void => {
    // A blank message is no answer, and leaves the last that is.
    if (item.type === "agentMessage" && !(completed && isAnswer(item))) return;
    const told = toldItem(item);
    const id = hostId === undefined ? tracker.told(told, completed) : tracker.toldListed(hostId, told, completed);
    if (id === undefined) return;
    if (item.type === "agentMessage") {
      const { text } = item;
      if (!text) return;
      (missed ?? order).push({ id, text });
      callbacks.onAssistantText?.(text);
    } else if (item.type === "webSearch" && onWebCall) {
      onWebCall(id, item, completed);
    } else {
      calls.toolUse(id, item);
      if (completed) calls.toolResult(id, item);
    }
  };

  /** Put the messages with these ids in the order of the ids. Any other keeps its place. */
  const arrange = (ids: ReadonlySet<string>): void => {
    const messages = new Map(order.filter(isSaid).map((message) => [message.id, message]));
    const arranged = [...ids].flatMap((id) => messages.get(id) ?? []).values();
    order = order.map((entry) => (isSaid(entry) && ids.has(entry.id) ? (arranged.next().value ?? entry) : entry));
  };

  return {
    get finalText() {
      return order.filter(isSaid).at(-1)?.text ?? "";
    },
    report: (item, completed) => report(item, completed),
    listed(items) {
      const listing = { items };
      lists.push(listing);
      order.push(listing);
    },
    reportListed({ ended, other }) {
      for (const listing of lists.splice(0)) {
        const hostIds = tracker.listed(listing.items.filter(isReportedItem).map(toldItem));
        const ids = hostIds.values();
        const found: Said[] = [];
        missed = found;
        for (const item of listing.items) {
          if (isReportedItem(item)) report(item, ended(item), ids.next().value);
          else other(item);
        }
        missed = undefined;
        order = order.flatMap((entry) => (entry === listing ? found : entry));
        arrange(new Set(hostIds));
      }
    },
  };
}
