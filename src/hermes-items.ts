/**
 * Hermes's tool calls and token counts in this library's shapes. Pure: the
 * session feeds them the merged ACP state.
 */
import { acpToolResult, type AcpToolCall } from "./acp-items.js";
import { isRecord, toTokenCount } from "./internal.js";
import type { ToolResultInfo, ToolUseInfo } from "./types.js";
import { tokenUsage, type TokenUsage } from "./usage.js";

/** Hermes's own tools under the names the other providers use. */
const TOOL_NAMES: Readonly<Record<string, string>> = {
  terminal: "Bash",
  read_file: "Read",
  search_files: "Grep",
  web_search: "WebSearch",
  web_extract: "WebFetch",
  write_file: "Write",
  patch: "Edit",
  delegate_task: "Task",
  todo: "TodoWrite",
};

/** Hermes's tool-search bridge: the real tool is the first call it carries. */
const BRIDGE = "tool_call";
const MAX_TOOL_NAME = 64;

/** Hermes's rule for a name part: anything outside `[A-Za-z0-9_]` becomes `_`. */
function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9_]/g, "_");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The tool's own name: the first word of Hermes's `<tool>: <preview>`
 * title (older titles add a variant, as in `patch (replace): <path>`). */
function rawName(call: AcpToolCall): string {
  const title = call.title ?? call.name ?? "";
  const colon = title.indexOf(":");
  return (colon >= 0 ? title.slice(0, colon) : title).trim().split(/\s+/)[0] ?? "";
}

/** The `<preview>` part of Hermes's title, when it has one. */
function preview(call: AcpToolCall): string | undefined {
  const title = call.title ?? "";
  const colon = title.indexOf(":");
  const text = colon >= 0 ? title.slice(colon + 1).trim() : "";
  return text || undefined;
}

/**
 * A Hermes tool call's name in this library's vocabulary.
 *
 * `servers` are the names of the MCP servers the session passed. Hermes
 * renames each to `editor_<sanitized name>_<8 hex>`, so its tools reach the
 * model as `mcp__editor_<name>_<hex>__<tool>`; they are reported as
 * `mcp__<name>__<tool>`, the form Claude and Codex use. A name Hermes cut to
 * 64 characters (it adds a hash of the full name) is left as Hermes sent it.
 */
export function hermesToolName(call: AcpToolCall, servers: readonly string[] = []): string {
  let name = rawName(call);
  if (name === BRIDGE) {
    const calls = call.rawInput?.calls;
    const first = Array.isArray(calls) ? calls[0] : undefined;
    if (isRecord(first) && typeof first.name === "string" && first.name) name = first.name;
  }
  const mapped = Object.hasOwn(TOOL_NAMES, name) ? TOOL_NAMES[name] : undefined;
  if (mapped) return mapped;
  if (name.startsWith("mcp__editor_") && !(name.length === MAX_TOOL_NAME && /_[0-9a-f]{8}$/.test(name))) {
    for (const server of servers) {
      const match = new RegExp(`^mcp__editor_${escapeRegExp(sanitize(server))}_[0-9a-f]{8}__(.+)$`).exec(name);
      if (match) return `mcp__${server}__${match[1]}`;
    }
  }
  return name;
}

/** Whether a tool call id is one of Hermes's permission cards (a dangerous
 * command, an edit, a model switch) rather than a tool. Hermes closes each
 * card with a `tool_call_update` it never opened. */
export function isPermissionCardId(id: string): boolean {
  return cardName(id) !== undefined;
}

/** The files a call or permission card names: its locations and the paths
 * of its diffs. */
export function hermesPaths(call: AcpToolCall): string[] {
  const paths = new Set<string>();
  for (const location of call.locations ?? []) {
    if (typeof location.path === "string" && location.path) paths.add(location.path);
  }
  if (Array.isArray(call.content)) {
    for (const block of call.content) {
      if (isRecord(block) && block.type === "diff" && typeof block.path === "string" && block.path) {
        // A multi-file patch names its files in one comma-joined path.
        for (const path of block.path.split(",")) if (path.trim()) paths.add(path.trim());
      }
    }
  }
  return [...paths];
}

