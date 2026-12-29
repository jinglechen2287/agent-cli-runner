/**
 * Long-lived agy sessions on one `agy acp` process. How the session talks to
 * agy follows T3 Code's agy adapter (config options by category, steering
 * with a second prompt, subagent completion read from agy's brain/ files,
 * errors read from its step log); what it promises follows the Claude and
 * Codex sessions in this library.
 */
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasCapability,
  acpMcpServers,
  findOption,
  imageBlock,
  parseConfigOptions,
  type AcpMcpServer,
  type ConfigOption,
} from "./acp-config.js";
import { acpChunkText } from "./acp-items.js";
import {
  ACP_CANCELLED,
  acpRejected,
  acpSelected,
  askAcpPermission,
  type AcpPermissionAnswer,
  type AcpPermissionCallback,
  type AcpPermissionRequest,
} from "./acp-permission.js";
import { agyAtLeast, agyRequestError, closeOnAbort, requestAgyFork, startAgyAcp, type AgyAgentInfo } from "./agy-client.js";
import { listAgyChildIds, readAgyChildren, type AgyChildState } from "./agy-children.js";
import {
  agyFinalUsage,
  agyPlanToolUse,
  agyToolResult,
  agyToolUse,
  agyUsage,
  isAgyDaemon,
  isAgyScheduleCall,
  isAgySubagentCall,
  isAgyTaskControlCall,
  isTerminalToolStatus,
  mergeAgyToolCall,
  permissionOptions,
  toolOutlivesPrompt,
  withDirectToolName,
  type AgyPermissionOption,
  type AgyToolCall,
} from "./agy-items.js";
import {
  AGY_ERROR_STEP_TYPE,
  AGY_PLANNER_RESPONSE_STEP_TYPE,
  AGY_TOOL_CALL_STEP_TYPE,
  classifyAgyTurnOutcome,
  hasAgyWarningBanner,
  loadNodeSqliteStepReader,
  stripTrailingAgyWarningBanner,
  type AgyLastStep,
  type AgyStepReader,
  type AgyTurnOutcome,
} from "./agy-outcome.js";
import { agyDataRoot, isAgyId, literalPath } from "./agy-paths.js";
import { leaseAgyProcess, withoutLaunch, type AgyProcess, type AgyProcessLaunch, type AgyProcessLease } from "./agy-process.js";
import {
  AbortError,
  AgyTurnError,
  runAborted,
  runTimedOut,
  SteerRejectedError,
  TimeoutError,
  UnsupportedServerRequestError,
} from "./errors.js";
import { createDeferred, errorMessage, isRecord, safeCallback, type Deferred } from "./internal.js";
import type { JsonRpcClient } from "./jsonrpc-process.js";
import type {
  AgentCallbacks,
  BackgroundAgentInfo,
  RunResult,
  SpawnFn,
  ToolUseInfo,
} from "./types.js";
import type { TokenUsage } from "./usage.js";

/** How long a cancelled prompt may take to answer before the process is
 * stopped (T3 Code's wait). */
export const AGY_INTERRUPT_GRACE_MS = 15_000;
const OPEN_TIMEOUT_MS = 60_000;
/** The first agy whose model reads a file on an MCP tool before it calls it, unless told otherwise. */
const EAGER_SERVERS_FROM = [1, 5, 26] as const;
const CLOSE_TIMEOUT_MS = 2_000;
/** How long /compact waits for agy to announce its commands, which agy does
 * a moment after it opens or resumes a session (about 0.2 s in agy 1.5.23). */
const COMMANDS_WAIT_MS = 5_000;
const ISOLATED_MAX_OUTPUT_CHARS = 128_000;
/** How long a held turn or continuation waits, after agy's usage update closes
 * a reply, before deciding it ended: agy sends a usage update mid-reply too.
 * T3 Code's ACP_DEFERRED_FINALIZE_DEBOUNCE. */
const REPLY_QUIET_MS = 3_000;
/** The same wait while a reply is still open, so a reply that never closes
 * cannot hold forever. T3 Code's ACP_OPEN_REPLY_QUIET_LIMIT. */
const OPEN_REPLY_QUIET_MS = 120_000;
/** How often a held turn checks for subagents agy left no record of. */
const HOLD_CHECK_MS = 30_000;
/** How often a running prompt reads agy's files for its subagents' reports.
 * agy sends nothing when a subagent finishes, and one can finish while the
 * prompt that launched it is still running. */
const PROMPT_AGENT_CHECK_MS = 5_000;
/** A subagent still missing from agy's files this long after its launch is
 * given up on, so a changed file layout cannot hold a turn forever. */
const LOST_AGENT_MS = 120_000;
/** Backoff delays while waiting for agy's WAL step 17 commit after end_turn. */
const OUTCOME_POLL_DELAYS_MS: readonly number[] = [25, 50, 100, 200, 400];
/** Backoff delays when reading the initial step index before a prompt hits a transient lock. */
const STEP_INDEX_RETRY_DELAYS_MS: readonly number[] = [50, 100];

/** An agy execution mode, checked against the modes the session advertises
 * (agy 1.5.13: default, accept-edits, auto, plan). */
export type AgyMode = string;

/** An MCP server for the session, in this library's shape. */
export type AgyMcpServer = AcpMcpServer;

export type AgyPermissionRequest = AcpPermissionRequest;

/** An option id from the request, or "cancel". */
export type AgyPermissionAnswer = AcpPermissionAnswer;

export type AgyPermissionCallback = AcpPermissionCallback;

/** Callbacks for output agy produces while no turn is open. */
export interface AgyContinuationHandlers extends AgentCallbacks {
  onPermissionRequest?: AgyPermissionCallback;
  /** The continuation ended: its reply finished, or a new turn took over. */
  onEnd?: (outcome: { result?: RunResult; error?: Error }) => void;
}

export interface CreateAgySessionOptions extends AgyProcessLaunch {
  cwd: string;
  /** Open the session on this process, whose own launch options then count, not the ones given here. Closing the session leaves the process open for the next, unless the session can't be sure that nothing of its own still runs there. A session that fails to open ends it. Not for a session whose files go as it closes: isolated, ephemeral or a fork. */
  process?: AgyProcess;
  /** Gives up on opening the session. */
  signal?: AbortSignal;
  resumeSessionId?: string;
  /** Open a throwaway copy of this saved session, which sees its history and writes nothing back; the copy's own files are deleted when it closes. The source may have a turn running, in this process or another. Not read-only: the copy has the tools and permissions given here. Needs agy 1.5.23. A subagent the copy launches leaves its files behind, since the copy's records may name the source's subagents too. */
  forkSessionId?: string;
  /** The model for every turn that doesn't name its own; "default" keeps
   * agy's current one. */
  model?: string;
  effort?: string;
  mode?: AgyMode;
  appendSystemPrompt?: string;
  mcpServers?: AgyMcpServer[];
  /** Names of `mcpServers` whose tools the model is given with every prompt. Otherwise it reads a file on each tool before it first calls it, which costs it a step, and which another agy process may have replaced. In exchange the descriptions take up context. agy before 1.5.26 gives every server's tools directly. */
  eagerMcpServers?: readonly string[];
  /** A one-off metadata run: a fresh temp cwd, no tools, nothing left behind. */
  isolated?: boolean;
  /** A throwaway session in `cwd`, tools and all, whose conversation, brain
   * and annotation files are deleted when it closes: a side run that leaves
   * no conversation behind. It cannot resume a session. */
  ephemeral?: boolean;
  /** Output agy produces while no turn is open (a finished daemon, a late
   * wake). Without it that output is dropped. */
  onContinuation?: (start: { reason: "output" | "permission" }) => AgyContinuationHandlers | undefined;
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
  /** Shorter hold used in place of `commandHoldMs` when every open outliving tool holding the turn is a non-daemon `execute` command that stayed open while the model ran another tool round. Requires `commandHoldMs`. */
  abandonedCommandHoldMs?: number;
  /** Fail a turn that sees no update for this long while nothing it waits on
   * is open. Off unless given. */
  inactivityTimeoutMs?: number;
  /** Test seam: replaces the node:sqlite step reader; null reads no step
   * log, as on a runtime without node:sqlite. */
  stepReader?: AgyStepReader | null;
  /** Called with short diagnostic notes on step-log errors, WAL-settle retries,
   * warning-line fallbacks, and automatic 404 retries. */
  onDiagnostic?: (message: string) => void;
  /** Test seam: overrides the backoff delays used while waiting for agy's step
   * log to commit after `end_turn`. */
  outcomePollDelaysMs?: readonly number[];
}

export type AgyTurnOptions = AgentCallbacks & {
  prompt: string;
  imagePaths?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  model?: string;
  effort?: string;
  mode?: AgyMode;
  onPermissionRequest?: AgyPermissionCallback;
};

export type AgyCompactOptions = AgentCallbacks & {
  instructions?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export interface AgySession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly closed: boolean;
  /** Where turn errors come from: agy's step log, or the stop reason alone
   * on a runtime without node:sqlite. */
  readonly outcomeSource: "steps-db" | "stop-reason";
  runTurn(options: AgyTurnOptions): Promise<RunResult>;
  /** Hand more input to the running turn. Rejects with SteerRejectedError
   * when no prompt of a turn is outstanding. */
  steer(options: { prompt: string }): Promise<void>;
  /** Compact the conversation with agy's `/compact`, as a turn of its own. */
  compact(options: AgyCompactOptions): Promise<RunResult>;
  onClose(handler: (error: Error) => void): () => void;
  close(): Promise<void>;
}

/** Delete one agy conversation's own files under its data root, and none of its subagents'. Tries every file, then rejects with the first that couldn't be removed; one already gone is no failure. */
export async function removeAgyConversationFiles(root: string, sessionId: string): Promise<void> {
  if (!isAgyId(sessionId)) return;
  let failure: { error: unknown } | undefined;
  const remove = async (segments: string[], recursive = false) => {
    const path = join(root, ...segments);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) return;
      await rm(path, { recursive, force: true });
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") failure ??= { error };
    }
  };
  for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
    await remove(["conversations", `${sessionId}${suffix}`]);
  }
  await remove(["brain", sessionId], true);
  await remove(["annotations", `${sessionId}.pbtxt`]);
  if (failure) throw failure.error;
}

/** The same, with the conversations of the subagents it launched. Never for a fork, whose records may name its source's subagents. */
export async function removeAgySessionFiles(root: string, sessionId: string, removed = new Set<string>()): Promise<void> {
  if (!isAgyId(sessionId) || removed.has(sessionId)) return;
  removed.add(sessionId);
  // A subagent is a conversation of its own: its files go too, read from the
  // parent's records before those go with the parent's brain.
  for (const child of await listAgyChildIds(root, sessionId)) await removeAgySessionFiles(root, child, removed);
  await removeAgyConversationFiles(root, sessionId).catch(() => {});
}

