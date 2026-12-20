import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { AgentProvider } from "./providers.js";
import type { TokenUsage } from "./usage.js";

/** Injectable spawn primitive so hosts and tests can substitute their own. */
export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

/** What the agent did when it invoked a tool. `name` is always present; the
 * richer fields are best-effort and provider-normalized. */
export interface ToolUseInfo {
  /** Turn-local identity for a call whose result can supply additional display details. */
  traceId?: number;
  /** Provider-reported id that ties this invocation to its eventual result. */
  callId?: string;
  /** Provider-normalized tool name (e.g. "Edit", "Bash", or an MCP tool id). */
  name: string;
  /** One-line, human-readable summary of what the tool acted on — a file
   * path, shell command, search pattern, URL, or query. Omitted when the CLI
   * reported nothing meaningful to summarize. */
  summary?: string;
  /** Best-effort raw tool input as reported by the CLI (the Claude tool_use
   * `input`, or the Codex stream item), when available. */
  input?: Record<string, unknown>;
  /** Structured paths for an edit spanning several files, in provider order. */
  filePaths?: string[];
  /** Ordered tool identities inside one batch, including repetitions. */
  nestedToolNames?: string[];
  /** Provider-normalized Codex plan/todo snapshot, when this tool updates one. */
  planItems?: ToolPlanItem[];
  /** The tool call that started the subagent making this call (Claude's
   * `parent_tool_use_id`). Absent on the parent turn's own calls. */
  parentToolCallId?: string;
}

/** A completed tool result as reported by the provider. Hosts should treat
 * `content` as opaque unless they recognize the corresponding tool. */
export interface ToolResultInfo {
  /** Complete display replacement for a previously reported invocation, never a new call. */
  refinedUse?: ToolUseInfo;
  /** Matches {@link ToolUseInfo.callId}. */
  callId: string;
  content: unknown;
  isError?: boolean;
  /** The tool's full structured output, opaque (Claude's `tool_use_result`):
   * its shape is per tool, keyed by the call's name. Absent when the CLI sent
   * none, or when one message answered several calls and it can't be told
   * whose it is. */
  structured?: unknown;
  /** See {@link ToolUseInfo.parentToolCallId}. */
  parentToolCallId?: string;
}

/** One provider-normalized item from a Codex plan/todo snapshot. */
export interface ToolPlanItem {
  text: string;
  status: string;
}

/** Provider-normalized state of a background subagent. Each callback carries
 * a complete snapshot and supersedes the prior snapshot with the same `id`. */
export type BackgroundAgentStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "interrupted";

export interface BackgroundAgentProgress {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  lastToolName?: string;
}

export interface BackgroundAgentInfo {
  /** Claude task id, Codex child thread id, the agy tool call that started
   * the subagent, or OpenCode's child session id. Stable within the parent
   * turn. */
  id: string;
  provider: AgentProvider;
  /** Tool invocation that originally spawned the agent, when reported. */
  parentToolCallId?: string;
  description?: string;
  agentType?: string;
  status: BackgroundAgentStatus;
  summary?: string;
  error?: string;
  progress?: BackgroundAgentProgress;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
}

/** Where one MCP server stands, normalized across providers. */
export interface McpServerStatusInfo {
  name: string;
  status: "connecting" | "connected" | "failed" | "needs-auth" | "disabled";
  /** Why it failed, when the provider says. */
  error?: string;
}

/** An MCP server asking the user for something mid-tool-call. Provider-specific
 * forms a host could not answer never reach it: the runner declines those. */
export type McpElicitationRequest = { serverName: string; message: string } & (
  | { mode: "form"; requestedSchema: Record<string, unknown> }
  | { mode: "url"; url: string }
);

export interface McpElicitationResponse {
  action: "accept" | "decline" | "cancel";
  /** The form's values, on `accept` of a form. */
  content?: Record<string, unknown>;
}

/** The agent's conversation was compacted: its history replaced by a summary
 * so the context window has room again. */
export interface CompactionInfo {
  /** `manual` when the host asked for it, `auto` when the CLI decided to. */
  trigger: "manual" | "auto";
  /** Tokens in the context before compacting, as the CLI counted them. */
  preTokens?: number;
  /** The CLI's own estimate of what is left. Claude counts it differently
   * from {@link TokenUsage.contextTokens}, so it is no stand-in for that. */
  postTokens?: number;
}

/** The CLI began compacting the conversation. */
export interface CompactionStartInfo {
  /** `manual` when the host asked for it, `auto` when the CLI decided to. */
  trigger: "manual" | "auto";
}

/** The CLI gave up on a compaction, leaving the conversation as it was. */
export interface CompactionFailureInfo {
  /** `manual` when the host asked for it, `auto` when the CLI decided to. */
  trigger: "manual" | "auto";
  /** The CLI's reason, when it gave one. */
  error?: string;
}

