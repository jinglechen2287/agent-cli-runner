/**
 * What Codex writes, as far as this library reads it: app-server's
 * notifications and answers, and the events of `codex exec`. Decoded once,
 * here, so that the rest of the code reads fields the compiler knows. The
 * items in them are in stream-items.ts.
 */
import { isRecord, optionalNumber, optionalRecord, optionalString, trimmedText } from "../internal.js";
import { planItem, toPlanItems } from "../plan-items.js";
import type { McpElicitationRequest, ToolPlanItem } from "../types.js";
import { toContextWindow, toTokenCount } from "../usage.js";
import { camel, decodeCodexItem, either, type CodexItem, type Json } from "./stream-items.js";

/** Why a turn or a request failed, as far as Codex says. */
export interface CodexFailureReport {
  message: string | undefined;
  /** Codex's name for the error: `codexErrorInfo`, or its one key. */
  code: string | undefined;
  /** What upstream answered with. */
  httpStatus: number | undefined;
}

export interface CodexTurn {
  id: string | undefined;
  status: string | undefined;
  error: CodexFailureReport;
  /** Its items, where Codex lists them. No event need have told of them. */
  items: CodexItem[];
}

/** Token counts, whose input includes its cached part. */
export interface CodexCounts {
  input: number;
  cached: number;
  output: number;
  total: number;
}

/** A raw item of the model's API, which may be the call behind a web item. */
export type CodexRawItem =
  | { type: "customToolCall"; callId: string | undefined; name: string | undefined; input: string | undefined }
  | { type: "customToolCallOutput"; callId: string | undefined; output: string | undefined };

/** What an event of a turn is about. */
export interface CodexScope {
  threadId: string | undefined;
  turnId: string | undefined;
}

/** A notification that a turn may be told of. */
export type CodexTurnEvent = CodexScope &
  /** The turn's id is its `turn`'s own. */
  (
    | { method: "turn/started" | "turn/completed"; turn: CodexTurn }
    /** `item` is undefined for one that can't be read. */
    | { method: "item/started" | "item/completed"; item: CodexItem | undefined; atMs: number | undefined }
    | { method: "item/agentMessage/delta" | "item/reasoning/delta"; delta: string | undefined }
    | { method: "rawResponseItem/completed"; item: CodexRawItem | undefined }
    | { method: "turn/plan/updated"; planItems: ToolPlanItem[] | undefined; raw: Json }
    | { method: "thread/tokenUsage/updated"; last: CodexCounts | undefined; contextWindow: number | undefined }
    | { method: "error"; willRetry: boolean; error: CodexFailureReport }
  );

/** A notification about a session's MCP servers. */
export type CodexMcpEvent =
  | {
      method: "status";
      threadId: string | undefined;
      name: string;
      status: string | undefined;
      error: string | undefined;
      needsAuth: boolean;
    }
  /** A question the server asked is settled, or no longer matters. */
  | { method: "resolved"; threadId: string | undefined; requestId: string | number };

export type CodexExecEvent =
  | { type: "thread.started"; threadId: string }
  | { type: "item.started" | "item.updated" | "item.completed"; item: CodexItem }
  | { type: "turn.completed"; counts: CodexCounts | undefined }
  /** An `error` is one that Codex may get over. A `turn.failed` ends the turn. */
  | { type: "error" | "turn.failed"; error: CodexFailureReport };

const fields = (value: unknown): Json => optionalRecord(value) ?? {};

export function decodeCodexFailure(value: unknown): CodexFailureReport {
  const { message, codexErrorInfo: info } = fields(value);
  const code = trimmedText(info) ?? Object.keys(fields(info))[0];
  const detail = code === undefined ? {} : fields(fields(info)[code]);
  return { message: trimmedText(message), code, httpStatus: optionalNumber(detail.httpStatusCode) };
}

function decodeTurn(value: unknown): CodexTurn {
  const { id, status, error, items } = fields(value);
  return {
    id: trimmedText(id),
    status: camel(trimmedText(status)),
    error: decodeCodexFailure(error),
    items: Array.isArray(items) ? items.map(decodeCodexItem).filter((item) => item !== undefined) : [],
  };
}

/** Whether a turn is over, however it ended, as far as Codex says. */
export const turnEnded = ({ status }: CodexTurn): boolean => status !== undefined && status !== "inProgress";

/** The turn a request was answered with. */
export const answeredTurn = (answer: unknown): CodexTurn => decodeTurn(fields(answer).turn);

/** The thread a request was answered with. */
export function answeredThread(answer: unknown): { id: string | undefined; model: string | undefined } {
  const { thread, model } = fields(answer);
  return { id: trimmedText(fields(thread).id), model: trimmedText(model) };
}

/** The names of the MCP servers in the config a `config/read` was answered
 * with, or undefined for an answer that holds no config that can be read. */
export function answeredMcpServers(answer: unknown): string[] | undefined {
  const config = optionalRecord(fields(answer).config);
  const servers = config && (config.mcp_servers === undefined ? {} : optionalRecord(config.mcp_servers));
  return servers && Object.keys(servers);
}

function decodeCounts(value: unknown): CodexCounts | undefined {
  if (!isRecord(value)) return undefined;
  const count = (name: string): number => toTokenCount(either(value, name));
  return {
    input: count("inputTokens"),
    cached: count("cachedInputTokens"),
    output: count("outputTokens"),
    total: count("totalTokens"),
  };
}

