/**
 * The stream-json messages Claude Code writes, as far as this library reads
 * them, and the decoder that makes them from whatever arrived. Fields keep the
 * names they have on the wire; one of the wrong type reads as absent.
 */
import { isRecord, optionalBoolean, optionalNumber, optionalString } from "../internal.js";

export type ClaudeContentBlock =
  | { type: "text"; text: string }
  | {
      type: "tool_use";
      id: string | undefined;
      name: string;
      input: Record<string, unknown> | undefined;
    }
  | {
      type: "tool_result";
      tool_use_id: string;
      /** Opaque: its shape is per tool. */
      content: unknown;
      is_error: boolean | undefined;
    };

/** The `usage` block on a Claude `assistant` message and the `result` event.
 * `cache_read_input_tokens` are prior context replayed from cache;
 * `cache_creation_input_tokens` are tokens written to cache this request. Both
 * occupy the context window alongside the fresh `input_tokens`. On a message
 * the counts describe that one request; on `result` they are summed across
 * every request in the turn, so only a single-request turn's result usage
 * doubles as an occupancy snapshot. */
export interface ClaudeUsage {
  input_tokens: number | undefined;
  output_tokens: number | undefined;
  cache_read_input_tokens: number | undefined;
  cache_creation_input_tokens: number | undefined;
}

/** Per-model rollup on the `result` event. Claude bills each model it used in
 * the turn (a turn may spend a small sub-agent model too) and, crucially,
 * reports each model's `contextWindow` here — the authoritative window size. */
export interface ClaudeModelUsage {
  contextWindow: number | undefined;
}

/** What every message of a conversation carries. */
interface ClaudeConversationLine {
  /** Set on lines produced by a background subagent, naming the tool call that
   * spawned it. Absent on the parent turn's own output. */
  parent_tool_use_id: string | undefined;
}

/** One `stream_event` payload from `--include-partial-messages`. The CLI wraps
 * the raw Anthropic streaming event, so `content_block_delta` carries the same
 * `delta` union the API uses — text, extended thinking, its signature, or a
 * tool's streamed input JSON. */
export interface ClaudeStreamEventLine extends ClaudeConversationLine {
  type: "stream_event";
  event: {
    type: string | undefined;
    /** On `content_block_start`: the kind of block that opens. */
    blockType: string | undefined;
    delta: { type: string | undefined; text: string | undefined; thinking: string | undefined };
  };
}

export interface ClaudeAssistantLine extends ClaudeConversationLine {
  type: "assistant";
  /** On a message Claude Code wrote itself for an API error: the error's name. */
  error: string | undefined;
  /** Absent when the line carries no content at all. */
  message:
    | {
        content: ClaudeContentBlock[];
        usage: ClaudeUsage | undefined;
        model: string | undefined;
      }
    | undefined;
}

export interface ClaudeUserLine extends ClaudeConversationLine {
  type: "user";
  /** Empty for plain text, which answers no tool call. */
  content: ClaudeContentBlock[];
  /** On a line answering a tool call: the tool's structured output. */
  tool_use_result: unknown;
}

interface ClaudeSystemLineBase<Subtype extends string> extends ClaudeConversationLine {
  type: "system";
  subtype: Subtype;
}

/** The first line of a process, and of each answer to something it had queued. */
export interface ClaudeInitLine extends ClaudeSystemLineBase<"init"> {
  session_id: string | undefined;
  /** The session's model, variant marker included. */
  model: string | undefined;
  /** The MCP servers, as the CLI lists them. */
  mcp_servers: readonly unknown[] | undefined;
}

/** The history has been compacted. */
export interface ClaudeCompactBoundaryLine extends ClaudeSystemLineBase<"compact_boundary"> {
  compact_metadata: {
    trigger: string | undefined;
    pre_tokens: number | undefined;
    post_tokens: number | undefined;
  };
}

