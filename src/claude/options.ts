/** A Claude session's options, and the Agent SDK options they become. */
import { resolve } from "node:path";
import type {
  EffortLevel,
  HookCallbackMatcher,
  HookEvent,
  McpServerConfig,
  Options,
  SDKUserMessage,
  SpawnedProcess,
  SpawnOptions as SdkSpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { childEnv } from "../child-env.js";
import { invalidOptions } from "../errors.js";
import { isRecord, withoutUndefined } from "../internal.js";
import { ownEnv, withoutBlank } from "../own-options.js";
import { assertTimerMs } from "../timing.js";
import type { CommonTurnOptions, SpawnFn } from "../types.js";

/** Claude Code permission modes. `manual` is this package's name for the
 * CLI's `default` (prompt-for-everything) mode. */
export type ClaudePermissionMode = "acceptEdits" | "auto" | "bypassPermissions" | "manual" | "dontAsk" | "plan";

/** In-process hook callbacks, keyed by hook event — the Agent SDK's shape. */
export type ClaudeHooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;

/** The slice of the Agent SDK's `Query` a session drives. */
export interface ClaudeQuery extends AsyncIterable<unknown> {
  interrupt(): Promise<unknown>;
  close(): void;
  /** Absent on a scripted query that doesn't model it. */
  mcpServerStatus?(): Promise<ReadonlyArray<{ name: string; status: string; error?: string }>>;
  /** The data behind `/context`. Absent on a scripted query that doesn't model it. */
  getContextUsage?(opts?: { detail?: "summary" | "full" }): Promise<ClaudeContextUsage>;
}

/** The slice of the Agent SDK's context-usage answer a session reads. */
export interface ClaudeContextUsage {
  /** Tokens the context holds now, counted with the token-count API. */
  totalTokens: number;
  /** The window those tokens are measured against. */
  maxTokens?: number;
  model?: string;
}

/** The Agent SDK's `query()`, narrowed to the streaming-input form a session
 * uses. Injectable so tests can script the message stream. */
export type ClaudeQueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => ClaudeQuery;

/** How long an interrupted turn may take to deliver its `result` before the
 * process is killed without waiting for it. */
export const CLAUDE_INTERRUPT_GRACE_MS = 5_000;

/** How long a turn held open for a subagent waits in silence, once every
 * subagent has settled, for the CLI to begin to answer the notification before
 * the turn settles without it. */
export const CLAUDE_FOLLOW_UP_GRACE_MS = 60_000;
/** How long a held turn waits for the CLI to open an answer to a subagent's
 * notification once nothing else is owed: it opens one at once, so silence
 * this long means the last answer already took the notification in. */
export const CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS = 5_000;

/** How long a turn waits in silence for Claude Code to take up a steer that
 * the turn's own result left unanswered. */
export const CLAUDE_STEER_GRACE_MS = 60_000;

export interface CreateClaudeSessionOptions {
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
export type ClaudeSessionTurnOptions = CommonTurnOptions;

/** Whether a value is a literal, not an instance of a class. Of any realm, whose `Object.prototype` is its own. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** A copy of configuration, all the way down. Functions and class instances are the caller's own on purpose:
 * a hook callback or an in-process MCP server means nothing as a copy. */
function copyConfig<T>(value: T, within?: ReadonlySet<unknown>): T;
function copyConfig(value: unknown, within: ReadonlySet<unknown> = new Set()): unknown {
  const isList = Array.isArray(value);
  if (!isList && !isPlainObject(value)) return value;
  if (within.has(value))
    throw invalidOptions("claude", "an option of a Claude session refers to itself, which its settings can't");
  const inside = new Set([...within, value]);
  if (isList) return value.map((entry: unknown) => copyConfig(entry, inside));
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copyConfig(entry, inside)]));
}

/** A session's own copy of its options, so nothing the caller does to theirs
 * later reaches it: the Agent SDK keeps them by reference. `cwd` is made
 * absolute here, once for everything that uses it. A blank name and an empty
 * list of MCP servers count as none, as on every provider. */
export function snapshotClaudeSessionOptions(opts: CreateClaudeSessionOptions): CreateClaudeSessionOptions {
  const { cwd, mcpServers, ...others } = withoutBlank(opts);
  return {
    ...others,
    cwd: resolve(cwd),
    ...withoutUndefined({
      mcpServers: mcpServers && Object.keys(mcpServers).length > 0 ? copyConfig(mcpServers) : undefined,
      env: ownEnv(opts.env),
      tools: copyConfig(opts.tools),
      allowedTools: copyConfig(opts.allowedTools),
      disallowedTools: copyConfig(opts.disallowedTools),
      settingSources: copyConfig(opts.settingSources),
      settings: copyConfig(opts.settings),
      hooks: copyConfig(opts.hooks),
    }),
  };
}

