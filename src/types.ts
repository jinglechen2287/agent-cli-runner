import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { AgentProvider } from "./providers.js";
import type { TokenUsage } from "./usage.js";

/** Injectable spawn primitive so hosts and tests can substitute their own. */
export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** What the agent did when it invoked a tool. `name` is always present; the
 * richer fields are best-effort and provider-normalized. */
export interface ToolUseInfo {
  /** Ties this use to a later {@link ToolResultInfo.refinedUse}. Unique within the turn, and set
   * only when the result may refine the use. */
  traceId?: number;
  /** Provider-reported id that ties this invocation to its eventual result. */
  callId?: string;
  /** Provider-normalized tool name (e.g. "Edit", "Bash", or an MCP tool id). */
  name: string;
  /** One line about what the tool acted on, such as a file path, shell
   * command, search pattern, URL or query. Omitted when the CLI reported
   * nothing to summarize. */
  summary?: string;
  /** Raw tool input as the CLI reported it, when it did: the Claude tool_use
   * `input`, the Codex stream item, or an ACP call's arguments. */
  input?: Record<string, unknown>;
  /** The files of an edit, in the provider's order. Set on a use named `Edit` or `MultiEdit`,
   * but not on a `Write` or `NotebookEdit`. */
  filePaths?: string[];
  /** The tools one OpenCode `ExecuteBatch` call ran, in order and with repeats. */
  nestedToolNames?: string[];
  /** The whole plan or todo list, when this call updates one. */
  planItems?: ToolPlanItem[];
  /** The tool call that started the subagent making this call. Reported by
   * Claude and OpenCode. Absent on the parent turn's own calls. */
  parentToolCallId?: string;
  /** The {@link BackgroundAgentInfo.id} of the subagent making this call. Reported
   * by OpenCode, whose subagents can use a `callId` that the turn uses too. */
  agentId?: string;
}

/** A completed tool result as reported by the provider. Hosts should treat
 * `content` as opaque unless they recognize the corresponding tool. */
export interface ToolResultInfo {
  /** Replaces the use reported under the same `traceId`, once the provider has said more about it. Never a new call. */
  refinedUse?: ToolUseInfo;
  /** Matches {@link ToolUseInfo.callId}, of the use with the same `agentId`. */
  callId: string;
  content: unknown;
  isError?: boolean;
  /** The tool's structured output, whose shape depends on the tool: Claude's
   * `tool_use_result`, or an ACP call's raw output. Absent when the CLI sent
   * none, or when one Claude message answered several calls and it can't be
   * told whose it is. */
  structured?: unknown;
  /** See {@link ToolUseInfo.parentToolCallId}. */
  parentToolCallId?: string;
  /** See {@link ToolUseInfo.agentId}. */
  agentId?: string;
}

/** One provider-normalized item of a plan or todo list. */
export interface ToolPlanItem {
  text: string;
  status: string;
}

/** Provider-normalized state of a background subagent. Each callback carries
 * a complete snapshot and supersedes the prior snapshot with the same `id`. */
export type BackgroundAgentStatus = "pending" | "running" | "completed" | "failed" | "interrupted";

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