export interface ClaudeStatusLine extends ClaudeSystemLineBase<"status"> {
  /** `compacting` while the CLI compacts, null once it stops. */
  status: string | null | undefined;
  /** On the line that ends a compaction: how it went. */
  compact_result: string | undefined;
  /** On the line that ends a failed compaction: the CLI's reason. */
  compact_error: string | undefined;
}

interface ClaudeTaskLineBase<Subtype extends string> extends ClaudeSystemLineBase<Subtype> {
  task_id: string;
}

export interface ClaudeTaskStartedLine extends ClaudeTaskLineBase<"task_started"> {
  tool_use_id: string | undefined;
  description: string | undefined;
  task_type: string | undefined;
  subagent_type: string | undefined;
}

export interface ClaudeTaskProgressLine extends ClaudeTaskLineBase<"task_progress"> {
  tool_use_id: string | undefined;
  description: string | undefined;
  subagent_type: string | undefined;
  last_tool_name: string | undefined;
  summary: string | undefined;
  /** What the task has used so far. */
  usage: {
    total_tokens: number | undefined;
    tool_uses: number | undefined;
    duration_ms: number | undefined;
  };
}

export interface ClaudeTaskUpdatedLine extends ClaudeTaskLineBase<"task_updated"> {
  /** What changed. */
  patch: {
    status: string | undefined;
    description: string | undefined;
    end_time: number | undefined;
    error: string | undefined;
  };
}

export interface ClaudeTaskNotificationLine extends ClaudeTaskLineBase<"task_notification"> {
  /** The task's terminal state. */
  status: string | undefined;
  /** The run whose notification the CLI will answer with a result naming it
   * in `origin`. */
  run_id: string | undefined;
}

/** A line about a task: a subagent, a background shell or a Monitor. */
export type ClaudeTaskLine =
  ClaudeTaskStartedLine | ClaudeTaskProgressLine | ClaudeTaskUpdatedLine | ClaudeTaskNotificationLine;

export type ClaudeSystemLine =
  | ClaudeInitLine
  | ClaudeCompactBoundaryLine
  | ClaudeStatusLine
  | ClaudeTaskLine
  /** Of a kind this library has no use for, or missing what it is about. */
  | ClaudeSystemLineBase<"unknown">;

export interface ClaudeResultLine {
  type: "result";
  subtype: string | undefined;
  session_id: string | undefined;
  result: string | undefined;
  /** Set when the turn failed (an error subtype, or an API error the CLI
   * reported as the success subtype's text). */
  is_error: boolean | undefined;
  /** The HTTP status of the API error the turn ended on. */
  api_error_status: number | undefined;
  /** On an error `result`: the CLI's error messages. */
  errors: string[];
  /** On a `result` answering something other than a user message — a
   * subagent's notification names its run. */
  origin: { kind: string | undefined; runId: string | undefined };
  /** The uuid of the user message the turn answers, when the host stamped one. */
  user_message_uuid: string | undefined;
  /** Every stamped user message the turn consumed. */
  user_message_uuids: string[];
  usage: ClaudeUsage | undefined;
  modelUsage: Record<string, ClaudeModelUsage>;
}

/** Where a claude.ai account stands with its usage limits. */
export interface ClaudeRateLimitLine {
  type: "rate_limit_event";
  rate_limit_info: {
    status: string | undefined;
    /** In seconds since the epoch. */
    resetsAt: number | undefined;
  };
}

export type ClaudeStreamLine =
  | ClaudeStreamEventLine
  | ClaudeSystemLine
  | ClaudeAssistantLine
  | ClaudeUserLine
  | ClaudeResultLine
  | ClaudeRateLimitLine;

type Json = Record<string, unknown>;

