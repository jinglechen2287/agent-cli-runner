/**
 * Pure translators from OpenCode 2.x's ACP updates to this library's
 * provider-normalized shapes: tool names and summaries, tool results, and the
 * status of the child sessions its subagents run in.
 */
import { resolve } from "node:path";
import { acpPaths, acpToolField, acpToolInput, acpToolResult, mcpToolName, type AcpToolCall } from "../acp/items.js";
import { isRecord, normalizeSummary } from "../internal.js";
import { todoToolUse } from "../plan-items.js";
import type { BackgroundAgentStatus, ToolResultInfo, ToolUseInfo } from "../types.js";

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
  subagent: "Agent",
  task: "Agent",
};

/** The tool that writes the to-do list. */
const TODO_TOOL = "todowrite";

const FILE_TOOLS = new Set(["Read", "Write", "Edit"]);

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
      return normalizeSummary(acpToolField(call, ["id"]));
    case "Bash":
      return normalizeSummary(acpToolField(call, ["command"]));
    case "Glob":
    case "Grep":
      return normalizeSummary(acpToolField(call, ["pattern"]));
    case "WebFetch":
      return normalizeSummary(acpToolField(call, ["url"]));
    case "WebSearch":
      return normalizeSummary(acpToolField(call, ["query"]));
    case "Agent":
      return normalizeSummary(acpToolField(call, ["description"]));
    default:
      break;
  }
  if (FILE_TOOLS.has(name) || name === "LS") {
    return normalizeSummary(acpToolField(call, ["path", "filePath"])) ?? normalizeSummary(call.locations?.[0]?.path);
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
    const name =
      parts.length === 2 ? mcpToolName(parts[0], parts[1]) : item.tool === "search" ? "ToolSearch" : undefined;
    if (!name) return [];
    names.push(name);
  }
  return names;
}

function metadata(call: AcpToolCall): Record<string, unknown> {
  return isRecord(call.rawOutput) && isRecord(call.rawOutput.metadata) ? call.rawOutput.metadata : {};
}

/** An edit may name a file in the input, ACP locations or only the final file list. */
export function opencodeEditPaths(
  call: AcpToolCall,
  cwd?: string,
  paths = new Map<string, string>(),
): Map<string, string> {
  const files = metadata(call).files;
  const extra = [
    acpToolField(call, ["path", "filePath"]),
    ...(Array.isArray(files) ? files.filter(isRecord).map((file) => file.file) : []),
  ];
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
  const values = acpToolInput(call);
  const plan = name === TODO_TOOL ? todoToolUse(call.toolCallId, values) : undefined;
  if (plan) return plan;
  const paths = name === "Edit" ? (knownPaths ?? [...opencodeEditPaths(call).values()]) : [];
  const summary = normalizeSummary(paths[0]) ?? summarize(call, name);
  return {
    callId: call.toolCallId,
    name,
    ...(paths.length > 0 ? { filePaths: paths } : {}),
    ...(summary ? { summary } : {}),
    ...(values ? { input: values } : {}),
  };
}

/** The result of a finished OpenCode tool call, or undefined while it runs.
 * OpenCode puts the tool's text in `content` and metadata in `rawOutput`. */
export function opencodeToolResult(call: AcpToolCall): ToolResultInfo | undefined {
  const { exit, exitCode } = metadata(call);
  const code = [exit, exitCode].find((value) => typeof value === "number");
  return acpToolResult(call, { preferContent: true, ...(code === undefined ? {} : { exitCode: code }) });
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

/** How the result of a `subagent` call starts when OpenCode has started the
 * child in the background. Only the start counts: further on, a subagent's own
 * words may quote the same sentence. */
const LAUNCH_ANNOUNCEMENT = /^The subagent is working in the background \(sessionID: (ses_[A-Za-z0-9]+)\)/;
const SESSION_IDS = /\bsessionID: (ses_[A-Za-z0-9]+)/g;

/** The text of a call's result, from the fields that OpenCode writes it to. */
function resultTexts(call: AcpToolCall): string[] {
  const blocks = Array.isArray(call.content) ? call.content.filter(isRecord) : [];
  const shown = blocks.map(({ content }) => (isRecord(content) ? content.text : undefined));
  const raw = isRecord(call.rawOutput) ? call.rawOutput.output : undefined;
  return [...shown, raw].filter((text) => typeof text === "string");
}

/** The child session that OpenCode itself says a finished `subagent` call left
 * at work in the background: in the call's metadata, or in its announcement. */
export function opencodeBackgroundChildId(call: AcpToolCall): string | undefined {
  const announced = resultTexts(call)
    .map((text) => LAUNCH_ANNOUNCEMENT.exec(text)?.[1])
    .find((id) => id !== undefined);
  const { sessionID, status } = metadata(call);
  if (typeof sessionID !== "string" || !sessionID) return announced;
  return (status === undefined ? announced === sessionID : status === "running") ? sessionID : undefined;
}

/** The child session a finished `subagent` call says it started. A turn is held
 * for the child it names, so one that isn't `known` has to be named by OpenCode
 * itself, as running. A subagent's own words may quote any session's id, so what
 * they say counts only for a known child, and only when they name no other known one. */
export function opencodeChildSessionId(call: AcpToolCall, known: (sessionId: string) => boolean): string | undefined {
  const background = opencodeBackgroundChildId(call);
  if (background) return background;
  const { sessionID } = metadata(call);
  if (typeof sessionID === "string" && sessionID) return known(sessionID) ? sessionID : undefined;
  const named = new Set(
    resultTexts(call).flatMap((text) =>
      [...text.matchAll(SESSION_IDS)].flatMap(([, id]) => (id && known(id) ? [id] : [])),
    ),
  );
  return named.size === 1 ? [...named][0] : undefined;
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
