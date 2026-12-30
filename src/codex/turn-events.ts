/**
 * What a turn's notifications mean to the host: tools, web calls, reasoning,
 * compaction, plans, streamed text and usage, as run callbacks.
 */
import { planToolUse } from "../plan-items.js";
import type { AgentCallbacks, CompactionInfo } from "../types.js";
import type { TokenUsage } from "../usage.js";
import { createCodexAgentTracker } from "./agents.js";
import { createCodexCallReporter, createCodexItemReporter, isReportedItem } from "./item-reporter.js";
import { codexTokenUsage } from "./items.js";
import { camel, type CodexItem } from "./stream-items.js";
import type { OwnCodexEvent } from "./turn-gate.js";
import { createWebToolTracker } from "./web-tools.js";

export interface CodexTurnEventsOptions {
  callbacks: AgentCallbacks;
  compactionTrigger: CompactionInfo["trigger"];
  /** The model usage is counted for, which may only be known once the thread
   * opens. */
  model: () => string | undefined;
  /** Context window to assume when Codex reports none. */
  contextWindow: number | undefined;
}

/** An event that starts and settles nothing. */
export type CodexReportEvent = Exclude<OwnCodexEvent, { method: "turn/started" | "turn/completed" | "error" }>;

export interface CodexTurnEvents {
  /** The turn's last assistant message so far, as it was written. */
  readonly finalText: string;
  readonly latestUsage: TokenUsage | undefined;
  /** Report an event to the host, if it says anything a host is told. */
  report(event: CodexReportEvent): void;
  /** Take the items that the turn, now over, lists. Events that tell of them
   * may still follow, so what none told of is reported by {@link flush}. */
  listed(items: readonly CodexItem[]): void;
  /** Report what is still held as the turn ends: listed items that no event
   * told of, and web calls that wait for a page URL, with what is known.
   * `cutOff`: the turn didn't get to its end. */
  flush(how?: { cutOff?: boolean }): void;
}

/** Whether a call was still running as its turn ended, so that it has no result. */
const isRunning = (item: CodexItem): boolean => "status" in item && camel(item.status) === "inProgress";

export function createCodexTurnEvents({
  callbacks,
  compactionTrigger: trigger,
  model,
  contextWindow,
}: CodexTurnEventsOptions): CodexTurnEvents {
  let latestUsage: TokenUsage | undefined;
  /** The compaction under way, and what was measured since it started: Codex's
   * estimate of the compacted history. */
  let compaction: { estimate?: TokenUsage } | undefined;
  /** The items that are over, by id, so that one told of again is passed over.
   * Messages and calls aside, which `items` knows. */
  const ended = new Set<string>();
  /** The reasoning that has begun and not ended, by id. */
  const reasoning = new Set<string | undefined>();
  const calls = createCodexCallReporter(callbacks);
  const webTools = createWebToolTracker(calls);
  const items = createCodexItemReporter({ callbacks, calls, onWebCall: webTools.onWebItem });
  const agents = createCodexAgentTracker((agent) => {
    callbacks.onBackgroundAgentUpdate?.(agent);
  });

  const reportItem = (item: CodexItem, completed: boolean, occurredAt: number): void => {
    if (isReportedItem(item)) {
      items.report(item, completed);
      return;
    }
    if (item.id !== undefined) {
      if (ended.has(item.id)) return;
      if (completed) ended.add(item.id);
    }
    switch (item.type) {
      case "contextCompaction":
        // What was measured before it is out of date once it succeeds.
        if (completed) latestUsage = compaction?.estimate;
        compaction = completed ? undefined : {};
        if (completed) callbacks.onCompaction?.({ trigger });
        else callbacks.onCompactionStart?.({ trigger });
        return;
      case "reasoning":
        // Reported whether or not the model shares a summary; its text, when it does, streams as item/reasoning deltas.
        if (!completed) {
          reasoning.add(item.id);
          callbacks.onThinkingStart?.();
        } else if (reasoning.delete(item.id)) {
          callbacks.onThinkingEnd?.();
        }
        return;
      case "collabAgentToolCall":
        agents.update(item, occurredAt);
        return;
      // The to-do list comes as turn/plan/updated here.
      case "todoList":
      case "userMessage":
      case "plan":
      case "unknown":
        return;
      default:
        item satisfies never;
    }
  };

  return {
    get finalText() {
      return items.finalText;
    },
    get latestUsage() {
      return latestUsage;
    },
    report(event) {
      switch (event.method) {
        case "thread/tokenUsage/updated": {
          const usage = event.last && codexTokenUsage(event.last, model(), event.contextWindow ?? contextWindow);
          if (!usage) return;
          latestUsage = usage;
          if (compaction) compaction.estimate = usage;
          callbacks.onUsage?.(usage);
          return;
        }
        case "item/started":
        case "item/completed":
          if (event.item) reportItem(event.item, event.method === "item/completed", event.atMs ?? Date.now());
          return;
        case "item/agentMessage/delta": {
          const { delta } = event;
          if (delta) callbacks.onAssistantTextDelta?.(delta);
          return;
        }
        case "item/reasoning/delta": {
          const { delta } = event;
          if (delta) callbacks.onThinkingDelta?.(delta);
          return;
        }
        case "rawResponseItem/completed":
          if (event.item) webTools.onRawResponseItem(event.item);
          return;
        case "turn/plan/updated": {
          const { turnId, planItems, raw } = event;
          if (planItems) callbacks.onToolUse?.(planToolUse(`${turnId}:plan`, planItems, raw));
          return;
        }
        default:
          event satisfies never;
      }
    },
    listed: items.listed,
    flush({ cutOff = false } = {}) {
      // What the turn was still thinking about has no end.
      if (cutOff) reasoning.clear();
      items.reportListed({
        ended: (item) => !isRunning(item),
        other(item) {
          // Without an id it can't be told from one reported.
          if (item.id !== undefined) reportItem(item, !isRunning(item), Date.now());
        },
      });
      webTools.flush();
    },
  };
}
