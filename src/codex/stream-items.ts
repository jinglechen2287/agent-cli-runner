/**
 * The items Codex reports, on app-server and `codex exec` alike, and the
 * decoder that makes them from whatever arrived. Both spellings of a name read
 * the same, and a field of the wrong type reads as absent.
 */
import {
  isRecord,
  normalizeSummary,
  optionalNumber,
  optionalRecord,
  optionalString,
  trimmedText,
} from "../internal.js";
import { planItem, toPlanItems } from "../plan-items.js";
import type { ToolPlanItem } from "../types.js";

export type Json = Record<string, unknown>;

interface ItemBase {
  id: string | undefined;
  /** The item as Codex wrote it, which hosts are handed. */
  raw: Json;
}

interface CallBase extends ItemBase {
  status: string | undefined;
  exitCode: number | undefined;
}

export interface CodexWebItem extends CallBase {
  type: "webSearch";
  action: "search" | "openPage" | "findInPage" | "other";
  url: string | undefined;
  /** What was looked for in the page. */
  pattern: string | undefined;
  /** What to call the search: its first query, on one line. Another may share it. */
  query: string | undefined;
  /** Every query in the action itself, each once. The item's own `query` isn't
   * one: Codex may write a summary of the action there. */
  queries: string[];
}

/** A tool call that both ways of running Codex report as an item. */
export type CodexCallItem =
  | (CallBase & { type: "commandExecution"; command: string | undefined })
  /** `paths` are the files edited, each once, in Codex's order. */
  | (CallBase & { type: "fileChange"; paths: string[] })
  | (CallBase & { type: "mcpToolCall"; server: string | undefined; tool: string | undefined; arguments: unknown })
  | (CallBase & { type: "dynamicToolCall"; tool: string | undefined; arguments: unknown })
  | CodexWebItem;

/** The model's to-do list, which only `codex exec` reports as an item. */
export type CodexTodoItem = ItemBase & { type: "todoList"; planItems: ToolPlanItem[] | undefined };

export interface CodexCollabItem extends ItemBase {
  type: "collabAgentToolCall";
  /** The call starts agents, rather than waiting on some or writing to them. */
  spawns: boolean;
  prompt: string | undefined;
  /** Every agent the call names, with what it says of each. */
  agents: Array<{ id: string; status: string | undefined; message: string | undefined }>;
}

export type CodexItem =
  | (ItemBase & { type: "userMessage" })
  | (ItemBase & { type: "reasoning" })
  | (ItemBase & { type: "plan" })
  | (ItemBase & { type: "contextCompaction" })
  | (ItemBase & { type: "agentMessage"; text: string | undefined })
  | CodexCallItem
  | CodexTodoItem
  | CodexCollabItem
  /** Any other, by the name Codex gives it. */
  | (ItemBase & { type: "unknown"; kind: string });

/** A name as app-server spells it: `codex exec` and older versions use snake case. */
export const camel = (name: string | undefined): string | undefined =>
  name?.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());

/** A field under either spelling of its name. */
export const either = (record: Json, name: string): unknown =>
  record[name] ?? record[name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)];

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function editedPaths(changes: unknown): string[] {
  return [
    ...new Set(
      list(changes).flatMap((change) => {
        const path = optionalString(optionalRecord(change)?.path);
        return path?.trim() ? [path] : [];
      }),
    ),
  ];
}

function webItem(raw: Json, call: CallBase): CodexWebItem {
  const action = optionalRecord(raw.action) ?? {};
  const kind = camel(trimmedText(action.type));
  const queries = list(action.queries);
  return {
    ...call,
    type: "webSearch",
    action: kind === "openPage" || kind === "findInPage" || kind === "other" ? kind : "search",
    url: trimmedText(action.url) ?? trimmedText(raw.url),
    pattern: trimmedText(action.pattern) ?? trimmedText(raw.pattern),
    query: [raw.query, action.query, ...queries].map(normalizeSummary).find((query) => query !== undefined),
    queries: [...new Set([...queries, action.query].map(trimmedText).filter((query) => query !== undefined))],
  };
}

function collabItem(raw: Json, base: ItemBase): CodexCollabItem {
  const states = optionalRecord(either(raw, "agentsStates")) ?? {};
  const receivers = list(either(raw, "receiverThreadIds")).filter((id) => typeof id === "string");
  return {
    ...base,
    type: "collabAgentToolCall",
    spawns: camel(trimmedText(raw.tool)) === "spawnAgent",
    prompt: trimmedText(raw.prompt),
    agents: [...new Set([...receivers, ...Object.keys(states)])].map((id) => {
      const state = optionalRecord(states[id]);
      return { id, status: camel(optionalString(state?.status)), message: trimmedText(state?.message) };
    }),
  };
}

const todoItems = (raw: Json): ToolPlanItem[] | undefined =>
  toPlanItems(Array.isArray(raw.items) ? raw.items : raw.plan, (entry) =>
    planItem(
      normalizeSummary(entry.text) ?? normalizeSummary(entry.step),
      typeof entry.completed === "boolean" ? (entry.completed ? "completed" : "pending") : entry.status,
    ),
  );

/** Read an item, or undefined for what is none: no object, or one of no kind. */
export function decodeCodexItem(raw: unknown): CodexItem | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = trimmedText(raw.type);
  if (!kind) return undefined;
  const base: ItemBase = { id: trimmedText(raw.id), raw };
  const call: CallBase = {
    ...base,
    status: trimmedText(raw.status),
    exitCode: optionalNumber(either(raw, "exitCode")),
  };
  const type = camel(kind);
  switch (type) {
    case "userMessage":
    case "reasoning":
    case "plan":
    case "contextCompaction":
      return { ...base, type };
    case "agentMessage":
      return { ...base, type, text: optionalString(raw.text) };
    case "commandExecution":
      return { ...call, type, command: trimmedText(raw.command) };
    case "fileChange":
      return { ...call, type, paths: editedPaths(raw.changes) };
    case "mcpToolCall":
      return { ...call, type, server: trimmedText(raw.server), tool: trimmedText(raw.tool), arguments: raw.arguments };
    case "dynamicToolCall":
      return { ...call, type, tool: trimmedText(raw.tool), arguments: raw.arguments };
    case "webSearch":
      return webItem(raw, call);
    case "todoList":
    case "planUpdate":
      return { ...base, type: "todoList", planItems: todoItems(raw) };
    case "collabAgentToolCall":
    case "collabToolCall":
      return collabItem(raw, base);
    default:
      return { ...base, type: "unknown", kind };
  }
}
