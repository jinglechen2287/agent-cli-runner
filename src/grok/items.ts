/**
 * Pure translators from Grok Build's ACP tool calls to this library's
 * provider-normalized tool uses and results.
 */
import { acpPaths, acpToolInput, mcpToolName, type AcpToolCall } from "../acp/items.js";
import { isRecord, normalizeSummary, withoutUndefined } from "../internal.js";
import { todoToolUse } from "../plan-items.js";
import type { ToolUseInfo } from "../types.js";

const TOOL_NAMES: Readonly<Record<string, string>> = {
  read_file: "Read",
  write: "Write",
  write_file: "Write",
  edit_file: "Edit",
  str_replace: "Edit",
  run_terminal_command: "Bash",
  list_dir: "LS",
  grep: "Grep",
  glob: "Glob",
  web_search: "WebSearch",
  web_fetch: "WebFetch",
  task: "Agent",
  skill: "Skill",
  tool_search: "ToolSearch",
};

/** The tool that writes the to-do list. */
const TODO_TOOL = "todo_write";

/** Grok's bridge to MCP tools, whose input names the tool it calls. */
export const MCP_BRIDGE = "use_tool";

/** The file or folder a call's input names, as Grok's tools spell it. */
const inputPath = (input: Record<string, unknown>): unknown =>
  input.target_file ?? input.file_path ?? input.path ?? input.target_directory;

/** The files and folders a call is about. */
export const grokPaths = (call: AcpToolCall): string[] => acpPaths(call, [inputPath(acpToolInput(call) ?? {})]);

/** The tool use one Grok tool call reports. */
export function grokToolUse(call: AcpToolCall): ToolUseInfo {
  const meta = call.meta?.["x.ai/tool"];
  const input = acpToolInput(call) ?? {};
  const raw = isRecord(meta) && typeof meta.name === "string" ? meta.name : (call.name ?? call.kind ?? "Tool");
  if (raw === MCP_BRIDGE && typeof input.tool_name === "string") {
    const { tool_name: tool, tool_input: args, ...rest } = input;
    const parts = tool.split("__");
    const id = parts.length === 2 ? mcpToolName(parts[0], parts[1]) : undefined;
    return {
      callId: call.toolCallId,
      name: id ?? raw,
      input: isRecord(args) ? args : { ...rest, ...withoutUndefined({ tool_input: args }) },
    };
  }
  const plan = raw === TODO_TOOL ? todoToolUse(call.toolCallId, input) : undefined;
  if (plan) return plan;
  const name = Object.hasOwn(TOOL_NAMES, raw) ? TOOL_NAMES[raw]! : raw;
  const path = inputPath(input) ?? call.locations?.[0]?.path;
  const summary = normalizeSummary(
    name === "Bash" ? input.command : (path ?? input.query ?? input.pattern ?? input.url ?? input.description),
  );
  const filePaths = name === "Edit" ? acpPaths(call, [path]) : [];
  return {
    callId: call.toolCallId,
    name,
    input,
    ...(summary ? { summary } : {}),
    ...(filePaths.length > 0 ? { filePaths } : {}),
  };
}
