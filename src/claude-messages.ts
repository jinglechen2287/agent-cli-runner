import {
  isRecord,
  isTerminalAgentStatus,
  normalizeSummary,
  optionalString,
  planCompletionSummary,
  planItem,
  safeCallback,
  toContextWindow,
  toPlanItems,
  toTokenCount,
  withoutUndefined,
} from "./internal.js";
import type {
  AgentCallbacks,
  BackgroundAgentInfo,
  BackgroundAgentStatus,
  CompactionFailureInfo,
  CompactionInfo,
  CompactionStartInfo,
  ToolPlanItem,
} from "./types.js";
import { contextWindowForModel, tokenUsage, type TokenUsage } from "./usage.js";

interface ClaudeContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

/** Pull a one-line target out of a Claude tool's `input`: the file it touched,
 * the command it ran, the pattern it searched, and so on. Returns undefined
 * for tools whose input has no single meaningful target (e.g. TodoWrite) or
 * for MCP tools, whose inputs are arbitrary. */
function summarizeClaudeTool(
  name: string,
  input: Record<string, unknown> | undefined,
): string | undefined {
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

/** Normalize Claude's TodoWrite `todos` array into the shared plan-item shape,
 * mirroring the Codex plan snapshot so both providers render the same
 * checklist. A malformed entry invalidates the whole list so consumers never
 * present a misleading partial plan. */
function claudeTodoPlanItems(
  name: string,
  input: Record<string, unknown> | undefined,
): ToolPlanItem[] | undefined {
  if (name !== "TodoWrite" || !input) return undefined;
  return toPlanItems(input.todos, (todo) => planItem(
    normalizeSummary(todo.content) ?? normalizeSummary(todo.activeForm),
    todo.status,
  ));
}

/** The tools that start a subagent. */
const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** The `usage` block on a Claude `assistant` message and the `result` event.
 * `cache_read_input_tokens` are prior context replayed from cache;
 * `cache_creation_input_tokens` are tokens written to cache this request. Both
 * occupy the context window alongside the fresh `input_tokens`. On a message
 * the counts describe that one request; on `result` they are summed across
 * every request in the turn, so only a single-request turn's result usage
 * doubles as an occupancy snapshot. */
interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  total_tokens?: number;
  tool_uses?: number;
  duration_ms?: number;
}

/** Per-model rollup on the `result` event. Claude bills each model it used in
 * the turn (a turn may spend a small sub-agent model too) and, crucially,
 * reports each model's `contextWindow` here — the authoritative window size.
 * Straight out of JSON.parse, so fields are unvalidated until read. */
interface ClaudeModelUsage {
  contextWindow?: unknown;
}

/** One `stream_event` payload from `--include-partial-messages`. The CLI wraps
 * the raw Anthropic streaming event, so `content_block_delta` carries the same
 * `delta` union the API uses — text, extended thinking, its signature, or a
 * tool's streamed input JSON. */
interface ClaudeStreamEvent {
  type?: string;
  /** On `content_block_start`: the block that opens. */
  content_block?: { type?: string };
  delta?: { type?: string; text?: string; thinking?: string };
}

interface StreamLine {
  type?: string;
  subtype?: string;
  session_id?: string;
  /** On the `init` line: the session's model, variant marker included. */
  model?: string;
  event?: ClaudeStreamEvent;
  /** Set on lines produced by a background subagent, naming the tool call that
   * spawned it. Null/absent on the parent turn's own output. */
  parent_tool_use_id?: string | null;
  /** On a `user` line answering a tool call: the tool's structured output. */
  tool_use_result?: unknown;
  result?: string;
  /** On `result`: set when the turn failed (an error subtype, or an API
   * error the CLI reported as the success subtype's text). */
  is_error?: boolean;
  /** On an error `result`: the CLI's error messages. */
  errors?: unknown;
  /** On `compact_boundary`: what the compaction did. */
  compact_metadata?: { trigger?: unknown; pre_tokens?: unknown; post_tokens?: unknown };
  /** On `task_notification`: the task's terminal state. On a `status` line: `compacting` while the CLI compacts, null once it stops. */
  status?: string | null;
  /** On the `status` line that ends a compaction: how it went. */
  compact_result?: string;
  /** On the `status` line that ends a failed compaction: the CLI's reason. */
  compact_error?: string;
  /** On `task_notification`: the run whose notification the CLI will answer
   * with a result naming it in `origin`. */
  run_id?: string;
  /** On a `result` answering something other than a user message — a
   * subagent's notification names its run. */
  origin?: { kind?: string; runId?: string };
  /** On `result` (and a turn's stream frames): the uuid of the user message
   * the turn answers, when the host stamped one. */
  user_message_uuid?: unknown;
  /** On `result`: every stamped user message the turn consumed. */
  user_message_uuids?: unknown;
  message?: { content?: ClaudeContentBlock[]; usage?: ClaudeUsage; model?: string };
  usage?: ClaudeUsage;
  modelUsage?: Record<string, ClaudeModelUsage>;
  task_id?: string;
  tool_use_id?: string;
  description?: string;
  task_type?: string;
  subagent_type?: string;
  last_tool_name?: string;
  summary?: string;
  patch?: {
    status?: string;
    description?: string;
    end_time?: number;
    error?: string;
  };
}

