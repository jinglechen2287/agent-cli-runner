/**
 * Long-lived OpenCode 2.x sessions on one `opencode acp` process. What the
 * session promises follows the other providers in this library: one turn at a
 * time, steering, compaction, typed failures, and a session that closes
 * itself when it can no longer tell which turn its output belongs to.
 *
 * OpenCode facts this relies on (2.4.4, probed live): a prompt answers with a
 * stop reason and token counts; `_session/steering` hands text to a running
 * prompt; subagents run in child sessions reported through
 * `opencode/session/child_update`; a subagent's prompt returns while it runs,
 * and when it finishes OpenCode makes the parent reply again with no end
 * marker, so that reply ends on quiet time.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  hasCapability,
  acpMcpServers,
  findOption,
  imageBlock,
  parseConfigOptions,
  type AcpMcpServer,
  type ConfigOption,
} from "./acp-config.js";
import {
  acpChunkText,
  acpFinalUsage,
  acpPlanToolUse,
  acpUsage,
  isTerminalToolStatus,
  mergeAcpToolCall,
  permissionOptions,
  type AcpToolCall,
} from "./acp-items.js";
import {
  ACP_CANCELLED,
  acpSelected,
  askAcpPermission,
  type AcpPermissionCallback,
} from "./acp-permission.js";
import {
  AbortError,
  OpencodeTurnError,
  runAborted,
  runTimedOut,
  SteerRejectedError,
  TimeoutError,
  UnsupportedServerRequestError,
} from "./errors.js";
import { createDeferred, errorMessage, isRecord, raceTimeout, safeCallback, type Deferred } from "./internal.js";
import type { JsonRpcClient } from "./jsonrpc-process.js";
import { opencodeChildEnv, opencodeLaunch, type OpencodePermissionMode } from "./opencode-config.js";
import {
  opencodeRequestError,
  startOpencodeAcp,
  type OpencodeAgentInfo,
} from "./opencode-client.js";
import {
  opencodeAgentStatus,
  opencodeBackgroundShell,
  opencodeChildSessionId,
  opencodeEditPaths,
  opencodeTargetChildSessionId,
  opencodeToolName,
  opencodeToolResult,
  opencodeToolUse,
} from "./opencode-items.js";
import { createSessionRegistry } from "./session-registry.js";
import type { AgentCallbacks, BackgroundAgentInfo, RunResult, SpawnFn, ToolUseInfo } from "./types.js";
import type { TokenUsage } from "./usage.js";

/** How long a cancelled prompt may take to answer before the process is stopped. */
export const OPENCODE_INTERRUPT_GRACE_MS = 15_000;
/** How long a turn held for subagents waits, after the last of them finished
 * and the parent went quiet, before deciding the parent's reply is over. */
export const OPENCODE_REPLY_QUIET_MS = 3_000;
/** How long a held turn waits with no subagent or parent activity before timing out. */
export const OPENCODE_SUBAGENT_HOLD_MS = 10 * 60_000;
/** How long a held turn waits, after its last subagent finished, for the
 * parent's reply to start (still within the hold). */
const FIRST_REPLY_MS = 60_000;
/** How long `compact()` waits for OpenCode's first command list, which it
 * sends after the session opens. */
const COMMANDS_WAIT_MS = 5_000;
/** setTimeout's limit; a longer delay fires at once. */
const MAX_TIMER_MS = 2_147_483_647;
const OPEN_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 2_000;
const DELETE_TIMEOUT_MS = 10_000;
const SETTINGS_RESTORE_MS = 10_000;
const CHILD_UPDATE = "opencode/session/child_update";
const CHILD_SESSION_META = "opencode/child-session";

/** An MCP server for the session. OpenCode takes stdio and http servers. */
export type OpencodeMcpServer = AcpMcpServer;

export type OpencodePermissionCallback = AcpPermissionCallback;

export interface CreateOpencodeSessionOptions {
  cwd: string;
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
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

export type OpencodeTurnOptions = AgentCallbacks & {
  prompt: string;
  imagePaths?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  model?: string;
  effort?: string;
  mode?: string;
  onPermissionRequest?: OpencodePermissionCallback;
};

export type OpencodeCompactOptions = AgentCallbacks & {
  signal?: AbortSignal;
  timeoutMs?: number;
};

export interface OpencodeSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly closed: boolean;
  runTurn(options: OpencodeTurnOptions): Promise<RunResult>;
  /** Hand more input to the running prompt. Rejects with SteerRejectedError
   * when no prompt is running. */
  steer(options: { prompt: string }): Promise<void>;
  /** Compact the conversation with OpenCode's `/compact`, as a turn of its own. */
  compact(options: OpencodeCompactOptions): Promise<RunResult>;
  onClose(handler: (error: Error) => void): () => void;
  close(): Promise<void>;
}

const sessionBusy = (sessionId: string) => new OpencodeTurnError(`OpenCode session ${sessionId} is busy`, {
  kind: "invalid_request",
  code: "session_busy",
});

/** Every handle open on each session id in this process, so a lasting fork
 * can refuse a busy source however many times it was resumed. */
const sessions = createSessionRegistry(sessionBusy);

/** Whether `sessionId` is open in this process with a turn under way. */
export function opencodeSessionBusy(sessionId: string): boolean {
  return sessions.busy(sessionId);
}

/** Hold `sessionId` against new turns in this process until the returned
 * release runs. Rejects a session that already has a turn or a hold. */
export function reserveOpencodeSession(sessionId: string): () => void {
  return sessions.reserve(sessionId);
}

/** Starts an `opencode acp` for cleanup; `signal` gives up on it. */
export type StartOpencodeCleanup = (signal: AbortSignal) => ReturnType<typeof startOpencodeAcp>;

export interface DeleteOpencodeSessionsInput {
  ids: readonly string[];
  /** The session's own client, while it is still alive. */
  client?: JsonRpcClient;
  start: StartOpencodeCleanup;
  onDiagnostic?: (message: string) => void;
}

/** Whether OpenCode itself answered a request with an error, as opposed to
 * the request never reaching it (a closed client, a timeout). */
function answeredByAgent(error: unknown): boolean {
  return error instanceof Error && typeof (error as Error & { code?: unknown }).code === "number";
}

/** Delete sessions this process created, through `client` while it lives,
 * and through a fresh `opencode acp` for any it could not reach. Bounded,
 * and never throws. */