/** Delete what a session that keeps nothing leaves behind, as far as it can; a session that is kept is left alone. */
async function removeThrowawayFiles(options: CreateAgySessionOptions, root: string, sessionId: string): Promise<void> {
  if (options.forkSessionId) await removeAgyConversationFiles(root, sessionId).catch(() => {});
  else if (options.isolated || options.ephemeral) await removeAgySessionFiles(root, sessionId);
}

/** Whether an isolated run's temp cwd holds only what agy itself creates:
 * empty `.agents/skills` and `.gemini/skills` folders. */
async function workspaceUntouched(cwd: string): Promise<boolean> {
  const allowed: Readonly<Record<string, string>> = { ".agents": "skills", ".gemini": "skills" };
  try {
    for (const name of await readdir(cwd)) {
      const inner = allowed[name];
      if (!inner) return false;
      const entries = await readdir(join(cwd, name));
      if (entries.some((entry) => entry !== inner)) return false;
      if (entries.length && (await readdir(join(cwd, name, inner))).length > 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** An image prompt block, refused with agy's error. */
function agyImageBlock(path: string): Promise<Record<string, unknown>> {
  return imageBlock(path, (message, code) => new AgyTurnError(message, { kind: "invalid_request", code }));
}

type RunKind = "turn" | "compact" | "continuation";

interface Run {
  kind: RunKind;
  callbacks: AgentCallbacks & { onPermissionRequest?: AgyPermissionCallback };
  onEnd?: AgyContinuationHandlers["onEnd"];
  done: Deferred<RunResult>;
  outstanding: number;
  lastResponse?: Record<string, unknown>;
  promptError?: Error;
  buffer: string;
  lastMessage: string;
  /** Latest non-warning assistant prose seen in this run (preserved across 404 retry). */
  lastCleanMessage: string;
  /** Latest assistant text flushed during the current prompt (reset on retry). */
  promptLastMessage: string;
  outputChars: number;
  toolUses: Set<string>;
  toolResults: Set<string>;
  openTools: Set<string>;
  /** Tool call IDs already open in `toolCalls` before this run started, so late updates from prior turns are not treated as new tool rounds. */
  inheritedTools: Set<string>;
  /** True after a model-output boundary (`sendPrompt`, thought, non-blank message, or `usage_update`), so parallel sibling tools in one batch do not supersede each other. */
  toolBatchClosed: boolean;
  /** Open non-daemon `execute` command IDs that stayed open when the model moved on to a later tool round. */
  supersededCommands: Set<string>;
  /** Subagents this run started. */
  agents: Set<string>;
  holding: boolean;
  /** Every prompt has answered: what agy sends now are replies of its own. */
  answered: boolean;
  /** agy has sent output since its last usage update. */
  replyOpen: boolean;
  /** agy has sent non-whitespace assistant text since the latest prompt,
   * thought, or tool launch. */
  freshReply: boolean;
  /** Incremented on each prompt or model/new-tool output to invalidate
   * in-flight async pre-answer hold checks. */
  activitySeq: number;
  /** agy has sent output of its own since every prompt answered. */
  repliedSinceAnswer: boolean;
  cancelRequested: boolean;
  /** Pre-answer `commandHoldMs` sent `session/cancel` to release a prompt
   * blocked solely on backgrounded commands. */
  commandHoldRelease: boolean;
  /** The outstanding prompt resolved with `cancelled`/`end_turn` after `commandHoldRelease`. */
  releaseAcked: boolean;
  /** A prompt RPC rejected with a cancellation code after `commandHoldRelease`. */
  cancelErrorAfterRelease: boolean;
  /** Prevents duplicate finalization if prompt acknowledgment races grace fallback. */
  releaseFinalizing: boolean;
  /** Background command IDs open when `commandHoldRelease` fired. */
  releasedTools: Set<string>;
  interruption?: Error;
  usage?: TokenUsage;
  usedBefore?: number;
  /** What agy said of the compaction this /compact run asked for, or the
   * run's end decided when agy said nothing. */
  compaction?: "completed" | "failed";
  stepIndex?: number;
  /** Set once this turn has automatically retried a transient post-model 404. */
  outcomeResumed: boolean;
  /** True while reading/polling agy's step log after a prompt answered. */
  checkingOutcome: boolean;
  /** True if reading agy's SQLite step log threw an error during this run. */
  stepReadError: boolean;
  /** The step log's last outcome check found the model answering cleanly. */
  cleanStep?: boolean;
  /** Fires when the run ends, telling permission callbacks to stop. */
  ended: AbortController;
  steers: Array<Deferred<void>>;
}

interface AgentEntry {
  info: BackgroundAgentInfo;
  /** The run that started it: told about it when no other run is open. */
  owner: Run;
  /** Whether agy's files have shown this subagent. */
  seen: boolean;
  /** The end agy's files showed while the prompt still ran, as shown. */
  preview?: BackgroundAgentInfo;
  /** Latest `send_message` timestamp already accounted for when this entry ended or was previewed. */
  endedFollowUpAt?: number | undefined;
}

/** Refuses options that don't go together. */
function checkOptions(options: CreateAgySessionOptions): void {
  if (options.commandHoldMs !== undefined && !(Number.isFinite(options.commandHoldMs) && options.commandHoldMs > 0)) {
    throw new Error("commandHoldMs must be a positive number of milliseconds");
  }
  if (options.abandonedCommandHoldMs !== undefined) {
    if (!(Number.isFinite(options.abandonedCommandHoldMs) && options.abandonedCommandHoldMs > 0)) {
      throw new Error("abandonedCommandHoldMs must be a positive number of milliseconds");
    }
    if (options.commandHoldMs === undefined) {
      throw new Error("abandonedCommandHoldMs requires commandHoldMs");
    }
  }
  if (options.ephemeral && options.resumeSessionId) throw new Error("ephemeral agy sessions cannot resume a session");
  if (options.forkSessionId && (options.resumeSessionId || options.isolated || options.ephemeral)) {
    throw new Error("a forked agy session cannot also resume, be isolated or be ephemeral");
  }
  if (options.isolated) {
    if (options.resumeSessionId) throw new Error("isolated agy runs cannot resume a session");
    if (options.mcpServers?.length) throw new Error("isolated agy runs cannot take MCP servers");
    if (options.mode !== undefined) throw new Error("isolated agy runs cannot set a mode");
    if (options.dangerouslySkipPermissions) throw new Error("isolated agy runs cannot skip permissions");
  }
  if (options.process && (options.isolated || options.ephemeral || options.forkSessionId)) {
    throw new Error("an agy session that keeps no files needs a process of its own");
  }
}

export async function createAgySession(given: CreateAgySessionOptions): Promise<AgySession> {
  checkOptions(given);
  const lease = given.process ? leaseAgyProcess(given.process, given.cwd) : undefined;
  const options = lease ? { ...withoutLaunch(given), ...lease.launch } : given;
  const cwd = options.isolated ? await mkdtemp(join(tmpdir(), "agent-cli-runner-agy-")) : options.cwd;
  const removeTempCwd = async () => {
    if (options.isolated) await rm(cwd, { recursive: true, force: true }).catch(() => {});
  };
  const env = options.env ?? process.env;
  const root = agyDataRoot({ geminiDir: options.geminiDir, appDataDir: options.appDataDir, env });

  let started: Awaited<ReturnType<typeof startAgyAcp>>;
  try {
    started = lease?.started ?? await startAgyAcp({
      cwd,
      env,
      ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.geminiDir ? { geminiDir: options.geminiDir } : {}),
      ...(options.appDataDir ? { appDataDir: options.appDataDir } : {}),
      ...(options.authMethod ? { authMethod: options.authMethod } : {}),
      ...(options.dangerouslySkipPermissions ? { skipPermissions: true } : {}),
    });
  } catch (error) {
    await removeTempCwd();
    throw error;
  }
  const { client, whenExited, agent } = started;
  // The signal covers the whole open: closing the client rejects whatever
  // request (session/new, a setting) is still pending.
  const abort = closeOnAbort(client, options.signal);
  let openedId: string | undefined;
  try {
    if (options.signal?.aborted) throw new AbortError();
    return await openSession({
      options, cwd, root, client, whenExited, agent, lease, removeTempCwd,
      onOpened: (id) => { openedId = id; },
      holdFor: abort.holdFor,
    });
  } catch (error) {
    client.close();
    if ((options.isolated || options.ephemeral || options.forkSessionId) && openedId) {
      await whenExited;
      await removeThrowawayFiles(options, root, openedId);
    }
    await removeTempCwd();
    throw options.signal?.aborted ? new AbortError() : error;
  } finally {
    abort.dispose();
  }
}

interface OpenContext {
  options: CreateAgySessionOptions;
  cwd: string;
  root: string;
  client: JsonRpcClient;
  whenExited: Promise<void>;
  agent: AgyAgentInfo;
  /** Set when the process outlives the session. */
  lease: AgyProcessLease | undefined;
  removeTempCwd: () => Promise<void>;
  /** agy has created the session: its files are there from here on. */
  onOpened: (sessionId: string) => void;
  /** Lets a fork under way finish before an abort closes the client. */
  holdFor: ReturnType<typeof closeOnAbort>["holdFor"];
}

function appendCapability(agent: AgyAgentInfo): boolean {
  const meta = isRecord(agent.capabilities._meta) ? agent.capabilities._meta : undefined;
  const antigravity = meta && isRecord(meta.antigravity) ? meta.antigravity : undefined;
  const systemPrompt = antigravity && isRecord(antigravity.systemPrompt) ? antigravity.systemPrompt : undefined;
  return systemPrompt?.append === true;
}

async function openSession(context: OpenContext): Promise<AgySession> {
  const { options, cwd, root, client, whenExited, agent, lease } = context;
  const isolated = options.isolated === true;
  const diagnose = (message: string): void => {
    safeCallback(() => options.onDiagnostic?.(message));
  };
  const outcomePollDelaysMs = options.outcomePollDelaysMs ?? OUTCOME_POLL_DELAYS_MS;
  const stepReader: AgyStepReader | undefined = options.stepReader === null
    ? undefined
    : options.stepReader ?? await loadNodeSqliteStepReader({
      onError: (op, error) => {
        if (run) run.stepReadError = true;
        diagnose(`step log ${op} failed: ${errorMessage(error)}`);
      },
    });
  const interruptGraceMs = options.interruptGraceMs ?? AGY_INTERRUPT_GRACE_MS;
  const replyQuietMs = options.replyQuietMs ?? REPLY_QUIET_MS;
  const appendViaMeta = appendCapability(agent);

  let sessionId = options.resumeSessionId ?? "";
  let closed = false;
  let retiring = false;
  let closePromise: Promise<void> | undefined;
  /** Why the session closed, once its listeners have been told. */
  let closedBy: Error | undefined;
  const closeHandlers = new Set<(error: Error) => void>();
  const tellClosed = (error: Error): void => {
    if (closedBy) return;
    closedBy = error;
    for (const handler of closeHandlers) safeCallback(() => handler(error));
  };
  let configOptions: ConfigOption[] = [];
  let currentMode: string | undefined;
  let availableModes: string[] = [];
  const sentValues = new Map<string, string>();
  const availableCommands = new Set<string>();
  /** Settles when agy first announces its commands. */
  const commandsAnnounced = createDeferred<void>();
  const servers = (options.mcpServers ?? []).map((server) => server.name);
  const toolCalls = new Map<string, AgyToolCall>();
  const agents = new Map<string, AgentEntry>();
  /** In a turn or between them. */
  let launchedSubagent = false;
  /** Subagents that ended in a finished run: their entries are dropped, the
   * ids kept so a late update cannot start them again. */
  const endedAgents = new Set<string>();
  /** Tool IDs cancelled by pre-answer `commandHoldMs` release: late or
   * duplicate updates from agy are ignored before routing or timer updates. */
  const suppressedTools = new Set<string>();
  /** The context size agy last measured, or undefined once a compaction has
   * replaced the history it counted and agy has measured nothing since. */
  let lastUsage: TokenUsage | undefined;
  /** A compaction replaced the history and agy has measured nothing since:
   * a run reports no usage then, since a snapshot without a size would say
   * the context is empty. Before agy's first measurement it is not unknown
   * in this sense, and a run's response counts still come through. */
  let sizeUnknown = false;
  let run: Run | undefined;
  /** After our cancel, agy's trailing output up to the next prompt is dropped. */
  let quietUntilPrompt = false;
  let pendingPermissions = 0;
  let agentReadSeq = 0;
  let appliedAgentRead = 0;
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  let replyTimer: ReturnType<typeof setTimeout> | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let promptAgentTimer: ReturnType<typeof setTimeout> | undefined;
  let commandHoldTimer: ReturnType<typeof setTimeout> | undefined;
  let commandHoldArmedAt: number | undefined;
  let commandHoldLimitMs: number | undefined;
  let commandHoldGraceTimer: ReturnType<typeof setTimeout> | undefined;

  const currentModel = (): string | undefined => {
    const option = findOption(configOptions, "model");
    return sentValues.get(option?.id ?? "model") ?? option?.currentValue;
  };

  const applyConfig = (value: unknown): void => {
    const parsed = parseConfigOptions(value);
    if (!parsed) return;
    configOptions = parsed;
    // agy may report a family id for a legacy id it was sent: keep the sent
    // value only while agy still reports it, or its family.
    for (const [id, sent] of sentValues) {
      const reported = parsed.find((option) => option.id === id)?.currentValue;
      if (reported && reported !== sent && !sent.startsWith(`${reported}-`)) sentValues.delete(id);
    }
    const modeOption = findOption(parsed, "mode");
    if (modeOption?.currentValue) currentMode = modeOption.currentValue;
    if (modeOption && availableModes.length === 0) availableModes = modeOption.values.map((choice) => choice.value);
  };

  const applyModes = (value: unknown): void => {
    if (!isRecord(value)) return;
    if (typeof value.currentModeId === "string") currentMode = value.currentModeId;
    if (Array.isArray(value.availableModes)) {
      availableModes = value.availableModes.filter(isRecord)
        .flatMap((mode) => typeof mode.id === "string" ? [mode.id] : []);
    }
  };

  // --- running work ------------------------------------------------------

  const runningAgents = (owner?: Run): AgentEntry[] => [...agents.values()].filter((entry) =>
    entry.info.status === "running" && (owner ? owner.agents.has(entry.info.id) : true));

  /** Subagents still eligible for state updates (everything except failed launches). */
  const trackedAgents = (owner?: Run): AgentEntry[] => [...agents.values()].filter((entry) =>
    entry.info.status !== "failed" && (owner ? owner.agents.has(entry.info.id) : true));

  const emitAgent = (entry: AgentEntry): void => {
    const snapshot = { ...entry.info };
    const target = run ?? entry.owner;
    safeCallback(() => target.callbacks.onBackgroundAgentUpdate?.(snapshot));
  };

  /** Whether agy's inbox shows a newer parent `send_message` than the last
   * completion/preview recorded on `entry`, so a report aging past the inbox
   * file cap cannot falsely reopen an already finished subagent. */
  const hasNewerFollowUp = (entry: AgentEntry, child: AgyChildState): boolean =>
    child.latestFollowUpAt !== undefined
    && (entry.endedFollowUpAt === undefined || child.latestFollowUpAt > entry.endedFollowUpAt);

  /** Clear any stale completion preview or reopen a completed/interrupted entry
   * when a follow-up `send_message` puts the subagent back to `running`. */
  const markRunning = (entry: AgentEntry, child: AgyChildState, now: number): void => {
    if (entry.info.status === "running" && entry.preview === undefined) return;
    if (!hasNewerFollowUp(entry, child)) return;
    const updatedAt = Math.max(now, entry.preview?.updatedAt ?? 0, entry.info.updatedAt);
    delete entry.preview;
    delete entry.endedFollowUpAt;
    const { endedAt: _endedAt, summary: _summary, ...base } = entry.info;
    entry.info = { ...base, status: "running", updatedAt };
    emitAgent(entry);
  };

  const endedInfo = (entry: AgentEntry, child: AgyChildState, now: number): BackgroundAgentInfo => {
    const { summary: _summary, ...base } = entry.info;
    const status = child.state === "killed" ? "interrupted" : "completed";
    const endedAt = child.reportedAt
      ?? (entry.info.status === status && entry.info.endedAt !== undefined ? entry.info.endedAt : now);
    return {
      ...base,
      status,
      ...(child.summary ? { summary: child.summary } : {}),
      updatedAt: Math.max(now, entry.preview?.updatedAt ?? 0, entry.info.updatedAt),
      endedAt,
    };
  };

  const commitEnded = (entry: AgentEntry, child: AgyChildState, now: number): boolean => {
    const next = endedInfo(entry, child, now);
    delete entry.preview;
    entry.endedFollowUpAt = child.latestFollowUpAt;
    if (
      entry.info.status === "running"
      || entry.info.status !== next.status
      || entry.info.summary !== next.summary
      || entry.info.endedAt !== next.endedAt
    ) {
      entry.info = next;
      emitAgent(entry);
      return true;
    }
    return false;
  };

  const refreshAgents = async (): Promise<void> => {
    const ids = trackedAgents().map((entry) => entry.info.id);
    if (ids.length === 0 || !sessionId) return;
    const seq = ++agentReadSeq;
    const children = await readAgyChildren(root, sessionId, ids);
    if (closed || seq < appliedAgentRead) return;
    appliedAgentRead = seq;
    const now = Date.now();
    for (const [toolCallId, child] of children) {
      const entry = agents.get(toolCallId);
      if (!entry || entry.info.status === "failed") continue;
      entry.seen = true;
      if (child.state === "running") {
        markRunning(entry, child, now);
        continue;
      }
      commitEnded(entry, child, now);
    }
  };

  const prompting = (target: Run): boolean => run === target && !target.done.settled && target.outstanding > 0;

  /** Show the subagents agy's files say have ended while the prompt that
   * launched them still runs. Display only: what the turn waits on changes
   * when agy answers, as before, and that later read has the last word.
   * Ended means reported, as everywhere here: agy marks no other end, and a
   * subagent can still be tidying up for a while after its report. */
  const previewAgents = async (target: Run): Promise<void> => {
    const ids = runningAgents().map((entry) => entry.info.id);
    if (ids.length === 0 || !sessionId) return;
    const children = await readAgyChildren(root, sessionId, ids);
    if (!prompting(target)) return;
    const now = Date.now();
    for (const [toolCallId, child] of children) {
      const entry = agents.get(toolCallId);
      if (!entry || entry.info.status !== "running") continue;
      if (child.state === "running") {
        markRunning(entry, child, now);
        continue;
      }
      const shown = endedInfo(entry, child, now);
      entry.endedFollowUpAt = child.latestFollowUpAt;
      if (entry.preview?.status === shown.status && entry.preview.summary === shown.summary) continue;
      entry.preview = shown;
      safeCallback(() => target.callbacks.onBackgroundAgentUpdate?.({ ...shown }));
    }
  };

  /** Read the subagents' reports every `PROMPT_AGENT_CHECK_MS` while
   * `target`'s prompt runs and someone is listening. */
  const armPromptAgentCheck = (): void => {
    const target = run;
    if (promptAgentTimer || closed || !target || !target.callbacks.onBackgroundAgentUpdate) return;
    if (!prompting(target) || runningAgents().length === 0) return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (!closed && prompting(target)) await previewAgents(target);
        } finally {
          if (promptAgentTimer === timer) promptAgentTimer = undefined;
          armPromptAgentCheck();
        }
      })();
    }, PROMPT_AGENT_CHECK_MS);
    promptAgentTimer = timer;
    timer.unref?.();
  };

  const interruptAgents = (): void => {
    const now = Date.now();
    for (const entry of runningAgents()) {
      // One already shown ended keeps that end: it was not cut short.
      entry.info = entry.preview
        ? { ...entry.preview, updatedAt: now }
        : { ...entry.info, status: "interrupted", updatedAt: now, endedAt: now };
      emitAgent(entry);
    }
  };

  const isNonDaemonExecute = (call: AgyToolCall | undefined): boolean =>
    call !== undefined && call.kind === "execute" && !isAgyDaemon(call);

  const markOpenCommandsSuperseded = (target: Run): void => {
    for (const id of target.openTools) {
      if (isNonDaemonExecute(toolCalls.get(id))) target.supersededCommands.add(id);
    }
  };

  const allOpenCommandsSuperseded = (target: Run): boolean => {
    let hasCommand = false;
    for (const id of target.openTools) {
      const call = toolCalls.get(id);
      if (!call || !toolOutlivesPrompt(call)) continue;
      if (!isNonDaemonExecute(call) || !target.supersededCommands.has(id)) return false;
      hasCommand = true;
    }
    return hasCommand;
  };

  const commandHoldDelay = (target: Run): number | undefined => {
    if (options.commandHoldMs === undefined) return undefined;
    if (options.abandonedCommandHoldMs !== undefined && allOpenCommandsSuperseded(target)) {
      return Math.min(options.abandonedCommandHoldMs, options.commandHoldMs);
    }
    return options.commandHoldMs;
  };

  const isCancelRpcError = (error: Error): boolean =>
    error instanceof AgyTurnError
    && (error.code === -32800 || /^(?:request\s+)?cancell?ed$/i.test(error.message.trim()));

  const preAnswerCommandHoldReady = (target: Run): boolean => {
    if (options.commandHoldMs === undefined) return false;
    if (target.kind !== "turn" || target.outstanding !== 1 || target.answered || target.holding) return false;
    if (target.cancelRequested || target.commandHoldRelease || target.checkingOutcome) return false;
    if (target.replyOpen || !target.freshReply) return false;
    // Check session-wide live daemons and schedules too so protected work left
    // open by an earlier turn prevents a cascade-wide session/cancel.
    for (const call of toolCalls.values()) {
      if (isTerminalToolStatus(call.status)) continue;
      if (isAgyDaemon(call) || (toolOutlivesPrompt(call) && call.kind !== "execute")) return false;
    }
    let hasCommand = false;
    for (const id of target.openTools) {
      if (!isNonDaemonExecute(toolCalls.get(id))) return false;
      hasCommand = true;
    }
    return hasCommand;
  };

  const heldTools = (target: Run): boolean => [...target.openTools].some((id) => {
    const call = toolCalls.get(id);
    return call !== undefined && toolOutlivesPrompt(call);
  });

  const isWaitedTool = (id: string): boolean => {
    const call = toolCalls.get(id);
    return call === undefined || !isAgyDaemon(call);
  };

  /** Open tool calls other than daemons, which run on past every turn. */
  const waitedTools = (target: Run): number => [...target.openTools].filter(isWaitedTool).length;

  /** Open tool calls that keep a post-answer reply open past `usage_update`: everything waited on except commands already superseded when `abandonedCommandHoldMs` is set. */
  const replyOpenTools = (target: Run): number => [...target.openTools].filter((id) =>
    isWaitedTool(id) && !(options.abandonedCommandHoldMs !== undefined && target.supersededCommands.has(id)),
  ).length;

  const backgroundOutstanding = (target: Run): boolean =>
    runningAgents(target).length > 0 || heldTools(target);

  const flush = (target: Run): void => {
    if (!target.buffer.trim()) {
      target.buffer = "";
      return;
    }
    const message = target.buffer;
    target.buffer = "";
    target.lastMessage = message;
    target.promptLastMessage = message;
    const clean = stripTrailingAgyWarningBanner(message);
    if (clean.trim()) target.lastCleanMessage = clean;
    safeCallback(() => target.callbacks.onAssistantText?.(message));
  };

  const result = (target: Run): RunResult => {
    // A /compact run's own reading counts only if settleSuccess kept it.
    const measured = target.kind === "compact" ? target.usage : target.usage ?? lastUsage;
    const unknown = !measured && (target.kind === "compact" || sizeUnknown);
    const usage = unknown ? undefined : agyFinalUsage(measured, target.lastResponse?.usage, currentModel());
    return {
      text: target.kind === "compact" ? "" : target.lastMessage,
      exitCode: 0,
      sessionId,
      ...(usage ? { usage } : {}),
    };
  };

  const clearInactivity = (): void => {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = undefined;
  };

  const clearReplyTimer = (): void => {
    if (replyTimer) clearTimeout(replyTimer);
    replyTimer = undefined;
  };

  const clearCommandHold = (): void => {
    if (commandHoldTimer) clearTimeout(commandHoldTimer);
    commandHoldTimer = undefined;
    commandHoldArmedAt = undefined;
    commandHoldLimitMs = undefined;
  };

  const clearCommandHoldGrace = (): void => {
    if (commandHoldGraceTimer) clearTimeout(commandHoldGraceTimer);
    commandHoldGraceTimer = undefined;
  };

  const finish = (target: Run, outcome: { result?: RunResult; error?: Error }): void => {
    if (target.done.settled) return;
    if (run === target) {
      run = undefined;
      clearInactivity();
      clearReplyTimer();
    }
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = undefined;
    // The next run reads on its own schedule.
    if (promptAgentTimer) clearTimeout(promptAgentTimer);
    promptAgentTimer = undefined;
    clearCommandHold();
    clearCommandHoldGrace();
    for (const id of target.agents) {
      if (agents.get(id)?.info.status === "running") continue;
      agents.delete(id);
      endedAgents.add(id);
    }
    target.ended.abort();
    for (const steer of target.steers.splice(0)) {
      steer.reject(new SteerRejectedError("The agy turn ended before taking the steer"));
    }
    if (outcome.result) {
      const usage = outcome.result.usage;
      if (usage) safeCallback(() => target.callbacks.onUsage?.(usage));
      target.done.resolve(outcome.result);
    } else {
      target.done.reject(outcome.error ?? new Error("agy turn ended"));
    }
    if (target.kind === "continuation") safeCallback(() => target.onEnd?.(outcome));
  };

  const armInactivity = (): void => {
    clearInactivity();
    const limit = options.inactivityTimeoutMs;
    const target = run;
    if (limit === undefined || !target || target.checkingOutcome) return;
    inactivityTimer = setTimeout(() => {
      if (run !== target) return;
      // A pending reply-end check decides how a quiet reply ends.
      const paused = pendingPermissions > 0 || waitedTools(target) > 0 || runningAgents(target).length > 0
        || replyTimer !== undefined;
      if (paused) {
        armInactivity();
        return;
      }
      const error = new TimeoutError(`agy sent nothing for ${limit}ms`);
      finish(target, { error });
      void closeWith(error);
    }, limit);
    inactivityTimer.unref?.();
  };

  const settleSuccess = async (target: Run): Promise<void> => {
    flush(target);
    if (isolated && !(await workspaceUntouched(cwd))) {
      finish(target, { error: new AgyTurnError("The isolated agy run changed its workspace", { code: "workspace_modified" }) });
      return;
    }
    // Ended (timed out, stopped) while the workspace was being checked.
    if (target.done.settled) return;
    if (target.kind === "compact") {
      // agy 1.5 sends no compaction event, and the size it reports during
      // /compact still counts the history the summary replaced. Unless agy
      // says otherwise, the run finishing is the compaction finishing, and a
      // reading counts only if agy took it after saying it compacted or it
      // shows the drop. The next prompt measures the new history. A quota
      // warning in place of a summary leaves the history, and its size, as
      // they were. Unless the step log shows the model answering cleanly
      // (and the text only quotes a warning), the warning says it.
      const said = target.compaction;
      // Without that, text can't tell a quoted warning from a summary the
      // quota cut off, and keeping the old size is the safer mistake.
      const refused = !target.cleanStep && hasAgyWarningBanner(target.promptLastMessage);
      const compacted = said === "completed" || (said === undefined && !refused);
      const before = target.usedBefore;
      const after = target.usage?.contextTokens;
      const dropped = before !== undefined && after !== undefined && after < before;
      if (!compacted) {
        // The history, and its size, stay as they were: the run failed.
        const warning = refused
          ? classifyAgyTurnOutcome("end_turn", undefined, new Date(), target.promptLastMessage)?.error
          : undefined;
        finish(target, { error: runError(target, warning ?? new AgyTurnError("agy could not compact the conversation")) });
        return;
      }
      if (said !== "completed" && !dropped) delete target.usage;
      lastUsage = target.usage;
      sizeUnknown = !target.usage;
      if (said === undefined) {
        target.compaction = "completed";
        safeCallback(() => target.callbacks.onCompaction?.({
          trigger: "manual",
          ...(before !== undefined ? { preTokens: before } : {}),
          ...(dropped ? { postTokens: after } : {}),
        }));
      }
    }
    finish(target, { result: result(target) });
  };

  /** A reply agy sent by itself ended: check the background work again. */
  const replyEnded = async (target: Run): Promise<void> => {
    flush(target);
    await refreshAgents();
    if (target.done.settled || pendingPermissions > 0) return;
    if (target.kind === "continuation") {
      if (!backgroundOutstanding(target)) finish(target, { result: result(target) });
      else if (trackedAgents(target).length > 0 && !holdTimer) armHoldCheck(target);
      return;
    }
    if (target.holding && !backgroundOutstanding(target)) await settleSuccess(target);
  };

  /** agy never says a reply it sent by itself is over: wait for quiet, and
   * start the wait again on every update. */
  const armReplyEnd = (target: Run, replyOpen: boolean): void => {
    clearReplyTimer();
    replyTimer = setTimeout(() => {
      replyTimer = undefined;
      if (run === target) void replyEnded(target);
    }, replyOpen ? OPEN_REPLY_QUIET_MS : replyQuietMs);
    replyTimer.unref?.();
  };

  /** Periodically check held subagents: settle killed/canceled subagents that
   * may not wake the parent, reopen ones woken by `send_message`, and give up
   * on subagents agy's files still don't show long after their launch. Normal
   * `reported` children stay for `replyEnded` so agy's own reply is not cut off. */
  const checkHeldAgents = async (target: Run): Promise<void> => {
    const ids = trackedAgents(target).map((entry) => entry.info.id);
    if (ids.length === 0 || !sessionId) return;
    const seq = ++agentReadSeq;
    const children = await readAgyChildren(root, sessionId, ids);
    if (closed || run !== target || target.done.settled || seq < appliedAgentRead) return;
    appliedAgentRead = seq;
    const now = Date.now();
    let dropped = false;
    let killed = false;
    for (const entry of trackedAgents(target)) {
      const child = children.get(entry.info.id);
      if (child) {
        entry.seen = true;
        if (child.state === "running") {
          markRunning(entry, child, now);
        } else if (child.state === "killed") {
          const wasRunning = entry.info.status === "running";
          commitEnded(entry, child, now);
          if (wasRunning) killed = true;
        }
        continue;
      }
      if (entry.info.status !== "running" || entry.seen || now - entry.info.startedAt < LOST_AGENT_MS) continue;
      delete entry.preview;
      delete entry.endedFollowUpAt;
      entry.info = {
        ...entry.info,
        status: "failed",
        error: "agy left no record of this subagent",
        updatedAt: now,
        endedAt: now,
      };
      emitAgent(entry);
      dropped = true;
    }
    // While a reply or permission prompt is active, let that finish first.
    if (replyTimer || pendingPermissions > 0 || target.done.settled) return;
    if (dropped) {
      await replyEnded(target);
    } else if (killed && !backgroundOutstanding(target)) {
      if (target.kind === "continuation") finish(target, { result: result(target) });
      else if (target.holding) await settleSuccess(target);
    }
  };

  const armHoldCheck = (target: Run): void => {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      if (run !== target || target.done.settled) return;
      armHoldCheck(target);
      void checkHeldAgents(target);
    }, HOLD_CHECK_MS);
    holdTimer.unref?.();
  };

  /** Stop waiting on commands agy left running once `commandHoldMs` has
   * passed. Subagents report back, and a reply agy is sending or a question
   * it is asking is still the turn's, so while any is under way the wait
   * starts over; once nothing but commands holds the turn, it ends. Also
   * handles agy 1.5.25 holding `session/prompt` open behind backgrounded
   * non-daemon commands after streaming a final reply and `usage_update`. */
  const armCommandHold = (target: Run, elapsedMs = 0): void => {
    const limit = commandHoldDelay(target);
    if (limit === undefined) return;
    const clampedElapsed = Math.max(0, elapsedMs);
    const remaining = Math.max(0, limit - clampedElapsed);
    clearCommandHold();
    commandHoldArmedAt = Date.now() - clampedElapsed;
    commandHoldLimitMs = limit;
    commandHoldTimer = setTimeout(() => {
      commandHoldTimer = undefined;
      const firedLimit = commandHoldLimitMs;
      const armedAt = commandHoldArmedAt;
      commandHoldArmedAt = undefined;
      commandHoldLimitMs = undefined;
      if (run !== target || target.done.settled) return;
      const currentLimit = commandHoldDelay(target);
      if (currentLimit !== undefined && firedLimit !== undefined && currentLimit > firedLimit) {
        armCommandHold(target, armedAt !== undefined ? Date.now() - armedAt : firedLimit);
        return;
      }
      if (target.holding) {
        // A reply holds the turn while its quiet timer runs; once that has run out, a reply agy never closed holds it no longer.
        const replying = target.repliedSinceAnswer && replyTimer !== undefined;
        // Something else holds the turn, or nothing does yet: wait again, since a reply to a subagent can still leave a command running after it.
        if (!heldTools(target) || runningAgents(target).length > 0 || replying || pendingPermissions > 0) {
          armCommandHold(target);
          return;
        }
        void settleSuccess(target);
        return;
      }
      void tryPreAnswerCommandHold(target);
    }, remaining);
    commandHoldTimer.unref?.();
  };

  const tryPreAnswerCommandHold = async (target: Run): Promise<void> => {
    if (run !== target || target.done.settled || !preAnswerCommandHoldReady(target)) return;
    const seq = target.activitySeq;
    await refreshAgents();
    if (run !== target || target.done.settled || target.activitySeq !== seq || !preAnswerCommandHoldReady(target)) return;
    if (runningAgents().length > 0 || pendingPermissions > 0) {
      armCommandHold(target);
      return;
    }
    if (stepReader !== undefined) {
      if (target.stepIndex === undefined) {
        armCommandHold(target);
        return;
      }
      const path = await literalPath(root, ["conversations", `${sessionId}.db`]);
      if (run !== target || target.done.settled || target.activitySeq !== seq || !preAnswerCommandHoldReady(target)) return;
      if (runningAgents().length > 0 || pendingPermissions > 0) {
        armCommandHold(target);
        return;
      }
      const step = path ? stepReader.lastStepAfter(path, target.stepIndex) : undefined;
      if (run !== target || target.done.settled || target.activitySeq !== seq || !preAnswerCommandHoldReady(target)) return;
      if (runningAgents().length > 0 || pendingPermissions > 0) {
        armCommandHold(target);
        return;
      }
      if (step?.type !== AGY_PLANNER_RESPONSE_STEP_TYPE && step?.type !== AGY_ERROR_STEP_TYPE) {
        armCommandHold(target);
        return;
      }
    }
    target.commandHoldRelease = true;
    for (const id of target.openTools) target.releasedTools.add(id);
    const abandoned = options.abandonedCommandHoldMs !== undefined && allOpenCommandsSuperseded(target);
    diagnose(
      abandoned
        ? "releasing prompt after abandonedCommandHoldMs while abandoned background command(s) stayed open"
        : "releasing prompt after commandHoldMs while background command(s) stayed open",
    );
    client.notify("session/cancel", { sessionId });
    clearCommandHoldGrace();
    commandHoldGraceTimer = setTimeout(() => {
      commandHoldGraceTimer = undefined;
      if (run !== target || target.done.settled || target.outstanding === 0 || !target.commandHoldRelease) return;
      void finalizeReleasedPrompt(target, { closeAfter: true });
    }, interruptGraceMs);
    commandHoldGraceTimer.unref?.();
  };

  const dbPath = (): string | undefined =>
    isAgyId(sessionId) ? join(root, "conversations", `${sessionId}.db`) : undefined;

  const sleepAbortable = (ms: number, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve(!signal.aborted);
      }, ms);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const recordStepIndex = async (target: Run): Promise<boolean> => {
    const path = dbPath();
    if (!stepReader || !path) return false;
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) return false;
    } catch {
      target.stepIndex = -1; // the prompt creates the log
      return true;
    }
    const retryDelays = options.outcomePollDelaysMs
      ? options.outcomePollDelaysMs.slice(0, STEP_INDEX_RETRY_DELAYS_MS.length)
      : STEP_INDEX_RETRY_DELAYS_MS;
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      if (attempt > 0) {
        if (!(await sleepAbortable(retryDelays[attempt - 1]!, target.ended.signal))) return false;
        if (target.done.settled || target.cancelRequested) return false;
      }
      const index = stepReader.lastIndex(path);
      if (index !== undefined) {
        target.stepIndex = index;
        target.stepReadError = false;
        return true;
      }
    }
    diagnose("could not read step log index before prompt");
    return false;
  };

  const formatPromptText = (prompt: string): string =>
    // Without _meta the system prompt rides in front of the prompt, except
    // for a slash command such as /compact, which must come first.
    options.appendSystemPrompt && !appendViaMeta && !prompt.startsWith("/")
      ? `${options.appendSystemPrompt}\n\n${prompt}`
      : prompt;

  const outcomeError = async (target: Run, stopReason: string): Promise<AgyTurnOutcome | undefined> => {
    let step: AgyLastStep | undefined;
    // Only a SQLite error during this outcome check itself corroborates a warning fallback.
    target.stepReadError = false;
    const warningBanner = hasAgyWarningBanner(target.promptLastMessage);
    if (stepReader && target.stepIndex !== undefined) {
      const readLatest = async (): Promise<AgyLastStep | undefined> => {
        const path = await literalPath(root, ["conversations", `${sessionId}.db`]);
        return path ? stepReader.lastStepAfter(path, target.stepIndex!) : undefined;
      };
      step = await readLatest();
      const shouldPoll = (current: AgyLastStep | undefined): boolean =>
        current?.type !== AGY_ERROR_STEP_TYPE
        && (warningBanner || current === undefined || (target.kind === "turn" && current.type === AGY_TOOL_CALL_STEP_TYPE));
      if (shouldPoll(step) && outcomePollDelaysMs.length > 0) {
        const startedAt = Date.now();
        for (let attempt = 0; attempt < outcomePollDelaysMs.length; attempt += 1) {
          if (target.done.settled || target.cancelRequested) return undefined;
          if (!(await sleepAbortable(outcomePollDelaysMs[attempt]!, target.ended.signal))) return undefined;
          if (target.done.settled || target.cancelRequested) return undefined;
          const next = await readLatest();
          if (next !== undefined) step = next;
          if (step?.type === AGY_ERROR_STEP_TYPE) {
            diagnose(`step 17 appeared after ${attempt + 1} poll(s) (${Date.now() - startedAt}ms)`);
            break;
          }
          if (!warningBanner && step?.type === AGY_PLANNER_RESPONSE_STEP_TYPE) break;
        }
      }
    }
    if (target.done.settled || target.cancelRequested) return undefined;
    // Only use the streamed warning-line fallback when SQLite step reading is
    // enabled (`steps-db`), did NOT confirm a clean planner response (step 15),
    // AND is corroborated by either a SQLite read error or an incomplete
    // non-planner step (e.g. tool call 132 or system step 101).
    const confirmedClean = step?.type === AGY_PLANNER_RESPONSE_STEP_TYPE;
    target.cleanStep = confirmedClean;
    const corroboratedIncomplete = stepReader !== undefined
      && !confirmedClean
      && (target.stepReadError || step !== undefined);
    const outcome = classifyAgyTurnOutcome(
      stopReason,
      step,
      new Date(),
      corroboratedIncomplete ? target.promptLastMessage : undefined,
    );
    if (!outcome) return undefined;
    if (outcome.source === "warning-text") {
      diagnose(`classified turn outcome from streamed warning banner (${outcome.error.kind})`);
    }
    return { ...outcome, error: runError(target, outcome.error) };
  };

  /** `error`, carrying what agy said in the run. */
  const runError = (target: Run, error: AgyTurnError): AgyTurnError => new AgyTurnError(error.message, {
    kind: error.kind,
    retryable: error.retryable,
    broken: error.broken,
    ...(error.code !== undefined ? { code: error.code } : {}),
    ...(error.resetAt !== undefined ? { resetAt: error.resetAt } : {}),
    ...(error.stopReason !== undefined ? { stopReason: error.stopReason } : {}),
    ...(target.lastMessage ? { text: target.lastMessage } : {}),
  });

  /** Retries a transient post-model 404 once inside the same turn. Returns
   * true when a retry prompt was sent or the run already settled. */
  const tryResumeAfter404 = async (target: Run, outcome: AgyTurnOutcome): Promise<boolean> => {
    if (
      !outcome.resumeWith
      || target.outcomeResumed
      || target.kind !== "turn"
      || isolated
      || options.ephemeral
    ) {
      return false;
    }
    let canRetry = true;
    if (outcome.stepIndex !== undefined) {
      target.stepIndex = outcome.stepIndex;
    } else {
      const refreshed = await recordStepIndex(target);
      if (target.done.settled) return true;
      if (target.cancelRequested) {
        finish(target, { error: target.interruption ?? runAborted("agy") });
        return true;
      }
      canRetry = refreshed;
    }
    if (!canRetry) return false;
    target.outcomeResumed = true;
    target.answered = false;
    target.repliedSinceAnswer = false;
    target.replyOpen = false;
    target.freshReply = false;
    target.commandHoldRelease = false;
    target.releaseAcked = false;
    target.cancelErrorAfterRelease = false;
    target.releaseFinalizing = false;
    target.releasedTools.clear();
    delete target.lastResponse;
    delete target.promptError;
    target.buffer = "";
    target.lastMessage = target.lastCleanMessage;
    target.promptLastMessage = "";
    target.stepReadError = false;
    clearReplyTimer();
    diagnose(`transient NOT_FOUND (404); retrying once with "${outcome.resumeWith}"`);
    if (target.done.settled) return true;
    if (target.cancelRequested) {
      finish(target, { error: target.interruption ?? runAborted("agy") });
      return true;
    }
    sendPrompt(target, [{ type: "text", text: formatPromptText(outcome.resumeWith) }]);
    armInactivity();
    return true;
  };

  const suppressReleasedTools = (target: Run): void => {
    for (const id of target.releasedTools) {
      suppressedTools.add(id);
      target.openTools.delete(id);
      target.supersededCommands.delete(id);
      toolCalls.delete(id);
    }
  };

  /** Shared finalization for a prompt released via pre-answer `commandHoldMs`,
   * whether `session/prompt` acknowledged `session/cancel` or timed out the
   * cancel grace period. */
  const finalizeReleasedPrompt = async (target: Run, { closeAfter }: { closeAfter: boolean }): Promise<void> => {
    if (target.done.settled || target.releaseFinalizing) return;
    target.releaseFinalizing = true;
    const finishInterrupted = (): void => {
      suppressReleasedTools(target);
      if (closeAfter) retiring = true;
      finish(target, { error: target.interruption ?? runAborted("agy") });
      if (closeAfter) void endProcess();
    };
    try {
      flush(target);
      if (target.cancelRequested) {
        finishInterrupted();
        return;
      }
      target.checkingOutcome = true;
      clearInactivity();
      let outcome: AgyTurnOutcome | undefined;
      try {
        outcome = await outcomeError(target, "end_turn");
      } finally {
        target.checkingOutcome = false;
      }
      if (target.done.settled) return;
      if (target.cancelRequested) {
        finishInterrupted();
        return;
      }
      suppressReleasedTools(target);
      if (outcome) {
        if (!closeAfter && await tryResumeAfter404(target, outcome)) return;
        if (closeAfter) retiring = true;
        finish(target, { error: outcome.error });
        if (outcome.error.broken || closeAfter) {
          if (closeAfter) diagnose("agy did not answer session/cancel after commandHoldMs; closing session");
          void endProcess();
        }
        return;
      }
      if (closeAfter) retiring = true;
      await settleSuccess(target);
      if (closeAfter) {
        diagnose("agy did not answer session/cancel after commandHoldMs; closing session");
        void endProcess();
      }
    } finally {
      if (target.done.settled) target.releaseFinalizing = false;
    }
  };

  /** Every prompt of the run has answered: decide how the run ends. */
  const promptsAnswered = async (target: Run): Promise<void> => {
    if (target.done.settled) return;
    flush(target);
    if (target.cancelRequested) {
      if (target.commandHoldRelease) suppressReleasedTools(target);
      finish(target, { error: target.interruption ?? runAborted("agy") });
      return;
    }
    const response = target.lastResponse;
    if (target.commandHoldRelease) {
      if (target.releaseAcked || target.cancelErrorAfterRelease) {
        await finalizeReleasedPrompt(target, { closeAfter: false });
        return;
      }
    }
    if (!response) {
      finish(target, { error: target.promptError ?? new AgyTurnError("agy answered no prompt") });
      return;
    }
    const stopReason = typeof response.stopReason === "string" ? response.stopReason : "";
    if (stopReason === "end_turn" || stopReason === "refusal") {
      // The prompt has already answered; suppress inactivity timing (including
      // late updates arriving during polling) for the whole outcome check.
      target.checkingOutcome = true;
      clearInactivity();
      let outcome: AgyTurnOutcome | undefined;
      try {
        outcome = await outcomeError(target, stopReason);
      } finally {
        target.checkingOutcome = false;
      }
      if (target.done.settled) return;
      if (target.cancelRequested) {
        finish(target, { error: target.interruption ?? runAborted("agy") });
        return;
      }
      if (outcome) {
        if (await tryResumeAfter404(target, outcome)) return;
        finish(target, { error: outcome.error });
        if (outcome.error.broken) void closeWith(outcome.error);
        return;
      }
      if (stopReason === "refusal") {
        finish(target, { error: new AgyTurnError("agy refused the turn", { stopReason, ...(target.lastMessage ? { text: target.lastMessage } : {}) }) });
        return;
      }
      await refreshAgents();
      if (target.done.settled) return;
      if (target.kind !== "compact" && backgroundOutstanding(target)) {
        target.holding = true;
        armInactivity();
        armHoldCheck(target);
        armCommandHold(target);
        // A reply agy sent while this read its files has no check left to
        // end the hold once its quiet time ran out: start one.
        if (target.repliedSinceAnswer && !replyTimer) armReplyEnd(target, target.replyOpen);
        return;
      }
      await settleSuccess(target);
      return;
    }
    finish(target, {
      error: new AgyTurnError(
        stopReason === "cancelled" ? "agy cancelled the turn" : `agy stopped the turn: ${stopReason || "no stop reason"}`,
        { stopReason, ...(target.lastMessage ? { text: target.lastMessage } : {}) },
      ),
    });
  };

  const sendPrompt = (target: Run, blocks: Array<Record<string, unknown>>, steer?: Deferred<void>): void => {
    target.outstanding += 1;
    target.activitySeq += 1;
    target.freshReply = false;
    target.replyOpen = true;
    target.toolBatchClosed = true;
    if (!target.holding) clearCommandHold();
    quietUntilPrompt = false;
    armPromptAgentCheck();
    const previous = target.outstanding > 1;
    /** This prompt has its own answer, so no other prompt's answer settles its steer. */
    const leaveSteers = (): void => {
      const index = steer ? target.steers.indexOf(steer) : -1;
      if (index >= 0) target.steers.splice(index, 1);
    };
    client.request("session/prompt", { sessionId, prompt: blocks }, null).then(
      (response) => {
        target.outstanding -= 1;
        if (isRecord(response)) {
          target.lastResponse = response;
          if (target.commandHoldRelease && (response.stopReason === "cancelled" || response.stopReason === "end_turn")) {
            target.releaseAcked = true;
          }
        }
        leaveSteers();
        if (steer && !steer.settled) steer.resolve();
        // agy ends the running prompt, itself a steer or not, when it takes the next one. The steers behind that one wait for their own turn: agy may still refuse them.
        target.steers.shift()?.resolve();
        if (target.outstanding === 0) {
          clearCommandHoldGrace();
          target.answered = true;
          void promptsAnswered(target);
        } else if (target.outstanding === 1 && !target.holding && !commandHoldTimer && preAnswerCommandHoldReady(target)) {
          armCommandHold(target);
        }
      },
      (error: unknown) => {
        target.outstanding -= 1;
        leaveSteers();
        const failure = agyRequestError(error, "agy prompt failed");
        if (steer) {
          if (!steer.settled) steer.reject(new SteerRejectedError(failure.message));
        } else {
          target.promptError = failure;
          if (target.commandHoldRelease && isCancelRpcError(failure)) target.cancelErrorAfterRelease = true;
        }
        if (target.outstanding === 0) {
          clearCommandHoldGrace();
          target.answered = true;
          void promptsAnswered(target);
        } else if (target.outstanding === 1 && !target.holding && !commandHoldTimer && preAnswerCommandHoldReady(target)) {
          armCommandHold(target);
        }
      },
    );
    if (steer && previous) target.steers.push(steer);
  };

  const closeWith = async (reason: Error): Promise<void> => {
    if (run) finish(run, { error: reason });
    await endProcess();
  };

  // --- incoming updates --------------------------------------------------

  const startContinuation = (reason: "output" | "permission"): Run | undefined => {
    if (quietUntilPrompt || closed || !options.onContinuation) return undefined;
    let handlers: AgyContinuationHandlers | undefined;
    try {
      handlers = options.onContinuation({ reason });
    } catch {
      handlers = undefined;
    }
    if (!handlers) return undefined;
    const continuation = newRun("continuation", handlers);
    continuation.onEnd = handlers.onEnd;
    continuation.done.promise.catch(() => {});
    run = continuation;
    return continuation;
  };

  const isOutput = (kind: string): boolean =>
    kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "tool_call"
    || kind === "tool_call_update" || kind === "plan";

  const mergeCall = (existing: AgyToolCall | undefined, update: Record<string, unknown>): AgyToolCall | undefined => {
    const merged = mergeAgyToolCall(existing, update);
    return merged && withDirectToolName(merged, servers);
  };

  const handleToolUpdate = (target: Run | undefined, update: Record<string, unknown>): void => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!id) return;
    const existing = toolCalls.get(id);
    const merged = mergeCall(existing, update);
    if (!merged) return;
    toolCalls.set(id, merged);
    if (isAgySubagentCall(merged)) launchedSubagent = true;
    if (!target) {
      if (isTerminalToolStatus(merged.status)) toolCalls.delete(id);
      return;
    }
    if (!target.toolUses.has(id)) {
      target.toolUses.add(id);
      if (!target.inheritedTools.has(id) && !isAgyTaskControlCall(merged) && !isAgyScheduleCall(merged)) {
        if (target.toolBatchClosed) markOpenCommandsSuperseded(target);
        target.toolBatchClosed = false;
      }
      if (!existing) target.freshReply = false;
      flush(target);
      if (isolated) {
        client.notify("session/cancel", { sessionId });
        target.cancelRequested = true;
        target.interruption = new AgyTurnError("The isolated agy run tried to use a tool", { code: "tool_used" });
        finish(target, { error: target.interruption });
        return;
      }
      safeCallback(() => target.callbacks.onToolUse?.(agyToolUse(merged)));
      // A launch first seen already failed started no subagent.
      if (isAgySubagentCall(merged) && !agents.has(id) && !endedAgents.has(id) && merged.status !== "failed") {
        const values = merged.rawInput ?? merged.args ?? {};
        const now = Date.now();
        const entry: AgentEntry = {
          owner: target,
          seen: false,
          info: {
            id,
            provider: "agy",
            parentToolCallId: id,
            ...(typeof values.Role === "string" ? { description: values.Role } : {}),
            ...(typeof values.TypeName === "string" ? { agentType: values.TypeName } : {}),
            status: "running",
            startedAt: now,
            updatedAt: now,
          },
        };
        agents.set(id, entry);
        target.agents.add(id);
        emitAgent(entry);
        armPromptAgentCheck();
      }
    }
    if (isTerminalToolStatus(merged.status)) {
      target.openTools.delete(id);
      target.supersededCommands.delete(id);
      target.inheritedTools.delete(id);
      const agent = agents.get(id);
      if (merged.status === "failed" && agent?.info.status === "running") {
        // The launch failed, so no subagent will ever report back.
        const now = Date.now();
        agent.info = { ...agent.info, status: "failed", updatedAt: now, endedAt: now };
        emitAgent(agent);
      }
      if (!target.toolResults.has(id)) {
        const resultInfo = agyToolResult(merged);
        if (resultInfo) {
          target.toolResults.add(id);
          safeCallback(() => target.callbacks.onToolResult?.(resultInfo));
        }
      }
      // Reported in full: keep no copy of its output for the session's life.
      if (target.releasedTools.has(id)) suppressedTools.add(id);
      toolCalls.delete(id);
    } else {
      target.openTools.add(id);
    }
  };

  const handleUpdate = (update: Record<string, unknown>): void => {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (
      (kind === "tool_call" || kind === "tool_call_update")
      && typeof update.toolCallId === "string"
      && suppressedTools.has(update.toolCallId)
    ) {
      return;
    }
    switch (kind) {
      case "config_option_update":
        applyConfig(update.configOptions);
        return;
      case "current_mode_update":
        if (typeof update.currentModeId === "string") currentMode = update.currentModeId;
        return;
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          availableCommands.clear();
          for (const command of update.availableCommands) {
            if (isRecord(command) && typeof command.name === "string") availableCommands.add(command.name);
          }
          commandsAnnounced.resolve();
        }
        return;
      case "session_info_update":
      case "user_message_chunk":
        return;
      default:
        break;
    }

    let target = run;
    const updateToolId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    const updateStatus = typeof update.status === "string" ? update.status : undefined;
    const isPassivePreAnswerToolUpdate = Boolean(
      target
      && !target.answered
      && kind === "tool_call_update"
      && updateToolId !== undefined
      && (target.toolUses.has(updateToolId) || toolCalls.has(updateToolId))
      && (isNonDaemonExecute(toolCalls.get(updateToolId)) || isTerminalToolStatus(updateStatus)),
    );
    if (!target && isOutput(kind)) target = startContinuation("output");
    if (target) armInactivity();
    if (target && isOutput(kind) && !isPassivePreAnswerToolUpdate) {
      target.activitySeq += 1;
      target.replyOpen = true;
      if (!target.holding) clearCommandHold();
      if (target.answered) target.repliedSinceAnswer = true;
    }
    if (target && kind === "usage_update") target.replyOpen = false;
    if (target && (target.answered || target.kind === "continuation") && (isOutput(kind) || kind === "usage_update")) {
      // A usage update closes the reply unless a non-superseded tool is still running.
      armReplyEnd(target, kind !== "usage_update" || replyOpenTools(target) > 0);
    }

    switch (kind) {
      case "agent_message_chunk": {
        const text = acpChunkText(update);
        if (!target || !text) return;
        target.buffer += text;
        target.outputChars += text.length;
        if (text.trim().length > 0) {
          target.freshReply = true;
          target.toolBatchClosed = true;
        }
        if (isolated && target.outputChars > ISOLATED_MAX_OUTPUT_CHARS) {
          client.notify("session/cancel", { sessionId });
          target.cancelRequested = true;
          target.interruption = new AgyTurnError("The isolated agy run wrote too much", { code: "output_too_large" });
          finish(target, { error: target.interruption });
          return;
        }
        const delta = text;
        safeCallback(() => target.callbacks.onAssistantTextDelta?.(delta));
        return;
      }
      case "agent_thought_chunk": {
        if (target) {
          target.freshReply = false;
          target.toolBatchClosed = true;
        }
        if (target?.buffer.trim()) flush(target);
        const text = acpChunkText(update);
        if (target && run === target && text) safeCallback(() => target.callbacks.onThinkingDelta?.(text));
        return;
      }
      case "tool_call":
      case "tool_call_update":
        handleToolUpdate(target, update);
        if (target && isPassivePreAnswerToolUpdate && !target.holding) {
          if (!preAnswerCommandHoldReady(target)) clearCommandHold();
          else if (!commandHoldTimer) armCommandHold(target);
        }
        if (target && commandHoldTimer !== undefined) {
          const nextLimit = commandHoldDelay(target);
          if (nextLimit !== undefined && commandHoldLimitMs !== undefined && nextLimit !== commandHoldLimitMs) {
            // When a fresh command just finished and shrank the limit, start the shorter hold fresh so agy still gets the full grace window to reply to it.
            const elapsed = nextLimit < commandHoldLimitMs
              ? 0
              : commandHoldArmedAt !== undefined ? Date.now() - commandHoldArmedAt : 0;
            armCommandHold(target, elapsed);
          }
        }
        return;
      case "plan": {
        const plan = target && sessionId ? agyPlanToolUse(sessionId, update) : undefined;
        if (target && plan) safeCallback(() => target.callbacks.onToolUse?.(plan));
        return;
      }
      case "usage_update": {
        const usage = agyUsage(update, currentModel());
        // Held until the /compact run ends, which decides whether it counts,
        // unless agy has already said the compaction completed.
        if (target?.kind === "compact" && target.compaction !== "completed") {
          // Before /compact goes out, a reading is the size before it: the
          // session's, and none of the run's to report.
          if (target.outstanding === 0 && !target.answered) {
            lastUsage = usage;
            sizeUnknown = false;
            return;
          }
          target.usage = usage;
          if (target.answered) flush(target);
          return;
        }
        lastUsage = usage;
        sizeUnknown = false;
        if (!target) return;
        target.toolBatchClosed = true;
        target.usage = usage;
        // A reply agy sends by itself ends at its usage update: its text is
        // one message, whatever the quiet time then decides about the run.
        if (target.answered || target.kind === "continuation") flush(target);
        safeCallback(() => target.callbacks.onUsage?.(usage));
        if (!target.holding && !commandHoldTimer && preAnswerCommandHoldReady(target)) armCommandHold(target);
        return;
      }
      case "compaction_update": {
        const status = update.status;
        if (target?.kind === "compact" && (status === "failed" || status === "cancelled")) {
          target.compaction ??= "failed";
          return;
        }
        if (status !== "completed") return;
        // A /compact compacts once: a second word of it measured nothing new.
        if (target?.kind === "compact") {
          if (target.compaction === "completed") return;
          target.compaction = "completed";
        }
        // What agy measured before counts the history just replaced.
        lastUsage = undefined;
        sizeUnknown = true;
        if (!target) return;
        delete target.usage;
        safeCallback(() => target.callbacks.onCompaction?.({ trigger: target.kind === "compact" ? "manual" : "auto" }));
        return;
      }
      default:
        return;
    }
  };

  const stopUpdates = client.onNotification((method, params) => {
    if (method !== "session/update" || !isRecord(params)) return;
    if (sessionId && params.sessionId !== sessionId) return;
    if (isRecord(params.update)) handleUpdate(params.update);
  });

  const stopRequests = client.onServerRequest(async (request) => {
    if (request.method !== "session/request_permission") {
      throw new UnsupportedServerRequestError(request.method);
    }
    const params = isRecord(request.params) ? request.params : {};
    if (params.sessionId !== sessionId || isolated) return ACP_CANCELLED;
    const choices: AgyPermissionOption[] = permissionOptions(params.options);
    const update = isRecord(params.toolCall) ? params.toolCall : {};
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    const merged = mergeCall(toolCalls.get(toolCallId), update);
    if (merged) toolCalls.set(toolCallId, merged);
    const kind: AgyPermissionRequest["kind"] = toolCallId.startsWith("interaction_") ? "question" : "approval";

    if (kind === "approval" && options.dangerouslySkipPermissions) {
      const id = choices.find((choice) => choice.kind === "allow_once")?.optionId;
      return id ? acpSelected(id) : ACP_CANCELLED;
    }
    const target = run ?? startContinuation("permission");
    // Nobody is there to answer a request that arrives between turns.
    if (!target) return ACP_CANCELLED;
    const callback = target.callbacks.onPermissionRequest;
    if (!callback || !merged) return acpRejected(kind, choices);

    pendingPermissions += 1;
    try {
      return await askAcpPermission({ kind, toolCall: agyToolUse(merged), choices, callback, ended: target.ended.signal });
    } finally {
      pendingPermissions -= 1;
      if (run === target) {
        armInactivity();
        if (pendingPermissions === 0 && !replyTimer && !target.done.settled && (target.holding || target.kind === "continuation")) {
          armReplyEnd(target, (target.kind === "continuation" || target.repliedSinceAnswer) && target.replyOpen);
        }
      }
    }
  });

  const stopStderr = client.onStderr((chunk) => {
    const target = run;
    if (target) safeCallback(() => target.callbacks.onStderr?.(chunk));
  });

  const stopClose = client.onClose((error) => {
    const wasClosed = closed;
    closed = true;
    if (run) finish(run, { error });
    if (!wasClosed) interruptAgents();
    tellClosed(error);
  });

  // --- settings ----------------------------------------------------------

  /** What agy chose when the session opened, for the model id "default". */
  const defaults: { model?: string | undefined } = {};
  /** The settings request still in flight when a turn ended early: the next
   * turn waits for it rather than racing it. */
  let pendingSettings: Promise<void> = Promise.resolve();

  const setOption = async (option: ConfigOption, value: string): Promise<void> => {
    const response = await client.request("session/set_config_option", {
      sessionId,
      configId: option.id,
      value,
    });
    sentValues.set(option.id, value);
    if (isRecord(response)) applyConfig(response.configOptions);
  };

  const applySettings = async (wanted: { model?: string | undefined; effort?: string | undefined; mode?: string | undefined }): Promise<void> => {
    const { mode, model, effort } = wanted;
    if (mode !== undefined) {
      if (availableModes.length > 0 && !availableModes.includes(mode)) {
        throw new AgyTurnError(`agy mode "${mode}" is not one of ${availableModes.join(", ")}`, {
          kind: "invalid_request",
          code: "mode_unavailable",
        });
      }
      if (mode !== currentMode) {
        const modeOption = findOption(configOptions, "mode");
        if (modeOption) await setOption(modeOption, mode);
        else await client.request("session/set_mode", { sessionId, modeId: mode });
        currentMode = mode;
      }
    }
    const modelId = model === "default" ? defaults.model : model;
    if (modelId !== undefined) {
      const modelOption = findOption(configOptions, "model");
      if (modelOption) {
        const listed = modelOption.values.map((choice) => choice.value);
        const known = listed.includes(modelId) || listed.some((value) => modelId.startsWith(`${value}-`));
        if (!known) {
          throw new AgyTurnError(`agy model "${modelId}" is not available; choose one of ${listed.join(", ")}`, {
            kind: "invalid_request",
            code: "model_unavailable",
          });
        }
        const current = sentValues.get(modelOption.id) ?? modelOption.currentValue;
        if (modelId !== current) await setOption(modelOption, modelId);
      }
    }
    if (effort !== undefined) {
      const thought = findOption(configOptions, "thought_level");
      if (thought) {
        const levels = thought.values.map((choice) => choice.value);
        if (!levels.includes(effort)) {
          throw new AgyTurnError(`agy effort "${effort}" is not one of ${levels.join(", ")}`, {
            kind: "invalid_request",
            code: "effort_unavailable",
          });
        }
        if (effort !== thought.currentValue) await setOption(thought, effort);
      }
    }
  };

  // --- open --------------------------------------------------------------

  const eagerServers = agyAtLeast(agent, EAGER_SERVERS_FROM) ? servers.filter((name) => options.eagerMcpServers?.includes(name)) : [];
  const antigravity = {
    ...(options.appendSystemPrompt && appendViaMeta ? { systemPrompt: { append: options.appendSystemPrompt } } : {}),
    ...(eagerServers.length > 0 ? { eagerMcpServers: eagerServers } : {}),
  };
  const openParams = {
    cwd,
    mcpServers: acpMcpServers(options.mcpServers ?? []),
    ...(Object.keys(antigravity).length > 0 ? { _meta: { antigravity } } : {}),
  };
  if (options.resumeSessionId && !hasCapability(agent.capabilities, "sessionCapabilities", "resume")) {
    throw new AgyTurnError("This agy cannot resume sessions", { kind: "unsupported", code: "resume_unsupported" });
  }
  let openedRecord: Record<string, unknown>;
  if (options.forkSessionId) {
    const fork = await context.holdFor(requestAgyFork(context, options.forkSessionId, openParams, OPEN_TIMEOUT_MS));
    sessionId = fork.sessionId;
    openedRecord = fork.opened;
  } else {
    let opened: unknown;
    try {
      opened = options.resumeSessionId
        ? await client.request("session/resume", { sessionId: options.resumeSessionId, ...openParams }, OPEN_TIMEOUT_MS)
        : await client.request("session/new", openParams, OPEN_TIMEOUT_MS);
    } catch (error) {
      throw agyRequestError(error, "agy could not open the session");
    }
    openedRecord = isRecord(opened) ? opened : {};
    if (!options.resumeSessionId) {
      if (typeof openedRecord.sessionId !== "string" || !openedRecord.sessionId) {
        throw new AgyTurnError("agy did not return a session id");
      }
      sessionId = openedRecord.sessionId;
    }
  }
  context.onOpened(sessionId);
  await lease?.opened(servers.filter((name) => !eagerServers.includes(name)));
  if (options.signal?.aborted) throw new AbortError();
  applyModes(openedRecord.modes);
  applyConfig(openedRecord.configOptions);
  defaults.model = findOption(configOptions, "model")?.currentValue;
  try {
    await applySettings({
      model: options.model,
      effort: options.effort,
      mode: isolated ? "default" : options.mode,
    });
  } catch (error) {
    throw agyRequestError(error, "agy could not apply the session's settings");
  }
  // A turn without its own settings returns to these, as Codex's turns
  // return to the thread's model.
  const baseline = {
    mode: currentMode,
    model: currentModel(),
    effort: findOption(configOptions, "thought_level")?.currentValue,
  };

  // --- turns -------------------------------------------------------------

  function newRun(kind: RunKind, callbacks: Run["callbacks"]): Run {
    return {
      kind,
      callbacks,
      done: createDeferred<RunResult>(),
      outstanding: 0,
      buffer: "",
      lastMessage: "",
      lastCleanMessage: "",
      promptLastMessage: "",
      outputChars: 0,
      toolUses: new Set(),
      toolResults: new Set(),
      openTools: new Set(),
      inheritedTools: new Set(toolCalls.keys()),
      toolBatchClosed: false,
      supersededCommands: new Set(),
      agents: new Set(),
      holding: false,
      answered: false,
      replyOpen: false,
      freshReply: false,
      activitySeq: 0,
      repliedSinceAnswer: false,
      cancelRequested: false,
      commandHoldRelease: false,
      releaseAcked: false,
      cancelErrorAfterRelease: false,
      releaseFinalizing: false,
      releasedTools: new Set(),
      outcomeResumed: false,
      checkingOutcome: false,
      stepReadError: false,
      ended: new AbortController(),
      steers: [],
    };
  }

  const interrupt = (target: Run, error: Error): void => {
    if (target.done.settled) return;
    clearCommandHoldGrace();
    target.interruption = error;
    target.ended.abort(); // pending permission requests answer "cancelled"
    if (target.outstanding === 0) {
      // Held for background work: the prompt has settled, so there is
      // nothing to cancel, and the background work keeps running.
      finish(target, { error });
      return;
    }
    target.cancelRequested = true;
    quietUntilPrompt = true;
    client.notify("session/cancel", { sessionId });
    const grace = setTimeout(() => {
      if (target.done.settled) return;
      void closeWith(error);
    }, interruptGraceMs);
    grace.unref?.();
    target.done.promise.then(() => clearTimeout(grace), () => clearTimeout(grace));
  };

  const start = async (
    kind: "turn" | "compact",
    turnOptions: AgentCallbacks & {
      prompt: string;
      imagePaths?: string[];
      signal?: AbortSignal;
      timeoutMs?: number;
      model?: string;
      effort?: string;
      mode?: string;
      onPermissionRequest?: AgyPermissionCallback;
    },
  ): Promise<RunResult> => {
    if (closed || retiring) throw new Error("agy session is closed");
    if (run && run.kind !== "continuation") throw new Error("agy session already has an active turn");
    if (turnOptions.signal?.aborted) throw runAborted("agy");

    // Reserve the session before the continuation's onEnd runs, so a turn it
    // starts is refused rather than run alongside this one.
    const previous = run;
    const target = newRun(kind, turnOptions);
    target.done.promise.catch(() => {});
    run = target;
    if (previous) {
      // A new turn takes over a continuation.
      flush(previous);
      finish(previous, { result: result(previous) });
    }

    const abort = () => interrupt(target, runAborted("agy"));
    turnOptions.signal?.addEventListener("abort", abort, { once: true });
    safeCallback(() => turnOptions.onSessionId?.(sessionId));
    const timer = turnOptions.timeoutMs === undefined
      ? undefined
      : setTimeout(() => interrupt(target, runTimedOut("agy", turnOptions.timeoutMs)), turnOptions.timeoutMs);
    // The turn settles on its own result: an abort or timeout does not wait
    // for a settings request agy has yet to answer.
    const prepare = async (): Promise<void> => {
      if (kind === "compact") {
        // A /compact sent as the session opens or resumes can beat agy's
        // word of what commands it has, and nothing else runs yet. A stop,
        // timeout or close ends the wait with the run.
        if (!commandsAnnounced.settled) {
          await Promise.race([commandsAnnounced.promise, sleepAbortable(COMMANDS_WAIT_MS, target.ended.signal)]);
        }
        if (target.done.settled) return;
        if (!availableCommands.has("compact")) {
          finish(target, {
            error: new AgyTurnError("This agy session offers no /compact command", {
              kind: "unsupported",
              code: "compaction_unsupported",
            }),
          });
          return;
        }
      }
      await pendingSettings;
      if (target.done.settled) return;
      const model = turnOptions.model === "default" ? defaults.model : turnOptions.model ?? baseline.model;
      // The session's effort may not exist on another model.
      const effort = turnOptions.effort ?? (model === baseline.model ? baseline.effort : undefined);
      const applying = applySettings({ model, effort, mode: isolated ? "default" : turnOptions.mode ?? baseline.mode });
      pendingSettings = applying.catch(() => {});
      await applying;
      if (target.done.settled) return;
      const blocks: Array<Record<string, unknown>> = [];
      blocks.push({ type: "text", text: formatPromptText(turnOptions.prompt) });
      if (turnOptions.imagePaths?.length) {
        const prompt = agent.capabilities.promptCapabilities;
        if (!isRecord(prompt) || prompt.image !== true) {
          throw new AgyTurnError("This agy takes no images", { kind: "unsupported", code: "images_unsupported" });
        }
        for (const path of turnOptions.imagePaths) blocks.push(await agyImageBlock(path));
      }
      await recordStepIndex(target);
      // Ended while the step log was read: a newer reading may have come.
      if (target.done.settled || target.interruption) return;
      if (kind === "compact") {
        if (lastUsage) target.usedBefore = lastUsage.contextTokens;
        // agy sends no compaction event: the attempt starts with the /compact
        // prompt. Fired before the last check, so an abort from it sends nothing.
        if (!target.done.settled) safeCallback(() => target.callbacks.onCompactionStart?.({ trigger: "manual" }));
      }
      if (target.done.settled || target.interruption) return;
      sendPrompt(target, blocks);
      armInactivity();
    };
    try {
      prepare().catch((error: unknown) => finish(target, { error: agyRequestError(error, "agy turn failed") }));
      return await target.done.promise;
    } finally {
      turnOptions.signal?.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  };

  /** Whether nothing of the session is left at work once agy closes it. A command or daemon would be stopped, but agy doesn't say so. A subagent is a conversation of its own, which can go on after its report. */
  const idle = (): boolean => !run && toolCalls.size === 0 && !launchedSubagent;

  /** `keepProcess`: leave a process that outlives the session open, once agy has closed the session. */
  const shut = (keepProcess: boolean): Promise<void> => {
    if (closePromise) return closePromise;
    const wasClosed = closed;
    const keep = keepProcess && lease !== undefined && !closed && !retiring && idle();
    closed = true;
    if (run) finish(run, { error: new Error("agy session closed") });
    interruptAgents();
    closePromise = (async () => {
      let answered = false;
      if (!wasClosed && hasCapability(agent.capabilities, "sessionCapabilities", "close")) {
        answered = await client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS).then(() => true, () => false);
      }
      // agy may have said meanwhile that something runs.
      if (keep && answered && idle()) {
        for (const stop of [stopUpdates, stopRequests, stopStderr, stopClose]) stop();
        await lease.release(sessionId);
        tellClosed(new Error("agy session closed"));
        return;
      }
      client.close();
      await whenExited;
      await removeThrowawayFiles(options, root, sessionId);
      await context.removeTempCwd();
    })();
    return closePromise;
  };
  const close = () => shut(true);
  /** agy can't be trusted with another session. */
  function endProcess(): Promise<void> {
    return shut(false);
  }

  return {
    get sessionId() {
      return sessionId;
    },
    cwd,
    get closed() {
      return closed;
    },
    outcomeSource: stepReader ? "steps-db" : "stop-reason",
    runTurn(turnOptions) {
      return start("turn", turnOptions);
    },
    compact(compactOptions) {
      // Refused before the run, which would end a reply agy is sending.
      if (commandsAnnounced.settled && !availableCommands.has("compact")) {
        return Promise.reject(new AgyTurnError("This agy session offers no /compact command", {
          kind: "unsupported",
          code: "compaction_unsupported",
        }));
      }
      const prompt = compactOptions.instructions ? `/compact ${compactOptions.instructions}` : "/compact";
      return start("compact", { ...compactOptions, prompt });
    },
    steer({ prompt }) {
      const target = run;
      if (closed || !target || target.kind !== "turn" || target.outstanding === 0 || target.done.settled || target.cancelRequested || target.commandHoldRelease) {
        return Promise.reject(new SteerRejectedError("agy session has no prompt running to steer"));
      }
      const accepted = createDeferred<void>();
      sendPrompt(target, [{ type: "text", text: prompt }], accepted);
      return accepted.promise;
    },
    onClose(handler) {
      if (closedBy) {
        const error = closedBy;
        safeCallback(() => handler(error));
        return () => {};
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close,
  };
}