function rawOutputText(output: unknown): string | undefined {
  if (!Array.isArray(output)) return trimmedText(output);
  const parts = output.map((part) => trimmedText(optionalRecord(part)?.text)).filter((text) => text !== undefined);
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function decodeRawItem(value: unknown): CodexRawItem | undefined {
  const item = fields(value);
  const callId = trimmedText(item.call_id) ?? trimmedText(item.callId);
  switch (camel(trimmedText(item.type))) {
    case "customToolCall":
      return { type: "customToolCall", callId, name: trimmedText(item.name), input: trimmedText(item.input) };
    case "customToolCallOutput":
      return { type: "customToolCallOutput", callId, output: rawOutputText(item.output) };
    default:
      return undefined;
  }
}

/** Read a notification a turn may be told of, or undefined for any other. */
export function decodeCodexTurnEvent(method: string, params: unknown): CodexTurnEvent | undefined {
  if (!isRecord(params)) return undefined;
  const scope: CodexScope = { threadId: optionalString(params.threadId), turnId: trimmedText(params.turnId) };
  switch (method) {
    case "item/agentMessage/delta":
      // Never trimmed: word boundaries arrive as leading spaces and paragraph
      // breaks as chunks of whitespace alone.
      return { ...scope, method, delta: optionalString(params.delta) };
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
      return { ...scope, method: "item/reasoning/delta", delta: optionalString(params.delta) };
    case "turn/started":
    case "turn/completed": {
      const turn = decodeTurn(params.turn);
      return { ...scope, method, turn, turnId: turn.id };
    }
    case "item/started":
    case "item/completed":
      return {
        ...scope,
        method,
        item: decodeCodexItem(params.item),
        atMs: optionalNumber(params.startedAtMs) ?? optionalNumber(params.completedAtMs),
      };
    case "rawResponseItem/completed":
      return { ...scope, method, item: decodeRawItem(params.item) };
    case "turn/plan/updated":
      return {
        ...scope,
        method,
        planItems: toPlanItems(params.plan, (step) => planItem(step.step ?? step.text, step.status)),
        raw: params,
      };
    case "thread/tokenUsage/updated": {
      const { last, modelContextWindow } = fields(params.tokenUsage);
      return { ...scope, method, last: decodeCounts(last), contextWindow: toContextWindow(modelContextWindow) };
    }
    case "error":
      return { ...scope, method, willRetry: params.willRetry === true, error: decodeCodexFailure(params.error) };
    default:
      return undefined;
  }
}

/** Read a notification about a session's MCP servers, or undefined for any other. */
export function decodeCodexMcpEvent(method: string, params: unknown): CodexMcpEvent | undefined {
  if (!isRecord(params)) return undefined;
  const threadId = trimmedText(params.threadId);
  if (method === "serverRequest/resolved") {
    const { requestId } = params;
    return typeof requestId === "string" || typeof requestId === "number"
      ? { method: "resolved", threadId, requestId }
      : undefined;
  }
  const name = trimmedText(params.name);
  if (method !== "mcpServer/startupStatus/updated" || !name) return undefined;
  return {
    method: "status",
    threadId,
    name,
    status: optionalString(params.status),
    error: trimmedText(params.error),
    needsAuth: params.failureReason === "reauthenticationRequired",
  };
}

/** The question in an MCP server's request for input, or undefined for a mode
 * only Codex's own clients understand. */
function elicitationRequest(params: Json): McpElicitationRequest | undefined {
  const serverName = trimmedText(params.serverName);
  const message = optionalString(params.message);
  if (!serverName || message === undefined) return undefined;
  if (params.mode === "form") {
    const requestedSchema = optionalRecord(params.requestedSchema);
    return requestedSchema ? { serverName, message, mode: "form", requestedSchema } : undefined;
  }
  if (params.mode === "url") {
    const url = trimmedText(params.url);
    return url ? { serverName, message, mode: "url", url } : undefined;
  }
  return undefined;
}

/** Read an MCP server's request for input. */
export function decodeCodexElicitation(value: unknown): CodexScope & { request: McpElicitationRequest | undefined } {
  const params = fields(value);
  return {
    threadId: optionalString(params.threadId),
    turnId: trimmedText(params.turnId),
    request: elicitationRequest(params),
  };
}

/** Read a line of `codex exec --json`, or undefined for one that says nothing here. */
export function decodeCodexExecLine(line: string): CodexExecEvent | undefined {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(event)) return undefined;
  switch (event.type) {
    case "thread.started":
      return typeof event.thread_id === "string" ? { type: event.type, threadId: event.thread_id } : undefined;
    case "item.started":
    case "item.updated":
    case "item.completed": {
      const item = decodeCodexItem(event.item);
      return item && { type: event.type, item };
    }
    case "turn.completed": {
      const counts = decodeCounts(event.usage);
      // `codex exec` gives no total.
      return { type: event.type, counts: counts && { ...counts, total: counts.input + counts.output } };
    }
    case "error":
    case "turn.failed": {
      const error = decodeCodexFailure(event.error);
      return {
        type: event.type,
        error: { ...error, message: trimmedText(event.message) ?? trimmedText(event.error) ?? error.message },
      };
    }
    default:
      return undefined;
  }
}