export interface AcpStdioMcpServer {
  type?: "stdio";
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface AcpRemoteMcpServer<Transport extends "http" | "sse" = "http" | "sse"> {
  type: Transport;
  name: string;
  url: string;
  headers?: Record<string, string>;
}

/** An MCP server for a session of an ACP provider (agy, OpenCode, Hermes or Grok). */
export type AcpMcpServer = AcpStdioMcpServer | AcpRemoteMcpServer;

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
  { mode: "form"; requestedSchema: Record<string, unknown> } | { mode: "url"; url: string }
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
  /** Fired once per turn with the CLI's session/thread id as soon as it is known. */
  onSessionId?: (id: string) => void;
  /** Fired for each completed assistant message of the parent turn.
   * Background-subagent prose is excluded, as in {@link onAssistantTextDelta}.
   * A subagent's state arrives through {@link onBackgroundAgentUpdate}. */
  onAssistantText?: (text: string) => void;
  /** Fired with each fragment of assistant prose as the model produces it,
   * before the completed message arrives through {@link onAssistantText}. Isolated
   * Codex runs don't report it.
   *
   * Fragments cover assistant prose only: extended thinking streams through
   * {@link onThinkingDelta}, while streamed tool input and background-subagent
   * output are excluded. Fragments are provisional: the completed message is
   * what counts, and replaces every fragment since the last one. A message can
   * come without any, or with only part of its text in them, as when Codex
   * tells of it only at the end of the turn. */
  onAssistantTextDelta?: (delta: string) => void;
  /** Fired best-effort per provider with each fragment of parent-turn model
   * reasoning as the model produces it. Models that omit or redact reasoning
   * text, or have reasoning summaries turned off, emit none. Excludes
   * background subagents and replayed session history, and never enters
   * {@link onAssistantText} or `RunResult.text`. */
  onThinkingDelta?: (delta: string) => void;
  /** Fired when the parent turn's model starts a reasoning step, whether or not it shares the
   * step's text. Claude and Codex report it, but not an isolated Codex run. Antigravity, OpenCode,
   * Hermes and Grok don't, so there a step starts with its first {@link onThinkingDelta} and ends
   * at the next output. */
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
  /** Raw stderr chunks from the CLI process. A Codex run on a client of the
   * host's own doesn't call it: listen on the client. */
  onStderr?: (chunk: string) => void;
  /** Fired with a normalized context-usage snapshot whenever the CLI reports
   * token counts. Each call supersedes the last. Claude fires it per assistant
   * message, and once more at the end with the window its result reported.
   * Codex fires it as counts arrive during the turn, and an isolated Codex run
   * once from the exec turn summary. Antigravity, OpenCode, Hermes and Grok
   * fire it with the context size and window as they work. */
  onUsage?: (usage: TokenUsage) => void;
  /** Fired when the conversation is compacted, whether a host asked for it
   * (`compact()` on a session) or the CLI did it on its own mid-turn. The
   * size after compacting arrives through {@link onUsage}, when it is known. */
  onCompaction?: (info: CompactionInfo) => void;
  /** The CLI began compacting; onCompaction or onCompactionFailed ends it, or the turn settling does. */
  onCompactionStart?: (info: CompactionStartInfo) => void;
  /** Claude, Antigravity, OpenCode and Hermes: the CLI ended a compaction
   * without compacting (it failed, or a hook or the CLI called it off). The
   * turn may go on, except a `compact()` turn, which rejects on all but Claude. */
  onCompactionFailed?: (info: CompactionFailureInfo) => void;
  /** Fired with the MCP servers' status at the start of each turn on a
   * long-lived session and whenever one changes during it. Each call is a
   * snapshot that replaces the last, of every server the CLI reports: Claude
   * lists disabled ones, while Codex only reports servers it starts. For Claude
   * and Codex sessions: a one-off Codex run does not report status. */
  onMcpStatus?: (servers: McpServerStatusInfo[]) => void;
  /** Answers an MCP server's request for user input while the tool call waits.
   * Without it a request is declined. A throw cancels it, and `signal` fires
   * when the request stops mattering (the turn ended, the session closed, or
   * the CLI gave up), at which point the answer is ignored. For Claude, Codex
   * sessions and Hermes: a one-off Codex run has no answer to give.
   *
   * Codex decides first: under approval policy `never` it answers most
   * requests itself, so only forms with fields in a full-access turn get here.
   * See docs/codex.md. */
  onMcpElicitation?: (
    request: McpElicitationRequest,
    context: { signal: AbortSignal },
  ) => Promise<McpElicitationResponse>;
}

/** What stops a run, a turn or a compaction before it ends by itself. */
export interface TurnLimits {
  /** When aborted, the turn is cancelled the provider's own way, and the
   * process is stopped if it doesn't answer in time. An isolated Codex run is
   * stopped with SIGTERM, then SIGKILL. The returned promise rejects with an
   * AbortError. */
  signal?: AbortSignal;
  /** Wall-clock limit in milliseconds, for a run starting the CLI included.
   * Stops the turn as `signal` does, and rejects with a TimeoutError. From 0 to
   * 2,147,483,647. No timeout when omitted. */
  timeoutMs?: number;
}

