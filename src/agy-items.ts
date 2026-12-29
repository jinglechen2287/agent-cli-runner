/**
 * Pure translators from agy's ACP `session/update` payloads to this library's
 * provider-normalized shapes: tool uses and results, plan snapshots, usage,
 * and permission options. Field spellings and the subagent and held-tool
 * rules follow T3 Code's agy adapter.
 */
import {
  acpPaths,
  mcpToolName,
  acpFinalUsage,
  acpPlanToolUse,
  acpToolResult,
  acpUsage,
  isTerminalToolStatus,
  mergeAcpToolCall,
  permissionOptions,
  pickPermissionOption,
  type AcpPermissionOption,
  type AcpToolCall,
} from "./acp-items.js";
import { isRecord, normalizeSummary, planItem, toPlanItems, planToolUse } from "./internal.js";
import type { ToolResultInfo, ToolUseInfo } from "./types.js";
import type { TokenUsage } from "./usage.js";

/** agy's tool call state, in ACP's shared shape. */
export type AgyToolCall = AcpToolCall;
export type AgyPermissionOption = AcpPermissionOption;
export const mergeAgyToolCall = mergeAcpToolCall;
export { isTerminalToolStatus, permissionOptions, pickPermissionOption };

function input(call: AgyToolCall): Record<string, unknown> | undefined {
  return call.rawInput ?? call.args;
}

function field(call: AgyToolCall, names: readonly string[]): unknown {
  const values = input(call);
  if (!values) return undefined;
  for (const name of names) {
    if (values[name] !== undefined) return values[name];
  }
  return undefined;
}

const COMMAND_FIELDS = ["CommandLine", "command_line", "commandLine", "command"] as const;

// T3 AntigravityProtocol.ts: agy reports subagent launches as ordinary tools,
// told apart only by their titles.
const SUBAGENT_TITLES = new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  "Run invoke_subagent",
]);
const SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"]);

/** A tool call that starts an agy subagent. MCP calls that happen to share a
 * title are not. */
export function isAgySubagentCall(call: AgyToolCall): boolean {
  if (call.kind !== undefined && call.kind !== "other") return false;
  if (call.title === undefined || !SUBAGENT_TITLES.has(call.title)) return false;
  return call.meta?.is_mcp_tool_call !== true;
}

/** A native schedule wake call (`schedule`). Like `manage_task`, calling it to wait on background work does not mean the model abandoned other open commands. */
export function isAgyScheduleCall(call: AgyToolCall): boolean {
  return call.title !== undefined && SCHEDULE_TITLES.has(call.title) && call.meta?.is_mcp_tool_call !== true;
}

/** Antigravity's native background-task management tool (`manage_task`). Calling it to inspect or stop one task does not mean the model abandoned other open commands. */
export function isAgyTaskControlCall(call: AgyToolCall): boolean {
  return call.name === "manage_task" && call.meta?.is_mcp_tool_call !== true;
}

/** A tool the agent keeps running after its prompt ends, replying by itself
 * when it finishes: a command that is not a daemon, or a scheduled wake. */
/** A command agy started to keep running, such as a dev server: no turn waits for it. */
export function isAgyDaemon(call: AgyToolCall): boolean {
  return call.kind === "execute" && input(call)?.IsDaemon === true;
}

export function toolOutlivesPrompt(call: AgyToolCall): boolean {
  if (isAgyScheduleCall(call)) return true;
  return call.kind === "execute" && input(call)?.IsDaemon !== true;
}

const TOOL_NAMES: Readonly<Record<string, string>> = {
  run_command: "Bash",
  view_file: "Read",
  read_file: "Read",
  write_to_file: "Write",
  write_file: "Write",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  edit_file: "Edit",
  sed_file: "Edit",
  notebook_edit: "NotebookEdit",
  grep_search: "Grep",
  find_by_name: "Glob",
  list_dir: "LS",
  search_web: "WebSearch",
  read_url_content: "WebFetch",
};

const FILE_TOOLS = new Set(["Read", "Write", "Edit", "NotebookEdit"]);