export async function deleteOpencodeSessions(input: DeleteOpencodeSessionsInput): Promise<void> {
  if (input.ids.length === 0) return;
  const note = (message: string) => safeCallback(() => input.onDiagnostic?.(message));
  /** Deletes each id; answers the ids whose request never reached OpenCode. */
  const remove = async (client: JsonRpcClient, ids: readonly string[]): Promise<string[]> => {
    const unreached: string[] = [];
    for (const sessionId of ids) {
      await client.request("session/delete", { sessionId }, DELETE_TIMEOUT_MS).catch((error: unknown) => {
        if (answeredByAgent(error)) note(`OpenCode did not delete session ${sessionId}: ${errorMessage(error)}`);
        else unreached.push(sessionId);
      });
    }
    return unreached;
  };
  let ids: readonly string[] = input.ids;
  if (input.client) {
    ids = await remove(input.client, ids);
    if (ids.length === 0) return;
  }
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), DELETE_TIMEOUT_MS);
  deadline.unref?.();
  try {
    // Aborting closes a process that starts too late, so none is left behind.
    const fresh = await input.start(controller.signal);
    try {
      const left = await remove(fresh.client, ids);
      if (left.length > 0) note(`Could not reach OpenCode to delete sessions ${left.join(", ")}`);
    } finally {
      fresh.client.close();
    }
  } catch (error) {
    note(`Could not delete OpenCode sessions ${ids.join(", ")}: ${errorMessage(error)}`);
  } finally {
    clearTimeout(deadline);
  }
}

function positive(name: string, value: number | undefined): void {
  if (value !== undefined && !(Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS)) {
    throw new Error(`${name} must be a positive number of milliseconds, at most ${MAX_TIMER_MS}`);
  }
}

function validate(options: CreateOpencodeSessionOptions): void {
  positive("interruptGraceMs", options.interruptGraceMs);
  positive("replyQuietMs", options.replyQuietMs);
  positive("subagentHoldMs", options.subagentHoldMs);
  if (options.forkSessionId && options.resumeSessionId) {
    throw new Error("An OpenCode session cannot both resume and fork a session");
  }
  if (options.ephemeral && options.resumeSessionId) throw new Error("ephemeral OpenCode sessions cannot resume a session");
  if (options.isolated) {
    if (options.resumeSessionId || options.forkSessionId) throw new Error("isolated OpenCode runs cannot resume or fork a session");
    if (options.permissionMode !== undefined) throw new Error("isolated OpenCode runs cannot set a permission mode");
    if (options.mode !== undefined) throw new Error("isolated OpenCode runs cannot set a mode");
    if (options.mcpServers?.length) throw new Error("isolated OpenCode runs cannot take MCP servers");
    if (options.config !== undefined) throw new Error("isolated OpenCode runs cannot take config");
  }
  if (options.mcpServers?.some((server) => "url" in server && server.type === "sse")) {
    throw new OpencodeTurnError("OpenCode takes stdio and http MCP servers, not sse", {
      kind: "invalid_request",
      code: "mcp_sse_unsupported",
    });
  }
}