function claudeBackgroundAgentStatus(status: string | undefined): BackgroundAgentStatus | undefined {
  switch (status) {
    case "pending":
    case "running":
    case "completed":
    case "failed":
      return status;
    case "killed":
      return "interrupted";
    default:
      return undefined;
  }
}

/** A token count the CLI reported, or undefined when it reported none. */
function optionalTokenCount(value: unknown): number | undefined {
  const count = toTokenCount(value);
  return count > 0 ? count : undefined;
}

/** Normalize a Claude usage block into the shared shape. Context occupancy is
 * fresh input plus both cache lanes; only cache *reads* count as "cached". */
function toClaudeUsage(
  usage: ClaudeUsage,
  model: string | undefined,
  contextWindow: number | undefined,
): TokenUsage {
  const input = toTokenCount(usage.input_tokens);
  const cacheRead = toTokenCount(usage.cache_read_input_tokens);
  const cacheCreation = toTokenCount(usage.cache_creation_input_tokens);
  return tokenUsage({
    contextTokens: input + cacheRead + cacheCreation,
    inputTokens: input,
    cachedInputTokens: cacheRead,
    outputTokens: toTokenCount(usage.output_tokens),
  }, model, contextWindow);
}

/** Drop a Claude model id's `[...]` variant marker so `claude-opus-4-8` (from
 * an assistant message) matches `claude-opus-4-8[1m]` (a modelUsage key). */
function baseModelId(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}

/** Restore the variant marker an assistant message dropped. Claude Code names
 * the qualified model (`claude-opus-4-8[1m]`) once, on the init line, and
 * reports the bare id on every assistant message — and that marker is the only
 * thing that tells a 1M session apart from the 200k default, so guessing the
 * live window from the bare id reads a 1M turn as 200k until the result event
 * corrects it. Only the same base model inherits the marker: a sub-agent or a
 * mid-turn switch keeps its own id. */
function qualifyModel(
  model: string | undefined,
  sessionModel: string | undefined,
): string | undefined {
  if (!model) return sessionModel;
  if (!sessionModel) return model;
  return baseModelId(sessionModel) === baseModelId(model) ? sessionModel : model;
}

/** Match the responding model in the result's per-model rollup. On success
 * we can fall back to the largest window when the model is unknown. A failed
 * result can list only helper calls, so it requires a match. */
function pickPrimaryModel(
  modelUsage: Record<string, ClaudeModelUsage> | undefined,
  preferred: string | undefined,
  allowFallback: boolean,
): { model: string; contextWindow: number | undefined } | undefined {
  const entries = Object.entries(modelUsage ?? {}).filter(([, entry]) => isRecord(entry));
  if (preferred) {
    // Exact first: the bare id and its `[1m]` variant can both be listed.
    const base = baseModelId(preferred);
    const match = entries.find(([key]) => key === preferred)
      ?? entries.find(([key]) => baseModelId(key) === base);
    if (match) return { model: match[0], contextWindow: toContextWindow(match[1].contextWindow) };
  }
  let best = entries[0];
  if (!allowFallback || !best) return undefined;
  for (const entry of entries) {
    if ((toContextWindow(entry[1].contextWindow) ?? 0) > (toContextWindow(best[1].contextWindow) ?? 0)) {
      best = entry;
    }
  }
  return { model: best[0], contextWindow: toContextWindow(best[1].contextWindow) };
}

