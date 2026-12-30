/**
 * Pure translators from Agent Client Protocol (ACP) `session/update` payloads
 * that every ACP provider shares: tool call state, permission options, plan
 * snapshots and usage. Provider-specific naming stays with each provider.
 */
import { isRecord, optionalRecord, optionalString } from "../internal.js";
import { planItem, planToolUse, toPlanItems } from "../plan-items.js";
import type { ToolResultInfo, ToolUseInfo } from "../types.js";
import { tokenUsage, toTokenCount, type TokenUsage } from "../usage.js";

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

/** What an agent writes, thinks, plans and does, which belongs to a run. */
export type AcpOutput =
  | { kind: "text"; text: string; messageId?: string }
  | { kind: "thought"; text: string }
  /** Word of a tool call, whose `fields` {@link mergeAcpToolCall} reads. `starts`:
   * the agent announces it. Without an id a call can't be followed. */
  | { kind: "tool"; id: string | undefined; starts: boolean; fields: Record<string, unknown> }
  /** `use` is undefined for an empty or malformed plan. */
  | { kind: "plan"; use: ToolUseInfo | undefined };

/** How full the context is. */
export interface AcpContext {
  used: number;
  /** The size of the window, when the agent says it. */
  size?: number;
}

/** One `session/update`, read once for every provider. */
export type AcpUpdate =
  | AcpOutput
  | { kind: "context"; context: AcpContext }
  | { kind: "settings"; configOptions: unknown }
  | { kind: "commands"; availableCommands: unknown }
  /** Whatever else a provider may know by its `name`. */
  | { kind: "other"; name: string; fields: Record<string, unknown> };

/** Read an update. A new kind belongs in {@link AcpUpdate}, so that every
 * provider's switch has to say what it does with it. */
export function readAcpUpdate(sessionId: string, update: Record<string, unknown>): AcpUpdate {
  const text = (): string => optionalString(optionalRecord(update.content)?.text) ?? "";
  const name = optionalString(update.sessionUpdate) ?? "";
  switch (name) {
    case "agent_message_chunk": {
      const messageId = optionalString(update.messageId);
      return { kind: "text", text: text(), ...(messageId ? { messageId } : {}) };
    }
    case "agent_thought_chunk":
      return { kind: "thought", text: text() };
    case "tool_call":
    case "tool_call_update":
      return { kind: "tool", id: optionalString(update.toolCallId), starts: name === "tool_call", fields: update };
    case "plan":
      return { kind: "plan", use: acpPlanToolUse(sessionId, update) };
    case "usage_update": {
      const { used, size } = update;
      // Without a count it measured nothing.
      if (typeof used !== "number") break;
      return { kind: "context", context: { used, ...(typeof size === "number" && size > 0 ? { size } : {}) } };
    }
    case "config_option_update":
      return { kind: "settings", configOptions: update.configOptions };
    case "available_commands_update":
      return { kind: "commands", availableCommands: update.availableCommands };
    default:
      break;
  }
  return { kind: "other", name, fields: update };
}

/** The update, if it is output. */
export function acpOutput(update: AcpUpdate): AcpOutput | undefined {
  switch (update.kind) {
    case "text":
    case "thought":
    case "tool":
    case "plan":
      return update;
    default:
      return undefined;
  }
}

/** Merge one `tool_call` / `tool_call_update` into the call's state. Answers
 * undefined for an update without a tool call id. */
export function mergeAcpToolCall(
  previous: AcpToolCall | undefined,
  update: Record<string, unknown>,
): AcpToolCall | undefined {
  const toolCallId = optionalString(update.toolCallId) ?? previous?.toolCallId;
  if (!toolCallId) return undefined;
  const next: AcpToolCall = { ...previous, toolCallId };
  const name = optionalString(update.name);
  if (name) next.name = name;
  const kind = optionalString(update.kind);
  if (kind) next.kind = kind;
  const title = optionalString(update.title);
  if (title) next.title = title;
  const status = optionalString(update.status);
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

/** The arguments of a call, wherever the agent put them. */
export function acpToolInput(call: AcpToolCall): Record<string, unknown> | undefined {
  return call.rawInput ?? call.args;
}

/** The first of the arguments `names` that a call has. */
export function acpToolField(call: AcpToolCall, names: readonly string[]): unknown {
  const values = acpToolInput(call);
  const name = values && names.find((each) => values[each] !== undefined);
  return name === undefined ? undefined : values?.[name];
}

/** Whether the agent has finished with this tool call, however it ended. */
export function isTerminalToolStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed";
}

/** A command's exit code, as agents spell it in a call's raw output. */
function outputExitCode(output: unknown): number | undefined {
  if (!isRecord(output)) return undefined;
  return [output.exitCode, output.exit_code].find((value) => typeof value === "number");
}

/** The result of a finished tool call, or undefined while it runs. A failed
 * call, or one with a nonzero exit code, is an error. Its content is the raw
 * output, or with `preferContent` the call's display content. */
export function acpToolResult(
  call: AcpToolCall,
  {
    exitCode = outputExitCode(call.rawOutput),
    preferContent = false,
  }: { exitCode?: number | undefined; preferContent?: boolean } = {},
): ToolResultInfo | undefined {
  if (!isTerminalToolStatus(call.status)) return undefined;
  const isError = call.status === "failed" || (exitCode !== undefined && exitCode !== 0);
  return {
    callId: call.toolCallId,
    content: preferContent ? (call.content ?? call.rawOutput) : (call.rawOutput ?? call.content),
    ...(isError ? { isError: true } : {}),
    ...(call.rawOutput !== undefined ? { structured: call.rawOutput } : {}),
  };
}

/** An ACP `plan` update as a TodoWrite snapshot, or undefined for an empty or
 * malformed plan. */
function acpPlanToolUse(sessionId: string, update: Record<string, unknown>): ToolUseInfo | undefined {
  const planItems = toPlanItems(update.entries, (entry) => planItem(entry.content, entry.status));
  if (!planItems) return undefined;
  return planToolUse(`${sessionId}:plan`, planItems, { entries: update.entries });
}

/** The context as a usage snapshot: occupancy and window only, since ACP
 * reports no per-request split there. */
export function acpUsage({ used, size }: AcpContext, model: string | undefined): TokenUsage {
  return tokenUsage(
    { contextTokens: toTokenCount(used), inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    model,
    size === undefined ? undefined : Math.round(size),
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
  const inputTokens = toTokenCount(usage.inputTokens);
  const cachedInputTokens = toTokenCount(usage.cachedReadTokens);
  return tokenUsage(
    {
      // Without a reading, what the turn read is the nearest there is to it.
      contextTokens: last?.contextTokens ?? inputTokens + cachedInputTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens: toTokenCount(usage.outputTokens) + thought,
    },
    last?.model ?? model,
    last?.contextWindow,
  );
}

/** The name every provider gives an MCP server's tool, `mcp__server__tool`.
 * Undefined when the parts are malformed, or could be read as another server's tool. */
export function mcpToolName(server: unknown, tool: unknown): string | undefined {
  const part = (value: unknown): value is string =>
    typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) && !value.includes("__");
  return part(server) && part(tool) && !server.endsWith("_") && !tool.startsWith("_")
    ? `mcp__${server}__${tool}`
    : undefined;
}

export function acpPaths(call: AcpToolCall, extra: unknown[] = []): string[] {
  const paths = [...(call.locations ?? []).map((location) => location.path), ...extra];
  return [...new Set(paths.filter((path): path is string => typeof path === "string" && !!path.trim()))];
}