/** The value when it is an object, else an empty one, to read fields from. */
function fields(value: unknown): Json {
  return isRecord(value) ? value : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** A content block this library reads, or undefined for any other: a kind it
 * has no use for, or one missing what it is for. */
function decodeBlock(block: unknown): ClaudeContentBlock | undefined {
  if (!isRecord(block)) return undefined;
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? { type: "text", text: block.text } : undefined;
    case "tool_use":
      return typeof block.name === "string"
        ? {
            type: "tool_use",
            id: optionalString(block.id),
            name: block.name,
            input: isRecord(block.input) ? block.input : undefined,
          }
        : undefined;
    case "tool_result":
      return typeof block.tool_use_id === "string"
        ? {
            type: "tool_result",
            tool_use_id: block.tool_use_id,
            content: block.content,
            is_error: optionalBoolean(block.is_error),
          }
        : undefined;
    default:
      return undefined;
  }
}

/** The blocks worth reading: one that is malformed costs only itself. */
function decodeContent(content: unknown): ClaudeContentBlock[] {
  if (!Array.isArray(content)) return [];
  return content.map(decodeBlock).filter((block) => block !== undefined);
}

function decodeUsage(usage: unknown): ClaudeUsage | undefined {
  if (!isRecord(usage)) return undefined;
  return {
    input_tokens: optionalNumber(usage.input_tokens),
    output_tokens: optionalNumber(usage.output_tokens),
    cache_read_input_tokens: optionalNumber(usage.cache_read_input_tokens),
    cache_creation_input_tokens: optionalNumber(usage.cache_creation_input_tokens),
  };
}

function decodeStreamEvent(line: Json): ClaudeStreamEventLine {
  const event = fields(line.event);
  const delta = fields(event.delta);
  return {
    type: "stream_event",
    parent_tool_use_id: optionalString(line.parent_tool_use_id),
    event: {
      type: optionalString(event.type),
      blockType: optionalString(fields(event.content_block).type),
      delta: {
        type: optionalString(delta.type),
        text: optionalString(delta.text),
        thinking: optionalString(delta.thinking),
      },
    },
  };
}

function decodeAssistant(line: Json): ClaudeAssistantLine {
  const message = fields(line.message);
  return {
    type: "assistant",
    parent_tool_use_id: optionalString(line.parent_tool_use_id),
    error: optionalString(line.error),
    message: message.content
      ? {
          content: decodeContent(message.content),
          usage: decodeUsage(message.usage),
          model: optionalString(message.model),
        }
      : undefined,
  };
}

/** A line about a task, or undefined for one that names none or says nothing of it. */
function decodeTaskLine(line: Json): ClaudeTaskLine | undefined {
  const task_id = optionalString(line.task_id);
  if (task_id === undefined) return undefined;
  const base = { type: "system", parent_tool_use_id: optionalString(line.parent_tool_use_id), task_id } as const;
  switch (line.subtype) {
    case "task_started":
      return {
        ...base,
        subtype: line.subtype,
        tool_use_id: optionalString(line.tool_use_id),
        description: optionalString(line.description),
        task_type: optionalString(line.task_type),
        subagent_type: optionalString(line.subagent_type),
      };
    case "task_progress": {
      const usage = fields(line.usage);
      return {
        ...base,
        subtype: line.subtype,
        tool_use_id: optionalString(line.tool_use_id),
        description: optionalString(line.description),
        subagent_type: optionalString(line.subagent_type),
        last_tool_name: optionalString(line.last_tool_name),
        summary: optionalString(line.summary),
        usage: {
          total_tokens: optionalNumber(usage.total_tokens),
          tool_uses: optionalNumber(usage.tool_uses),
          duration_ms: optionalNumber(usage.duration_ms),
        },
      };
    }
    case "task_updated": {
      const { patch } = line;
      if (!isRecord(patch)) return undefined;
      return {
        ...base,
        subtype: line.subtype,
        patch: {
          status: optionalString(patch.status),
          description: optionalString(patch.description),
          end_time: optionalNumber(patch.end_time),
          error: optionalString(patch.error),
        },
      };
    }
    case "task_notification":
      return {
        ...base,
        subtype: line.subtype,
        status: optionalString(line.status),
        run_id: optionalString(line.run_id),
      };
    default:
      return undefined;
  }
}