/** `call` under the name every MCP tool has here, when it calls a tool of one of `servers` that agy gave its model directly. agy joins the server's name and the tool's with an underscore, so only the servers' names tell where one ends. A call that could be two servers' keeps agy's name. */
export function withDirectToolName(call: AgyToolCall, servers: readonly string[]): AgyToolCall {
  const joined = call.name ?? "";
  const [server, another] = servers.filter((each) => joined.startsWith(`mcp_${each}_`));
  if (server === undefined || another !== undefined) return call;
  const name = mcpToolName(server, joined.slice(`mcp_${server}_`.length));
  return name ? { ...call, name } : call;
}

/** The provider-normalized name of an agy tool; unknown tools keep agy's. */
export function agyToolName(call: AgyToolCall): string {
  if (isAgySubagentCall(call)) return "Agent";
  const name = call.name ?? "";
  if (name === "call_mcp_tool") {
    const args = input(call);
    return mcpToolName(args?.ServerName, args?.ToolName) ?? name;
  }
  if (isAgyTaskControlCall(call) && input(call)?.Action === "kill") return "TaskStop";
  if (Object.hasOwn(TOOL_NAMES, name)) return TOOL_NAMES[name]!;
  return name || "Tool";
}

function titleSummary(call: AgyToolCall): string | undefined {
  const title = normalizeSummary(call.title);
  if (!title || /^Run(?:ning)? [\w-]+\??$/.test(title)) return undefined;
  return title;
}

function summarize(call: AgyToolCall, name: string): string | undefined {
  if (name.startsWith("mcp__")) return undefined;
  if (isAgyTaskControlCall(call)) return normalizeSummary(input(call)?.Action);
  if (name === "Bash") return normalizeSummary(field(call, COMMAND_FIELDS)) ?? titleSummary(call);
  if (FILE_TOOLS.has(name)) {
    return normalizeSummary(call.locations?.[0]?.path) ?? titleSummary(call);
  }
  if (name === "Agent") return normalizeSummary(field(call, ["Role"])) ?? titleSummary(call);
  return titleSummary(call);
}

/** The tool use one agy tool call reports. */
export function agyToolUse(call: AgyToolCall): ToolUseInfo {
  const name = agyToolName(call);
  if (call.name?.startsWith("mcp__")) {
    // A direct call. agy adds its own word on it to the arguments, and leaves it out of what the tool gets.
    const { toolSummary, ...args } = input(call) ?? {};
    const said = normalizeSummary(toolSummary);
    return { callId: call.toolCallId, name, ...(said ? { summary: said } : {}), input: args };
  }
  const summary = summarize(call, name);
  const values = input(call);
  if (values && name === "update_steps" && call.meta?.is_mcp_tool_call !== true) {
    const items = toPlanItems(values.steps, step => planItem(step.title, step.status === "done" ? "completed" : step.status));
    if (items) return planToolUse(call.toolCallId, items, values);
  }
  const paths = name === "Edit" ? acpPaths(call) : [];
  return {
    ...(paths.length > 1 ? { filePaths: paths } : {}),
    callId: call.toolCallId,
    name,
    ...(summary ? { summary } : {}),
    ...(values ? { input: values } : {}),
  };
}

function exitCode(output: unknown): number | undefined {
  if (!isRecord(output)) return undefined;
  for (const key of ["exit_code", "exitCode"]) {
    const value = output[key];
    if (typeof value === "number") return value;
  }
  return undefined;
}

/** The result of a finished tool call, or undefined while it runs. */
export function agyToolResult(call: AgyToolCall): ToolResultInfo | undefined {
  return acpToolResult(call, exitCode(call.rawOutput));
}

export const agyPlanToolUse = acpPlanToolUse;

/** A `usage_update` as a context-usage snapshot: occupancy and window only,
 * since agy reports no per-request split. */
export const agyUsage = acpUsage;

/** The turn's last snapshot, with the counts the prompt response reported:
 * input excludes cached reads, output includes thought tokens. */
export function agyFinalUsage(
  last: TokenUsage | undefined,
  response: unknown,
  model: string | undefined,
): TokenUsage | undefined {
  return acpFinalUsage(last, response, model);
}