export async function createOpencodeSession(options: CreateOpencodeSessionOptions): Promise<OpencodeSession> {
  validate(options);
  const role = options.isolated ? "isolated" : options.forkSessionId ? "side-fork" : "session";
  const launch = opencodeLaunch({
    role,
    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
    ...(options.config ? { config: options.config } : {}),
  });
  const env = opencodeChildEnv(options.env ?? process.env, launch);
  const cwd = options.isolated ? await mkdtemp(join(tmpdir(), "agent-cli-runner-opencode-")) : resolve(options.cwd);
  const removeTempCwd = async () => {
    if (options.isolated) await rm(cwd, { recursive: true, force: true }).catch(() => {});
  };
  const start: StartOpencodeCleanup = (signal) => startOpencodeAcp({
    cwd,
    env,
    signal,
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
  });

  let started: Awaited<ReturnType<typeof startOpencodeAcp>>;
  try {
    started = await startOpencodeAcp({
      cwd,
      env,
      ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    await removeTempCwd();
    throw error;
  }
  const { client } = started;
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  const owned: string[] = [];
  const owns = role !== "session" || options.ephemeral === true;
  try {
    if (options.signal?.aborted) throw new AbortError();
    return await openSession({
      options,
      cwd,
      started,
      launchMode: launch.mode,
      answerOnce: launch.answerOnce,
      owns,
      owned,
      start,
      removeTempCwd,
    });
  } catch (error) {
    const alive = !options.signal?.aborted;
    await deleteOpencodeSessions({
      ids: owned,
      ...(alive ? { client } : {}),
      start,
      ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
    });
    client.close();
    await started.whenExited;
    await removeTempCwd();
    throw options.signal?.aborted ? new AbortError() : error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

interface OpenContext {
  options: CreateOpencodeSessionOptions;
  cwd: string;
  started: Awaited<ReturnType<typeof startOpencodeAcp>>;
  launchMode: string | undefined;
  answerOnce: boolean;
  /** Every session this one opens is deleted when it closes. */
  owns: boolean;
  /** Ids to delete, filled in as OpenCode confirms them. */
  owned: string[];
  start: StartOpencodeCleanup;
  removeTempCwd: () => Promise<void>;
}

type RunKind = "turn" | "compact";

interface Run {
  kind: RunKind;
  callbacks: AgentCallbacks & { onPermissionRequest?: OpencodePermissionCallback };
  done: Deferred<RunResult>;
  /** The turn's `session/prompt` has not answered yet. */
  prompting: boolean;
  response?: Record<string, unknown>;
  buffer: string;
  bufferMessageId?: string;
  lastMessage: string;
  /** Tool calls seen at all, and those whose use was reported: a use waits
   * for its arguments, which OpenCode sends after the pending update. */
  toolSeen: Set<string>;
  toolUses: Map<string, ToolUseInfo | undefined>;
  editLocations: Map<string, Map<string, string>>;
  toolResults: Set<string>;
  /** The parent's tool calls still running. */
  openTools: Set<string>;
  /** `subagent` calls in this turn that targeted an existing child session via input `sessionID`. */
  followUpTargets: Map<string, string>;
  /** The prompt answered while subagents still ran. */
  holding: boolean;
  /** While holding: the parent has replied since a subagent last finished. */
  replyStarted: boolean;
  /** Permission requests currently awaiting the host's answer during this turn, keyed by RPC request id so `$/cancel_request` can withdraw one. */
  permissionCancels: Map<number | string, AbortController>;
  /** OpenCode reported the compaction this run asked for as failed. */
  compactionFailed?: string;
  cancelRequested: boolean;
  /** The runner answered one of OpenCode's requests with a reject option,
   * which makes OpenCode stop the whole turn. */
  rejectedPermission: boolean;
  /** A shell command of this turn is still running in the background. */
  backgroundShell: boolean;
  interruption?: Error;
  usage?: TokenUsage;
  /** Fires when the run ends, telling permission callbacks to stop. */
  ended: AbortController;
  compactions: Set<string>;
}

interface Child {
  info: BackgroundAgentInfo;
  parentSessionId: string;
  /** Its parent call is known for sure: the call named it, or it was the
   * only call waiting. Until then its tool updates wait in `deferred`, so
   * none goes out tied to a guess. */
  confirmed: boolean;
  deferred: Array<Record<string, unknown>>;
}

type LaunchDetails = Pick<BackgroundAgentInfo, "agentType" | "description">;

function agentInfo(agent: OpencodeAgentInfo, group: string, name: string): boolean {
  return hasCapability(agent.capabilities, group, name);
}

async function openSession(context: OpenContext): Promise<OpencodeSession> {
  const { options, cwd, started } = context;
  const { client, whenExited, agent } = started;
  const isolated = options.isolated === true;
  const interruptGraceMs = options.interruptGraceMs ?? OPENCODE_INTERRUPT_GRACE_MS;
  const replyQuietMs = options.replyQuietMs ?? OPENCODE_REPLY_QUIET_MS;
  const subagentHoldMs = options.subagentHoldMs ?? OPENCODE_SUBAGENT_HOLD_MS;
  const note = (message: string) => safeCallback(() => options.onDiagnostic?.(message));

  const unsupported = (message: string, code: string) => new OpencodeTurnError(message, { kind: "unsupported", code });
  if (context.owns && !agentInfo(agent, "sessionCapabilities", "delete")) {
    throw unsupported("This OpenCode cannot delete sessions, so it cannot run an isolated, ephemeral or forked session", "delete_unsupported");
  }
  if (options.resumeSessionId && !agentInfo(agent, "sessionCapabilities", "resume")) {
    throw unsupported("This OpenCode cannot resume sessions", "resume_unsupported");
  }
  if (options.forkSessionId && !agentInfo(agent, "sessionCapabilities", "fork")) {
    throw unsupported("This OpenCode cannot fork sessions", "fork_unsupported");
  }

  let sessionId = options.resumeSessionId ?? "";
  /** The session opened: from here on it cleans up after itself. */
  let ready = false;
  let closed = false;
  let clientDead = false;
  let closePromise: Promise<void> | undefined;
  let configOptions: ConfigOption[] = [];
  const availableCommands = new Set<string>();
  // A child and its parent can use the same ACP call id. The public id stays as the provider sent it.
  const callKey = (owner: string, id: string): string => JSON.stringify([owner, id]);
  const toolCalls = new Map<string, AcpToolCall>();
  const children = new Map<string, Child>();
  /** `subagent` calls not yet tied to a child session, per session that made them. */
  const unlinkedCalls = new Map<string, string[]>();
  /** Child sessions a finished `subagent` call named before the child showed
   * up, with what the call said about it (the call itself is dropped once
   * reported). */
  const namedChildren = new Map<string, { callId: string; details: LaunchDetails }>();
  let lastUsage: TokenUsage | undefined;
  let run: Run | undefined;
  /** After our cancel, OpenCode's trailing output up to the next prompt is dropped. */
  let quietUntilPrompt = false;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  /** OpenCode sent its command list: before that, "no compact" means "not yet". */
  const commandsHeard = createDeferred<void>();
  commandsHeard.promise.catch(() => {});
  let holdTimer: ReturnType<typeof setTimeout> | undefined;

  const currentValue = (category: string): string | undefined => findOption(configOptions, category)?.currentValue;
  const currentModel = (): string | undefined => currentValue("model");

  const applyConfig = (value: unknown): void => {
    const parsed = parseConfigOptions(value);
    if (parsed) configOptions = parsed;
  };

  // --- children ------------------------------------------------------------

  /** A subagent still runs: one that reported in and has not ended, or one
   * its call named that has not reported in yet. */
  const activeChildren = (): boolean =>
    [...children.values()].some((child) => child.info.status === "pending" || child.info.status === "running")
    || [...namedChildren.keys()].some((id) => !children.has(id));

  const emitChild = (child: Child): void => {
    const target = run;
    if (!target) return;
    const snapshot = { ...child.info };
    safeCallback(() => target.callbacks.onBackgroundAgentUpdate?.(snapshot));
  };

  const interruptChildren = (): void => {
    const now = Date.now();
    for (const child of children.values()) {
      if (child.info.status !== "pending" && child.info.status !== "running") continue;
      child.info = { ...child.info, status: "interrupted", updatedAt: now, endedAt: now };
      emitChild(child);
    }
  };

  const linkCall = (owner: string, callId: string): void => {
    const queue = unlinkedCalls.get(owner) ?? [];
    queue.push(callId);
    unlinkedCalls.set(owner, queue);
  };

  const unlinkCall = (owner: string, callId: string): void => {
    const queue = unlinkedCalls.get(owner);
    const index = queue?.indexOf(callId) ?? -1;
    if (queue && index >= 0) queue.splice(index, 1);
  };

  /** What the `subagent` call that launched a child said about it. */
  const launchDetails = (owner: string, callId: string | undefined): LaunchDetails => {
    const values = (callId ? toolCalls.get(callKey(owner, callId))?.rawInput : undefined) ?? {};
    return {
      ...(typeof values.description === "string" ? { description: values.description } : {}),
      ...(typeof values.agent === "string" ? { agentType: values.agent } : {}),
    };
  };

  /** A finished `subagent` call named its child: tie them, correcting a
   * guess made in launch order when the child showed up first. */
  const nameChild = (target: Run, owner: string, callId: string, childId: string): void => {
    unlinkCall(owner, callId);
    const existing = children.get(childId);
    if (!existing) {
      namedChildren.set(childId, { callId, details: launchDetails(owner, callId) });
      return;
    }
    const guessed = existing.info.parentToolCallId;
    if (guessed !== callId) {
      existing.info = { ...existing.info, ...launchDetails(owner, callId), parentToolCallId: callId };
      // The call it was guessed against goes back to wait for its own child, unless it targeted an existing child.
      if (guessed && !target.followUpTargets.has(callKey(owner, guessed)) && ![...children.values()].some((child) => child.parentSessionId === owner && child.info.parentToolCallId === guessed)) {
        unlinkedCalls.set(owner, [guessed, ...(unlinkedCalls.get(owner) ?? [])]);
      }
      emitChild(existing);
    }
    confirmChild(target, existing);
  };

  /** Send the tool updates a child held back while its parent call was a guess. */
  function confirmChild(target: Run, child: Child): void {
    if (child.confirmed) return;
    child.confirmed = true;
    const held = child.deferred.splice(0);
    for (const update of held) handleTool(target, update, child);
  }

  const childFor = (params: Record<string, unknown>): Child | undefined => {
    const id = typeof params.childSessionId === "string" ? params.childSessionId : undefined;
    if (!id) return undefined;
    const existing = children.get(id);
    if (existing) return existing;
    const parentSessionId = typeof params.parentSessionId === "string" ? params.parentSessionId : sessionId;
    const named = namedChildren.get(id);
    const waiting = unlinkedCalls.get(parentSessionId) ?? [];
    // One call waiting is certain only if no earlier child took a guess.
    const guessing = [...children.values()].some((other) => !other.confirmed && other.parentSessionId === parentSessionId);
    const onlyCandidate = waiting.length === 1 && !guessing;
    const callId = named?.callId ?? waiting.shift();
    if (named) {
      unlinkCall(parentSessionId, named.callId);
      namedChildren.delete(id);
    }
    const details = named?.details ?? launchDetails(parentSessionId, callId);
    const now = Date.now();
    const child: Child = {
      parentSessionId,
      confirmed: named !== undefined || onlyCandidate || callId === undefined,
      deferred: [],
      info: {
        id,
        provider: "opencode",
        ...(callId ? { parentToolCallId: callId } : {}),
        ...details,
        ...(typeof params.title === "string" ? { description: params.title } : {}),
        status: "pending",
        startedAt: now,
        updatedAt: now,
      },
    };
    children.set(id, child);
    return child;
  };

  // --- turns ---------------------------------------------------------------

  const flush = (target: Run): void => {
    const message = target.buffer;
    target.buffer = "";
    delete target.bufferMessageId;
    if (!message.trim()) return;
    target.lastMessage = message;
    safeCallback(() => target.callbacks.onAssistantText?.(message));
  };

  const result = (target: Run): RunResult => {
    // A usage_update describes the latest model request, while the prompt's
    // answer totals the turn: the snapshot stays as sent, and the totals
    // stand in only when the turn sent none.
    const totals = target.usage ? undefined : acpFinalUsage(undefined, target.response?.usage, currentModel(), { addThoughtTokens: true });
    const usage = target.usage
      ?? (totals && { ...totals, contextTokens: totals.inputTokens + totals.cachedInputTokens });
    return {
      text: target.kind === "compact" ? "" : target.lastMessage,
      exitCode: 0,
      sessionId,
      ...(usage ? { usage } : {}),
    };
  };

  const clearTimers = (): void => {
    if (quietTimer) clearTimeout(quietTimer);
    if (holdTimer) clearTimeout(holdTimer);
    quietTimer = undefined;
    holdTimer = undefined;
  };

  const finish = (target: Run, outcome: { result?: RunResult; error?: Error }): void => {
    if (target.done.settled) return;
    if (run === target) {
      // Updates still waiting on a link go out with the best guess there is.
      for (const child of children.values()) confirmChild(target, child);
      target.toolUses.clear();
      target.editLocations.clear();
      toolCalls.clear();
      namedChildren.clear();
      unlinkedCalls.clear();
      run = undefined;
      clearTimers();
    }
    target.ended.abort();
    restoreBaseline();
    if (outcome.result) {
      const usage = outcome.result.usage;
      // A usage_update was reported as it came.
      if (usage && usage !== target.usage) safeCallback(() => target.callbacks.onUsage?.(usage));
      target.done.resolve(outcome.result);
    } else {
      target.done.reject(outcome.error ?? new OpencodeTurnError("OpenCode turn ended"));
    }
  };

  async function closeWith(reason: Error): Promise<void> {
    if (run) finish(run, { error: reason });
    await close();
  }

  const holdTimeoutMessage = (ms: number): string => {
    const minutes = ms / 60_000;
    const wait = Number.isInteger(minutes) && minutes >= 1
      ? `${minutes} minute${minutes === 1 ? "" : "s"}`
      : `${ms}ms`;
    return `OpenCode stopped waiting for its subagents after ${wait} with no activity`;
  };

  /** End a turn that held for subagents once they and the parent's reply finished. OpenCode marks no end to the reply it sends once they finish, so the process is retired: the next turn resumes the session from disk, and a late reply can't reach it. */
  const endHeld = (target: Run): void => {
    if (target.done.settled) return;
    flush(target);
    interruptChildren();
    finish(target, { result: result(target) });
    void close();
  };

  /** Fail a held turn whose subagents or post-subagent tools went silent for `subagentHoldMs`, rather than resolving silently with stale pre-subagent text. */
  const timeoutHold = (target: Run): void => {
    if (target.done.settled) return;
    flush(target);
    const activeIds = [...children.values()]
      .filter((child) => child.info.status === "pending" || child.info.status === "running")
      .map((child) => `${child.info.id}(${child.info.status})`);
    const namedIds = [...namedChildren.keys()].filter((id) => !children.has(id));
    const toolIds = [...target.openTools];
    const reasons = [
      activeIds.length ? `active children: ${activeIds.join(", ")}` : "",
      namedIds.length ? `unconfirmed children: ${namedIds.join(", ")}` : "",
      toolIds.length ? `open parent tools: ${toolIds.join(", ")}` : "",
    ].filter(Boolean);
    interruptChildren();
    finish(target, {
      error: withText(
        new OpencodeTurnError(holdTimeoutMessage(subagentHoldMs), { code: "subagent_timeout" }),
        target.lastMessage,
      ),
    });
    note(`OpenCode held turn timed out (${reasons.join("; ") || "no active hold items"})`);
    void close();
  };

  /** Single timer decision for a held turn: approvals suspend automatic completion, active children or open parent tools use the inactivity deadline, and once both finish the first-reply and reply-quiet windows settle the turn. */
  const syncHoldTimer = (target: Run): void => {
    if (run !== target || target.done.settled || !target.holding) return;
    clearTimers();
    if (target.permissionCancels.size > 0) return;
    if (activeChildren() || target.openTools.size > 0) {
      holdTimer = setTimeout(() => {
        holdTimer = undefined;
        if (run === target) timeoutHold(target);
      }, subagentHoldMs);
      holdTimer.unref?.();
      return;
    }
    const wait = target.replyStarted ? replyQuietMs : FIRST_REPLY_MS;
    quietTimer = setTimeout(() => {
      quietTimer = undefined;
      if (run !== target || target.done.settled) return;
      if (target.permissionCancels.size > 0 || target.openTools.size > 0 || activeChildren()) {
        syncHoldTimer(target);
        return;
      }
      endHeld(target);
    }, wait);
    quietTimer.unref?.();
  };

  const hold = (target: Run): void => {
    target.holding = true;
    syncHoldTimer(target);
  };

  /** `error` as an OpencodeTurnError carrying the turn's last prose. */
  const withText = (error: Error, text: string): Error => {
    if (!(error instanceof OpencodeTurnError)) {
      return new OpencodeTurnError(error.message, { cause: error, ...(text ? { text } : {}) });
    }
    if (!text || error.text !== undefined) return error;
    return new OpencodeTurnError(error.message, {
      kind: error.kind,
      retryable: error.retryable,
      ...(error.code !== undefined ? { code: error.code } : {}),
      ...(error.resetAt !== undefined ? { resetAt: error.resetAt } : {}),
      ...(error.stopReason !== undefined ? { stopReason: error.stopReason } : {}),
      text,
      cause: error.cause ?? error,
    });
  };

  const promptAnswered = (target: Run, response: unknown, error?: unknown): void => {
    target.prompting = false;
    if (target.done.settled) return;
    flush(target);
    const textOption = target.lastMessage ? { text: target.lastMessage } : {};
    if (target.cancelRequested) {
      const stillRunning = activeChildren();
      if (stillRunning) interruptChildren();
      finish(target, { error: target.interruption ?? runAborted("opencode") });
      if (stillRunning) void close();
      return;
    }
    if (error !== undefined) {
      const failure = opencodeRequestError(error, "OpenCode prompt failed");
      finish(target, { error: withText(failure, target.lastMessage) });
      return;
    }
    const record = isRecord(response) ? response : {};
    target.response = record;
    const stopReason = typeof record.stopReason === "string" ? record.stopReason : "";
    // OpenCode stops the turn when a permission is rejected: the turn the
    // host declined ends as a turn, not a failure.
    if (stopReason === "end_turn" && target.compactionFailed !== undefined && target.kind === "compact") {
      finish(target, {
        error: new OpencodeTurnError(`OpenCode did not compact the session: ${target.compactionFailed || "no reason given"}`, {
          code: "compaction_failed",
          stopReason,
        }),
      });
      return;
    }
    if (stopReason === "end_turn" || (stopReason === "cancelled" && target.rejectedPermission)) {
      if (target.kind === "turn" && activeChildren()) {
        hold(target);
        return;
      }
      finish(target, { result: result(target) });
      // OpenCode replies again by itself when a background command exits, and
      // nothing marks where that reply ends: retire the process, as a Claude
      // session closes on a background shell. The command stops with it.
      if (target.backgroundShell) void close();
      return;
    }
    finish(target, {
      error: new OpencodeTurnError(
        stopReason === "cancelled" ? "OpenCode cancelled the turn" : `OpenCode stopped the turn: ${stopReason || "no stop reason"}`,
        { stopReason, ...textOption },
      ),
    });
  };

  const sendPrompt = (target: Run, blocks: Array<Record<string, unknown>>): void => {
    target.prompting = true;
    quietUntilPrompt = false;
    client.request("session/prompt", { sessionId, prompt: blocks }, null).then(
      (response) => promptAnswered(target, response),
      (error: unknown) => promptAnswered(target, undefined, error),
    );
  };

  const interrupt = (target: Run, error: Error): void => {
    if (target.done.settled) return;
    target.interruption = error;
    target.ended.abort(); // pending permission requests answer "cancelled"
    if (!target.prompting) {
      // Not sent yet, or held for subagents: there is no prompt to cancel,
      // and running subagents are stopped with the process.
      const holding = target.holding;
      if (holding) interruptChildren();
      finish(target, { error });
      if (holding) void close();
      return;
    }
    target.cancelRequested = true;
    quietUntilPrompt = true;
    client.notify("session/cancel", { sessionId });
    const grace = setTimeout(() => {
      if (!target.done.settled) void closeWith(error);
    }, interruptGraceMs);
    grace.unref?.();
    target.done.promise.then(() => clearTimeout(grace), () => clearTimeout(grace));
  };

  // --- incoming updates ----------------------------------------------------

  /** One tool update, from the session itself (no `child`) or a child. */
  const handleTool = (target: Run, update: Record<string, unknown>, child?: Child): void => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!id) return;
    if (child && !child.confirmed) {
      child.deferred.push(update);
      return;
    }
    const owner = child ? child.info.id : sessionId;
    const key = callKey(owner, id);
    const merged = mergeAcpToolCall(toolCalls.get(key), update);
    if (!merged) return;
    toolCalls.set(key, merged);
    const parentToolCallId = child?.info.parentToolCallId;
    const tool = opencodeToolName(merged);
    const isSubagent = tool === "Agent";
    // ACP location updates may be sparse. Keep the display history separate from permission requests.
    if (tool === "Edit") {
      target.editLocations.set(key, opencodeEditPaths(merged, cwd, target.editLocations.get(key)));
    }
    const displayUse = () => {
      const paths = target.editLocations.get(key);
      const use = opencodeToolUse(merged, paths && [...paths.values()]);
      if (parentToolCallId) use.parentToolCallId = parentToolCallId;
      return use;
    };
    const targetChildId = isSubagent ? opencodeTargetChildSessionId(merged) : undefined;
    if (targetChildId) {
      target.followUpTargets.set(key, targetChildId);
      unlinkCall(owner, id);
    }
    if (!target.toolSeen.has(key)) {
      target.toolSeen.add(key);
      if (!child) flush(target);
      if (isolated && !child) {
        client.notify("session/cancel", { sessionId });
        target.cancelRequested = true;
        target.interruption = new OpencodeTurnError("The isolated OpenCode run tried to use a tool", { code: "tool_used" });
        // The process is retired with the turn, so nothing it does later counts.
        void closeWith(target.interruption);
        return;
      }
      if (isSubagent && merged.status !== "failed" && !target.followUpTargets.has(key)) linkCall(owner, id);
    }
    // OpenCode's pending update carries only some arguments (2.4.4 sends a
    // shell call's cwd before its command), so the use waits until the call
    // is under way or over, when its arguments are complete.
    const argumentsArrived = merged.status !== undefined && merged.status !== "pending";
    if (!target.toolUses.has(key) && argumentsArrived) {
      const use = displayUse();
      const refinable = !isTerminalToolStatus(merged.status) && (use.name === "execute" || use.name === "Edit");
      if (refinable) use.traceId = target.toolUses.size + 1;
      // Retain only display facts, never the code or patch. A tombstone suppresses duplicate uses.
      const { input: _input, ...display } = use;
      target.toolUses.set(key, refinable ? display : undefined);
      safeCallback(() => target.callbacks.onToolUse?.(use));
    }
    if (!isTerminalToolStatus(merged.status)) {
      if (!child) target.openTools.add(id);
      return;
    }
    if (!child) target.openTools.delete(id);
    if (!child && opencodeBackgroundShell(merged)) target.backgroundShell = true;
    if (isSubagent) {
      if (merged.status === "failed") unlinkCall(owner, id);
      else if (merged.status === "completed") {
        const named = opencodeChildSessionId(merged);
        const requested = target.followUpTargets.get(key);
        if (named && named !== requested) nameChild(target, owner, id, named);
      }
    }
    if (!target.toolResults.has(key)) {
      const info = opencodeToolResult(merged);
      if (info) {
        target.toolResults.add(key);
        const original = target.toolUses.get(key);
        if (original?.traceId !== undefined) {
          const final = displayUse();
          if (original.name === "execute" && tool === "execute" && final.name !== "execute") {
            info.refinedUse = { ...final, traceId: original.traceId };
          } else if (original.name === "Edit" && final.name === "Edit") {
            const count = (use: ToolUseInfo) => use.filePaths?.length ?? (use.summary ? 1 : 0);
            if (count(final) > count(original)) {
              const { input: _input, ...display } = final;
              info.refinedUse = { ...display, traceId: original.traceId };
            }
          }
          target.toolUses.set(key, undefined);
        }
        safeCallback(() => target.callbacks.onToolResult?.(parentToolCallId ? { ...info, parentToolCallId } : info));
      }
    }
    // Reported in full: keep no copy of its output for the session's life.
    if (target.toolResults.has(key)) {
      target.editLocations.delete(key);
      toolCalls.delete(key);
    }
  };

  const OUTPUT = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);
  const CHILD_ACTIVITY = new Set([...OUTPUT, "compaction_update", "compaction_summary_chunk", "usage_update"]);

  const strayOutput = (): void => {
    if (quietUntilPrompt || closed) return;
    void closeWith(new OpencodeTurnError("OpenCode sent output with no turn open", { code: "unexpected_output" }));
  };

  const handleUpdate = (update: Record<string, unknown>): void => {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    // Without the child-session capability, OpenCode tags a child's updates instead.
    const childMeta = isRecord(update._meta) && isRecord(update._meta[CHILD_SESSION_META])
      ? update._meta[CHILD_SESSION_META]
      : undefined;
    if (childMeta) {
      handleChildUpdate({
        childSessionId: childMeta.id,
        parentSessionId: childMeta.parentID,
        title: childMeta.title,
        type: "update",
        update,
      });
      return;
    }
    switch (kind) {
      case "config_option_update":
        applyConfig(update.configOptions);
        return;
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          availableCommands.clear();
          for (const command of update.availableCommands) {
            if (isRecord(command) && typeof command.name === "string") availableCommands.add(command.name);
          }
          commandsHeard.resolve();
        }
        return;
      case "usage_update": {
        lastUsage = acpUsage(update, currentModel());
        const target = run;
        if (!target) return;
        target.usage = lastUsage;
        const usage = lastUsage;
        safeCallback(() => target.callbacks.onUsage?.(usage));
        if (run === target) syncHoldTimer(target);
        return;
      }
      case "compaction_update": {
        const target = run;
        if (!target) return;
        const id = typeof update.compactionId === "string" ? update.compactionId : "";
        const trigger = target.kind === "compact" ? "manual" : "auto";
        let recognized = false;
        if (update.status === "in_progress") {
          recognized = true;
          safeCallback(() => target.callbacks.onCompactionStart?.({ trigger }));
        } else if ((update.status === "completed" || update.status === "failed") && !target.compactions.has(id)) {
          recognized = true;
          target.compactions.add(id);
          if (update.status === "completed") {
            safeCallback(() => target.callbacks.onCompaction?.({ trigger }));
          } else {
            const reason = typeof update.error === "string" ? update.error : typeof update.message === "string" ? update.message : undefined;
            if (target.kind === "compact") target.compactionFailed = reason ?? "";
            safeCallback(() => target.callbacks.onCompactionFailed?.({ trigger, ...(reason ? { error: reason } : {}) }));
          }
        }
        if (recognized && run === target) syncHoldTimer(target);
        return;
      }
      case "compaction_summary_chunk": {
        const target = run;
        if (target && target.holding) syncHoldTimer(target);
        return;
      }
      default:
        break;
    }
    if (!OUTPUT.has(kind)) return;
    const target = run;
    if (!target) {
      strayOutput();
      return;
    }
    if (quietUntilPrompt) return;
    if (target.holding) target.replyStarted = true;
    switch (kind) {
      case "agent_message_chunk": {
        const text = acpChunkText(update);
        if (!text) break;
        const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
        if (messageId && target.bufferMessageId && messageId !== target.bufferMessageId) flush(target);
        if (messageId) target.bufferMessageId = messageId;
        target.buffer += text;
        safeCallback(() => target.callbacks.onAssistantTextDelta?.(text));
        break;
      }
      case "agent_thought_chunk": {
        const text = acpChunkText(update);
        if (!text) break;
        safeCallback(() => target.callbacks.onThinkingDelta?.(text));
        break;
      }
      case "tool_call":
      case "tool_call_update":
        handleTool(target, update);
        break;
      case "plan": {
        const plan = acpPlanToolUse(sessionId, update);
        if (plan) safeCallback(() => target.callbacks.onToolUse?.(plan));
        break;
      }
      default:
        break;
    }
    if (run === target) syncHoldTimer(target);
  };

  function handleChildUpdate(params: Record<string, unknown>): void {
    const target = run;
    // Every turn holds while its subagents run, so a child heard from between
    // turns is one OpenCode already finished, or one whose parent's own reply
    // will show up as output.
    if (!target) return;
    const isNewChild = typeof params.childSessionId === "string" && !children.has(params.childSessionId);
    const child = childFor(params);
    if (!child) return;
    if (params.type === "status" && typeof params.status === "string") {
      const status = opencodeAgentStatus(params.status);
      if (!status || status === child.info.status) {
        if (isNewChild && status && run === target) syncHoldTimer(target);
        return;
      }
      const now = Date.now();
      const ended = status === "completed" || status === "failed" || status === "interrupted";
      const { endedAt: _priorEndedAt, ...base } = child.info;
      child.info = { ...base, status, updatedAt: now, ...(ended ? { endedAt: now } : {}) };
      emitChild(child);
      if (ended) {
        // OpenCode wakes the parent when a subagent ends: wait for that reply.
        target.replyStarted = false;
      }
      if (run === target) syncHoldTimer(target);
      return;
    }
    const update = isRecord(params.update) ? params.update : undefined;
    const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (!update || !CHILD_ACTIVITY.has(kind)) return;
    if (kind === "tool_call" || kind === "tool_call_update") handleTool(target, update, child);
    if (run === target) syncHoldTimer(target);
  }

  client.onNotification((method, params) => {
    if (!isRecord(params)) return;
    if (method === "$/cancel_request") {
      const requestId = params.requestId;
      if (typeof requestId === "number" || typeof requestId === "string") {
        run?.permissionCancels.get(requestId)?.abort();
      }
      return;
    }
    if (method === CHILD_UPDATE) {
      if (params.rootSessionId === sessionId) handleChildUpdate(params);
      return;
    }
    if (method !== "session/update") return;
    if (sessionId && params.sessionId !== sessionId) return;
    if (isRecord(params.update)) handleUpdate(params.update);
  });

  client.onServerRequest(async (request) => {
    if (request.method !== "session/request_permission") {
      throw new UnsupportedServerRequestError(request.method);
    }
    const params = isRecord(request.params) ? request.params : {};
    const from = typeof params.sessionId === "string" ? params.sessionId : "";
    if ((from !== sessionId && !children.has(from)) || isolated) return ACP_CANCELLED;
    const choices = permissionOptions(params.options);
    const update = isRecord(params.toolCall) ? params.toolCall : {};
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    // OpenCode sends a subagent's request with the root session's id and
    // names the child in the tool call's meta.
    const childMeta = isRecord(update._meta) && isRecord(update._meta[CHILD_SESSION_META]) ? update._meta[CHILD_SESSION_META] : undefined;
    const childId = children.has(from) ? from : typeof childMeta?.id === "string" ? childMeta.id : undefined;
    const child = childId ? children.get(childId) : undefined;
    const key = callKey(childId ?? from, toolCallId);
    const merged = mergeAcpToolCall(toolCalls.get(key), update);
    if (merged) toolCalls.set(key, merged);
    if (context.answerOnce) {
      const id = choices.find((choice) => choice.kind === "allow_once")?.optionId;
      return id ? acpSelected(id) : ACP_CANCELLED;
    }
    const target = run;
    // Nobody is there to answer a request that arrives between turns.
    if (!target || !merged) return ACP_CANCELLED;
    const paths = opencodeToolName(merged) === "Edit" ? [...opencodeEditPaths(merged, cwd).values()] : undefined;
    const use = opencodeToolUse(merged, paths);
    const parentToolCallId = child?.info.parentToolCallId;
    const requestAbort = new AbortController();
    const abortOnEnd = () => requestAbort.abort();
    if (target.ended.signal.aborted) requestAbort.abort();
    else target.ended.signal.addEventListener("abort", abortOnEnd, { once: true });
    target.permissionCancels.set(request.id, requestAbort);
    syncHoldTimer(target);
    let response: unknown;
    try {
      response = await askAcpPermission({
        kind: "approval",
        toolCall: parentToolCallId ? { ...use, parentToolCallId } : use,
        choices,
        ...(target.callbacks.onPermissionRequest ? { callback: target.callbacks.onPermissionRequest } : {}),
        ended: requestAbort.signal,
      });
    } finally {
      target.ended.signal.removeEventListener("abort", abortOnEnd);
      if (target.permissionCancels.get(request.id) === requestAbort) {
        target.permissionCancels.delete(request.id);
      }
      syncHoldTimer(target);
    }
    const outcome = isRecord(response) && isRecord(response.outcome) ? response.outcome : {};
    const chosen = choices.find((choice) => choice.optionId === outcome.optionId);
    if (chosen?.kind?.startsWith("reject")) target.rejectedPermission = true;
    return response;
  });

  client.onStderr((chunk) => {
    const target = run;
    if (target) safeCallback(() => target.callbacks.onStderr?.(chunk));
  });

  client.onClose((error) => {
    clientDead = true;
    if (run) finish(run, { error });
    // Before the session opened, the caller cleans up.
    if (ready) void close();
  });

  // --- settings ------------------------------------------------------------

  /** What OpenCode chose when the session opened, for the model id "default". */
  const defaults: { model?: string | undefined } = {};
  /** The settings request still in flight when a turn ended early: the next
   * turn waits for it rather than racing it. */
  let pendingSettings: Promise<void> = Promise.resolve();

  const setOption = async (option: ConfigOption, value: string): Promise<void> => {
    const response = await client.request("session/set_config_option", { sessionId, configId: option.id, value });
    if (isRecord(response)) applyConfig(response.configOptions);
  };

  const invalid = (message: string, code: string) => new OpencodeTurnError(message, { kind: "invalid_request", code });

  interface WantedSettings {
    model?: string | undefined;
    effort?: string | undefined;
    /** The effort was asked for by name: one the model lacks is an error,
     * not skipped. */
    strictEffort?: boolean;
    mode?: string | undefined;
  }

  /** Settings in the order they are applied: a mode can bring its own
   * model, and a model its own efforts. */
  const SETTINGS = ["mode", "model", "thought_level"] as const;

  const applySettings = async (wanted: WantedSettings): Promise<void> => {
    // Rolled back from this snapshot, so a value OpenCode changed by itself
    // (an effort reset by a model switch) goes back too.
    const before = new Map(SETTINGS.map((category) => [category, currentValue(category)]));
    let touched = false;
    const change = async (category: string, value: string): Promise<void> => {
      const option = findOption(configOptions, category);
      if (!option || option.currentValue === value) return;
      touched = true;
      await setOption(option, value);
    };
    try {
      if (wanted.mode !== undefined) {
        const option = findOption(configOptions, "mode");
        const modes = option?.values.map((choice) => choice.value) ?? [];
        if (!modes.includes(wanted.mode)) {
          throw invalid(`OpenCode mode "${wanted.mode}" is not one of ${modes.join(", ") || "none"}`, "mode_unavailable");
        }
        await change("mode", wanted.mode);
      }
      if (wanted.model !== undefined) {
        const listed = findOption(configOptions, "model")?.values.map((choice) => choice.value) ?? [];
        if (!listed.includes(wanted.model)) {
          throw invalid(`OpenCode model "${wanted.model}" is not available; choose one of ${listed.join(", ")}`, "model_unavailable");
        }
        await change("model", wanted.model);
      }
      if (wanted.effort !== undefined) {
        const levels = findOption(configOptions, "thought_level")?.values.map((choice) => choice.value) ?? [];
        if (levels.includes(wanted.effort)) {
          await change("thought_level", wanted.effort);
        } else if (wanted.strictEffort) {
          throw invalid(
            `OpenCode effort "${wanted.effort}" is not offered by ${currentModel() ?? "this model"}${levels.length ? `; choose one of ${levels.join(", ")}` : ""}`,
            "effort_unavailable",
          );
        }
      }
    } catch (error) {
      // A request that timed out may still land: what OpenCode has is unknown.
      if (error instanceof TimeoutError) {
        if (ready) void closeWith(error);
        throw error;
      }
      try {
        for (const category of touched ? SETTINGS : []) {
          const option = findOption(configOptions, category);
          const previous = before.get(category);
          if (option && previous !== undefined && option.currentValue !== previous) await setOption(option, previous);
        }
      } catch (restoreError) {
        if (ready) void closeWith(opencodeRequestError(restoreError, "OpenCode could not restore the session's settings"));
      }
      throw error;
    }
  };

  // --- open ----------------------------------------------------------------

  const openParams = { cwd, mcpServers: acpMcpServers(options.mcpServers ?? []) };
  let opened: unknown;
  try {
    opened = options.forkSessionId
      ? await client.request("session/fork", { sessionId: options.forkSessionId, ...openParams }, OPEN_TIMEOUT_MS)
      : options.resumeSessionId
        ? await client.request("session/resume", { sessionId: options.resumeSessionId, ...openParams }, OPEN_TIMEOUT_MS)
        : await client.request("session/new", openParams, OPEN_TIMEOUT_MS);
  } catch (error) {
    throw opencodeRequestError(error, "OpenCode could not open the session");
  }
  const openedRecord = isRecord(opened) ? opened : {};
  if (!options.resumeSessionId) {
    if (typeof openedRecord.sessionId !== "string" || !openedRecord.sessionId) {
      throw new OpencodeTurnError("OpenCode did not return a session id");
    }
    sessionId = openedRecord.sessionId;
  }
  if (context.owns) context.owned.push(sessionId);
  applyConfig(openedRecord.configOptions);
  defaults.model = currentModel();
  const openModel = options.model === "default" ? defaults.model : options.model;
  try {
    await applySettings({
      model: openModel,
      effort: options.effort,
      strictEffort: true,
      mode: options.mode ?? context.launchMode,
    });
  } catch (error) {
    throw opencodeRequestError(error, "OpenCode could not apply the session's settings");
  }
  // A turn without its own settings returns to these.
  const baseline = {
    mode: currentValue("mode"),
    model: currentModel(),
    effort: currentValue("thought_level"),
  };

  /** OpenCode keeps settings with the session, so a turn's own model, effort
   * or mode are put back as it ends: a resume would otherwise inherit them. */
  function restoreBaseline(): void {
    if (clientDead || !ready) return;
    pendingSettings = pendingSettings
      .then(() => {
        if (clientDead) return;
        return applySettings({ model: baseline.model, effort: baseline.effort, mode: isolated ? undefined : baseline.mode });
      })
      .catch((error: unknown) => {
        // A resume would inherit the turn's own settings: retire the process.
        note(`OpenCode would not restore the session's settings: ${errorMessage(error)}`);
        void close();
      });
  }

  // --- turns ---------------------------------------------------------------

  const newRun = (kind: RunKind, callbacks: Run["callbacks"]): Run => ({
    kind,
    callbacks,
    done: createDeferred<RunResult>(),
    prompting: false,
    buffer: "",
    lastMessage: "",
    toolSeen: new Set(),
    toolUses: new Map(),
    editLocations: new Map(),
    toolResults: new Set(),
    openTools: new Set(),
    followUpTargets: new Map(),
    holding: false,
    replyStarted: false,
    permissionCancels: new Map(),
    cancelRequested: false,
    rejectedPermission: false,
    backgroundShell: false,
    ended: new AbortController(),
    compactions: new Set(),
  });

  const formatPromptText = (prompt: string): string =>
    // A slash command such as /compact must come first.
    options.appendSystemPrompt && !prompt.startsWith("/") ? `${options.appendSystemPrompt}\n\n${prompt}` : prompt;

  const start = async (kind: RunKind, turnOptions: OpencodeTurnOptions): Promise<RunResult> => {
    if (closed) throw new Error("OpenCode session is closed");
    if (run) throw new Error("OpenCode session already has an active turn");
    // A reservation, or a turn on another handle open on the same session.
    if (opencodeSessionBusy(sessionId)) throw sessionBusy(sessionId);
    if (turnOptions.signal?.aborted) throw runAborted("opencode");
    const target = newRun(kind, turnOptions);
    target.done.promise.catch(() => {});
    run = target;
    const abort = () => interrupt(target, runAborted("opencode"));
    turnOptions.signal?.addEventListener("abort", abort, { once: true });
    safeCallback(() => turnOptions.onSessionId?.(sessionId));
    const timer = turnOptions.timeoutMs === undefined
      ? undefined
      : setTimeout(() => interrupt(target, runTimedOut("opencode", turnOptions.timeoutMs)), turnOptions.timeoutMs);
    const prepare = async (): Promise<void> => {
      await pendingSettings;
      if (target.done.settled) return;
      const model = turnOptions.model === "default" ? defaults.model : turnOptions.model ?? baseline.model;
      const applying = applySettings({
        model,
        effort: turnOptions.effort ?? baseline.effort,
        strictEffort: turnOptions.effort !== undefined,
        mode: isolated ? undefined : turnOptions.mode ?? baseline.mode,
      });
      pendingSettings = applying.catch(() => {});
      await applying;
      if (target.done.settled) return;
      const blocks: Array<Record<string, unknown>> = [{ type: "text", text: formatPromptText(turnOptions.prompt) }];
      if (turnOptions.imagePaths?.length) {
        const prompt = agent.capabilities.promptCapabilities;
        if (!isRecord(prompt) || prompt.image !== true) {
          throw new OpencodeTurnError("This OpenCode takes no images", { kind: "unsupported", code: "images_unsupported" });
        }
        for (const path of turnOptions.imagePaths) {
          blocks.push(await imageBlock(path, (message, code) => new OpencodeTurnError(message, { kind: "invalid_request", code })));
        }
      }
      if (target.done.settled || target.interruption) return;
      sendPrompt(target, blocks);
    };
    try {
      prepare().catch((error: unknown) => finish(target, { error: opencodeRequestError(error, "OpenCode turn failed") }));
      return await target.done.promise;
    } finally {
      turnOptions.signal?.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  };

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    // Closed before any callback runs, so one that calls close() gets this close.
    closed = true;
    const closing = createDeferred<void>();
    closePromise = closing.promise;
    unregister();
    commandsHeard.reject(new Error("closed"));
    interruptChildren();
    if (run) finish(run, { error: new OpencodeTurnError("OpenCode session closed", { code: "session_closed" }) });
    void (async () => {
      // Let a turn's settings go back first, so a resume starts from the session's own.
      await raceTimeout([pendingSettings], SETTINGS_RESTORE_MS, () => new TimeoutError(""), { unref: true }).catch(() => {});
      const live = !clientDead;
      if (context.owned.length > 0) {
        await deleteOpencodeSessions({
          ids: context.owned,
          ...(live ? { client } : {}),
          start: context.start,
          ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
        });
      } else if (live && agentInfo(agent, "sessionCapabilities", "close")) {
        await client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS).catch(() => {});
      }
      client.close();
      await whenExited;
      await context.removeTempCwd();
    })()
      .catch((error: unknown) => note(`OpenCode session close failed: ${errorMessage(error)}`))
      .finally(() => closing.resolve());
    return closePromise;
  }

  const unregister = sessions.register(sessionId, { busy: () => run !== undefined });
  ready = true;

  return {
    get sessionId() {
      return sessionId;
    },
    cwd,
    get closed() {
      return closed;
    },
    runTurn(turnOptions) {
      return start("turn", turnOptions);
    },
    async compact(compactOptions) {
      if (!availableCommands.has("compact")) {
        // OpenCode lists its commands just after the session opens.
        await raceTimeout([commandsHeard.promise], COMMANDS_WAIT_MS, () => new TimeoutError(""), { unref: true }).catch(() => {});
      }
      if (!availableCommands.has("compact")) {
        throw new OpencodeTurnError("This OpenCode session offers no /compact command", {
          kind: "unsupported",
          code: "compaction_unsupported",
        });
      }
      return start("compact", { ...compactOptions, prompt: "/compact" });
    },
    async steer({ prompt }) {
      const target = run;
      if (!agent.steering) throw new SteerRejectedError("This OpenCode takes no steering");
      if (closed || !target || target.kind !== "turn" || !target.prompting || target.done.settled || target.cancelRequested) {
        throw new SteerRejectedError("OpenCode session has no prompt running to steer");
      }
      let response: unknown;
      try {
        response = await client.request("_session/steering", { sessionId, prompt: [{ type: "text", text: prompt }] });
      } catch (error) {
        throw new SteerRejectedError(errorMessage(error));
      }
      const outcome = isRecord(response) ? response.outcome : undefined;
      if (outcome !== "injected") {
        const reason = isRecord(response) && typeof response.reason === "string" ? response.reason : String(outcome);
        throw new SteerRejectedError(`OpenCode did not take the steer: ${reason}`);
      }
    },
    onClose(handler) {
      return client.onClose(handler);
    },
    close,
  };
}