/** Whether a usage block counts any prompt or output tokens. */
function countsTokens(usage: ClaudeUsage): boolean {
  return (usage.input_tokens ?? 0) > 0
    || (usage.output_tokens ?? 0) > 0
    || (usage.cache_read_input_tokens ?? 0) > 0
    || (usage.cache_creation_input_tokens ?? 0) > 0;
}

function isTerminalTaskStatus(status: string | null | undefined): boolean {
  return status === "completed"
    || status === "failed"
    || status === "stopped"
    || status === "killed";
}

/** What a Claude turn produced once its `result` arrived (or the stream ended
 * without one). */
export interface ClaudeTurnOutcome {
  /** The result text, else the last parent assistant message, trimmed. */
  text: string;
  sessionId?: string;
  usage?: TokenUsage;
  /** The `result` reported a failed turn. */
  isError: boolean;
  /** The error `result`'s messages, when it carried any. */
  errors: string[];
}

export interface ClaudeTurnTranslator {
  /** Feed one stream-json message (a CLI stdout line or an SDK message). */
  handle(message: unknown): void;
  /** A further user message (a steer) was sent into this turn under `uuid`;
   * a `result` naming it is the turn's own, and the turn is not done until
   * one has answered it. */
  expectUserMessage(uuid: string): void;
  /** True once the turn's own `result` has arrived, every steer has been
   * answered, and no subagent it started is still owed a follow-up: every
   * live one has settled and the CLI has answered its notification with a
   * further `result`. */
  readonly done: boolean;
  /** The turn's own `result` has arrived, whether or not it is done. */
  readonly resultSeen: boolean;
  /** The turn's own `result` is in and every subagent has settled, but the
   * CLI still owes a `result`: the answer to a subagent's notification, or to
   * a steer it took up as a turn of its own. */
  readonly awaitingFollowUp: boolean;
  /** Waiting only on answers to notifications that landed while the CLI was
   * answering another, with the CLI answering nothing now: it opens each
   * queued answer at once, so if none opens, the answer just written took
   * them in between tool rounds. */
  readonly followUpMayBeAbsorbed: boolean;
  /** The conversation was compacted during this turn. */
  readonly compacted: boolean;
  /** A `result` this turn named the prompts it answers, so the CLI echoes
   * prompt uuids. */
  readonly echoedPromptUuid: boolean;
  /** Tasks (background Bash, Monitor, subagents) started this turn that have
   * not settled yet. */
  readonly liveTaskIds: ReadonlySet<string>;
  /** The subagents among {@link liveTaskIds}. */
  readonly liveAgentTaskIds: ReadonlySet<string>;
  finish(): ClaudeTurnOutcome;
}

export interface ClaudeTurnTranslatorOptions {
  /** The uuid stamped on this turn's prompt. With it, a `result` that answers
   * something else — a task the CLI settles on resume, another prompt — is
   * not taken for this turn's. Without it, every `result` is this turn's. */
  promptUuid?: string;
  /** An earlier turn of the same process saw a `result` name its prompt, so
   * one that names none is never this turn's own. */
  cliEchoesPromptUuid?: boolean;
  /** State shared by every turn of one Claude session. Without it, the
   * translator keeps its own, as a one-turn run needs no more. */
  session?: ClaudeSessionState;
  /** The host asked for this turn to compact (`/compact`), so a compaction it reports is `manual`; otherwise the CLI started it, `auto`. */
  compact?: boolean;
}

/** What a Claude session learns in one turn and the next turn needs: the
 * start-up line names the qualified model only once per process, and a
 * `result` reports each model's real window only at the end of a turn. */
export interface ClaudeSessionState {
  /** The init line's fully-qualified model id, variant marker included. */
  model?: string;
  /** The window each model's `result` reported, keyed by its exact id, so
   * a later turn's live usage matches what its result will report. */
  contextWindows: Map<string, number>;
}

/** Fresh state for a new Claude session. */
export function createClaudeSessionState(): ClaudeSessionState {
  return { contextWindows: new Map() };
}

/** The window a result reported for the model this session, else a guess
 * from its id. */
