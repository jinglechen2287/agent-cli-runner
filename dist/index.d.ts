import { HookEvent, HookCallbackMatcher, SDKUserMessage, Options, McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
export { HookCallback as ClaudeHookCallback, HookCallbackMatcher as ClaudeHookCallbackMatcher, HookInput as ClaudeHookInput, HookJSONOutput as ClaudeHookOutput, McpServerConfig as ClaudeMcpServerConfig, PreToolUseHookInput as ClaudePreToolUseHookInput, PreToolUseHookSpecificOutput as ClaudePreToolUseHookOutput } from '@anthropic-ai/claude-agent-sdk';
import { SpawnOptions, ChildProcess } from 'node:child_process';

/**
 * The providers this library runs, and what it can do with each of them.
 * The capabilities are facts about the CLIs as this library drives them;
 * host policy (which turns a product allows, say) stays with the host.
 */
type AgentProvider = "claude" | "codex" | "agy" | "opencode" | "hermes" | "grok";
/** What this library can do with one CLI. */
interface ProviderCapabilities {
    /** A turn can run on a chosen service tier (`serviceTier`). */
    serviceTiers: boolean;
    /** A session takes one turn after another; otherwise each opens its own. */
    multiTurn: boolean;
    /** A session can hand more input to a running turn (`steer()`). */
    steering: boolean;
    /** A session can compact its conversation when asked (`compact()`). */
    compaction: boolean;
    /** `compact()` takes focus instructions for the summary. */
    compactionFocus: boolean;
    /** A run can be a throwaway fork of a session (`forkSessionId`). */
    sideFork: boolean;
    /** A session can be copied into a new one that carries on
     * (`forkClaudeSession`, `forkCodexThread`, `forkAgySession`,
     * `forkOpencodeSession` or `forkHermesSession`). */
    lastingFork: boolean;
    /** A saved session can be deleted (`deleteClaudeSession`,
     * `deleteAgySession`, `deleteOpencodeSession` or `deleteHermesSession`). */
    deleteSession: boolean;
    /** `onMcpStatus` fires (on long-lived sessions). */
    mcpStatus: boolean;
    /** `onMcpElicitation` can be asked. */
    mcpElicitation: boolean;
    /** In-process hooks can guard every tool call before it runs. */
    toolHooks: boolean;
    /** The host answers the CLI's own permission requests per call
     * (`onPermissionRequest`). */
    permissionCallback: boolean;
    /** A turn can be held read-only by the CLI (Codex's read-only sandbox,
     * Claude's plan permission mode, OpenCode's `plan` policies). */
    readOnlyTurns: boolean;
    /** Prompts can carry local images (`imagePaths`). */
    images: boolean;
    /** A turn can take a `model` and an `effort` of its own. */
    turnSettings: boolean;
}
declare const PROVIDER_CAPABILITIES: Readonly<Record<AgentProvider, Readonly<ProviderCapabilities>>>;

/**
 * Provider-normalized token accounting, so a host can render one context-usage
 * meter for every provider without knowing any CLI's raw shape.
 */
/**
 * Normalized token counts for the turn. `contextTokens` comes from the latest
 * provider request rather than cumulative turn totals, so it can drive a
 * current context-window meter for every provider.
 */
interface TokenUsage {
    /**
     * Tokens occupying the model's context window: the size the CLI reports, or
     * fresh input plus cached input, Claude's cache writes included.
     */
    contextTokens: number;
    /** Fresh (non-cached) input tokens. 0 in the snapshots that ACP providers
     * send while they work. */
    inputTokens: number;
    /** Input tokens read from the cache. */
    cachedInputTokens: number;
    /**
     * Provider-reported output tokens. Codex includes its separately reported
     * reasoning-token subset in this count.
     */
    outputTokens: number;
    /**
     * Model that produced this usage, when known. An isolated Codex run reports
     * none, so there it is the model the host asked for.
     */
    model?: string;
    /**
     * The model's total context window in tokens, when known — reported by the
     * provider or resolved from the model id via {@link contextWindowForModel}.
     * Absent when neither source could supply it; render the raw token count
     * without a percentage in that case.
     */
    contextWindow?: number;
}
/**
 * Context-window sizes for models whose id doesn't follow a simple family rule.
 * Values are best-effort fallbacks for callers without a provider-reported
 * window; `runCodex` prefers app-server's authoritative effective window.
 * Anthropic models are handled by {@link CLAUDE_CONTEXT_WINDOWS} instead.
 */
declare const KNOWN_CONTEXT_WINDOWS: Readonly<Record<string, number>>;
/**
 * The Claude models whose window isn't their generation's, by canonical id: 1M
 * from Claude 5 on, and 200k before. To check them against a Claude Code
 * release, search its binary's strings for `context:{window:`. Claude Code also
 * honors a `[1m]` marker on any model, handled before this table.
 */
declare const CLAUDE_CONTEXT_WINDOWS: Readonly<Record<string, number>>;
/**
 * Best-effort context window (in tokens) for a model id, or `undefined` when it
 * can't be determined. Consults {@link KNOWN_CONTEXT_WINDOWS} first. Claude ids
 * get 1M for any `[1m]` variant, else what {@link CLAUDE_CONTEXT_WINDOWS} or
 * their generation says; Codex `gpt-5.6*` / other `gpt-5*` models get 372k /
 * 272k. Only the part after the last slash counts, and after Hermes's `provider:`.
 */
declare function contextWindowForModel(model: string | undefined): number | undefined;

/** Injectable spawn primitive so hosts and tests can substitute their own. */
type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
/** What the agent did when it invoked a tool. `name` is always present; the
 * richer fields are best-effort and provider-normalized. */
interface ToolUseInfo {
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
interface ToolResultInfo {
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
interface ToolPlanItem {
    text: string;
    status: string;
}
/** Provider-normalized state of a background subagent. Each callback carries
 * a complete snapshot and supersedes the prior snapshot with the same `id`. */
type BackgroundAgentStatus = "pending" | "running" | "completed" | "failed" | "interrupted";
interface BackgroundAgentProgress {
    totalTokens?: number;
    toolUses?: number;
    durationMs?: number;
    lastToolName?: string;
}
interface BackgroundAgentInfo {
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
interface AcpStdioMcpServer {
    type?: "stdio";
    name: string;
    command: string;
    args?: string[];
    env?: Record<string, string>;
}
interface AcpRemoteMcpServer<Transport extends "http" | "sse" = "http" | "sse"> {
    type: Transport;
    name: string;
    url: string;
    headers?: Record<string, string>;
}
/** An MCP server for a session of an ACP provider (agy, OpenCode, Hermes or Grok). */
type AcpMcpServer = AcpStdioMcpServer | AcpRemoteMcpServer;
/** Where one MCP server stands, normalized across providers. */
interface McpServerStatusInfo {
    name: string;
    status: "connecting" | "connected" | "failed" | "needs-auth" | "disabled";
    /** Why it failed, when the provider says. */
    error?: string;
}
/** An MCP server asking the user for something mid-tool-call. Provider-specific
 * forms a host could not answer never reach it: the runner declines those. */
type McpElicitationRequest = {
    serverName: string;
    message: string;
} & ({
    mode: "form";
    requestedSchema: Record<string, unknown>;
} | {
    mode: "url";
    url: string;
});
interface McpElicitationResponse {
    action: "accept" | "decline" | "cancel";
    /** The form's values, on `accept` of a form. */
    content?: Record<string, unknown>;
}
/** The agent's conversation was compacted: its history replaced by a summary
 * so the context window has room again. */
interface CompactionInfo {
    /** `manual` when the host asked for it, `auto` when the CLI decided to. */
    trigger: "manual" | "auto";
    /** Tokens in the context before compacting, as the CLI counted them. */
    preTokens?: number;
    /** The CLI's own estimate of what is left. Claude counts it differently
     * from {@link TokenUsage.contextTokens}, so it is no stand-in for that. */
    postTokens?: number;
}
/** The CLI began compacting the conversation. */
interface CompactionStartInfo {
    /** `manual` when the host asked for it, `auto` when the CLI decided to. */
    trigger: "manual" | "auto";
}
/** The CLI gave up on a compaction, leaving the conversation as it was. */
interface CompactionFailureInfo {
    /** `manual` when the host asked for it, `auto` when the CLI decided to. */
    trigger: "manual" | "auto";
    /** The CLI's reason, when it gave one. */
    error?: string;
}
interface AgentCallbacks {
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
    onMcpElicitation?: (request: McpElicitationRequest, context: {
        signal: AbortSignal;
    }) => Promise<McpElicitationResponse>;
}
/** What stops a run, a turn or a compaction before it ends by itself. */
interface TurnLimits {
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
interface CommonTurnOptions extends AgentCallbacks, TurnLimits {
    prompt: string;
}
/** How a CLI is started, wherever one is. */
interface CliLaunchOptions {
    /** Path or name of the CLI binary. Defaults to the tool name on PATH. */
    executablePath?: string;
    /** Base environment for the child. Defaults to process.env. Nesting-guard
     * variables are stripped from it either way. */
    env?: NodeJS.ProcessEnv;
    spawnFn?: SpawnFn;
}
interface CommonRunOptions extends CommonTurnOptions, CliLaunchOptions {
    cwd: string;
}
/** An ACP agent's `session/request_permission`, as its host is asked it. */
interface AcpPermissionRequest {
    /** `question`: the agent's own question to the user, not an approval. */
    kind: "approval" | "question";
    toolCall: ToolUseInfo;
    options: Array<{
        id: string;
        name: string;
        kind: string;
    }>;
    /** The files the request is about (its locations and diff targets), when
     * the provider reports them. */
    paths?: string[];
}
/** An option id from the request, or "cancel". */
type AcpPermissionAnswer = string;
type AcpPermissionCallback = (request: AcpPermissionRequest, context: {
    signal: AbortSignal;
}) => Promise<AcpPermissionAnswer>;
/** The images of a turn, on providers with the capability `images`. */
interface TurnImages {
    /** Local images to send with the prompt. A relative path starts from the
     * session's `cwd`. */
    imagePaths?: string[];
}
/** Settings of a turn's own, on providers with the capability `turnSettings`. */
interface TurnSettings {
    /** The model for this turn. */
    model?: string;
    /** The reasoning effort for this turn. */
    effort?: string;
}
/** Who answers for a turn's tool calls, on providers with `permissionCallback`. */
interface TurnPermissions {
    /** Answers the CLI's permission requests with the id of one of the request's
     * options, or "cancel". Without it they are declined. The other providers ask
     * no one, and never call it. */
    onPermissionRequest?: AcpPermissionCallback;
}
/** What a turn takes on a session of any provider. Each adds options of its own.
 * A provider without the capability for `imagePaths`, `model` or `effort`
 * refuses a turn that has one, with an error of kind `invalid_request`. */
type AgentTurnOptions = CommonTurnOptions & TurnImages & TurnSettings & TurnPermissions;
/** What every session's `steer` takes. */
interface AgentSteerOptions {
    /** More input for the running turn, as the user would type it mid-turn. */
    prompt: string;
}
/** What a compaction takes on every provider that has one. */
type AgentCompactOptions = AgentCallbacks & TurnLimits & {
    /** What the summary should keep. On providers with `compactionFocus`. */
    instructions?: string;
};
/** What every provider's session offers, for a host that drives them alike.
 * What only some offer, such as steering and compaction, PROVIDER_CAPABILITIES
 * tells. */
interface AgentSession {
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
interface RunResult {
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

/** Claude Code permission modes. `manual` is this package's name for the
 * CLI's `default` (prompt-for-everything) mode. */
type ClaudePermissionMode = "acceptEdits" | "auto" | "bypassPermissions" | "manual" | "dontAsk" | "plan";
/** In-process hook callbacks, keyed by hook event — the Agent SDK's shape. */
type ClaudeHooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;
/** The slice of the Agent SDK's `Query` a session drives. */
interface ClaudeQuery extends AsyncIterable<unknown> {
    interrupt(): Promise<unknown>;
    close(): void;
    /** Absent on a scripted query that doesn't model it. */
    mcpServerStatus?(): Promise<ReadonlyArray<{
        name: string;
        status: string;
        error?: string;
    }>>;
    /** The data behind `/context`. Absent on a scripted query that doesn't model it. */
    getContextUsage?(opts?: {
        detail?: "summary" | "full";
    }): Promise<ClaudeContextUsage>;
}
/** The slice of the Agent SDK's context-usage answer a session reads. */
interface ClaudeContextUsage {
    /** Tokens the context holds now, counted with the token-count API. */
    totalTokens: number;
    /** The window those tokens are measured against. */
    maxTokens?: number;
    model?: string;
}
/** The Agent SDK's `query()`, narrowed to the streaming-input form a session
 * uses. Injectable so tests can script the message stream. */
type ClaudeQueryFn = (params: {
    prompt: AsyncIterable<SDKUserMessage>;
    options: Options;
}) => ClaudeQuery;
/** How long an interrupted turn may take to deliver its `result` before the
 * process is killed without waiting for it. */
declare const CLAUDE_INTERRUPT_GRACE_MS = 5000;
/** How long a turn held open for a subagent waits in silence, once every
 * subagent has settled, for the CLI to begin to answer the notification before
 * the turn settles without it. */
declare const CLAUDE_FOLLOW_UP_GRACE_MS = 60000;
/** How long a held turn waits for the CLI to open an answer to a subagent's
 * notification once nothing else is owed: it opens one at once, so silence
 * this long means the last answer already took the notification in. */
declare const CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS = 5000;
/** How long a turn waits in silence for Claude Code to take up a steer that
 * the turn's own result left unanswered. */
declare const CLAUDE_STEER_GRACE_MS = 60000;
interface CreateClaudeSessionOptions {
    cwd: string;
    /** Path or name of the `claude` binary, resolved through PATH. Defaults to
     * "claude". The SDK's bundled binary is never used. */
    executablePath?: string;
    /** Base environment for the CLI. Defaults to process.env. Nesting-guard
     * variables are stripped from it either way. */
    env?: NodeJS.ProcessEnv;
    /** Pre-assign the id of a new session. Mutually exclusive with resumeSessionId. */
    newSessionId?: string;
    /** Resume an existing session by id. Mutually exclusive with newSessionId. */
    resumeSessionId?: string;
    /** Model alias or id. Omitted = the CLI's configured default. */
    model?: string;
    /** "low" | "medium" | "high" | "xhigh" | "max". Omitted = the model's default. */
    effort?: string;
    /** Fixed for the life of the session. Omitted = the CLI's settings default. */
    permissionMode?: ClaudePermissionMode;
    /** Built-in tools: `["default"]` is the full Claude Code set; an explicit
     * `[]` disables every built-in. Omitted = the SDK default. */
    tools?: string[];
    /** Tools pre-approved without a permission check. Auto-allow only — this
     * never restricts the tool set. */
    allowedTools?: string[];
    /** Tools removed from the model's context. */
    disallowedTools?: string[];
    /** Settings sources the CLI may load. Omitted = all of them. */
    settingSources?: Array<"user" | "project" | "local">;
    /** Extra flag settings: a JSON string, a file path, or an object. */
    settings?: string | Record<string, unknown>;
    /** Appended to the Claude Code system prompt. */
    appendSystemPrompt?: string;
    /** In-process hook callbacks (e.g. a PreToolUse guard). */
    hooks?: ClaudeHooks;
    /** MCP servers for the session, by name, on top of those the settings
     * sources configure. */
    mcpServers?: Record<string, McpServerConfig>;
    /** Only the MCP servers in `mcpServers`: the CLI ignores a project .mcp.json,
     * local- and user-scope MCP config, and plugins' servers. claude.ai connectors
     * are a separate switch: `settings: { disableClaudeAiConnectors: true }`.
     * `isolated` implies it. */
    strictMcpConfig?: boolean;
    /** A non-persistent session with customizations, tools, and MCP disabled,
     * for small metadata tasks such as chat titles. */
    isolated?: boolean;
    /** Fork this existing session for a side run: it sees that session's
     * history and writes nothing back. With `isolated` it may use no tool;
     * without, it keeps the tools, permission mode, settings and hooks given
     * here, as any guarded session would. Mutually exclusive with
     * newSessionId and resumeSessionId. */
    forkSessionId?: string;
    /** Override {@link CLAUDE_INTERRUPT_GRACE_MS}. */
    interruptGraceMs?: number;
    /** Override {@link CLAUDE_FOLLOW_UP_GRACE_MS}. */
    followUpGraceMs?: number;
    /** Override {@link CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS}. */
    absorbedFollowUpGraceMs?: number;
    /** Override {@link CLAUDE_STEER_GRACE_MS}. */
    steerGraceMs?: number;
    /** Gives up on opening: rejects with an `AbortError`. It has no say once the
     * session is open. */
    signal?: AbortSignal;
    spawnFn?: SpawnFn;
    queryFn?: ClaudeQueryFn;
}
/** Aborting or timing out interrupts the turn, and closes the session once the
 * CLI has finished the interrupt (or after the grace period); the next turn
 * resumes from disk in a new session. */
type ClaudeSessionTurnOptions = CommonTurnOptions;

/** `instructions` goes after Claude Code's `/compact`, as a user would type it. */
type ClaudeSessionCompactOptions = AgentCompactOptions;
type ClaudeSessionSteerOptions = AgentSteerOptions;
interface ClaudeSession extends AgentSession {
    /** The Claude session id: the pre-assigned or resumed id. */
    readonly sessionId: string;
    /** Run one turn. Rejects when another turn is active or the session is closed. */
    runTurn(options: ClaudeSessionTurnOptions): Promise<RunResult>;
    /** Compact the conversation with Claude Code's own `/compact`, as a turn of
     * its own: it settles with empty text, and reports the size left through
     * `onUsage` and the result's `usage` when the CLI can measure it. It can't
     * be steered. */
    compact(options?: ClaudeSessionCompactOptions): Promise<RunResult>;
    /** Hand more input to the running turn. The CLI reads it at the turn's next
     * tool round, or answers it as a turn of its own right after — either way
     * the running turn settles only once it is answered. When Claude never takes
     * it up, the turn rejects with code `steer_unanswered` and the session
     * closes. Rejects with a
     * {@link SteerRejectedError} when no turn is running or the turn is past
     * taking more: interrupted, or its result already in. */
    steer(options: ClaudeSessionSteerOptions): Promise<void>;
    /** Called once, with the reason, when the session closes for any reason. */
    onClose(handler: (error: Error) => void): () => void;
    /** Terminate the CLI process tree. Resolves once it has exited. */
    close(): Promise<void>;
}
/** Start a long-lived Claude Code session over the Agent SDK. Turns run one at
 * a time through {@link ClaudeSession.runTurn}; the CLI process stays up
 * between them. A CLI that fails as it starts fails the first turn. */
declare function createClaudeSession(given: CreateClaudeSessionOptions): Promise<ClaudeSession>;

declare class AbortError extends Error {
    readonly name = "AbortError";
    constructor(message?: string);
}
declare class TimeoutError extends Error {
    readonly name = "TimeoutError";
    constructor(message?: string);
}
declare class MissingCliError extends Error {
    readonly name = "MissingCliError";
    readonly cli: string;
    constructor(cli: string);
}
/** The folder a CLI was to run in is not there. */
declare class MissingFolderError extends Error {
    readonly name = "MissingFolderError";
    readonly cwd: string;
    constructor(cwd: string);
}
/** A session was asked for something it can't do as it stands: it has closed,
 * or a turn is already running. */
declare class SessionStateError extends Error {
    readonly name = "SessionStateError";
    readonly code: "closed" | "busy";
    constructor(code: "closed" | "busy", message: string, options?: {
        cause?: unknown;
    });
}
type ProviderTurnErrorKind = "usage_limit" | "provider_error" | "auth_required" | "unsupported" | "invalid_request";
interface ProviderTurnErrorOptions {
    /** Defaults to "provider_error". */
    kind?: ProviderTurnErrorKind;
    /** The provider's own code, e.g. "RESOURCE_EXHAUSTED" or -32000. */
    code?: string | number;
    /** Whether the same turn may succeed later. Defaults to true for a usage
     * limit and false for the rest. */
    retryable?: boolean;
    /** ISO time when a usage limit resets, when the provider says. */
    resetAt?: string;
    exitCode?: number;
    /** The stop reason the prompt ended with, when it ended with one. */
    stopReason?: string;
    /** What the agent last said in the turn. */
    text?: string;
    cause?: unknown;
}
/** What a copy of a turn error has otherwise than its original. */
type ProviderTurnErrorChanges<Options extends ProviderTurnErrorOptions = ProviderTurnErrorOptions> = Options & {
    message?: string;
};
/** A turn a provider failed, or options it was given that it can't take, in
 * one shape for every provider, so a host can handle every failure in one
 * place. */
declare class ProviderTurnError extends Error {
    name: string;
    readonly provider: AgentProvider;
    readonly kind: ProviderTurnErrorKind;
    readonly code?: string | number;
    /** Whether sending the same turn again may succeed: for a usage limit, once
     * it resets (`resetAt`, when the provider says). */
    readonly retryable: boolean;
    readonly resetAt?: string;
    /** Exit code of the provider's process, when that is how the turn failed. */
    readonly exitCode?: number;
    readonly stopReason?: string;
    readonly text?: string;
    constructor(provider: AgentProvider, message: string, options?: ProviderTurnErrorOptions);
    /** A copy of this error with `changes`, everything else kept. Its cause is
     * this error when this one has none. Every subclass answers with its own
     * class, and one with fields of its own keeps those too. */
    with({ message, ...changes }: ProviderTurnErrorChanges): ProviderTurnError;
}
type CodexTurnErrorOptions = ProviderTurnErrorOptions;
declare class CodexTurnError extends ProviderTurnError {
    name: string;
    constructor(message: string, options?: ProviderTurnErrorOptions);
    with({ message, ...changes }: ProviderTurnErrorChanges): CodexTurnError;
}
interface AgyTurnErrorOptions extends ProviderTurnErrorOptions {
    /** agy's saved conversation can no longer be sent to the model: start a
     * fresh session. Such an error is never `retryable`. */
    broken?: boolean;
}
/** A failed agy turn: an error agy logged, a stop reason other than
 * `end_turn`, or a request the session refused. */
declare class AgyTurnError extends ProviderTurnError {
    name: string;
    readonly broken: boolean;
    constructor(message: string, options?: AgyTurnErrorOptions);
    with({ message, ...changes }: ProviderTurnErrorChanges<AgyTurnErrorOptions>): AgyTurnError;
}
/** Its `kind` is always "auth_required". */
interface AgyAuthErrorOptions extends Omit<ProviderTurnErrorOptions, "kind"> {
    url?: string;
    data?: unknown;
}
/** agy needs the user to sign in (`agy`, or `agy acp --login`). */
declare class AgyAuthError extends AgyTurnError {
    name: string;
    /** The sign-in link agy printed, when it printed one. */
    readonly url?: string;
    readonly data?: unknown;
    constructor(message: string, options?: AgyAuthErrorOptions);
    with({ message, ...changes }: ProviderTurnErrorChanges<AgyAuthErrorOptions>): AgyAuthError;
}
type OpencodeTurnErrorOptions = ProviderTurnErrorOptions;
/** A failed OpenCode turn: a stop reason other than `end_turn`, an error
 * OpenCode answered a request with, or a request the session refused. */
declare class OpencodeTurnError extends ProviderTurnError {
    name: string;
    constructor(message: string, options?: OpencodeTurnErrorOptions);
    with({ message, ...changes }: ProviderTurnErrorChanges): OpencodeTurnError;
}
type GrokTurnErrorOptions = ProviderTurnErrorOptions;
/** A failed Grok turn, or a request Grok or the session refused. */
declare class GrokTurnError extends ProviderTurnError {
    name: string;
    constructor(message: string, options?: GrokTurnErrorOptions);
    with({ message, ...changes }: ProviderTurnErrorChanges): GrokTurnError;
}
interface HermesTurnErrorOptions extends ProviderTurnErrorOptions {
    /** The session the failure belongs to, kept so a host can resume it or
     * clear a lost turn (`/discard`) after `turn_outcome_unknown`. */
    sessionId?: string;
}
/** A failed Hermes turn or a request Hermes refused, with its `code`, such as
 * `session_not_found`, `model_refused` or `turn_outcome_unknown`. */
declare class HermesTurnError extends ProviderTurnError {
    name: string;
    readonly sessionId?: string;
    constructor(message: string, options?: HermesTurnErrorOptions);
    with({ message, ...changes }: ProviderTurnErrorChanges<HermesTurnErrorOptions>): HermesTurnError;
}
/** Thrown by a {@link CodexServerRequestHandler} for a method it does not
 * take: the server gets "method not found", as if nothing were registered. */
declare class UnsupportedServerRequestError extends Error {
    constructor(method: string);
}
/** A steer the session could not hand to the running turn: none is running,
 * or the turn is past the point of taking more input. The host can send the
 * same words as the next turn instead. */
declare class SteerRejectedError extends Error {
    readonly name = "SteerRejectedError";
}
/** A steer that went out and was never answered: the turn may have taken it or
 * not. Sending the same words again could have them carried out twice. */
declare class SteerOutcomeUnknownError extends Error {
    readonly name = "SteerOutcomeUnknownError";
}

/** Who takes each option of a turn's in a one-shot run:
 *
 * - `turn`: the turn alone.
 * - `session`: the session alone. A turn takes a model and an effort too, but a
 *   session made for one turn is opened with them.
 * - `both`: the turn, and the session too, whose CLI may ask as it opens, before
 *   there is a turn to answer. Only Hermes does. The other sessions pass over it.
 * - `run`: the run itself, for opening and the turn together.
 *
 * Any option that isn't here is the session's. A new option of a turn's fails to
 * compile until it is here. */
declare const TAKERS: {
    readonly prompt: "turn";
    readonly imagePaths: "turn";
    readonly model: "session";
    readonly effort: "session";
    readonly signal: "run";
    readonly timeoutMs: "run";
    readonly onPermissionRequest: "both";
    readonly onMcpElicitation: "both";
    readonly onSessionId: "turn";
    readonly onAssistantText: "turn";
    readonly onAssistantTextDelta: "turn";
    readonly onThinkingDelta: "turn";
    readonly onThinkingStart: "turn";
    readonly onThinkingEnd: "turn";
    readonly onToolUse: "turn";
    readonly onToolResult: "turn";
    readonly onBackgroundAgentUpdate: "turn";
    readonly onStderr: "turn";
    readonly onUsage: "turn";
    readonly onCompaction: "turn";
    readonly onCompactionStart: "turn";
    readonly onCompactionFailed: "turn";
    readonly onMcpStatus: "turn";
};
type Taker = (typeof TAKERS)[keyof typeof TAKERS];
type TakenBy<By extends Taker> = {
    [Name in keyof typeof TAKERS]: (typeof TAKERS)[Name] extends By ? Name : never;
}[keyof typeof TAKERS];
/** What a turn of a provider takes that neither its session does nor `TAKERS`
 * places: `runOnOwnSession` would hand it to the session, where it is lost. */
type Unplaced<Session, Turn> = Exclude<keyof Turn, keyof Session | keyof typeof TAKERS>;
/** What a `run*` function takes: what its session and its turn do, in one
 * object. `never`, so that the function fails to compile, while one of its
 * turn's options has no place. */
type OneShotOptions<Session extends {
    cwd: string;
}, Turn extends CommonTurnOptions> = [
    Unplaced<Session, Turn>
] extends [never] ? CommonRunOptions & Omit<Session, keyof CommonRunOptions | "onContinuation"> & Pick<Turn, Extract<keyof Turn, TakenBy<"turn" | "both">>> : never;

type RunClaudeOptions = OneShotOptions<CreateClaudeSessionOptions, ClaudeSessionTurnOptions>;
/** Run one Claude Code turn through the Agent SDK: start a session, run the
 * turn, and close the session. Hosts that keep a conversation going should
 * hold a {@link createClaudeSession} session instead, which keeps the CLI up
 * between turns. */
declare function runClaude(opts: RunClaudeOptions): Promise<RunResult>;

/** The oldest Claude Code this library runs. One before it can't take its
 * settings over stdin, and exits as it starts. */
declare const CLAUDE_MIN_VERSION = "2.1.327";

/** How full a Claude session's context is: live from each message, settled by
 * the turn's `result`. */

/** What a Claude session learns in one turn and the next turn needs: the
 * start-up line names the qualified model only once per process, and a
 * `result` reports each model's real window only at the end of a turn. */
interface ClaudeSessionState {
    /** The init line's fully-qualified model id, variant marker included. */
    model?: string;
    /** The window each model's `result` reported, keyed by its exact id, so
     * a later turn's live usage matches what its result will report. */
    contextWindows: Map<string, number>;
    /** When the usage limit in force resets, in seconds since the epoch: the CLI
     * may say it once, and refuse several turns. */
    limitResetsAt?: number | undefined;
}
/** Fresh state for a new Claude session. */
declare function createClaudeSessionState(): ClaudeSessionState;

/** What a Claude turn produced once its `result` arrived (or the stream ended
 * without one). */
interface ClaudeTurnOutcome {
    /** The result text, else the last parent assistant message, trimmed. */
    text: string;
    sessionId?: string;
    usage?: TokenUsage;
    /** The `result` reported a failed turn. */
    isError: boolean;
    /** The error `result`'s messages, when it carried any. */
    errors: string[];
    /** What a session rejects the turn with, when it failed. */
    failure?: ProviderTurnError;
}

interface ClaudeTurnTranslator {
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
    /** A `result` this turn named the prompts it answers, so the CLI echoes
     * prompt uuids: the next turn's {@link ClaudeTurnTranslatorOptions.cliEchoesPromptUuid}. */
    readonly echoedPromptUuid: boolean;
    /** Tasks (background Bash, Monitor, subagents) started this turn that have
     * not settled yet. */
    readonly liveTaskIds: ReadonlySet<string>;
    finish(): ClaudeTurnOutcome;
}
interface ClaudeTurnTranslatorOptions {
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
    /** The host asked for this turn to compact (`/compact`), so a compaction it reports is `manual`;
     * otherwise the CLI started it, `auto`. */
    compact?: boolean;
}
/** Translate one Claude turn's stream-json messages into host callbacks. One
 * translator per turn: session-id deduplication, usage attribution, and task
 * tracking are all scoped to it. */
declare function createClaudeTurnTranslator(callbacks: AgentCallbacks, options?: ClaudeTurnTranslatorOptions): ClaudeTurnTranslator;

/** Copy a Claude Code session under new ids, as a session of its own that
 * `resumeSessionId` continues. `cwd` is the directory the session was kept
 * for. Reads and writes the session files where the CLI keeps them, under
 * this process's `CLAUDE_CONFIG_DIR` (or the default). Answers the copy's id. */
declare function forkClaudeSession(sessionId: string, options: {
    cwd: string;
}): Promise<string>;
/** Delete a Claude Code session kept for `cwd` — say, a fork no one took up.
 * It looks where {@link forkClaudeSession} does. Refuses a session that has a
 * turn running in this process, with code `session_busy`, and waits for one
 * that is closing. When `signal` fires before the delete itself, this rejects
 * with `AbortError` and deletes nothing. */
declare function deleteClaudeSession(sessionId: string, options: {
    cwd: string;
    signal?: AbortSignal;
}): Promise<void>;

interface JsonRpcServerRequest {
    id: number | string;
    method: string;
    params: unknown;
}
/** Answers a request, now or as a promise. */
type JsonRpcServerRequestHandler = (request: JsonRpcServerRequest) => unknown;
/** The other side's own error answer to a request, as opposed to the request
 * never reaching it (a closed client, a timeout). */
declare class JsonRpcError extends Error {
    readonly name = "JsonRpcError";
    readonly code?: number | string;
    readonly data?: unknown;
    constructor(message: string, { code, data }?: {
        code?: unknown;
        data?: unknown;
    });
}
interface JsonRpcPeer {
    /** `timeoutMs` null sends the request with no timer at all (a request that
     * stays open for a whole turn); undefined uses the default. `onAnswer` takes
     * the result in as it is received. Whoever awaits the request only gets it
     * after what the other side sent right behind it has been handed out. */
    request(method: string, params?: Record<string, unknown>, timeoutMs?: number | null, onAnswer?: (result: unknown) => void): Promise<unknown>;
    notify(method: string, params?: unknown): void;
    onNotification(handler: (method: string, params: unknown) => void): () => void;
    /** Register the single handler that answers the other side's requests. Only
     * one registration may be active at a time: a second call throws while the
     * first is live, and the slot reopens once the returned disposer runs. */
    onServerRequest(handler: JsonRpcServerRequestHandler): () => void;
    /** A line that is not JSON, e.g. a sign-in link a CLI prints. */
    onStdoutNonJson(handler: (line: string) => void): () => void;
    onClose(handler: (error: Error) => void): () => void;
    /** Take in a line the other side wrote. Nothing is, once the conversation is over. */
    receive(line: string): void;
    /** The conversation is over, for the first reason given: every open request fails with it. */
    end(error: Error): void;
    readonly ended: boolean;
}

/** What a process's peer offers its user, and the process itself. */
interface JsonRpcClient extends Pick<JsonRpcPeer, "request" | "notify" | "onNotification" | "onServerRequest" | "onStdoutNonJson" | "onClose"> {
    onStderr(handler: (chunk: string) => void): () => void;
    close(): void;
}
/** The process went away by itself. */
declare class ProcessExitedError extends Error {
    readonly name = "ProcessExitedError";
    /** Undefined when a signal ended it. */
    readonly exitCode: number | undefined;
    constructor(message: string, exitCode: number | undefined);
}

type CodexServerRequest = JsonRpcServerRequest;
type CodexServerRequestHandler = JsonRpcServerRequestHandler;
type CodexAppServerClient = JsonRpcClient;
interface CreateCodexAppServerClientOptions {
    executablePath?: string;
    cwd: string;
    env?: NodeJS.ProcessEnv;
    spawnFn?: SpawnFn;
    /** Limit for each request to the app-server. 10 s unless given, and 60 s to
     * start it, to open a thread and to start a turn. */
    requestTimeoutMs?: number;
    /** MCP extensions this client supports, declared at `initialize`. */
    extensions?: {
        [id: string]: CodexJsonValue;
    };
    /** Gives up on starting: closes the app-server and, once it has exited,
     * rejects with `AbortError`. Only the start; close the client to stop it after. */
    signal?: AbortSignal;
}
/** app-server's `config` map: dotted or nested config.toml keys to values. */
type CodexConfigOverrides = {
    [key: string]: CodexJsonValue;
};
type CodexJsonValue = string | number | boolean | null | CodexJsonValue[] | {
    [key: string]: CodexJsonValue;
};
/** Start an app-server and initialize it, for a host to keep. */
declare function createCodexAppServerClient(options: CreateCodexAppServerClientOptions): Promise<CodexAppServerClient>;

/** A per-turn sandbox override, mirroring app-server's SandboxPolicy union.
 * `turn/start` documents it as applying "for this turn and subsequent turns",
 * so hosts that flip it (e.g. a read-only plan turn) must send an explicit
 * policy on every turn rather than relying on the thread's starting value. */
type CodexSandboxPolicy = {
    type: "dangerFullAccess";
} | {
    type: "readOnly";
    networkAccess?: boolean;
} | {
    type: "workspaceWrite";
    networkAccess?: boolean;
    writableRoots?: string[];
    excludeSlashTmp?: boolean;
    excludeTmpdirEnvVar?: boolean;
} | {
    type: "externalSandbox";
    networkAccess?: "restricted" | "enabled";
};
interface RunCodexOptions extends CommonRunOptions {
    /** Preserve the historical full-host-access behavior for trusted callers. */
    dangerouslyBypassApprovalsAndSandbox?: boolean;
    /** Sandbox override passed directly to app-server's `turn/start`. Sticky
     * across turns on the same thread — see {@link CodexSandboxPolicy}. */
    sandboxPolicy?: CodexSandboxPolicy;
    /** Working directory for this turn alone, from `cwd` when relative, sent as `turn/start`'s `cwd`.
     * That override is sticky too, so every turn sends `turnCwd ?? cwd` and a
     * turn without one returns the thread to `cwd`. App-server runs only. */
    turnCwd?: string;
    /** Text applied as developer instructions for the thread. An isolated run
     * puts it on the command line (`-c developer_instructions=`), which other
     * processes on the machine can read, because `codex exec` has no other
     * channel for it: keep secrets out. */
    appendSystemPrompt?: string;
    /** Resume an existing app-server thread by id. */
    resumeSessionId?: string;
    /** Images supplied as app-server local-image inputs. A relative path starts from `cwd`. */
    imagePaths?: string[];
    /** Model used for the turn and usage attribution. */
    model?: string;
    /** Explicit context-window fallback when app-server omits one. */
    contextWindow?: number;
    /** Reasoning effort passed directly to app-server's `turn/start`, or as
     * the `model_reasoning_effort` config override on isolated `codex exec`. */
    effort?: string;
    /** Service tier passed directly to app-server's `turn/start`.
     * Null explicitly clears a tier retained by the thread. Rejected on
     * isolated runs — `codex exec` has no equivalent. */
    serviceTier?: string | null;
    /** Reuse an initialized app-server connection. When omitted, regular runs
     * create and close a connection for this turn. Its app-server has started,
     * so `env`, `executablePath` and `spawnFn` are refused with it. */
    appServerClient?: CodexAppServerClient;
    /** Reuse an app-server process with one thread already started or resumed. */
    appServerSession?: CodexAppServerSession;
    /** Run a non-persistent one-shot request without user config or rules.
     * Codex app-server cannot currently reproduce both ignore flags per thread,
     * so this narrow metadata path intentionally remains on `codex exec`. */
    isolated?: boolean;
    /** Fork this existing app-server thread for a side run, on a one-off
     * app-server: an ephemeral copy that sees the thread's history and writes
     * nothing back. With `isolated`, its tools and MCP servers are turned off
     * (see {@link CODEX_FORK_CONFIG}) and one it starts anyway interrupts the
     * run, which rejects. Without, it keeps Codex's tools under the caller's
     * `sandboxPolicy`. */
    forkSessionId?: string;
    /** Config overrides for a guarded fork, sent on `thread/fork` — e.g.
     * `{ mcp_servers: { name: { url } } }`. Only a guarded fork takes them: an
     * isolated one's config is what keeps its tools off. */
    forkConfig?: CodexConfigOverrides;
}
/** What one turn takes on a session: what every provider's does, but for the
 * permission requests Codex never makes, and Codex's own. */
type CodexAppServerTurnOptions = Omit<AgentTurnOptions, "onPermissionRequest"> & Pick<RunCodexOptions, "contextWindow" | "sandboxPolicy" | "serviceTier" | "turnCwd">;
interface CreateCodexAppServerSessionOptions {
    cwd: string;
    executablePath?: string;
    env?: NodeJS.ProcessEnv;
    spawnFn?: SpawnFn;
    /** Limit for each request to the app-server. 10 s unless
     * given, and 60 s to start it, to open the thread and to start a turn. */
    requestTimeoutMs?: number;
    /** Gives up on opening: closes the app-server and, once it has exited,
     * rejects with an `AbortError`. It has no say once the session is open. */
    signal?: AbortSignal;
    resumeSessionId?: string;
    model?: string;
    /** Text applied as developer instructions for the thread. */
    appendSystemPrompt?: string;
    dangerouslyBypassApprovalsAndSandbox?: boolean;
    /** Config overrides for the thread, sent on `thread/start` and
     * `thread/resume` — e.g. `{ mcp_servers: { name: { url } } }`. */
    config?: CodexConfigOverrides;
    /** Archive the thread with `thread/archive` when the session closes, once
     * it has run a turn: the rollout moves to Codex's archived sessions, kept
     * on disk but out of the history a Codex client lists by default. */
    archive?: boolean;
    /** How long close waits for the archive; 2 s unless given. */
    archiveTimeoutMs?: number;
    /** Told the thread's id when close couldn't archive it: Codex refused, didn't
     * answer in time, or had already exited. The session closes all the same. */
    onArchiveError?: (threadId: string, error: Error) => void;
}
interface CodexAppServerSession extends AgentSession {
    /** The same as `sessionId`, under Codex's own name for it. */
    readonly threadId: string;
    runTurn(options: CodexAppServerTurnOptions): Promise<RunResult>;
    /** Hand more input to the running turn through `turn/steer`, once the turn
     * is identified. Rejects with a {@link SteerRejectedError} when no turn is
     * running, the turn ends before the steer is sent, or Codex refuses it. Once
     * sent, it resolves when Codex takes it, even if the turn has ended by then,
     * and rejects with a {@link SteerOutcomeUnknownError} when Codex never answers. */
    steer(options: CodexAppServerSteerOptions): Promise<void>;
    /** Compact the thread with Codex's own `thread/compact/start`, as a turn of
     * its own: it settles with empty text, and reports Codex's estimate of the
     * compacted history through `onUsage`. It can't be steered. */
    compact(options?: CodexAppServerCompactOptions): Promise<RunResult>;
}
/** Codex decides itself what the summary keeps: `compact()` refuses instructions. */
type CodexAppServerCompactOptions = Omit<AgentCompactOptions, "instructions">;
type CodexAppServerSteerOptions = AgentSteerOptions;

interface ForkCodexThreadOptions {
    cwd: string;
    executablePath?: string;
    env?: NodeJS.ProcessEnv;
    /** Bounds the whole fork, the app-server's start included. Default 60 s. */
    timeoutMs?: number;
    signal?: AbortSignal;
    spawnFn?: RunCodexOptions["spawnFn"];
}
/** Fork a Codex thread into a new one that is kept, as one `resumeSessionId`
 * continues, through a one-shot app-server that is closed however the fork
 * ends. Answers the new thread's id. */
declare function forkCodexThread(threadId: string, options: ForkCodexThreadOptions): Promise<string>;

/**
 * The life of one turn, on any provider: it runs, it may be stopped early, how
 * it ends is decided, and it is over. Whether and when each of those happens
 * is the provider's to say. That the first of each counts is decided here.
 */

/** How a turn ended. */
type TurnOutcome<Result> = {
    result: Result;
    error?: never;
} | {
    error: Error;
    result?: never;
};

/** How a run ended. */
type ContinuationOutcome = TurnOutcome<RunResult>;

declare const AGY_MIN_VERSION = "1.5.0";

/** What the process is started with, and every session opened on it runs with. */
interface AgyProcessLaunch extends CliLaunchOptions {
    geminiDir?: string;
    appDataDir?: string;
    authMethod?: string;
    /** Answer every approval agy asks for with "allow once", and start agy
     * with `--dangerously-skip-permissions`, since a subagent's approvals never
     * reach the host and would otherwise hold its turn forever. */
    dangerouslySkipPermissions?: boolean;
}
interface AgyProcessOptions extends AgyProcessLaunch {
    cwd: string;
    /** Gives up on starting. */
    signal?: AbortSignal;
}
interface AgyProcess {
    /** It takes no more sessions. A session ends it when it can't be sure that nothing of its own still runs there. */
    readonly closed: boolean;
    /** Whether a session opened on it now would be like one on a new process. Not while a session is
     * open, nor once a file agy reads as it starts has changed, agy was updated, something else
     * wrote to a conversation after its session closed, which agy answers from its own older copy
     * of, or another agy replaced the descriptions its model reads of the tools of an MCP server a
     * session brought, or those can't be compared. Sign-ins aren't looked at: a host that lets its user change accounts checks
     * that itself. */
    isCurrent(): Promise<boolean>;
    onClose(handler: (error: Error) => void): () => void;
    close(): Promise<void>;
}
/** Start `agy acp` and sign in, for `createAgySession({ process })` to open sessions on. */
declare function startAgyProcess(options: AgyProcessOptions): Promise<AgyProcess>;

/**
 * agy reports an upstream API failure (a quota, a rate limit, a broken
 * conversation) as a chat message and a plain `end_turn`. Its session log
 * ends that turn with an error step, so after each prompt the session reads
 * the steps the prompt added and classifies the last one. The
 * step types and the patterns are from T3 Code (github.com/pingdotgg/t3code).
 */

/** The newest step a prompt added. */
interface AgyLastStep {
    /** Step index (`idx`) in agy's `steps` table, when available. */
    index?: number;
    type: number;
    payload: Uint8Array | null;
    /** The model answered (a planner-response step) within the prompt. */
    reachedModel: boolean;
}

/** Reads agy's per-session step log, `conversations/<sid>.db`. It may answer at
 * once or with a promise. One that throws or rejects couldn't read the log. */
interface AgyStepReader {
    /** The newest step index, or undefined when the log can't be read. */
    lastIndex(dbPath: string): number | undefined | Promise<number | undefined>;
    /** The newest step after `index`, or undefined when there is none. */
    lastStepAfter(dbPath: string, index: number): AgyLastStep | undefined | Promise<AgyLastStep | undefined>;
}

/** An agy execution mode, checked against the modes the session advertises
 * (agy 1.5.13: default, accept-edits, auto, plan). */
type AgyMode = string;
/** An MCP server for the session, in this library's shape. */
type AgyMcpServer = AcpMcpServer;
type AgyPermissionRequest = AcpPermissionRequest;
/** An option id from the request, or "cancel". */
type AgyPermissionAnswer = AcpPermissionAnswer;
type AgyPermissionCallback = AcpPermissionCallback;
/** Callbacks for output agy produces while no turn is open. */
interface AgyContinuationHandlers extends AgentCallbacks {
    onPermissionRequest?: AgyPermissionCallback;
    /** The continuation ended: its reply finished, or a new turn took over. */
    onEnd?: (outcome: ContinuationOutcome) => void;
}
interface CreateAgySessionOptions extends AgyProcessLaunch {
    cwd: string;
    /** Open the session on this process, whose own launch options then count, not the ones given
     * here. Closing the session leaves the process open for the next, unless the session can't be
     * sure that nothing of its own still runs there. A session that fails to open ends it. Not for a
     * session whose files go as it closes: isolated, ephemeral or a fork. */
    process?: AgyProcess;
    /** Gives up on opening the session. */
    signal?: AbortSignal;
    resumeSessionId?: string;
    /** Open a throwaway copy of this saved session, which sees its history and writes nothing back;
     * the copy's own files are deleted when it closes. The source may have a turn running, in this
     * process or another. Not read-only: the copy has the tools and permissions given here. Needs
     * agy 1.5.23. A subagent the copy launches leaves its files behind, since the copy's records may
     * name the source's subagents too. */
    forkSessionId?: string;
    /** The model for every turn that doesn't name its own; "default" keeps
     * agy's current one. */
    model?: string;
    effort?: string;
    mode?: AgyMode;
    appendSystemPrompt?: string;
    mcpServers?: AgyMcpServer[];
    /** Names of `mcpServers` whose tools the model is given with every prompt. Otherwise it reads a
     * file on each tool before it first calls it, which costs it a step, and which another agy
     * process may have replaced. In exchange the descriptions take up context. agy before 1.5.26
     * gives every server's tools directly. */
    eagerMcpServers?: readonly string[];
    /** A one-off metadata run: a fresh temp cwd, no tools, nothing left behind. */
    isolated?: boolean;
    /** A throwaway session in `cwd`, tools and all, whose conversation, brain
     * and annotation files are deleted when it closes: a side run that leaves
     * no conversation behind. It cannot resume a session. */
    ephemeral?: boolean;
    /** Output agy produces while no turn is open (a finished daemon, a late
     * wake). Without it that output is dropped. */
    onContinuation?: (start: {
        reason: "output" | "permission";
    }) => AgyContinuationHandlers | undefined;
    interruptGraceMs?: number;
    /** How long a turn held for background work waits after agy's reply
     * closes before ending. Default 3 s. */
    replyQuietMs?: number;
    /** End a turn this long after agy answered when only commands it left
     * running hold it, so a stray long command can't keep the turn open. After
     * agy sends `end_turn`, the runner stops waiting on held commands and
     * schedules without cancelling them (what agy says later goes to
     * `onContinuation` or is dropped). When agy instead holds `session/prompt`
     * open behind backgrounded non-daemon `execute` commands, the runner sends
     * `session/cancel` to stop those commands and settle the turn; open daemons,
     * schedules, other tools, and running subagents prevent that cancellation.
     * Off unless given. */
    commandHoldMs?: number;
    /** Shorter hold used in place of `commandHoldMs` when every open outliving tool holding the turn
     * is a non-daemon `execute` command that stayed open while the model ran another tool round.
     * Requires `commandHoldMs`. */
    abandonedCommandHoldMs?: number;
    /** Fail a turn that sees no update for this long while nothing it waits on
     * is open. Off unless given. */
    inactivityTimeoutMs?: number;
    /** Test seam: replaces the node:sqlite step reader; null reads no step
     * log, as on a runtime without node:sqlite. */
    stepReader?: AgyStepReader | null;
    /** Called with short diagnostic notes on a missing step log reader (once per
     * session), step-log errors, WAL-settle retries,
     * warning-line fallbacks, and automatic 404 retries. */
    onDiagnostic?: (message: string) => void;
    /** Test seam: overrides the backoff delays used while waiting for agy's step
     * log to commit after `end_turn`. */
    outcomePollDelaysMs?: readonly number[];
}
type AgyTurnOptions = AgentTurnOptions & {
    mode?: AgyMode;
};
type AgyCompactOptions = AgentCompactOptions;
interface AgySession extends AgentSession {
    /** Where turn errors come from: agy's step log, or the stop reason alone
     * on a runtime without node:sqlite. */
    readonly outcomeSource: "steps-db" | "stop-reason";
    runTurn(options: AgyTurnOptions): Promise<RunResult>;
    /** Hand more input to the running turn. Rejects with SteerRejectedError
     * when no prompt of a turn is outstanding. */
    steer(options: AgentSteerOptions): Promise<void>;
    /** Compact the conversation with agy's `/compact`, as a turn of its own. */
    compact(options?: AgyCompactOptions): Promise<RunResult>;
}

interface AcpModelDescriptor {
    /** The model option value the agent takes in `session/set_config_option`. */
    id: string;
    label: string;
    /** The model's thinking levels, empty when it has none. */
    efforts: string[];
    /** False when the agent did not say what thinking levels the model has. */
    effortsKnown?: boolean;
    /** The thinking level the agent selects for it. */
    defaultEffort?: string;
    /** The agent's current model for a new session. */
    isCurrent: boolean;
    /** Service tiers the model offers, where the agent says. */
    serviceTiers?: string[];
}

/** How long a cancelled prompt may take to answer before the process is
 * stopped. */
declare const AGY_INTERRUPT_GRACE_MS = 15000;
/** How long a held turn or continuation waits, after agy's usage update closes
 * a reply, before deciding it ended: agy sends a usage update mid-reply too. */
declare const AGY_REPLY_QUIET_MS = 3000;

declare function createAgySession(given: CreateAgySessionOptions): Promise<AgySession>;

type RunAgyOptions = OneShotOptions<CreateAgySessionOptions, AgyTurnOptions>;
/** One agy turn: open a session (or resume one), run the prompt, close it. */
declare function runAgy(opts: RunAgyOptions): Promise<RunResult>;

/** How much an OpenCode session may do without asking, in Claude's names. */
declare const OPENCODE_PERMISSION_MODES: readonly ["manual", "acceptEdits", "plan", "bypassPermissions"];
type OpencodePermissionMode = (typeof OPENCODE_PERMISSION_MODES)[number];

/** An MCP server for the session: stdio or http. */
type OpencodeMcpServer = AcpStdioMcpServer | AcpRemoteMcpServer<"http">;
type OpencodePermissionCallback = AcpPermissionCallback;
interface CreateOpencodeSessionOptions extends CliLaunchOptions {
    cwd: string;
    /** Gives up on opening the session. */
    signal?: AbortSignal;
    resumeSessionId?: string;
    /** Open a throwaway copy of this session: read-only, deleted on close. */
    forkSessionId?: string;
    /** The model for every turn that doesn't name its own, as
     * `provider/model`; "default" keeps OpenCode's own choice. */
    model?: string;
    /** A thinking level the session's model offers (OpenCode's variant). */
    effort?: string;
    /** OpenCode's mode (agent), e.g. `build` or `plan`. */
    mode?: string;
    permissionMode?: OpencodePermissionMode;
    /** Raw OpenCode config, merged after the permission mode's. Its
     * `permissions` and `policies` lists are appended to the mode's. */
    config?: Record<string, unknown>;
    appendSystemPrompt?: string;
    mcpServers?: OpencodeMcpServer[];
    /** A one-off metadata run: a fresh temp cwd, no tools, nothing left behind. */
    isolated?: boolean;
    /** A session deleted when it closes. It cannot resume a session. */
    ephemeral?: boolean;
    interruptGraceMs?: number;
    /** See {@link OPENCODE_REPLY_QUIET_MS}. */
    replyQuietMs?: number;
    /** See {@link OPENCODE_SUBAGENT_HOLD_MS}. */
    subagentHoldMs?: number;
    /** Short notes on cleanup that failed, such as a session OpenCode would
     * not delete. */
    onDiagnostic?: (message: string) => void;
}
type OpencodeTurnOptions = AgentTurnOptions & {
    mode?: string;
};
/** OpenCode's `/compact` takes no focus. */
type OpencodeCompactOptions = Omit<AgentCompactOptions, "instructions">;
interface OpencodeSession extends AgentSession {
    runTurn(options: OpencodeTurnOptions): Promise<RunResult>;
    /** Hand more input to the running prompt. Rejects with SteerRejectedError
     * when no prompt is running. */
    steer(options: AgentSteerOptions): Promise<void>;
    /** Compact the conversation with OpenCode's `/compact`, as a turn of its own. */
    compact(options?: OpencodeCompactOptions): Promise<RunResult>;
}

/** How long a cancelled prompt may take to answer before the process is stopped. */
declare const OPENCODE_INTERRUPT_GRACE_MS = 15000;
/** How long a turn held for subagents waits, after the last of them finished
 * and the parent went quiet, before deciding the parent's reply is over. */
declare const OPENCODE_REPLY_QUIET_MS = 3000;
/** How long a held turn waits with no subagent or parent activity before timing out. */
declare const OPENCODE_SUBAGENT_HOLD_MS: number;

declare function createOpencodeSession(given: CreateOpencodeSessionOptions): Promise<OpencodeSession>;

type RunOpencodeOptions = OneShotOptions<CreateOpencodeSessionOptions, OpencodeTurnOptions>;
/** One OpenCode turn: open a session (or resume or fork one), run the prompt,
 * close it. */
declare function runOpencode(opts: RunOpencodeOptions): Promise<RunResult>;

/** Where agy keeps the session: its own folder, unless the environment `geminiDir` or `appDataDir` names another. */
interface AgySessionFolder {
    env?: NodeJS.ProcessEnv;
    /** agy's `--gemini-dir`. */
    geminiDir?: string;
    /** agy's `--app-data-dir`, joined beneath the gemini dir. */
    appDataDir?: string;
}
interface ForkAgySessionOptions extends AgySessionFolder {
    /** The folder agy runs in, normally the session's own. */
    cwd: string;
    executablePath?: string;
    spawnFn?: SpawnFn;
    signal?: AbortSignal;
    /** Bounds the fork, 60 s by default. Past it, or with 0 before anything
     * starts, it rejects with TimeoutError. */
    timeoutMs?: number;
}
interface DeleteAgySessionOptions extends AgySessionFolder {
    /** Gives up before any file is removed, and rejects with AbortError. */
    signal?: AbortSignal;
}
/** Copy a saved session into a new one that carries on, and return its id. Needs agy 1.5.23. The
 * source may have a turn running. A fork stopped while agy makes the copy waits a few seconds for
 * its id, deletes it and rejects. Once the copy is known, nothing loses it. */
declare function forkAgySession(sessionId: string, options: ForkAgySessionOptions): Promise<string>;
/** Delete a saved session, such as a copy nothing took up: its conversation, brain and annotation
 * files. Its subagents' conversations stay, since a copy's records may name its source's. Refuses
 * one with a turn running in this process, and rejects when a file can't be removed. */
declare function deleteAgySession(sessionId: string, options?: DeleteAgySessionOptions): Promise<void>;

interface OpencodeSessionToolOptions extends CliLaunchOptions {
    /** The folder OpenCode runs in, normally the session's own. */
    cwd: string;
    signal?: AbortSignal;
    /** Bounds the call as a whole, 60 s by default. Past it, or with 0 before
     * anything starts, it rejects with TimeoutError. */
    timeoutMs?: number;
}
/** Copy a saved session into a new one that carries on, and return its id.
 * Fork only an idle session: OpenCode copies a turn that is still running,
 * and the copy runs that turn's unfinished tool call again on its first turn.
 * A source open in this process with a turn running is refused, and no turn
 * can start on it until the fork is done. */
declare function forkOpencodeSession(sessionId: string, options: OpencodeSessionToolOptions): Promise<string>;
/** Delete a saved session. A session open in this process with a turn
 * running is refused, and no turn can start on it meanwhile. */
declare function deleteOpencodeSession(sessionId: string, options: OpencodeSessionToolOptions): Promise<void>;

interface ExecCliResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}

/** One of Hermes's modes: `default` (ask before edits), `accept_edits`
 * (allow edits in the workspace and temp folder) or `dont_ask` (allow every
 * edit but sensitive paths). Modes only govern file edits. */
type HermesMode = "default" | "accept_edits" | "dont_ask";
/** An MCP server for the session: stdio, http or sse. */
type HermesMcpServer = AcpMcpServer;
type HermesPermissionCallback = AcpPermissionCallback;
/** Runs the `hermes` CLI with `args` to completion. Swappable for tests.
 * `signal`, when there is one, should stop the command. One stopped at its
 * `timeoutMs` rejects with `killed: true` on the error, as `execFile` does. */
type HermesExec = (args: readonly string[], options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
}) => Promise<ExecCliResult>;
/** Callbacks for output Hermes produces while no turn is open. */
interface HermesContinuationHandlers extends AgentCallbacks {
    onPermissionRequest?: HermesPermissionCallback;
    /** The continuation ended: its reply went quiet, or the session closed. */
    onEnd?: (outcome: ContinuationOutcome) => void;
}
interface CreateHermesSessionOptions extends CliLaunchOptions {
    cwd: string;
    /** Gives up on opening the session. */
    signal?: AbortSignal;
    /** A Hermes profile (`hermes -p <profile>`); its sessions, config and
     * tools are its own. The default profile without it. */
    profile?: string;
    resumeSessionId?: string;
    /** Open a throwaway copy of this session, deleted on close. Not read-only:
     * Hermes has no such mode, so only the permission callback guards it. */
    forkSessionId?: string;
    /** The model for every turn that doesn't name its own, as
     * `provider:model`; "default" keeps the one the session opened with. */
    model?: string;
    /** Hermes's reasoning effort, e.g. `low` or `high`. */
    effort?: string;
    /** Hermes's service tier, e.g. `fast`, where the model offers one. */
    serviceTier?: string;
    mode?: HermesMode;
    mcpServers?: HermesMcpServer[];
    /** Answers the approvals that reach no turn: those Hermes asks while the
     * session opens (a model-switch warning, approvals re-sent on resume), and
     * a turn's or continuation's when it has no callback of its own. */
    onPermissionRequest?: HermesPermissionCallback;
    /** Answers questions that reach no turn, as `onMcpElicitation` does for a turn. */
    onMcpElicitation?: AgentCallbacks["onMcpElicitation"];
    /** Start Hermes with `--yolo` (no dangerous-command approvals), in mode
     * `dont_ask`, and allow every approval once. New sessions only. */
    dangerouslySkipPermissions?: boolean;
    /** A one-off run on a tool-free profile (`profile` is required): a fresh
     * temp cwd, no MCP servers, and nothing left behind. Rejects with
     * `isolated_unsupported` unless `/tools` reports no tools. */
    isolated?: boolean;
    /** A session deleted when it closes. It cannot resume a session. */
    ephemeral?: boolean;
    /** Output Hermes produces while no turn is open (a finished background
     * command). Without it that output is dropped and approvals are refused. */
    onContinuation?: (start: {
        reason: "output" | "permission";
    }) => HermesContinuationHandlers | undefined;
    interruptGraceMs?: number;
    /** See {@link HERMES_REPLY_QUIET_MS}. */
    replyQuietMs?: number;
    /** Short notes on cleanup that failed, such as a session Hermes would not delete. */
    onDiagnostic?: (message: string) => void;
    /** Runs the `hermes` CLI for deletes; see {@link HermesExec}. */
    exec?: HermesExec;
}
/** A turn's own settings go back when it ends. */
type HermesTurnOptions = AgentTurnOptions & {
    serviceTier?: string;
    mode?: HermesMode;
};
/** `instructions` becomes the focus of Hermes's `/compress <focus>`. */
type HermesCompactOptions = AgentCompactOptions;
interface HermesSession extends AgentSession {
    runTurn(options: HermesTurnOptions): Promise<RunResult>;
    /** Replace the running prompt's direction: the prompt is cancelled and the
     * same turn goes on with this text. Rejects with SteerRejectedError when no
     * prompt is running. */
    steer(options: AgentSteerOptions): Promise<void>;
    /** Compact the conversation with Hermes's `/compress`, as a turn of its own. */
    compact(options?: HermesCompactOptions): Promise<RunResult>;
}

/**
 * Starts `hermes acp` (Hermes Agent 0.23's Agent Client Protocol viewer) and
 * runs its handshake. The viewer forwards everything to the profile's gateway
 * daemon, which it starts when none is running and which outlives it: closing
 * the viewer's process tree leaves the gateway and its sessions in place.
 */

/** The oldest Hermes this library drives: the first gateway release. */
declare const HERMES_MIN_VERSION = "0.23.5";

/** How long a cancelled prompt may take to answer before the viewer is stopped. */
declare const HERMES_INTERRUPT_GRACE_MS = 15000;
/** How long a continuation (output the gateway sent with no turn open) waits
 * after its last update, with nothing pending, before it ends. */
declare const HERMES_REPLY_QUIET_MS = 3000;

declare function createHermesSession(given: CreateHermesSessionOptions): Promise<HermesSession>;

type RunHermesOptions = OneShotOptions<CreateHermesSessionOptions, HermesTurnOptions>;
/** One Hermes turn: open a session (or resume or fork one), run the prompt,
 * close it. The conversation stays with Hermes's gateway unless the session
 * is ephemeral, isolated or a fork. */
declare function runHermes(opts: RunHermesOptions): Promise<RunResult>;

interface SavedHermesSessionOptions extends CliLaunchOptions {
    /** The Hermes profile the session belongs to. */
    profile?: string;
    /** Gives up, and rejects with AbortError. What Hermes had already done stays done. */
    signal?: AbortSignal;
}
interface ForkHermesSessionOptions extends SavedHermesSessionOptions {
    /** The folder the copy runs in, normally the session's own. */
    cwd: string;
    /** Bounds the fork as a whole, 60 s by default. Past it, or with 0 before
     * anything starts, it rejects with TimeoutError. */
    timeoutMs?: number;
}
interface DeleteHermesSessionOptions extends SavedHermesSessionOptions {
    /** Bounds each attempt, 30 s by default, and the wait before the first for a
     * session that is closing. Past it, or with 0 before anything starts, the
     * delete rejects with TimeoutError. */
    timeoutMs?: number;
    /** Runs the `hermes` CLI, in place of `spawnFn`; see {@link HermesExec}. */
    exec?: HermesExec;
}
/** Copy a saved session into a new one that carries on, and return its id.
 * Fork only an idle session. A source open in this process with a turn
 * running is refused, and no turn can start on it until the fork is done.
 * Stopping Hermes afterwards doesn't count against `timeoutMs`. */
declare function forkHermesSession(sessionId: string, options: ForkHermesSessionOptions): Promise<string>;
/** Delete one saved session by its whole id (`local-<64 hex>`), with
 * `hermes sessions delete <id> --yes`. While Hermes still counts the session
 * as active or running a turn, it tries again a few times, then rejects with
 * `session_busy`. */
declare function deleteHermesSession(sessionId: string, options?: DeleteHermesSessionOptions): Promise<void>;

/**
 * agy's model list: open a throwaway ACP session, take the model option's values, and select each model in turn to
 * read its thinking levels (they're reported for the selected model only).
 * The session never runs a prompt, so agy saves nothing; its files are
 * removed anyway.
 */

type AgyModelDescriptor = AcpModelDescriptor;
interface ListAgyModelsOptions extends CliLaunchOptions {
    /** The caller's folder. A relative `executablePath` is found from it. */
    cwd: string;
    /** agy's `--app-data-dir` and `--gemini-dir`, for a host whose sessions use
     * their own profile. */
    appDataDir?: string;
    geminiDir?: string;
    /** Gives up on listing, and rejects with AbortError. */
    signal?: AbortSignal;
    /** Short notes on cleanup that failed. */
    onDiagnostic?: (message: string) => void;
}
/** Every model agy offers this account, with its thinking levels. */
declare function listAgyModels(options: ListAgyModelsOptions): Promise<AgyModelDescriptor[]>;

/**
 * Hermes's model list, read from a throwaway session that is deleted
 * afterwards. Nothing is switched: Hermes lists every configured provider's
 * models in one option, and one global list of reasoning efforts.
 */

type HermesModelDescriptor = AcpModelDescriptor;
interface ListHermesModelsOptions extends CliLaunchOptions {
    /** The caller's folder. A relative `executablePath` is found from it. */
    cwd: string;
    /** The Hermes profile whose models to list. */
    profile?: string;
    /** Gives up on listing, and rejects with AbortError. */
    signal?: AbortSignal;
    exec?: HermesExec;
    /** Short notes on cleanup that failed. */
    onDiagnostic?: (message: string) => void;
}
/** Every model the profile offers. The session it reads them from is opened
 * in a temp folder and deleted afterwards; a failed delete goes to
 * `onDiagnostic`. */
declare function listHermesModels(given: ListHermesModelsOptions): Promise<HermesModelDescriptor[]>;

/**
 * OpenCode's model list, read from a throwaway ACP session in the host's
 * folder (so project models count), which is deleted afterwards.
 */

type OpencodeModelDescriptor = AcpModelDescriptor;
interface ListOpencodeModelsOptions extends CliLaunchOptions {
    /** The caller's folder. A relative `executablePath` is found from it. */
    cwd: string;
    /** Gives up on listing, and rejects with AbortError. */
    signal?: AbortSignal;
    /** Short notes on cleanup that failed. */
    onDiagnostic?: (message: string) => void;
}
/** Every model OpenCode offers in `cwd`, with its thinking levels. A model
 * OpenCode refuses to switch to is listed with them unknown; a timeout or a
 * lost process fails the whole list rather than returning part of it. */
declare function listOpencodeModels(given: ListOpencodeModelsOptions): Promise<OpencodeModelDescriptor[]>;

/** Run a Codex turn. Regular work uses app-server; only isolated metadata
 * requests retain the legacy non-interactive `codex exec` path. */
declare function runCodex(options: RunCodexOptions): Promise<RunResult>;

/**
 * Each CLI's child environment: the host's, without the variables that would
 * make the CLI think it runs inside another session. Windows ignores the case
 * of a variable's name, so names are matched here and nowhere else.
 */

/** Nesting-guard variables the Claude CLI uses to refuse running inside
 * another Claude Code session. Stripped so hosts launched by Claude Code
 * (or exposing it, like a bot) can still spawn turns. */
declare const CLAUDE_STRIPPED_ENV_VARS: readonly ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ACCESS_TOKEN"];
/** Stripped so a Codex turn spawned from within another Codex session does
 * not inherit the parent's thread. */
declare const CODEX_STRIPPED_ENV_VARS: readonly ["CODEX_THREAD_ID"];
/** agy sets this inside its own tool shells; stripped so an agy session
 * started from within another agy session does not inherit its conversation. */
declare const AGY_STRIPPED_ENV_VARS: readonly ["ANTIGRAVITY_CONVERSATION_ID"];
/** OpenCode sets these inside the shells it runs for its tools; stripped so
 * an OpenCode session started from within another one does not inherit its
 * session or client. */
declare const OPENCODE_STRIPPED_ENV_VARS: readonly ["OPENCODE", "OPENCODE_CLIENT", "OPENCODE_SESSION_ID", "OPENCODE_TERMINAL"];
/** The Hermes gateway sets these in its own environment, which the shells it
 * runs for its tools inherit; stripped so a Hermes session started from
 * within one does not inherit its session, quiet mode or tool sockets.
 * `HERMES_HOME` (which profile) is kept. */
declare const HERMES_STRIPPED_ENV_VARS: readonly ["HERMES_SESSION_ID", "HERMES_SESSION_KEY", "HERMES_GATEWAY_SESSION", "HERMES_AGENT", "HERMES_EXEC_ASK", "HERMES_QUIET", "HERMES_RPC_SOCKET", "HERMES_RPC_TOKEN", "HERMES_KERNEL_SENTINEL", "HERMES_KERNEL_PARENT_PROCESS_HANDLE"];
/** API keys and other logins, server addresses and the default model, which
 * Grok would take over its cached login and its own settings; stripped so a
 * run uses the login `checkGrokLogin` sees. Only `CURSOR_AGENT` is a nesting
 * guard, for a host started from an agent's shell. `GROK_HOME` (which
 * profile) is kept. */
declare const GROK_STRIPPED_ENV_VARS: readonly ["XAI_API_KEY", "GROK_AUTH", "GROK_API_KEY", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_AUTH_TOKEN_FILE", "CURSOR_SERVICE_ACCOUNT_KEY", "GROK_XAI_API_BASE_URL", "GROK_MODELS_BASE_URL", "GROK_MODELS_LIST_URL", "GROK_DEFAULT_MODEL", "CURSOR_AGENT"];

/** Thread config for a forked side run: no web search, and every tool
 * feature off, so the copy can only answer from its history. The run adds
 * each configured MCP server, switched off by name, and still fails closed
 * on any item beyond a message or reasoning that starts anyway. Frozen, as
 * every isolated fork in the process relies on it. */
declare const CODEX_FORK_CONFIG: Readonly<{
    readonly web_search: "disabled";
    readonly features: Readonly<{
        readonly multi_agent: false;
        readonly multi_agent_v2: false;
        readonly goals: false;
        readonly shell_tool: false;
        readonly unified_exec: false;
        readonly apps: false;
        readonly image_generation: false;
        readonly view_image: false;
        readonly sleep_tool: false;
        readonly browser_use: false;
        readonly computer_use: false;
    }>;
}>;

declare function createCodexAppServerSession(options: CreateCodexAppServerSessionOptions): Promise<CodexAppServerSession>;

/** One CLI, as a service runs it. */
interface CliOptions {
    /** The binary. Defaults to the CLI's name on PATH, also when this is blank. */
    path?: string;
    /** The environment it runs in, such as another account's `CODEX_HOME`. Defaults to the service's. */
    env?: NodeJS.ProcessEnv;
}

/** Of `env`, Grok's API keys and server overrides are left out (see GROK_STRIPPED_ENV_VARS). */
interface StartGrokAcpOptions extends CliLaunchOptions {
    cwd: string;
    /** Gives up on starting: closes the process and rejects with AbortError. */
    signal?: AbortSignal;
    /** "default" keeps Grok's own choice. */
    model?: string;
    /** Grok's reasoning effort. */
    effort?: string;
    /** Instructions added to Grok's own. They go on the command line
     * (`--rules=`), since grok takes them no other way: other local processes
     * can read them, so put no secrets here. On Windows, a line break in them
     * fails the start when `grok` is a `.cmd` shim. */
    appendSystemPrompt?: string;
}
interface CreateGrokSessionOptions extends StartGrokAcpOptions {
    resumeSessionId?: string;
    mcpServers?: AcpMcpServer[];
    /** How long a cancelled prompt may take to answer before the process is stopped. Default 3 s. */
    interruptGraceMs?: number;
}
type GrokTurnOptions = CommonTurnOptions & TurnPermissions;
interface GrokSession extends Omit<AgentSession, "steer" | "compact"> {
    readonly models: AcpModelDescriptor[];
    /** Run the session's one turn. A second call rejects. */
    runTurn(options: GrokTurnOptions): Promise<RunResult>;
}
type GrokLoginOptions = Pick<StartGrokAcpOptions, "cwd" | "env" | "executablePath" | "spawnFn" | "signal">;

/**
 * Grok Build's models: those an opened session reports, and the whole list
 * read from a throwaway one.
 */

type GrokModelDescriptor = AcpModelDescriptor;
type ListGrokModelsOptions = Pick<StartGrokAcpOptions, "cwd" | "env" | "executablePath" | "spawnFn" | "signal">;
/** Every model Grok offers this login, with its efforts. Grok 2.0.25 does not
 * persist unprompted sessions. Keep discovery out of the project and leave
 * user sessions untouched. */
declare function listGrokModels(options: ListGrokModelsOptions): Promise<GrokModelDescriptor[]>;

/** The model catalog's shapes: what it lists, what a host may configure, and what a test may swap. */

type ModelCatalogProvider = AgentProvider;
interface ModelEffortOption {
    id: string;
    label: string;
}
interface ModelServiceTierOption {
    id: string;
    name: string;
    description: string;
}
interface ModelOption {
    id: string;
    label: string;
    description?: string;
    /** Empty for a model with no effort setting, unless `effortsKnown` is false. */
    efforts: ModelEffortOption[];
    /** False when nobody said what efforts the model takes: `efforts` then holds
     * no more than a default, and `validateSelection` lets any through. */
    effortsKnown?: boolean;
    serviceTiers: ModelServiceTierOption[];
    defaultEffort: string | null;
    isDefault: boolean;
}
interface ModelCatalog {
    provider: ModelCatalogProvider;
    source: "codex-app-server" | "codex-config" | "claude-cli" | "claude-fallback" | "agy-acp" | "agy-config" | "grok-acp" | "grok-config" | "opencode-acp" | "opencode-config" | "hermes-acp" | "hermes-config";
    /** Why the CLI's own list could not be read, for a catalog that stands in for it. */
    discoveryError?: string;
    fetchedAt: string;
    supportsCustomModel: boolean;
    models: ModelOption[];
}
interface ModelSelectionInput {
    model: string | null;
    effort?: string | null;
    serviceTier?: string | null;
}
interface ModelSelection {
    model: string | null;
    effort: string | null;
    serviceTier: string | null;
}
interface CodexModelDescriptor {
    model: string;
    displayName?: string;
    description?: string;
    hidden?: boolean;
    isDefault?: boolean;
    defaultReasoningEffort?: string | null;
    supportedReasoningEfforts?: Array<{
        reasoningEffort: string;
    }>;
    serviceTiers?: ModelServiceTierOption[];
}
interface ClaudeCliCapabilities {
    aliases: string[];
    efforts: string[];
}
interface GetCatalogOptions {
    /** Stops reading the list, and rejects with AbortError. */
    signal?: AbortSignal | undefined;
}
interface ModelCatalogService {
    /** Read the provider's models. Each call reads them itself, so stopping one
     * leaves the others running. */
    getCatalog(provider: ModelCatalogProvider, cwd: string, options?: GetCatalogOptions): Promise<ModelCatalog>;
    validateSelection(catalog: ModelCatalog, input: ModelSelectionInput): ModelSelection;
}
/** A CLI whose models are listed. */
interface ModelCatalogCli extends CliOptions {
    /** The host's own model. Codex always lists it, as the default. For the
     * others it stands in, as the only entry, when discovery fails or lists
     * nothing; without it a discovery error is thrown. */
    model?: string;
}
/** The CLIs, each with the options that decide what it lists. */
interface ModelCatalogClis {
    claude?: CliOptions;
    codex?: ModelCatalogCli;
    /** `appDataDir` and `geminiDir` are agy's `--app-data-dir` and
     * `--gemini-dir`, so the catalog reads the same profile the host's sessions use. */
    agy?: ModelCatalogCli & {
        appDataDir?: string;
        geminiDir?: string;
    };
    opencode?: ModelCatalogCli;
    /** `profile` is the Hermes profile to list, so the catalog matches the host's sessions. */
    hermes?: ModelCatalogCli & {
        profile?: string;
    };
    grok?: ModelCatalogCli;
}
interface ModelCatalogConfig {
    /** How each CLI is read. */
    clis?: ModelCatalogClis;
    /** The effort the host sends when a thread has none saved, advertised as
     * every model's `defaultEffort`. Omitted = the provider-reported default,
     * or null ("omit the option; the CLI/config decides"). */
    defaultEffort?: string;
    /** Description shown on the synthetic configured-model entry. */
    configuredModelDescription?: string;
}
/** Reads something from a CLI run in `cwd`, until `signal` fires. */
type ReadCli<T> = (executablePath: string, cwd: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<T>;
interface ModelCatalogDeps {
    listCodexModels?: ReadCli<CodexModelDescriptor[]>;
    getClaudeCapabilities?: ReadCli<ClaudeCliCapabilities>;
    listAgyModels?: (listing: ListAgyModelsOptions) => Promise<AgyModelDescriptor[]>;
    listOpencodeModels?: (listing: ListOpencodeModelsOptions) => Promise<OpencodeModelDescriptor[]>;
    listHermesModels?: (listing: ListHermesModelsOptions) => Promise<HermesModelDescriptor[]>;
    listGrokModels?: (listing: ListGrokModelsOptions) => Promise<GrokModelDescriptor[]>;
    now?: () => Date;
}

declare function parseClaudeCliHelp(help: string): ClaudeCliCapabilities;

/** Every model of the pages `requestPage` answers with, which are Codex's own
 * replies. Throws when one holds no list, or when they don't come to an end. */
declare function collectCodexModels(requestPage: (cursor?: string) => Promise<unknown>): Promise<CodexModelDescriptor[]>;

declare function createModelCatalogService(config?: ModelCatalogConfig, deps?: ModelCatalogDeps): ModelCatalogService;

type AgyInstall = {
    kind: "native";
} | {
    kind: "homebrew";
    cask: string;
    brew: string;
} | {
    kind: "unknown";
};

type ClaudeChannel = "stable" | "latest";
type ClaudeInstall = 
/** The native installer. `claude update` updates it. */
{
    kind: "native";
    channel: ClaudeChannel | null;
}
/** A global or local npm install. `claude update` runs npm itself. */
 | {
    kind: "npm";
    channel: ClaudeChannel | null;
}
/** A cask Claude publishes. Its channel is the cask's, not doctor's. */
 | {
    kind: "homebrew";
    cask: string;
    brew: string;
    channel: ClaudeChannel;
}
/** Something only its own manager can update. */
 | {
    kind: "other";
    manager: string;
} | {
    kind: "unknown";
    likelyNative?: true;
};

type CodexInstall = {
    kind: "homebrew";
    cask: string;
    brew: string;
} | {
    kind: "standalone";
} | {
    kind: "npm" | "bun" | "pnpm";
} | {
    kind: "other";
};

/** The install methods `opencode upgrade --method` takes that this library
 * recognizes, plus Homebrew, which is upgraded through brew. */
type OpencodeInstall = {
    kind: "homebrew";
    formula: string;
    brew: string;
} | {
    kind: "curl" | "npm" | "pnpm" | "bun" | "yarn";
} | {
    kind: "unknown";
};

/** What a provider update check or apply reports, and what a host may supply to run one. */

type ProviderUpdateProvider = AgentProvider;
type ProviderUpdateState = "current" | "update_available" | "not_installed" | "unknown";
type ProviderUpdateReason = "cli_not_found" | "unsupported_installation" | "version_unavailable" | "check_failed" | null;
interface ProviderUpdateStatus {
    provider: ProviderUpdateProvider;
    state: ProviderUpdateState;
    /** Whether `apply` would do anything for this install: run its updater, or
     * find that there is nothing to install. When false, it would refuse. Offer
     * an update when this is true and `state` is `update_available`. */
    canApply: boolean;
    installedVersion: string | null;
    latestVersion: string | null;
    /** The release channel the install follows, or null when the CLI names none. */
    channel: "stable" | "latest" | null;
    checkedAt: string;
    reason: ProviderUpdateReason;
}
/** Why an update never reached the installer, or died before reporting.
 * `null` only means "no category applies" — it does not imply the installer
 * ran, since an unclassified spawn failure lands here too. Use
 * `exitCode !== null` to tell whether the installer actually decided. */
type ProviderUpdateApplyReason = "cli_not_found" | "unsupported_installation"
/** The install method could not be read, so it was not safe to assume the
 * updater owns this binary — distinct from knowing it does not. */
 | "install_method_unknown" | "timed_out" | null;
interface ProviderUpdateApplyResult {
    provider: ProviderUpdateProvider;
    ok: boolean;
    /** null when no process produced one — a refusal, a spawn failure, or a kill. */
    exitCode: number | null;
    /** Combined stdout + stderr, untrimmed; the caller decides how much to keep. */
    output: string;
    /** Set for refusals and spawn/timeout failures, and for an installer that
     * exited 0 but left an older version in place; null for a plain nonzero exit,
     * where `output` already carries the installer's own explanation. */
    error: string | null;
    reason: ProviderUpdateApplyReason;
}
interface ProviderUpdateService {
    check(provider: ProviderUpdateProvider): Promise<ProviderUpdateStatus>;
    checkAll(): Promise<ProviderUpdateStatus[]>;
    /** Run the provider's own updater. Never throws: every failure mode comes
     * back as a result so a host can render it. While one runs, asking again
     * answers with that one's result. */
    apply(provider: ProviderUpdateProvider): Promise<ProviderUpdateApplyResult>;
}
interface ProviderUpdateServiceConfig {
    /** How each CLI is run. */
    clis?: Partial<Record<ProviderUpdateProvider, CliOptions>>;
    /** The environment for the commands of every CLI that has none of its own. Defaults to this process's. */
    env?: NodeJS.ProcessEnv;
}
interface ProviderUpdateCommandOptions {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    /** The command is an installer: however much it prints, it has to run to its
     * end. Of a long output the end is enough. */
    keepsEnd?: boolean;
}
interface ProviderUpdateCommandResult {
    stdout: string;
    stderr: string;
    exitCode: number;
}
interface ProviderUpdateFetchOptions {
    timeoutMs: number;
    /** Fires once the answer is of no use any more. */
    signal?: AbortSignal;
    /** The media type to ask `fetchText`'s server for, where one is much smaller than what it answers with otherwise. */
    accept?: string;
}
interface ProviderUpdateServiceDeps {
    runCommand?: (executable: string, args: readonly string[], options: ProviderUpdateCommandOptions) => Promise<ProviderUpdateCommandResult>;
    fetchText?: (url: string, options: ProviderUpdateFetchOptions) => Promise<string>;
    /** Resolve a URL's redirect target without downloading its body (used for GitHub latest-release tags). */
    fetchRedirect?: (url: string, options: ProviderUpdateFetchOptions) => Promise<string | null>;
    now?: () => Date;
    /** The platform that installs are looked up on, that agy's release manifest
     * is for, and whose rules the commands' environment follows. Defaults to
     * this process's. */
    platform?: NodeJS.Platform;
    /** How the Claude Code at this path was installed. `doctorOutput` is null
     * when `claude doctor` has not run yet, could not be run, or failed. A check
     * and an update may each call this twice (once with null before doctor, then
     * with doctor's output); return `unknown` for null unless the path alone
     * settles the install. */
    resolveClaudeInstall?: (executable: string, env: NodeJS.ProcessEnv, doctorOutput: string | null) => Promise<ClaudeInstall>;
    /** How the Codex at this path was installed (Homebrew cask, standalone installer, npm/bun/pnpm global, or other). */
    resolveCodexInstall?: (executable: string, env: NodeJS.ProcessEnv) => Promise<CodexInstall>;
    /** How the agy at this path was installed. */
    resolveAgyInstall?: (executable: string, env: NodeJS.ProcessEnv) => Promise<AgyInstall>;
    /** How the OpenCode at this path was installed. */
    resolveOpencodeInstall?: (executable: string, env: NodeJS.ProcessEnv) => Promise<OpencodeInstall>;
}

declare function createProviderUpdateService(config?: ProviderUpdateServiceConfig, deps?: ProviderUpdateServiceDeps): ProviderUpdateService;

/** How the Hermes at a path was installed. */
type HermesInstall = {
    kind: "git";
    directory?: string;
} | {
    kind: "managed";
    method: string;
    directory?: string;
} | {
    kind: "unknown";
};

/** How long a cancelled prompt may take to answer before the process is stopped, unless the options say. */
declare const GROK_INTERRUPT_GRACE_MS = 3000;
/** Whether grok has a cached login to run with. */
declare function checkGrokLogin({ cwd, env, executablePath, spawnFn, signal, }: GrokLoginOptions): Promise<boolean>;
/** Open a session on a fresh process, which runs one turn. */
declare function createGrokSession(given: CreateGrokSessionOptions): Promise<GrokSession>;

type RunGrokOptions = OneShotOptions<CreateGrokSessionOptions, GrokTurnOptions>;
/** One Grok turn: open a session (or resume one), run the prompt, close it. */
declare function runGrok(opts: RunGrokOptions): Promise<RunResult>;

export { AGY_INTERRUPT_GRACE_MS, AGY_MIN_VERSION, AGY_REPLY_QUIET_MS, AGY_STRIPPED_ENV_VARS, AbortError, type AcpMcpServer, type AcpModelDescriptor, type AcpPermissionAnswer, type AcpPermissionCallback, type AcpPermissionRequest, type AcpRemoteMcpServer, type AcpStdioMcpServer, type AgentCallbacks, type AgentCompactOptions, type AgentProvider, type AgentSession, type AgentSteerOptions, type AgentTurnOptions, AgyAuthError, type AgyAuthErrorOptions, type AgyCompactOptions, type AgyContinuationHandlers, type AgyInstall, type AgyLastStep, type AgyMcpServer, type AgyMode, type AgyModelDescriptor, type AgyPermissionAnswer, type AgyPermissionCallback, type AgyPermissionRequest, type AgyProcess, type AgyProcessLaunch, type AgyProcessOptions, type AgySession, type AgySessionFolder, type AgyStepReader, AgyTurnError, type AgyTurnErrorOptions, type AgyTurnOptions, type BackgroundAgentInfo, type BackgroundAgentProgress, type BackgroundAgentStatus, CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS, CLAUDE_CONTEXT_WINDOWS, CLAUDE_FOLLOW_UP_GRACE_MS, CLAUDE_INTERRUPT_GRACE_MS, CLAUDE_MIN_VERSION, CLAUDE_STEER_GRACE_MS, CLAUDE_STRIPPED_ENV_VARS, CODEX_FORK_CONFIG, CODEX_STRIPPED_ENV_VARS, type ClaudeChannel, type ClaudeCliCapabilities, type ClaudeContextUsage, type ClaudeHooks, type ClaudeInstall, type ClaudePermissionMode, type ClaudeQuery, type ClaudeQueryFn, type ClaudeSession, type ClaudeSessionCompactOptions, type ClaudeSessionState, type ClaudeSessionSteerOptions, type ClaudeSessionTurnOptions, type ClaudeTurnOutcome, type ClaudeTurnTranslator, type ClaudeTurnTranslatorOptions, type CliLaunchOptions, type CliOptions, type CodexAppServerClient, type CodexAppServerCompactOptions, type CodexAppServerSession, type CodexAppServerSteerOptions, type CodexAppServerTurnOptions, type CodexConfigOverrides, type CodexInstall, type CodexJsonValue, type CodexModelDescriptor, type CodexSandboxPolicy, type CodexServerRequest, type CodexServerRequestHandler, CodexTurnError, type CodexTurnErrorOptions, type CommonRunOptions, type CompactionFailureInfo, type CompactionInfo, type CompactionStartInfo, type ContinuationOutcome, type CreateAgySessionOptions, type CreateClaudeSessionOptions, type CreateCodexAppServerClientOptions, type CreateCodexAppServerSessionOptions, type CreateGrokSessionOptions, type CreateHermesSessionOptions, type CreateOpencodeSessionOptions, type DeleteAgySessionOptions, type DeleteHermesSessionOptions, type ForkAgySessionOptions, type ForkCodexThreadOptions, type ForkHermesSessionOptions, GROK_INTERRUPT_GRACE_MS, GROK_STRIPPED_ENV_VARS, type GetCatalogOptions, type GrokLoginOptions, type GrokModelDescriptor, type GrokSession, GrokTurnError, type GrokTurnErrorOptions, type GrokTurnOptions, HERMES_INTERRUPT_GRACE_MS, HERMES_MIN_VERSION, HERMES_REPLY_QUIET_MS, HERMES_STRIPPED_ENV_VARS, type HermesCompactOptions, type HermesContinuationHandlers, type HermesExec, type HermesInstall, type HermesMcpServer, type HermesMode, type HermesModelDescriptor, type HermesPermissionCallback, type HermesSession, HermesTurnError, type HermesTurnErrorOptions, type HermesTurnOptions, JsonRpcError, KNOWN_CONTEXT_WINDOWS, type ListAgyModelsOptions, type ListGrokModelsOptions, type ListHermesModelsOptions, type ListOpencodeModelsOptions, type McpElicitationRequest, type McpElicitationResponse, type McpServerStatusInfo, MissingCliError, MissingFolderError, type ModelCatalog, type ModelCatalogCli, type ModelCatalogClis, type ModelCatalogConfig, type ModelCatalogDeps, type ModelCatalogProvider, type ModelCatalogService, type ModelEffortOption, type ModelOption, type ModelSelection, type ModelSelectionInput, type ModelServiceTierOption, OPENCODE_INTERRUPT_GRACE_MS, OPENCODE_REPLY_QUIET_MS, OPENCODE_STRIPPED_ENV_VARS, OPENCODE_SUBAGENT_HOLD_MS, type OpencodeCompactOptions, type OpencodeInstall, type OpencodeMcpServer, type OpencodeModelDescriptor, type OpencodePermissionCallback, type OpencodePermissionMode, type OpencodeSession, type OpencodeSessionToolOptions, OpencodeTurnError, type OpencodeTurnErrorOptions, type OpencodeTurnOptions, PROVIDER_CAPABILITIES, ProcessExitedError, type ProviderCapabilities, ProviderTurnError, type ProviderTurnErrorChanges, type ProviderTurnErrorKind, type ProviderTurnErrorOptions, type ProviderUpdateApplyReason, type ProviderUpdateApplyResult, type ProviderUpdateCommandOptions, type ProviderUpdateCommandResult, type ProviderUpdateFetchOptions, type ProviderUpdateProvider, type ProviderUpdateReason, type ProviderUpdateService, type ProviderUpdateServiceConfig, type ProviderUpdateServiceDeps, type ProviderUpdateState, type ProviderUpdateStatus, type RunAgyOptions, type RunClaudeOptions, type RunCodexOptions, type RunGrokOptions, type RunHermesOptions, type RunOpencodeOptions, type RunResult, SessionStateError, type SpawnFn, SteerOutcomeUnknownError, SteerRejectedError, TimeoutError, type TokenUsage, type ToolPlanItem, type ToolResultInfo, type ToolUseInfo, UnsupportedServerRequestError, checkGrokLogin, collectCodexModels, contextWindowForModel, createAgySession, createClaudeSession, createClaudeSessionState, createClaudeTurnTranslator, createCodexAppServerClient, createCodexAppServerSession, createGrokSession, createHermesSession, createModelCatalogService, createOpencodeSession, createProviderUpdateService, deleteAgySession, deleteClaudeSession, deleteHermesSession, deleteOpencodeSession, forkAgySession, forkClaudeSession, forkCodexThread, forkHermesSession, forkOpencodeSession, listAgyModels, listGrokModels, listHermesModels, listOpencodeModels, parseClaudeCliHelp, runAgy, runClaude, runCodex, runGrok, runHermes, runOpencode, startAgyProcess };
