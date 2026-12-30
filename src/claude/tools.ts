/** Claude's tool calls and their results, as the shared callbacks report them. */
import type { ClaudeContentBlock, ClaudeUserLine } from "./stream.js";
import { normalizeSummary, withoutUndefined } from "../internal.js";
import { planCompletionSummary, planItem, toPlanItems } from "../plan-items.js";
import type { ToolPlanItem, ToolResultInfo, ToolUseInfo } from "../types.js";

/** Pull a one-line target out of a Claude tool's `input`: the file it touched,
 * the command it ran, the pattern it searched, and so on. Returns undefined
 * for tools whose input has no single meaningful target (e.g. TodoWrite) or
 * for MCP tools, whose inputs are arbitrary. */
function summarizeClaudeTool(name: string, input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  const str = (key: string): string | undefined => normalizeSummary(input[key]);
  switch (name) {
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
      return str("file_path");
    case "NotebookEdit":
      return str("notebook_path") ?? str("file_path");
    case "Bash":
      return str("command");
    case "Grep":
    case "Glob":
      return str("pattern");
    case "WebFetch":
      return str("url");
    case "WebSearch":
      return str("query");
    case "Task":
    case "Agent":
      return str("description");
    case "TaskCreate":
      return str("subject");
    case "TaskUpdate": {
      const taskId = str("taskId");
      const status = str("status")?.replace(/_/g, " ");
      if (taskId && status) return `Task #${taskId} · ${status}`;
      return taskId ? `Task #${taskId}` : status;
    }
    case "Skill": {
      const skill = str("skill");
      const skillArgs = str("args");
      if (skill && skillArgs) return `${skill} · ${skillArgs}`;
      return skill;
    }
    default:
      return undefined;
  }
}

/** The file of an edit, as Claude wrote it. A `Write` and a `NotebookEdit` have
 * none, as on every other provider. */
function editedFiles(name: string, input: Record<string, unknown> | undefined): string[] | undefined {
  if (name !== "Edit" && name !== "MultiEdit") return undefined;
  const path = input?.file_path;
  return typeof path === "string" && path ? [path] : undefined;
}

/** Claude's TodoWrite `todos` as plan items. An entry without a `content` goes
 * by what Claude says it is doing. */
function claudeTodoPlanItems(name: string, input: Record<string, unknown> | undefined): ToolPlanItem[] | undefined {
  if (name !== "TodoWrite" || !input) return undefined;
  return toPlanItems(input.todos, (todo) =>
    planItem(normalizeSummary(todo.content) ?? normalizeSummary(todo.activeForm), todo.status),
  );
}

/** A `tool_use` block as a tool call. `parentToolCallId` is the call that
 * spawned the subagent making it, if one is. */
export function claudeToolUse(
  { id, name, input }: Extract<ClaudeContentBlock, { type: "tool_use" }>,
  parentToolCallId: string | undefined,
): ToolUseInfo {
  const planItems = claudeTodoPlanItems(name, input);
  return {
    name,
    ...withoutUndefined({
      callId: id,
      summary: planItems ? planCompletionSummary(planItems) : summarizeClaudeTool(name, input),
      input,
      filePaths: editedFiles(name, input),
      planItems,
      parentToolCallId: parentToolCallId || undefined,
    }),
  };
}

/** The tool results a `user` line carries. */
export function claudeToolResults(line: ClaudeUserLine): ToolResultInfo[] {
  const results = line.content.filter((block) => block.type === "tool_result");
  // The structured output belongs to the message, so it is only one
  // call's when the message answers one call.
  const structured = results.length === 1 ? line.tool_use_result : undefined;
  return results.map((block) => ({
    callId: block.tool_use_id,
    content: block.content,
    ...withoutUndefined({
      isError: block.is_error,
      structured,
      parentToolCallId: line.parent_tool_use_id || undefined,
    }),
  }));
}