/** What a turn takes on every provider. */
export interface CommonTurnOptions extends AgentCallbacks, TurnLimits {
  prompt: string;
}

/** How a CLI is started, wherever one is. */
export interface CliLaunchOptions {
  /** Path or name of the CLI binary. Defaults to the tool name on PATH. */
  executablePath?: string;
  /** Base environment for the child. Defaults to process.env. Nesting-guard
   * variables are stripped from it either way. */
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
}

export interface CommonRunOptions extends CommonTurnOptions, CliLaunchOptions {
  cwd: string;
}

/** An ACP agent's `session/request_permission`, as its host is asked it. */
export interface AcpPermissionRequest {
  /** `question`: the agent's own question to the user, not an approval. */
  kind: "approval" | "question";
  toolCall: ToolUseInfo;
  options: Array<{ id: string; name: string; kind: string }>;
  /** The files the request is about (its locations and diff targets), when
   * the provider reports them. */
  paths?: string[];
}

/** An option id from the request, or "cancel". */
export type AcpPermissionAnswer = string;

export type AcpPermissionCallback = (
  request: AcpPermissionRequest,
  context: { signal: AbortSignal },
) => Promise<AcpPermissionAnswer>;

/** The images of a turn, on providers with the capability `images`. */
export interface TurnImages {
  /** Local images to send with the prompt. A relative path starts from the
   * session's `cwd`. */
  imagePaths?: string[];
}

/** Settings of a turn's own, on providers with the capability `turnSettings`. */
export interface TurnSettings {
  /** The model for this turn. */
  model?: string;
  /** The reasoning effort for this turn. */
  effort?: string;
}

/** Who answers for a turn's tool calls, on providers with `permissionCallback`. */
export interface TurnPermissions {
  /** Answers the CLI's permission requests with the id of one of the request's
   * options, or "cancel". Without it they are declined. The other providers ask
   * no one, and never call it. */
  onPermissionRequest?: AcpPermissionCallback;
}

/** What a turn takes on a session of any provider. Each adds options of its own.
 * A provider without the capability for `imagePaths`, `model` or `effort`
 * refuses a turn that has one, with an error of kind `invalid_request`. */
export type AgentTurnOptions = CommonTurnOptions & TurnImages & TurnSettings & TurnPermissions;

/** What every session's `steer` takes. */
export interface AgentSteerOptions {
  /** More input for the running turn, as the user would type it mid-turn. */
  prompt: string;
}

/** What a compaction takes on every provider that has one. */
export type AgentCompactOptions = AgentCallbacks &
  TurnLimits & {
    /** What the summary should keep. On providers with `compactionFocus`. */
    instructions?: string;
  };

/** What every provider's session offers, for a host that drives them alike.
 * What only some offer, such as steering and compaction, PROVIDER_CAPABILITIES
 * tells. */
export interface AgentSession {
  /** The provider's id for the conversation, to resume it by. */
  readonly sessionId: string;
  readonly cwd: string;
  readonly closed: boolean;
  /** Run one turn. Rejects with a `SessionStateError` while another runs, and
   * once the session is closed. */
  runTurn(options: AgentTurnOptions): Promise<RunResult>;
  /** Hand more input to the running turn. On providers with `steering`. */
  steer?(options: AgentSteerOptions): Promise<void>;
  /** Compact the conversation, as a turn of its own. On providers with `compaction`. */
  compact?(options?: AgentCompactOptions): Promise<RunResult>;
  /** Told once why the session closed; at once when it already has. */
  onClose(handler: (error: Error) => void): () => void;
  close(): Promise<void>;
}

export interface RunResult {
  /** Final assistant text of the turn ("" when the CLI produced none). */
  text: string;
  /** Always 0: a failed turn rejects. */
  exitCode: number;
  /** The provider's id for the conversation, to resume it by: a Codex thread
   * id, or another provider's session id. Absent when the CLI reported none. */
  sessionId?: string;
  /** The latest context-usage snapshot of the turn, when the CLI reported any
   * token counts. Matches the final {@link AgentCallbacks.onUsage} value, but
   * for a Claude turn that compacted and measured nothing after it: a count
   * from before says nothing of what is left, so this is absent then. */
  usage?: TokenUsage;
}