/** Refuse options no session can be started with. */
export function validateClaudeSessionOptions(opts: CreateClaudeSessionOptions): void {
  for (const name of ["interruptGraceMs", "followUpGraceMs", "absorbedFollowUpGraceMs", "steerGraceMs"] as const) {
    assertTimerMs(name, opts[name], (message) => invalidOptions("claude", message));
  }
  if (opts.newSessionId && opts.resumeSessionId) {
    throw invalidOptions("claude", "newSessionId and resumeSessionId are mutually exclusive — pass one or the other");
  }
  if (opts.forkSessionId && (opts.newSessionId || opts.resumeSessionId)) {
    throw invalidOptions("claude", "forkSessionId is mutually exclusive with newSessionId and resumeSessionId");
  }
  if (opts.isolated && opts.resumeSessionId) {
    throw invalidOptions("claude", "isolated Claude runs cannot resume a session");
  }
  if (opts.isolated && opts.permissionMode) {
    throw invalidOptions("claude", "isolated Claude runs cannot set a permission mode");
  }
  if (opts.isolated && opts.tools) {
    throw invalidOptions("claude", "isolated Claude runs cannot set tools — isolated already disables them all");
  }
  if (opts.isolated && opts.allowedTools?.length) {
    throw invalidOptions("claude", "isolated Claude runs cannot allow tools: isolated already disables them all");
  }
  if (opts.isolated && opts.mcpServers) {
    throw invalidOptions("claude", "isolated Claude runs cannot set MCP servers — isolated already disables MCP");
  }
}

/** A forked side run's backstop. Its tool list is already empty, but the
 * copied history names tools the model may still reach for: refuse them all. */
const DENY_EVERY_TOOL: HookCallbackMatcher = {
  matcher: "*",
  hooks: [
    async () => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason: "A forked side run may not use tools.",
      },
    }),
  ],
};

function sdkTools(tools: string[] | undefined): Options["tools"] | undefined {
  if (!tools) return undefined;
  if (tools.length === 1 && tools[0] === "default") return { type: "preset", preset: "claude_code" };
  // An explicit [] stays [] — every built-in disabled — and never widens back
  // to the full set.
  return tools;
}

/** Build the Agent SDK options for a session, from its own copy of the options
 * (see {@link snapshotClaudeSessionOptions}). */
export function claudeSessionQueryOptions(
  opts: CreateClaudeSessionOptions,
  sessionId: string,
  executablePath: string,
  spawnClaudeCodeProcess: (options: SdkSpawnOptions) => SpawnedProcess,
): Options {
  const permissionMode: Options["permissionMode"] = opts.permissionMode === "manual" ? "default" : opts.permissionMode;
  const tools = opts.isolated ? [] : sdkTools(opts.tools);
  return {
    cwd: opts.cwd,
    env: childEnv("claude", opts.env ?? process.env),
    pathToClaudeCodeExecutable: executablePath,
    spawnClaudeCodeProcess,
    // A fork names its own id alongside the session it copies.
    ...(opts.forkSessionId
      ? { resume: opts.forkSessionId, forkSession: true, sessionId }
      : opts.resumeSessionId
        ? { resume: opts.resumeSessionId }
        : { sessionId }),
    // Omitting systemPrompt sends an empty one, not Claude Code's.
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      ...(opts.appendSystemPrompt ? { append: opts.appendSystemPrompt } : {}),
    },
    includePartialMessages: true,
    ...withoutUndefined({
      model: opts.model,
      effort: opts.effort as EffortLevel | undefined,
      permissionMode,
      allowDangerouslySkipPermissions: permissionMode === "bypassPermissions" || undefined,
      tools,
      allowedTools: opts.allowedTools?.length ? opts.allowedTools : undefined,
      disallowedTools: opts.disallowedTools?.length ? opts.disallowedTools : undefined,
      settingSources: opts.settingSources,
      settings: opts.settings as Options["settings"],
      mcpServers: opts.mcpServers,
    }),
    // Over stdin: on the command line any process could read them. This is what
    // needs CLAUDE_MIN_VERSION.
    settingsDelivery: "initialize",
    // An isolated fork has no tools, and refuses any it reaches for anyway; a
    // guarded fork keeps the caller's tools and guard as they are.
    ...(opts.forkSessionId && opts.isolated
      ? { hooks: { ...opts.hooks, PreToolUse: [DENY_EVERY_TOOL, ...(opts.hooks?.PreToolUse ?? [])] } }
      : opts.hooks
        ? { hooks: opts.hooks }
        : {}),
    ...(opts.strictMcpConfig ? { strictMcpConfig: true } : {}),
    ...(opts.isolated
      ? { strictMcpConfig: true, persistSession: false, extraArgs: { "safe-mode": null } }
      : opts.forkSessionId
        ? { persistSession: false }
        : {}),
  };
}