/** What each kind of permission card asks about. */
function cardName(id: string): string | undefined {
  if (id.startsWith("edit-approval-")) return "Edit";
  if (id.startsWith("perm-check-")) return "Bash";
  if (id.startsWith("model-confirm-")) return "ModelSwitch";
  if (id.startsWith("clarify-")) return "Question";
  return undefined;
}

export function hermesToolUse(call: AcpToolCall, servers: readonly string[] = []): ToolUseInfo {
  const card = cardName(call.toolCallId);
  // A card's whole title says what it asks ("Approve edit: <path>",
  // "Expensive Model Warning", "<why>: <command>").
  const summary = (card ? call.title : preview(call)) ?? hermesPaths(call)[0];
  return {
    callId: call.toolCallId,
    name: card ?? hermesToolName(call, servers),
    ...(summary ? { summary } : {}),
    ...(call.rawInput ? { input: call.rawInput } : {}),
  };
}

export function hermesToolResult(call: AcpToolCall): ToolResultInfo | undefined {
  return acpToolResult(call, undefined, { preferContent: call.rawOutput === undefined });
}

/** Hermes's running token totals, as a prompt's response reports them. Input
 * is fresh (uncached) input, cache writes included. */
export interface HermesUsageTotals {
  inputTokens: number;
  cachedReadTokens: number;
  outputTokens: number;
}

/** The totals in a prompt response's `usage`, or undefined without them.
 * Hermes leaves cache writes out of `inputTokens` but counts them in
 * `totalTokens`, so fresh input is what the total leaves over. A cancelled
 * prompt answers all zeros, which are no totals. */
export function hermesUsageTotals(usage: unknown): HermesUsageTotals | undefined {
  if (!isRecord(usage)) return undefined;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return undefined;
  const cachedReadTokens = toTokenCount(usage.cachedReadTokens);
  const outputTokens = toTokenCount(usage.outputTokens);
  const total = toTokenCount(usage.totalTokens);
  const inputTokens = Math.max(toTokenCount(usage.inputTokens), total - cachedReadTokens - outputTokens);
  if (inputTokens + cachedReadTokens + outputTokens === 0) return undefined;
  return { inputTokens, cachedReadTokens, outputTokens };
}

/** The context occupancy a `usage_update` reported. */
export interface HermesContext {
  used: number;
  size?: number;
}

/** A turn's requests each read the whole context, so its prompt tokens are
 * at least most of the context it ends with. */
const CONTEXT_READ_SHARE = 0.9;

/**
 * One turn's usage from Hermes's running totals. Hermes counts from zero
 * again whenever it rebuilds the session's agent (a model or effort change),
 * and then the totals are this turn's own. A restart shows as a total that
 * went down, or as a difference too small to have read the turn's context
 * once. Without a starting total (the first turn after a resume or fork)
 * there is no telling what the turn used: undefined.
 */
export function hermesTurnUsage(
  current: HermesUsageTotals | undefined,
  previous: HermesUsageTotals | undefined,
  context: HermesContext | undefined,
  model: string | undefined,
): TokenUsage | undefined {
  if (!current || !previous) return undefined;
  const read = current.inputTokens + current.cachedReadTokens - previous.inputTokens - previous.cachedReadTokens;
  const reset = current.inputTokens < previous.inputTokens
    || current.cachedReadTokens < previous.cachedReadTokens
    || current.outputTokens < previous.outputTokens
    || (context !== undefined && read < context.used * CONTEXT_READ_SHARE);
  const base = reset ? { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 } : previous;
  const inputTokens = current.inputTokens - base.inputTokens;
  const cachedInputTokens = current.cachedReadTokens - base.cachedReadTokens;
  return tokenUsage(
    {
      contextTokens: context?.used ?? inputTokens + cachedInputTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens: current.outputTokens - base.outputTokens,
    },
    model,
    context?.size,
  );
}

/** Zero totals: where a new session's counts start. */
export const NO_USAGE: HermesUsageTotals = Object.freeze({ inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 });