export interface AgentCallbacks {
  /** Fired once with the CLI's session/thread id as soon as it is known. */
  onSessionId?: (id: string) => void;
  /** Fired for each completed assistant message of the parent turn.
   * Background-subagent prose is excluded — mirroring
   * {@link onAssistantTextDelta} — so a subagent's answer never masquerades
   * as the turn's transcript; its state streams through
   * {@link onBackgroundAgentUpdate} instead. */
  onAssistantText?: (text: string) => void;
  /** Fired with each fragment of assistant prose as the model produces it,
   * before the completed message arrives via {@link onAssistantText}. Supplying
   * it opts the run into partial-message streaming, which roughly doubles the
   * CLI's output volume — omit it for metadata runs that only need the result.
   *
   * Fragments cover assistant prose only: extended thinking streams through
   * {@link onThinkingDelta}, while streamed tool input and background-subagent
   * output are excluded. Concatenating every fragment between two
   * `onAssistantText` calls reproduces the later message, so hosts should treat
   * a fragment as scratch state that the completed message supersedes, never as
   * transcript content in its own right. */
  onAssistantTextDelta?: (delta: string) => void;
  /** Fired best-effort per provider with each fragment of parent-turn model
   * reasoning as the model produces it. Models that omit or redact reasoning
   * text, or have reasoning summaries turned off, emit none. Excludes
   * background subagents and replayed session history, and never enters
   * {@link onAssistantText} or `RunResult.text`. */
  onThinkingDelta?: (delta: string) => void;
  /** Fired when the parent turn's model starts a reasoning step, whether or not it shares the step's text. Claude and Codex report it, but not an isolated Codex run; Antigravity, OpenCode and Hermes don't, so there a step starts with its first {@link onThinkingDelta} and ends at the next output. */
  onThinkingStart?: () => void;
  /** Fired when the step {@link onThinkingStart} reported ends. A turn cut off mid-step never fires it. */
  onThinkingEnd?: () => void;
  /** Fired when the agent invokes a tool (deduplicated per tool invocation). */
  onToolUse?: (info: ToolUseInfo) => void;
  /** Fired when the provider reports the result for a tool invocation. */
  onToolResult?: (info: ToolResultInfo) => void;
  /** Fired whenever a background subagent starts, progresses, or finishes.
   * Repeated calls with the same id are replace-in-place snapshots. */
  onBackgroundAgentUpdate?: (info: BackgroundAgentInfo) => void;
  /** Raw stderr chunks from the CLI process. */
  onStderr?: (chunk: string) => void;
  /** Fired with a normalized context-usage snapshot whenever the CLI reports
   * token counts. Claude fires it per assistant message (live) and once more
   * at the end with the authoritative window merged into the last snapshot;
   * regular Codex fires it once after completion using app-server's
   * authoritative last request and model context window, and isolated Codex
   * once from the exec turn summary. Each call supersedes the last. */
  onUsage?: (usage: TokenUsage) => void;
  /** Fired when the conversation is compacted, whether a host asked for it
   * (`compact()` on a session) or the CLI did it on its own mid-turn. The
   * size after compacting arrives through {@link onUsage}, when it is known. */
  onCompaction?: (info: CompactionInfo) => void;
  /** The CLI began compacting; onCompaction or onCompactionFailed ends it, or the turn settling does. */
  onCompactionStart?: (info: CompactionStartInfo) => void;
  /** Claude and OpenCode: the CLI ended a compaction without compacting (it failed, or a hook or the CLI called it off), and the turn may go on. */
  onCompactionFailed?: (info: CompactionFailureInfo) => void;
  /** Fired with the MCP servers' status at the start of each turn on a
   * long-lived session and whenever one changes during it. Each call is a
   * snapshot that replaces the last, of every server the CLI reports: Claude
   * lists disabled ones, while Codex only reports servers it starts. Claude runs and Codex sessions:
   * a one-off Codex run does not report status. */
  onMcpStatus?: (servers: McpServerStatusInfo[]) => void;
  /** Answers an MCP server's request for user input while the tool call waits.
   * Without it a request is declined. A throw cancels it, and `signal` fires
   * when the request stops mattering (the turn ended, the session closed, or
   * the CLI gave up), at which point the answer is ignored. Claude runs and
   * Codex sessions: a one-off Codex run leaves requests to Codex.
   *
   * Codex decides first: under approval policy `never` it answers most
   * requests itself, so only forms with fields in a full-access turn get here.
   * See the README. */
  onMcpElicitation?: (
    request: McpElicitationRequest,
    context: { signal: AbortSignal },
  ) => Promise<McpElicitationResponse>;
}

export interface CommonRunOptions extends AgentCallbacks {
  prompt: string;
  cwd: string;
  /** Path or name of the CLI binary. Defaults to the tool name on PATH. */
  executablePath?: string;
  /** Base environment for the child. Defaults to process.env. Nesting-guard
   * variables are stripped from it either way. */
  env?: NodeJS.ProcessEnv;
  /** When aborted, the child gets SIGTERM, then SIGKILL after a grace period,
   * and the returned promise rejects with an AbortError. */
  signal?: AbortSignal;
  /** Optional wall-clock limit. Uses the same kill path as abort and rejects
   * with a TimeoutError. No timeout when omitted. */
  timeoutMs?: number;
  spawnFn?: SpawnFn;
}

export interface RunResult {
  /** Final assistant text of the turn ("" when the CLI produced none). */
  text: string;
  exitCode: number;
  /** Claude session id / Codex thread id / agy or OpenCode session id, when
   * the CLI reported one. */
  sessionId?: string;
  /** The latest context-usage snapshot of the turn, when the CLI reported any
   * token counts. Matches the final {@link AgentCallbacks.onUsage} value. */
  usage?: TokenUsage;
}
