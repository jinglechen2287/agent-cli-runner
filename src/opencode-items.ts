/**
 * Pure translators from OpenCode 2.x's ACP updates to this library's
 * provider-normalized shapes: tool names and summaries, tool results, and the
 * status of the child sessions its subagents run in.
 */
import { resolve } from "node:path";
import { acpToolResult, acpPaths, mcpToolName, type AcpToolCall } from "./acp-items.js";
import { isRecord, normalizeSummary } from "./internal.js";
import type { BackgroundAgentStatus, ToolResultInfo, ToolUseInfo } from "./types.js";

const TOOL_NAMES: Readonly<Record<string, string>> = {
  skill: "Skill",
  shell: "Bash",
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  apply_patch: "Edit",
  patch: "Edit",
  glob: "Glob",
  grep: "Grep",
  list: "LS",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  todowrite: "TodoWrite",
  subagent: "Agent",
  task: "Agent",
};

const FILE_TOOLS = new Set(["Read", "Write", "Edit"]);

function input(call: AcpToolCall): Record<string, unknown> | undefined {
  return call.rawInput ?? call.args;
}

function field(call: AcpToolCall, names: readonly string[]): unknown {
  const values = input(call);
  if (!values) return undefined;
  for (const name of names) {
    if (values[name] !== undefined) return values[name];
  }
  return undefined;
}

/** The provider-normalized name of an OpenCode tool. OpenCode 2 names every
 * call; without a name, the title its first update carries is the tool's id. */
export function opencodeToolName(call: AcpToolCall): string {
  const name = call.name ?? call.title ?? "";
  if (Object.hasOwn(TOOL_NAMES, name)) return TOOL_NAMES[name]!;
  return name || "Tool";
}

function summarize(call: AcpToolCall, name: string): string | undefined {
  switch (name) {
    case "Skill":
      return normalizeSummary(field(call, ["id"]));
    case "Bash":
      return normalizeSummary(field(call, ["command"]));
    case "Glob":
    case "Grep":
      return normalizeSummary(field(call, ["pattern"]));
    case "WebFetch":
      return normalizeSummary(field(call, ["url"]));
    case "WebSearch":
      return normalizeSummary(field(call, ["query"]));
    case "Agent":
      return normalizeSummary(field(call, ["description"]));
    default:
      break;
  }
  if (FILE_TOOLS.has(name) || name === "LS") {
    return normalizeSummary(field(call, ["path", "filePath"])) ?? normalizeSummary(call.locations?.[0]?.path);
  }
  return undefined;
}

/** Only structured tool identifiers from the result are eligible. The code and nested arguments are opaque. */
function nestedNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.tool !== "string") return [];
    const parts = item.tool.split(".");
    const name = parts.length === 2 ? mcpToolName(parts[0], parts[1])
      : item.tool === "search" ? "ToolSearch" : undefined;
    if (!name) return [];
    names.push(name);
  }
  return names;
}

function metadata(call: AcpToolCall): Record<string, unknown> {
  return isRecord(call.rawOutput) && isRecord(call.rawOutput.metadata) ? call.rawOutput.metadata : {};
}

/** An edit may name a file in the input, ACP locations or only the final file list. */
export function opencodeEditPaths(call: AcpToolCall, cwd?: string, paths = new Map<string, string>()): Map<string, string> {
  const files = metadata(call).files;
  const extra = [field(call, ["path", "filePath"]), ...(Array.isArray(files) ? files.filter(isRecord).map(file => file.file) : [])];
  // Results may use a relative name for an absolute input. Keep the first spelling.
  for (const path of acpPaths(call, extra)) {
    const key = cwd ? resolve(cwd, path) : path;
    if (!paths.has(key)) paths.set(key, path);
  }
  return paths;
}

/** The tool use one OpenCode tool call reports. */
export function opencodeToolUse(call: AcpToolCall, knownPaths?: string[]): ToolUseInfo {
  const name = opencodeToolName(call);
  if (name === "execute") {
    const names = nestedNames(metadata(call).toolCalls);
    if (names.length === 1) return { callId: call.toolCallId, name: names[0]! };
    if (names.length > 1) return { callId: call.toolCallId, name: "ExecuteBatch", nestedToolNames: names };
  }
  const paths = name === "Edit" ? knownPaths ?? [...opencodeEditPaths(call).values()] : [];
  const summary = normalizeSummary(paths[0]) ?? summarize(call, name);
  const values = input(call);
  return {
    callId: call.toolCallId,
    name,
    ...(paths.length > 1 || (paths.length && paths[0] !== summary) ? { filePaths: paths } : {}),
    ...(summary ? { summary } : {}),
    ...(values ? { input: values } : {}),
  };
}

function exitCode(call: AcpToolCall): number | undefined {
  const output = call.rawOutput;
  if (!isRecord(output)) return undefined;
  const meta = metadata(call);
  for (const value of [meta.exit, meta.exitCode, output.exitCode, output.exit_code]) {
    if (typeof value === "number") return value;
  }
  return undefined;
}

/** The result of a finished OpenCode tool call, or undefined while it runs.
 * OpenCode puts the tool's text in `content` and metadata in `rawOutput`. */
export function opencodeToolResult(call: AcpToolCall): ToolResultInfo | undefined {
  return acpToolResult(call, exitCode(call), { preferContent: true });
}

/** The shell id of a command a finished shell call left running in the
 * background: OpenCode replies again by itself when it exits. */
export function opencodeBackgroundShell(call: AcpToolCall): string | undefined {
  const meta = metadata(call);
  return meta.status === "running" && typeof meta.shellID === "string" ? meta.shellID : undefined;
}

/** A child session's status, in this library's background agent statuses. */
export function opencodeAgentStatus(status: string): BackgroundAgentStatus | undefined {
  switch (status) {
    case "created":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "interrupted";
    default:
      return undefined;
  }
}

const SESSION_ID = /\bsessionID: (ses_[A-Za-z0-9]+)/;

/** The child session a finished `subagent` call says it started. */
export function opencodeChildSessionId(call: AcpToolCall): string | undefined {
  const texts: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (isRecord(value)) Object.values(value).forEach(collect);
  };
  collect(call.content);
  collect(call.rawOutput);
  for (const text of texts) {
    const match = SESSION_ID.exec(text);
    if (match) return match[1];
  }
  return undefined;
}

/** The existing child session a follow-up `subagent` call targets via its canonical `sessionID` input. */
export function opencodeTargetChildSessionId(call: AcpToolCall): string | undefined {
  for (const source of [call.rawInput, call.args]) {
    if (!source) continue;
    const value = source.sessionID;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}