function decodeSystem(line: Json): ClaudeSystemLine {
  const base = { type: "system", parent_tool_use_id: optionalString(line.parent_tool_use_id) } as const;
  switch (line.subtype) {
    case "init":
      return {
        ...base,
        subtype: line.subtype,
        session_id: optionalString(line.session_id),
        model: optionalString(line.model),
        mcp_servers: Array.isArray(line.mcp_servers) ? line.mcp_servers : undefined,
      };
    case "compact_boundary": {
      const metadata = fields(line.compact_metadata);
      return {
        ...base,
        subtype: line.subtype,
        compact_metadata: {
          trigger: optionalString(metadata.trigger),
          pre_tokens: optionalNumber(metadata.pre_tokens),
          post_tokens: optionalNumber(metadata.post_tokens),
        },
      };
    }
    case "status":
      return {
        ...base,
        subtype: line.subtype,
        status: line.status === null ? null : optionalString(line.status),
        compact_result: optionalString(line.compact_result),
        compact_error: optionalString(line.compact_error),
      };
    default:
      return decodeTaskLine(line) ?? { ...base, subtype: "unknown" };
  }
}

function decodeResult(line: Json): ClaudeResultLine {
  const origin = fields(line.origin);
  const models = Object.entries(fields(line.modelUsage)).filter(([, entry]) => isRecord(entry));
  return {
    type: "result",
    subtype: optionalString(line.subtype),
    session_id: optionalString(line.session_id),
    result: optionalString(line.result),
    is_error: optionalBoolean(line.is_error),
    api_error_status: optionalNumber(line.api_error_status),
    errors: strings(line.errors),
    origin: { kind: optionalString(origin.kind), runId: optionalString(origin.runId) },
    user_message_uuid: optionalString(line.user_message_uuid),
    user_message_uuids: strings(line.user_message_uuids),
    usage: decodeUsage(line.usage),
    modelUsage: Object.fromEntries(
      models.map(([model, entry]) => [model, { contextWindow: optionalNumber(fields(entry).contextWindow) }]),
    ),
  };
}

/** Read one stream-json message (a CLI stdout line or an SDK message), or
 * undefined for a kind this library has no use for. */
export function decodeClaudeLine(message: unknown): ClaudeStreamLine | undefined {
  if (!isRecord(message)) return undefined;
  switch (message.type) {
    // First: with --include-partial-messages these outnumber every other
    // line type by an order of magnitude.
    case "stream_event":
      return decodeStreamEvent(message);
    case "system":
      return decodeSystem(message);
    case "assistant":
      return decodeAssistant(message);
    case "user":
      return {
        type: "user",
        parent_tool_use_id: optionalString(message.parent_tool_use_id),
        content: decodeContent(fields(message.message).content),
        tool_use_result: message.tool_use_result,
      };
    case "result":
      return decodeResult(message);
    case "rate_limit_event": {
      const { status, resetsAt } = fields(message.rate_limit_info);
      return {
        type: "rate_limit_event",
        rate_limit_info: { status: optionalString(status), resetsAt: optionalNumber(resetsAt) },
      };
    }
    default:
      return undefined;
  }
}

/** A failed turn's `result`: an error subtype, or an API error the CLI
 * reported as the success subtype's text. */
export function resultFailed(line: ClaudeResultLine): boolean {
  return line.is_error === true || (line.subtype !== undefined && line.subtype !== "success");
}

/** Message types that only ever belong to a turn. One arriving between turns
 * means the CLI woke itself up (a background task finished, say). */
const TURN_MESSAGE_TYPES = new Set(["assistant", "user", "stream_event", "result"]);

export function isTurnMessage(message: unknown): boolean {
  return isRecord(message) && typeof message.type === "string" && TURN_MESSAGE_TYPES.has(message.type);
}
