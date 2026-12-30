/**
 * Pure translators from agy's tool calls to this library's tool uses and
 * results. agy has spelled its fields in several ways over its versions.
 */
import { acpPaths, acpToolField, acpToolInput, mcpToolName, type AcpToolCall } from "../acp/items.js";
import { normalizeSummary } from "../internal.js";
import { planItem, planToolUse, toPlanItems } from "../plan-items.js";
import type { ToolUseInfo } from "../types.js";

const COMMAND_FIELDS = ["CommandLine", "command_line", "commandLine", "command"] as const;

// agy reports subagent launches as ordinary tools,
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
export function isAgySubagentCall(call: AcpToolCall): boolean {
  if (call.kind !== undefined && call.kind !== "other") return false;
  if (call.title === undefined || !SUBAGENT_TITLES.has(call.title)) return false;
  return call.meta?.is_mcp_tool_call !== true;
}

/** A native schedule wake call (`schedule`). Like `manage_task`, calling it to wait on background
 * work does not mean the model abandoned other open commands. */
export function isAgyScheduleCall(call: AcpToolCall): boolean {
  return call.title !== undefined && SCHEDULE_TITLES.has(call.title) && call.meta?.is_mcp_tool_call !== true;
}

/** Antigravity's native background-task management tool (`manage_task`). Calling it to inspect or
 * stop one task does not mean the model abandoned other open commands. */
export function isAgyTaskControlCall(call: AcpToolCall): boolean {
  return call.name === "manage_task" && call.meta?.is_mcp_tool_call !== true;
}

/** A command agy started to keep running, such as a dev server: no turn waits for it. */
export function isAgyDaemon(call: AcpToolCall): boolean {
  return call.kind === "execute" && acpToolInput(call)?.IsDaemon === true;
}

/** A tool the agent keeps running after its prompt ends, replying by itself
 * when it finishes: a command that is not a daemon, or a scheduled wake. */
export function toolOutlivesPrompt(call: AcpToolCall): boolean {
  if (isAgyScheduleCall(call)) return true;
  return call.kind === "execute" && acpToolInput(call)?.IsDaemon !== true;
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

/** `call` under the name every MCP tool has here, when it calls a tool of one of `servers` that agy
 * gave its model directly. agy joins the server's name and the tool's with an underscore, so only
 * the servers' names tell where one ends. A call that could be two servers' keeps agy's name. */
export function withDirectToolName(call: AcpToolCall, servers: readonly string[]): AcpToolCall {
  const joined = call.name ?? "";
  const [server, another] = servers.filter((each) => joined.startsWith(`mcp_${each}_`));
  if (server === undefined || another !== undefined) return call;
  const name = mcpToolName(server, joined.slice(`mcp_${server}_`.length));
  return name ? { ...call, name } : call;
}

/** The provider-normalized name of an agy tool; unknown tools keep agy's. */
export function agyToolName(call: AcpToolCall): string {
  if (isAgySubagentCall(call)) return "Agent";
  const name = call.name ?? "";
  if (name === "call_mcp_tool") {
    const args = acpToolInput(call);
    return mcpToolName(args?.ServerName, args?.ToolName) ?? name;
  }
  if (isAgyTaskControlCall(call) && acpToolInput(call)?.Action === "kill") return "TaskStop";
  if (Object.hasOwn(TOOL_NAMES, name)) return TOOL_NAMES[name]!;
  return name || "Tool";
}

function titleSummary(call: AcpToolCall): string | undefined {
  const title = normalizeSummary(call.title);
  if (!title || /^Run(?:ning)? [\w-]+\??$/.test(title)) return undefined;
  return title;
}

function summarize(call: AcpToolCall, name: string): string | undefined {
  if (name.startsWith("mcp__")) return undefined;
  if (isAgyTaskControlCall(call)) return normalizeSummary(acpToolInput(call)?.Action);
  if (name === "Bash") return normalizeSummary(acpToolField(call, COMMAND_FIELDS)) ?? titleSummary(call);
  if (FILE_TOOLS.has(name)) {
    return normalizeSummary(call.locations?.[0]?.path) ?? titleSummary(call);
  }
  if (name === "Agent") return normalizeSummary(acpToolField(call, ["Role"])) ?? titleSummary(call);
  return titleSummary(call);
}

/** The tool use one agy tool call reports. */
export function agyToolUse(call: AcpToolCall): ToolUseInfo {
  const name = agyToolName(call);
  if (call.name?.startsWith("mcp__")) {
    // A direct call. agy adds its own word on it to the arguments, and leaves it out of what the tool gets.
    const { toolSummary, ...args } = acpToolInput(call) ?? {};
    const said = normalizeSummary(toolSummary);
    return { callId: call.toolCallId, name, ...(said ? { summary: said } : {}), input: args };
  }
  const summary = summarize(call, name);
  const values = acpToolInput(call);
  if (values && name === "update_steps" && call.meta?.is_mcp_tool_call !== true) {
    const items = toPlanItems(values.steps, (step) =>
      planItem(step.title, step.status === "done" ? "completed" : step.status),
    );
    if (items) return planToolUse(call.toolCallId, items, values);
  }
  const paths = name === "Edit" ? acpPaths(call) : [];
  return {
    ...(paths.length > 0 ? { filePaths: paths } : {}),
    callId: call.toolCallId,
    name,
    ...(summary ? { summary } : {}),
    ...(values ? { input: values } : {}),
  };
}