export function knownContextWindow(
  session: ClaudeSessionState,
  model: string | undefined,
): number | undefined {
  return (model !== undefined ? session.contextWindows.get(model) : undefined)
    ?? contextWindowForModel(model);
}

/** The prompt uuids a `result` names, or undefined when it names none. */
function namedPromptUuids(parsed: StreamLine): string[] | undefined {
  const named: string[] = [];
  if (typeof parsed.user_message_uuid === "string") named.push(parsed.user_message_uuid);
  if (Array.isArray(parsed.user_message_uuids)) {
    for (const uuid of parsed.user_message_uuids) {
      if (typeof uuid === "string") named.push(uuid);
    }
  }
  return named.length > 0 ? named : undefined;
}

/** Translate one Claude turn's stream-json messages into host callbacks. One
 * translator per turn: session-id deduplication, usage attribution, and task
 * tracking are all scoped to it. */
export function createClaudeTurnTranslator(
  callbacks: AgentCallbacks,
  options: ClaudeTurnTranslatorOptions = {},
): ClaudeTurnTranslator {
  const { promptUuid } = options;
  const session = options.session ?? createClaudeSessionState();
  /** The prompt, then every steer, in the order the CLI received them. */
  const expected: string[] = promptUuid !== undefined ? [promptUuid] : [];
  /** How many of {@link expected} some `result` has answered. A result that
   * names one answers everything sent before it too: a CLI that names only
   * the last message of a batch still covers the batch. */
  let answeredCount = 0;
  let resultSeen = false;
  /** A subagent settled after the turn's result; the CLI's answer to its
   * notification is still to come. */
  let followUpPending = false;
  let echoedPromptUuid = false;
  /** The parent conversation produced output this turn (not a subagent). */
  let outputSeen = false;
  let isError = false;
  let errors: string[] = [];
  let sessionId: string | undefined;
  let sessionIdEmitted = false;
  let lastAssistantText: string | undefined;
  let resultText: string | undefined;
  let lastAssistantModel: string | undefined;
  let lastMessageUsage: ClaudeUsage | undefined;
  let lastUsage: TokenUsage | undefined;
  let compacted = false;
  /** The CLI said it is compacting and has not yet said it stopped. */
  let compacting = false;
  const compactionTrigger = options.compact === true ? "manual" : "auto";
  const agentToolCallIds = new Set<string>();
  const backgroundAgents = new Map<string, BackgroundAgentInfo>();
  const liveTaskIds = new Set<string>();
  const liveAgentTaskIds = new Set<string>();

  /** Subagents that settled after the turn's result, whose notification
   * hasn't come yet: the CLI reports a task's end before its notification. */
  const owedTasks = new Set<string>();
  /** Runs whose notification came after the turn's result and that the CLI
   * still owes an answer to. Each answer names its run, so a notification
   * that lands while the CLI is answering another is still waited for: one
   * flag would be cleared by the first answer. */
  const owedRuns = new Set<string>();
  /** The CLI has started answering a queued notification — it opens each
   * answer with an `init` — and hasn't written that answer's result yet. */
  let answeringQueued = false;
  /** Owed runs whose notification landed while the CLI was answering
   * another: the only ones that answer can have taken in. */
  const notifiedMidAnswer = new Set<string>();

  /** A task's end: an agent that ends after the turn's result is owed an
   * answer, once its notification comes. */
  const settleTask = (taskId: string): void => {
    liveTaskIds.delete(taskId);
    if (liveAgentTaskIds.delete(taskId) && resultSeen) owedTasks.add(taskId);
  };

  /** A task's notification, which the CLI answers with a result naming its
   * run. A CLI that names no run is waited for by a flag the next result
   * clears. */
  const notifyTask = (taskId: string, runId: string | undefined): void => {
    const live = liveAgentTaskIds.has(taskId);
    settleTask(taskId);
    if (!owedTasks.delete(taskId) && !(live && resultSeen)) return;
    if (!runId) {
      followUpPending = true;
      return;
    }
    owedRuns.add(runId);
    if (answeringQueued) notifiedMidAnswer.add(runId);
  };

  /** Whether a `result` answers some other command than this turn's prompt.
   * One that names prompts must name this one. One that names none is, after
   * the turn's own result, the CLI answering a subagent's notification on the
   * turn's behalf; before it, a leftover of some other command. */
  const isForeignResult = (parsed: StreamLine): boolean => {
    if (promptUuid === undefined) return false;
    const named = namedPromptUuids(parsed);
    if (named) return !named.some((uuid) => expected.includes(uuid));
    if (resultSeen) return false;
    if (echoesPromptUuid()) return true;
    // A CLI that does not echo: an empty success before the prompt produced
    // anything is the CLI settling a task left over from an earlier process.
    return !resultFailed(parsed) && !outputSeen && !parsed.result;
  };
  const emitBackgroundAgent = (agent: BackgroundAgentInfo): void => {
    backgroundAgents.set(agent.id, agent);
    safeCallback(() => callbacks.onBackgroundAgentUpdate?.(agent));
  };

  const emitUsage = (usage: TokenUsage): void => {
    lastUsage = usage;
    safeCallback(() => callbacks.onUsage?.(usage));
  };

  const emitSessionId = (id: string): void => {
    sessionId = id;
    if (sessionIdEmitted) return;
    sessionIdEmitted = true;
    safeCallback(() => callbacks.onSessionId?.(id));
  };

  /** A failed turn: an error subtype, or an API error the CLI reported as
   * the success subtype's text. */
  const resultFailed = (parsed: StreamLine): boolean =>
    parsed.is_error === true
    || (typeof parsed.subtype === "string" && parsed.subtype !== "success");

  /** This CLI names, on each result, the prompts it answers. */
  const echoesPromptUuid = (): boolean =>
    options.cliEchoesPromptUuid === true || echoedPromptUuid;

  /** The block streaming in is the model's reasoning. */
  let thinking = false;

  const handleStreamEvent = (parsed: StreamLine): void => {
    // Subagent prose streams through the parent's stdout tagged with the
    // spawning tool call — it belongs to that agent, not this transcript.
    if (parsed.parent_tool_use_id) return;
    // A message's blocks stream one at a time, so a stop ends the block that started last.
    if (parsed.event?.type === "content_block_start") {
      const block = parsed.event.content_block?.type;
      thinking = block === "thinking" || block === "redacted_thinking";
      if (thinking) safeCallback(() => callbacks.onThinkingStart?.());
      return;
    }
    if (parsed.event?.type === "content_block_stop") {
      if (thinking) safeCallback(() => callbacks.onThinkingEnd?.());
      thinking = false;
      return;
    }
    const delta = parsed.event?.type === "content_block_delta"
      ? parsed.event.delta
      : undefined;
    if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
      const text = delta.text;
      safeCallback(() => callbacks.onAssistantTextDelta?.(text));
    } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      const text = delta.thinking;
      safeCallback(() => callbacks.onThinkingDelta?.(text));
    }
  };

  const handleCompactBoundary = (parsed: StreamLine): void => {
    // A subagent compacting its own context leaves the turn's alone.
    if (parsed.parent_tool_use_id) return;
    const metadata: Record<string, unknown> = isRecord(parsed.compact_metadata)
      ? parsed.compact_metadata
      : {};
    const preTokens = optionalTokenCount(metadata.pre_tokens);
    const postTokens = optionalTokenCount(metadata.post_tokens);
    compacted = true;
    compacting = false;
    // The conversation's own doing, though no assistant message says so: a
    // CLI that does not echo prompt uuids must not read this turn's empty
    // result as a leftover.
    outputSeen = true;
    // Every size measured so far describes the history just replaced. Only
    // a request made after the boundary says how full the context is now.
    lastMessageUsage = undefined;
    lastUsage = undefined;
    const info: CompactionInfo = {
      // The CLI names it; when it doesn't, the turn does, as the start did.
      trigger: metadata.trigger === "auto" || metadata.trigger === "manual" ? metadata.trigger : compactionTrigger,
      ...(preTokens !== undefined ? { preTokens } : {}),
      ...(postTokens !== undefined ? { postTokens } : {}),
    };
    safeCallback(() => callbacks.onCompaction?.(info));
  };

  /** A `status` line: `compacting` opens a compaction, and null closes it, saying whether it failed. */
  const handleStatus = (parsed: StreamLine): void => {
    // A subagent compacting its own context leaves the turn's alone.
    if (parsed.parent_tool_use_id) return;
    if (parsed.status === "compacting") {
      if (compacting) return;
      compacting = true;
      const info: CompactionStartInfo = { trigger: compactionTrigger };
      safeCallback(() => callbacks.onCompactionStart?.(info));
      return;
    }
    if (parsed.status !== null || !compacting) return;
    compacting = false;
    // A success is told by the boundary that follows. Anything else ended the attempt without compacting: it failed, or the CLI gave up on it (a PreCompact hook blocked it, or it was skipped), and no boundary will come.
    if (parsed.compact_result === "success") return;
    const error = optionalString(parsed.compact_error);
    const info: CompactionFailureInfo = { trigger: compactionTrigger, ...(error ? { error } : {}) };
    safeCallback(() => callbacks.onCompactionFailed?.(info));
  };

  const handleInit = (parsed: StreamLine): void => {
    if (resultSeen) answeringQueued = true;
    if (typeof parsed.model === "string" && parsed.model) session.model = parsed.model;
    if (parsed.session_id) emitSessionId(parsed.session_id);
  };

  const handleTaskStarted = (parsed: StreamLine, taskId: string): void => {
    // Every task — a background Bash or Monitor as much as a subagent — is
    // live until it settles, so the host can tell a turn that leaves work
    // running behind it.
    liveTaskIds.add(taskId);
    const isAgent = parsed.task_type === "local_agent"
      || parsed.task_type === "remote_agent"
      || (typeof parsed.tool_use_id === "string" && agentToolCallIds.has(parsed.tool_use_id));
    if (!isAgent) return;
    liveAgentTaskIds.add(taskId);
    const now = Date.now();
    emitBackgroundAgent({
      id: taskId,
      provider: "claude",
      ...withoutUndefined({
        parentToolCallId: optionalString(parsed.tool_use_id),
        description: optionalString(parsed.description),
        agentType: optionalString(parsed.task_type),
      }),
      status: "running",
      startedAt: now,
      updatedAt: now,
    });
  };

  const handleTaskProgress = (parsed: StreamLine, taskId: string): void => {
    const current = backgroundAgents.get(taskId);
    if (!current) return;
    const usage = parsed.usage;
    const progress = {
      ...(current.progress ?? {}),
      ...(typeof usage?.total_tokens === "number" ? { totalTokens: usage.total_tokens } : {}),
      ...(typeof usage?.tool_uses === "number" ? { toolUses: usage.tool_uses } : {}),
      ...(typeof usage?.duration_ms === "number" ? { durationMs: usage.duration_ms } : {}),
      ...(typeof parsed.last_tool_name === "string"
        ? { lastToolName: parsed.last_tool_name }
        : {}),
    };
    emitBackgroundAgent({
      ...current,
      ...withoutUndefined({
        parentToolCallId: optionalString(parsed.tool_use_id),
        description: optionalString(parsed.description),
        agentType: optionalString(parsed.subagent_type),
        summary: optionalString(parsed.summary),
      }),
      ...(Object.keys(progress).length > 0 ? { progress } : {}),
      // A trailing progress rollup can arrive after the terminal
      // task_updated; it must not resurrect a finished agent.
      status: isTerminalAgentStatus(current.status) ? current.status : "running",
      updatedAt: Date.now(),
    });
  };

  const handleTaskUpdated = (parsed: StreamLine, taskId: string): void => {
    const patch = parsed.patch;
    if (isTerminalTaskStatus(patch?.status)) settleTask(taskId);
    const current = backgroundAgents.get(taskId);
    if (!current || !patch) return;
    const status = claudeBackgroundAgentStatus(patch.status) ?? current.status;
    const now = Date.now();
    emitBackgroundAgent({
      ...current,
      ...withoutUndefined({
        description: optionalString(patch.description),
        error: optionalString(patch.error),
      }),
      status,
      updatedAt: now,
      ...(isTerminalAgentStatus(status)
        ? {
            endedAt: current.endedAt
              ?? (typeof patch.end_time === "number" ? patch.end_time : now),
          }
        : {}),
    });
  };

  const handleSystem = (parsed: StreamLine): void => {
    switch (parsed.subtype) {
      case "compact_boundary":
        return handleCompactBoundary(parsed);
      case "status":
        return handleStatus(parsed);
      case "init":
        return handleInit(parsed);
    }
    const taskId = parsed.task_id;
    if (typeof taskId !== "string") return;
    switch (parsed.subtype) {
      case "task_started":
        return handleTaskStarted(parsed, taskId);
      case "task_progress":
        return handleTaskProgress(parsed, taskId);
      case "task_updated":
        return handleTaskUpdated(parsed, taskId);
      case "task_notification":
        if (isTerminalTaskStatus(parsed.status)) notifyTask(taskId, optionalString(parsed.run_id));
        return;
    }
  };

  const handleAssistant = (parsed: StreamLine): void => {
    const message = parsed.message;
    if (!message?.content) return;
    const texts: string[] = [];
    for (const block of message.content) {
      if (block.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        if (AGENT_TOOL_NAMES.has(block.name) && typeof block.id === "string") {
          agentToolCallIds.add(block.id);
        }
        const planItems = claudeTodoPlanItems(block.name, block.input);
        const summary = planItems
          ? planCompletionSummary(planItems)
          : summarizeClaudeTool(block.name, block.input);
        const info = {
          ...(typeof block.id === "string" ? { callId: block.id } : {}),
          name: block.name,
          ...(summary !== undefined ? { summary } : {}),
          ...(block.input ? { input: block.input } : {}),
          ...(planItems ? { planItems } : {}),
          ...(parsed.parent_tool_use_id ? { parentToolCallId: parsed.parent_tool_use_id } : {}),
        };
        safeCallback(() => callbacks.onToolUse?.(info));
      }
    }
    // Subagent prose belongs to the subagent, not this transcript —
    // matching the delta stream, which drops subagent fragments, so
    // fragments always concatenate to the next completed message. Its
    // tool calls above still belong in the parent transcript.
    if (!parsed.parent_tool_use_id) outputSeen = true;
    if (texts.length > 0 && !parsed.parent_tool_use_id) {
      const text = texts.join("");
      lastAssistantText = text;
      safeCallback(() => callbacks.onAssistantText?.(text));
    }
    // Subagent usage describes its own context. Synthetic notices, such as
    // usage limits, carry no model output and would overwrite real usage.
    if (parsed.parent_tool_use_id || message.model === "<synthetic>") return;
    const model = qualifyModel(message.model, session.model);
    // Track the responding model even on messages without usage, so the
    // result event can attribute usage to it rather than the largest-window
    // model in a multi-model turn.
    if (model) lastAssistantModel = model;
    if (message.usage) {
      // Live window is what an earlier result reported for the model, else
      // a guess from its id; the `result` event corrects it with the
      // authoritative modelUsage window.
      lastMessageUsage = message.usage;
      emitUsage(toClaudeUsage(message.usage, model, knownContextWindow(session, model)));
    }
  };

  const handleUser = (parsed: StreamLine): void => {
    // A user message's content may be plain text, which answers no call.
    const content = parsed.message?.content;
    if (!Array.isArray(content)) return;
    const results = content.filter(
      (block): block is ClaudeContentBlock & { tool_use_id: string } =>
        block.type === "tool_result" && typeof block.tool_use_id === "string",
    );
    // The structured output belongs to the message, so it is only one
    // call's when the message answers one call.
    const structured = results.length === 1 && parsed.tool_use_result !== undefined
      ? { structured: parsed.tool_use_result }
      : {};
    for (const block of results) {
      const result = {
        callId: block.tool_use_id,
        content: block.content,
        ...(typeof block.is_error === "boolean" ? { isError: block.is_error } : {}),
        ...structured,
        ...(parsed.parent_tool_use_id ? { parentToolCallId: parsed.parent_tool_use_id } : {}),
      };
      safeCallback(() => callbacks.onToolResult?.(result));
    }
  };

  const handleResult = (parsed: StreamLine): void => {
    if (namedPromptUuids(parsed)) echoedPromptUuid = true;
    if (isForeignResult(parsed)) return;
    // Remembered whether or not this result reports usage, so the next
    // turn's live window is the one Claude Code really runs the model at.
    for (const [key, entry] of Object.entries(parsed.modelUsage ?? {})) {
      if (!entry || typeof entry !== "object") continue;
      const window = toContextWindow(entry.contextWindow);
      if (window !== undefined) session.contextWindows.set(key, window);
    }
    // A follow-up that answers a notification with nothing to add leaves
    // the turn's last words in place.
    const followUp = resultSeen;
    resultSeen = true;
    followUpPending = false;
    answeringQueued = false;
    if (parsed.origin?.kind === "task-notification" && typeof parsed.origin.runId === "string") {
      owedRuns.delete(parsed.origin.runId);
      notifiedMidAnswer.delete(parsed.origin.runId);
    }
    const named = namedPromptUuids(parsed);
    if (named) {
      const last = Math.max(...named.map((uuid) => expected.indexOf(uuid)));
      answeredCount = Math.max(answeredCount, last + 1);
    } else if (echoesPromptUuid()) {
      // An echoing CLI names what it answers; this one answers a subagent's
      // notification, which leaves any steer still owed.
      answeredCount = Math.max(answeredCount, 1);
    } else {
      answeredCount = expected.length;
    }
    if (parsed.session_id) emitSessionId(parsed.session_id);
    if (typeof parsed.result === "string" && (!followUp || parsed.result)) {
      resultText = parsed.result;
    }
    isError = resultFailed(parsed);
    errors = Array.isArray(parsed.errors)
      ? parsed.errors.filter((entry): entry is string => typeof entry === "string")
      : [];
    // The result event's usage sums every request in the turn, so it does
    // not describe context occupancy on a multi-request turn — the last
    // per-message usage does. Take only the authoritative model/window
    // from here, falling back to the summed counts when no message carried
    // usage (then the turn had a single request and they coincide).
    // Skip zero totals and totals across a compaction. A failure can count
    // helper calls even when the parent never ran. Require a matching
    // per-model entry before using its totals.
    const preferred = lastAssistantModel ?? session.model;
    const primary = pickPrimaryModel(parsed.modelUsage, preferred, !isError);
    const occupancy = lastMessageUsage
      ?? (!compacted && (!isError || primary) && parsed.usage && countsTokens(parsed.usage) ? parsed.usage : undefined);
    if (occupancy) {
      const model = primary?.model ?? (isError ? preferred : lastAssistantModel);
      const contextWindow =
        primary?.contextWindow ?? knownContextWindow(session, model);
      emitUsage(toClaudeUsage(occupancy, model, contextWindow));
    }
  };

  const handle = (message: unknown): void => {
    if (!isRecord(message)) return;
    const parsed = message as StreamLine;
    switch (parsed.type) {
      // First: with --include-partial-messages these outnumber every other
      // line type by an order of magnitude.
      case "stream_event":
        return handleStreamEvent(parsed);
      case "system":
        return handleSystem(parsed);
      case "assistant":
        return handleAssistant(parsed);
      case "user":
        return handleUser(parsed);
      case "result":
        return handleResult(parsed);
    }
  };

  const allAnswered = (): boolean => answeredCount >= expected.length;
  /** The turn's own result is in and no subagent it started is still live. */
  const agentsSettled = (): boolean => resultSeen && liveAgentTaskIds.size === 0;
  /** The CLI still owes a result: a subagent's answer, or a steer's. */
  const owesFollowUp = (): boolean =>
    followUpPending || owedTasks.size > 0 || owedRuns.size > 0 || !allAnswered();

  return {
    handle,
    expectUserMessage(uuid: string) {
      expected.push(uuid);
    },
    get done() {
      return agentsSettled() && !owesFollowUp();
    },
    get resultSeen() {
      return resultSeen;
    },
    get awaitingFollowUp() {
      return agentsSettled() && owesFollowUp();
    },
    get followUpMayBeAbsorbed() {
      return agentsSettled() && !followUpPending && allAnswered()
        && !answeringQueued && owedTasks.size === 0 && owedRuns.size > 0
        && [...owedRuns].every((runId) => notifiedMidAnswer.has(runId));
    },

    get echoedPromptUuid() {
      return echoedPromptUuid;
    },
    get compacted() {
      return compacted;
    },
    liveTaskIds,
    liveAgentTaskIds,
    finish(): ClaudeTurnOutcome {
      // An error result carries its reasons in `errors`, not `result`; the
      // last assistant message would read as if the turn had succeeded.
      const text = isError && errors.length > 0
        ? errors.join("\n")
        : resultText ?? lastAssistantText ?? "";
      return {
        text: text.trim(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(lastUsage !== undefined ? { usage: lastUsage } : {}),
        isError,
        errors,
      };
    },
  };
}
