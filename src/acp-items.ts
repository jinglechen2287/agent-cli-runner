/**
 * Pure translators from Agent Client Protocol (ACP) `session/update` payloads
 * that every ACP provider shares: tool call state, permission options, plan
 * snapshots and usage. Provider-specific naming stays with each provider.
 */
import {
  isRecord,
  planToolUse,
  planItem,
  toPlanItems,
  toTokenCount,
} from "./internal.js";
import type { ToolResultInfo, ToolUseInfo } from "./types.js";
import { tokenUsage, type TokenUsage } from "./usage.js";

/** A tool call as the updates so far describe it: `tool_call` and every
 * `tool_call_update` merged, later fields winning. */
export interface AcpToolCall {
  toolCallId: string;
  name?: string;
  kind?: string;
  title?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  args?: Record<string, unknown>;
  rawOutput?: unknown;
  content?: unknown;
  locations?: Array<Record<string, unknown>>;
  meta?: Record<string, unknown>;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Extract the text payload of an ACP `agent_message_chunk` or
 * `agent_thought_chunk` update, or `""` when absent. */
export function acpChunkText(update: Record<string, unknown>): string {
  const content = isRecord(update.content) ? update.content : undefined;
  return typeof content?.text === "string" ? content.text : "";
}

/** Merge one `tool_call` / `tool_call_update` into the call's state. Answers
 * undefined for an update without a tool call id. */
export function mergeAcpToolCall(
  previous: AcpToolCall | undefined,
  update: Record<string, unknown>,
): AcpToolCall | undefined {
  const toolCallId = text(update.toolCallId) ?? previous?.toolCallId;
  if (!toolCallId) return undefined;
  const next: AcpToolCall = { ...previous, toolCallId };
  const name = text(update.name);
  if (name) next.name = name;
  const kind = text(update.kind);
  if (kind) next.kind = kind;
  const title = text(update.title);
  if (title) next.title = title;
  const status = text(update.status);
  if (status) next.status = status;
  if (isRecord(update.rawInput)) next.rawInput = update.rawInput;
  if (isRecord(update.args)) next.args = update.args;
  // ACP's null leaves a field as it was, like an omitted one.
  if (update.rawOutput !== undefined && update.rawOutput !== null) next.rawOutput = update.rawOutput;
  if (update.content !== undefined && update.content !== null) next.content = update.content;
  if (Array.isArray(update.locations)) next.locations = update.locations.filter(isRecord);
  if (isRecord(update._meta)) next.meta = update._meta;
  return next;
}

/** Whether the agent has finished with this tool call, however it ended. */
export function isTerminalToolStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed";
}

/** The result of a finished tool call, or undefined while it runs. A failed
 * call, or one whose `exitCode` is nonzero, is an error. Its content is the
 * raw output, or with `preferContent` the call's display content. */
export function acpToolResult(
  call: AcpToolCall,
  exitCode?: number,
  { preferContent = false }: { preferContent?: boolean } = {},
): ToolResultInfo | undefined {
  if (!isTerminalToolStatus(call.status)) return undefined;
  const isError = call.status === "failed" || (exitCode !== undefined && exitCode !== 0);
  return {
    callId: call.toolCallId,
    content: preferContent ? call.content ?? call.rawOutput : call.rawOutput ?? call.content,
    ...(isError ? { isError: true } : {}),
    ...(call.rawOutput !== undefined ? { structured: call.rawOutput } : {}),
  };
}

/** An ACP `plan` update as a TodoWrite snapshot, or undefined for an empty or
 * malformed plan. */
export function acpPlanToolUse(sessionId: string, update: Record<string, unknown>): ToolUseInfo | undefined {
  const planItems = toPlanItems(update.entries, (entry) => planItem(entry.content, entry.status));
  if (!planItems) return undefined;
  return planToolUse(`${sessionId}:plan`, planItems, { entries: update.entries });
}

/** A `usage_update` as a context-usage snapshot: occupancy and window only,
 * since ACP reports no per-request split there. */
export function acpUsage(update: Record<string, unknown>, model: string | undefined): TokenUsage {
  const size = typeof update.size === "number" && update.size > 0 ? Math.round(update.size) : undefined;
  return tokenUsage(
    { contextTokens: toTokenCount(update.used), inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    model,
    size,
  );
}

/** The turn's last snapshot, with the counts the prompt response reported.
 * Input excludes cached reads. `addThoughtTokens` is for an agent whose
 * output count leaves its thought tokens out. */
export function acpFinalUsage(
  last: TokenUsage | undefined,
  usage: unknown,
  model: string | undefined,
  { addThoughtTokens = false }: { addThoughtTokens?: boolean } = {},
): TokenUsage | undefined {
  if (!isRecord(usage)) return last;
  const thought = addThoughtTokens ? toTokenCount(usage.thoughtTokens) : 0;
  return tokenUsage(
    {
      contextTokens: last?.contextTokens ?? 0,
      inputTokens: toTokenCount(usage.inputTokens),
      cachedInputTokens: toTokenCount(usage.cachedReadTokens),
      outputTokens: toTokenCount(usage.outputTokens) + thought,
    },
    last?.model ?? model,
    last?.contextWindow,
  );
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

/** The id of the option of `kind`, falling back from an "always" kind to its
 * "once" kind, or undefined when neither is offered. */
export function pickPermissionOption(
  options: readonly AcpPermissionOption[],
  kind: string,
): string | undefined {
  const find = (wanted: string) => options.find((option) => option.kind === wanted)?.optionId;
  const fallback = kind === "allow_always" ? "allow_once" : kind === "reject_always" ? "reject_once" : undefined;
  return find(kind) ?? (fallback ? find(fallback) : undefined);
}

/** The options of a permission request, as far as they are well formed. */
export function permissionOptions(value: unknown): AcpPermissionOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option) => {
    if (!isRecord(option) || typeof option.optionId !== "string") return [];
    return [{
      optionId: option.optionId,
      ...(typeof option.name === "string" ? { name: option.name } : {}),
      ...(typeof option.kind === "string" ? { kind: option.kind } : {}),
    }];
  });
}

/** Do not let an ambiguous or malformed name masquerade as a different server's tool. */
export function mcpToolName(server: unknown, tool: unknown): string | undefined {
  const part = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) && !value.includes("__");
  return part(server) && part(tool) && !server.endsWith("_") && !tool.startsWith("_") ? `mcp__${server}__${tool}` : undefined;
}

export function acpPaths(call: AcpToolCall, extra: unknown[] = []): string[] {
  const paths = [...(call.locations ?? []).map(location => location.path), ...extra];
  return [...new Set(paths.filter((path): path is string => typeof path === "string" && !!path.trim()))];
}
