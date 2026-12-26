/**
 * Long-lived Hermes Agent sessions, each on its own `hermes acp` viewer. What
 * the session promises follows the other providers in this library: one turn
 * at a time, steering, compaction, typed failures.
 *
 * Hermes facts this relies on (0.23.6, read from its source and probed live):
 * the viewer forwards to a per-profile gateway that owns the session, so
 * closing the viewer leaves the conversation in place; ACP has no
 * `session/close`; a slash command's reply carries no `messageId` while model
 * prose does; a failed turn sends its error as prose and then fails the prompt
 * with `admitted_turn_failed`; a prompt's `usage` is the session's running
 * totals; the gateway can start a turn of its own (a finished background
 * command), whose output arrives with no prompt open.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { acpMcpServers, findOption, imageBlock, parseConfigOptions, type AcpMcpServer, type ConfigOption } from "./acp-config.js";
import { acpChunkText, acpPlanToolUse, acpUsage, isTerminalToolStatus, mergeAcpToolCall, permissionOptions, type AcpToolCall } from "./acp-items.js";
import {
  ACP_CANCELLED,
  acpRejected,
  acpSelected,
  askAcpPermission,
  type AcpPermissionCallback,
} from "./acp-permission.js";
import {
  AbortError,
  HermesTurnError,
  runAborted,
  runTimedOut,
  SteerRejectedError,
  TimeoutError,
  UnsupportedServerRequestError,
} from "./errors.js";
import { hasCapability } from "./acp-config.js";
import { hermesExecutable, hermesRequestError, startHermesAcp, type StartedHermesAcp } from "./hermes-client.js";
import {
  hermesPaths,
  hermesToolResult,
  hermesToolUse,
  hermesTurnUsage,
  hermesUsageTotals,
  isPermissionCardId,
  NO_USAGE,
  type HermesContext,
  type HermesUsageTotals,
} from "./hermes-items.js";
import {
  assertHermesSessionId,
  deleteReserved,
  hermesSessionBusyError,
  hermesSessionKey,
  hermesSessions,
  type HermesExec,
} from "./hermes-sessions.js";
import { answerMcpElicitation, createDeferred, errorMessage, isRecord, safeCallback, type Deferred } from "./internal.js";
import { childEnv } from "./process.js";
import type { AgentCallbacks, McpElicitationRequest, RunResult, SpawnFn } from "./types.js";
import type { TokenUsage } from "./usage.js";

/** How long a cancelled prompt may take to answer before the viewer is stopped. */
export const HERMES_INTERRUPT_GRACE_MS = 15_000;
/** How long a continuation (output the gateway sent with no turn open) waits
 * after its last update, with nothing pending, before it ends. */
export const HERMES_REPLY_QUIET_MS = 3_000;

/** setTimeout's limit; a longer delay fires at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** Opening may start the gateway, which can take most of a minute. */
const OPEN_TIMEOUT_MS = 90_000;
const SETTING_TIMEOUT_MS = 10_000;
/** A model switch may wait on the host to answer Hermes's warning card. */
const MODEL_SWITCH_TIMEOUT_MS = 5 * 60_000;
const SETTINGS_RESTORE_MS = 10_000;

/** Hermes's modes and the edit policy each sets. */
const MODE_POLICIES: Readonly<Record<string, string>> = {
  default: "ask",
  accept_edits: "workspace_session",
  dont_ask: "session",
};
const POLICY_MODES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(MODE_POLICIES).map(([mode, policy]) => [policy, mode]),
);

/** Hermes offers this effort only while the session follows its profile's. */
const INHERITED_EFFORT = "default";
const NO_TOOLS = "No tools available.";
/** A `/compress` reply that says nothing was compressed ("No changes from
 * compression: N messages …"). */
const NOTHING_COMPRESSED = /^No changes from compression\b|nothing to compress/i;
/** How long an isolated run's `/tools` check may take. */
const TOOLS_CHECK_MS = 30_000;

/** An MCP server for the session: stdio, http or sse. */
export type HermesMcpServer = AcpMcpServer;
export type HermesPermissionCallback = AcpPermissionCallback;
/** One of Hermes's modes: `default` (ask before edits), `accept_edits`
 * (allow edits in the workspace and temp folder) or `dont_ask` (allow every
 * edit but sensitive paths). Modes only govern file edits. */
export type HermesMode = string;

/** Callbacks for output Hermes produces while no turn is open. */
export interface HermesContinuationHandlers extends AgentCallbacks {
  onPermissionRequest?: HermesPermissionCallback;
  /** The continuation ended: its reply went quiet, or the session closed. */
  onEnd?: (outcome: { result?: RunResult; error?: Error }) => void;
}

export interface CreateHermesSessionOptions {
  cwd: string;
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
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
  onContinuation?: (start: { reason: "output" | "permission" }) => HermesContinuationHandlers | undefined;
  interruptGraceMs?: number;
  /** See {@link HERMES_REPLY_QUIET_MS}. */
  replyQuietMs?: number;
  /** Short notes on cleanup that failed, such as a session Hermes would not delete. */
  onDiagnostic?: (message: string) => void;
  /** Runs the `hermes` CLI for deletes; see {@link HermesExec}. */
  exec?: HermesExec;
}

export type HermesTurnOptions = AgentCallbacks & {
  prompt: string;
  imagePaths?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  /** This turn's settings, put back when it ends. */
  model?: string;
  effort?: string;
  serviceTier?: string;
  mode?: HermesMode;
  onPermissionRequest?: HermesPermissionCallback;
};

export type HermesCompactOptions = AgentCallbacks & {
  /** What the summary should focus on (Hermes's `/compress <focus>`). */
  instructions?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export interface HermesSession {
  readonly sessionId: string;
  readonly cwd: string;
  readonly closed: boolean;
  runTurn(options: HermesTurnOptions): Promise<RunResult>;
  /** Replace the running prompt's direction: the prompt is cancelled and the
   * same turn goes on with this text. Rejects with SteerRejectedError when no
   * prompt is running. */
  steer(options: { prompt: string }): Promise<void>;
  /** Compact the conversation with Hermes's `/compress`, as a turn of its own. */
  compact(options?: HermesCompactOptions): Promise<RunResult>;
  onClose(handler: (error: Error) => void): () => void;
  close(): Promise<void>;
}

function positive(name: string, value: number | undefined): void {
  if (value !== undefined && !(Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS)) {
    throw new Error(`${name} must be a positive number of milliseconds, at most ${MAX_TIMER_MS}`);
  }
}

const invalid = (message: string, code: string) => new HermesTurnError(message, { kind: "invalid_request", code });

function validate(options: CreateHermesSessionOptions): void {
  positive("interruptGraceMs", options.interruptGraceMs);
  positive("replyQuietMs", options.replyQuietMs);
  if (options.forkSessionId && options.resumeSessionId) throw invalid("A Hermes session cannot both resume and fork a session", "invalid_options");
  if (options.resumeSessionId) assertHermesSessionId(options.resumeSessionId);
  if (options.forkSessionId) assertHermesSessionId(options.forkSessionId);
  if (options.ephemeral && options.resumeSessionId) throw invalid("ephemeral Hermes sessions cannot resume a session", "invalid_options");
  if (options.dangerouslySkipPermissions && (options.resumeSessionId || options.forkSessionId)) {
    // Hermes fixes --yolo into a session's policy when it is created.
    throw invalid("dangerouslySkipPermissions applies to new Hermes sessions only, not a resume or fork", "invalid_options");
  }
  const sanitized = new Map<string, string>();
  for (const server of options.mcpServers ?? []) {
    // Hermes names each server after its name with `[^A-Za-z0-9_]` made `_`,
    // so two that read the same would report each other's tools.
    const key = server.name.replace(/[^A-Za-z0-9_]/g, "_");
    const other = sanitized.get(key);
    if (other !== undefined) {
      throw invalid(`MCP servers "${other}" and "${server.name}" read the same to Hermes; rename one`, "invalid_options");
    }
    sanitized.set(key, server.name);
  }
  if (options.isolated) {
    if (options.profile === undefined) {
      throw new HermesTurnError("isolated Hermes runs need a tool-free profile (`profile`)", { kind: "unsupported", code: "isolated_unsupported" });
    }
    if (options.resumeSessionId || options.forkSessionId) throw invalid("isolated Hermes runs cannot resume or fork a session", "invalid_options");
    if (options.mcpServers?.length) throw invalid("isolated Hermes runs cannot take MCP servers", "invalid_options");
    if (options.dangerouslySkipPermissions) throw invalid("isolated Hermes runs cannot skip permissions", "invalid_options");
  }
}

export async function createHermesSession(input: CreateHermesSessionOptions): Promise<HermesSession> {
  validate(input);
  const env = childEnv("hermes", input.env ?? process.env);
  // A relative executable path means the caller's cwd: resolved once, so the
  // cleanup delete (run from this process's folder) finds the same Hermes.
  const executablePath = hermesExecutable(input.cwd, input.executablePath);
  const options: CreateHermesSessionOptions = executablePath ? { ...input, executablePath } : input;
  const cwd = options.isolated ? await mkdtemp(join(tmpdir(), "agent-cli-runner-hermes-")) : resolve(options.cwd);
  const removeTempCwd = async () => {
    if (options.isolated) await rm(cwd, { recursive: true, force: true }).catch(() => {});
  };
  let started: StartedHermesAcp;
  try {
    started = await startHermesAcp({
      cwd,
      env,
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
      ...(options.dangerouslySkipPermissions ? { yolo: true } : {}),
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
  const cleanup = createCleanup(options, env, owned);
  try {
    if (options.signal?.aborted) throw new AbortError();
    return await openSession({ options, cwd, started, owned, cleanup, removeTempCwd });
  } catch (error) {
    client.close();
    await started.whenExited;
    await cleanup();
    await removeTempCwd();
    throw options.signal?.aborted ? new AbortError() : error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

/** Deletes the sessions this one created or forked, after its viewer is
 * gone. Never throws: a failure goes to `onDiagnostic` with the id. */
function createCleanup(options: CreateHermesSessionOptions, env: Record<string, string>, owned: string[]): () => Promise<void> {
  return async () => {
    for (const sessionId of owned.splice(0)) {
      try {
        await deleteReserved(sessionId, {
          env,
          ...(options.profile !== undefined ? { profile: options.profile } : {}),
          ...(options.executablePath ? { executablePath: options.executablePath } : {}),
          ...(options.exec ? { exec: options.exec } : {}),
        });
      } catch (error) {
        safeCallback(() => options.onDiagnostic?.(`Could not delete Hermes session ${sessionId}: ${errorMessage(error)}`));
      }
    }
  };
}

interface OpenContext {
  options: CreateHermesSessionOptions;
  cwd: string;
  started: StartedHermesAcp;
  /** Ids to delete on close, filled in as Hermes returns them. */
  owned: string[];
  cleanup: () => Promise<void>;
  removeTempCwd: () => Promise<void>;
}

type RunKind = "turn" | "compact" | "continuation";

interface Run {
  kind: RunKind;
  callbacks: AgentCallbacks & { onPermissionRequest?: HermesPermissionCallback };
  onEnd?: HermesContinuationHandlers["onEnd"];
  done: Deferred<RunResult>;
  /** The run's `session/prompt` has not answered yet. */
  prompting: boolean;
  /** The prompt is a slash command, whose reply carries no message id. */
  slash: boolean;
  buffer: string;
  bufferMessageId?: string;
  lastMessage: string;
  /** Every piece of text, notices included, for an error's message. */
  said: string;
  toolUses: Set<string>;
  toolResults: Set<string>;
  openTools: Set<string>;
  pendingAsks: number;
  cancelRequested: boolean;
  /** Text a steer asked for: sent as the turn's next prompt once the
   * cancelled one answers. */
  steer?: string;
  /** Settles when the run's current prompt answers. */
  answered?: Deferred<void>;
  /** Stops the viewer if a cancel goes unanswered. */
  cancelGrace?: ReturnType<typeof setTimeout>;
  interruption?: Error;
  usage?: TokenUsage;
  /** Context occupancy when the run started, for a compaction's `preTokens`. */
  contextBefore?: number;
  /** The context Hermes reported during the current prompt, if it did. */
  promptContext?: HermesContext;
  /** Fires when the run ends, telling permission callbacks to stop. */
  ended: AbortController;
}

async function openSession(context: OpenContext): Promise<HermesSession> {
  const { options, cwd, started } = context;
  const { client, whenExited, agent } = started;
  const isolated = options.isolated === true;
  const yolo = options.dangerouslySkipPermissions === true;
  const interruptGraceMs = options.interruptGraceMs ?? HERMES_INTERRUPT_GRACE_MS;
  const replyQuietMs = options.replyQuietMs ?? HERMES_REPLY_QUIET_MS;
  const servers = (options.mcpServers ?? []).map((server) => server.name);
  const note = (message: string) => safeCallback(() => options.onDiagnostic?.(message));
  const owns = isolated || options.ephemeral === true || options.forkSessionId !== undefined;

  if (options.resumeSessionId && !agent.capabilities.loadSession && !hasCapability(agent.capabilities, "sessionCapabilities", "resume")) {
    throw new HermesTurnError("This Hermes cannot resume sessions", { kind: "unsupported", code: "resume_unsupported" });
  }
  if (options.forkSessionId && !hasCapability(agent.capabilities, "sessionCapabilities", "fork")) {
    throw new HermesTurnError("This Hermes cannot fork sessions", { kind: "unsupported", code: "fork_unsupported" });
  }

  let sessionId = options.resumeSessionId ?? "";
  /** The open request is out: replayed history is dropped, and approvals go
   * to the session's callback. */
  let opening = true;
  let ready = false;
  let closed = false;
  let clientDead = false;
  let closePromise: Promise<void> | undefined;
  let configOptions: ConfigOption[] = [];
  const toolCalls = new Map<string, AcpToolCall>();
  let lastContext: HermesContext | undefined;
  /** Hermes's running totals after the last prompt; undefined until known. */
  let totals: HermesUsageTotals | undefined;
  let run: Run | undefined;
  /** Settings the session itself applies (on open, or putting a turn's back)
   * are underway: their approvals go to the session's callback. */
  let sessionSettings = false;
  /** Fires when the session closes, ending approvals asked outside any run. */
  const sessionEnded = new AbortController();
  /** Forgets this handle in the registry: a no-op until the session opened,
   * so a close during opening has nothing to undo. */
  let unregister: () => void = () => {};
  /** After an interrupt, Hermes's trailing output up to the next prompt is dropped. */
  let quietUntilPrompt = false;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;

  const currentValue = (category: string): string | undefined => findOption(configOptions, category)?.currentValue;
  const currentModel = (): string | undefined => currentValue("model");
  const currentMode = (): string | undefined => {
    const policy = currentValue("mode");
    return policy === undefined ? undefined : POLICY_MODES[policy] ?? policy;
  };
  const applyConfig = (value: unknown): void => {
    const parsed = parseConfigOptions(value);
    if (parsed) configOptions = parsed;
  };

  // --- runs ----------------------------------------------------------------

  const flush = (target: Run): void => {
    const message = target.buffer;
    target.buffer = "";
    delete target.bufferMessageId;
    if (!message.trim()) return;
    target.lastMessage = message;
    safeCallback(() => target.callbacks.onAssistantText?.(message));
  };

  const clearQuiet = (): void => {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = undefined;
  };

  const finish = (target: Run, outcome: { result?: RunResult; error?: Error }): void => {
    if (target.done.settled) return;
    if (run === target) {
      run = undefined;
      clearQuiet();
    }
    target.ended.abort();
    if (target.kind !== "continuation") restoreBaseline(target);
    if (outcome.result) {
      const usage = outcome.result.usage;
      if (usage && usage !== target.usage) safeCallback(() => target.callbacks.onUsage?.(usage));
      target.done.resolve(outcome.result);
    } else {
      target.done.reject(outcome.error ?? new HermesTurnError("Hermes turn ended", { sessionId }));
    }
    if (target.onEnd) {
      const end = target.onEnd;
      safeCallback(() => end(outcome.result ? { result: outcome.result } : { error: outcome.error ?? new Error("ended") }));
    }
  };

  async function closeWith(reason: Error): Promise<void> {
    if (run) finish(run, { error: reason });
    await close();
  }

  const result = (target: Run, usage: TokenUsage | undefined): RunResult => ({
    text: target.kind === "compact" ? "" : target.lastMessage,
    exitCode: 0,
    sessionId,
    ...(usage ? { usage } : {}),
  });

  /** A continuation ends once nothing is pending and Hermes has gone quiet. */
  const armQuiet = (target: Run): void => {
    if (target.kind !== "continuation") return;
    clearQuiet();
    quietTimer = setTimeout(() => {
      quietTimer = undefined;
      if (run !== target || target.done.settled) return;
      if (target.openTools.size > 0 || target.pendingAsks > 0) {
        armQuiet(target);
        return;
      }
      flush(target);
      finish(target, { result: result(target, target.usage) });
    }, replyQuietMs);
    quietTimer.unref?.();
  };

  const startContinuation = (reason: "output" | "permission"): Run | undefined => {
    if (quietUntilPrompt || closed || opening || !options.onContinuation) return undefined;
    let handlers: HermesContinuationHandlers | undefined;
    try {
      handlers = options.onContinuation({ reason });
    } catch {
      handlers = undefined;
    }
    if (!handlers) return undefined;
    const continuation = newRun("continuation", handlers);
    if (handlers.onEnd) continuation.onEnd = handlers.onEnd;
    run = continuation;
    armQuiet(continuation);
    return continuation;
  };

  const withText = (error: Error, target: Run): Error => {
    const text = (target.lastMessage || target.said).trim();
    if (!(error instanceof HermesTurnError)) {
      return new HermesTurnError(error.message, { cause: error, sessionId, ...(text ? { text } : {}) });
    }
    if (!text || error.text !== undefined) return error;
    return new HermesTurnError(error.message, {
      kind: error.kind,
      retryable: error.retryable,
      ...(error.code !== undefined ? { code: error.code } : {}),
      ...(error.resetAt !== undefined ? { resetAt: error.resetAt } : {}),
      ...(error.stopReason !== undefined ? { stopReason: error.stopReason } : {}),
      sessionId,
      text,
      cause: error.cause ?? error,
    });
  };

  const promptAnswered = (target: Run, response: unknown, error?: unknown): void => {
    target.prompting = false;
    if (target.cancelGrace) clearTimeout(target.cancelGrace);
    delete target.cancelGrace;
    target.answered?.resolve();
    if (target.done.settled) return;
    flush(target);
    const record = isRecord(response) ? response : {};
    const stopReason = typeof record.stopReason === "string" ? record.stopReason : "";
    const current = hermesUsageTotals(record.usage);
    // Only a context reported during this prompt says what it read.
    const turnUsage = hermesTurnUsage(current, totals, target.promptContext, currentModel());
    if (current) totals = current;
    const failure = error === undefined
      ? undefined
      : withText(hermesRequestError(error, "Hermes prompt failed", { phase: "prompt", sessionId, text: target.lastMessage || target.said }), target);
    // A turn whose outcome is unknown may have run: that outranks the reason
    // it was being stopped for.
    if (failure instanceof HermesTurnError && failure.code === "turn_outcome_unknown") {
      finish(target, { error: failure });
      return;
    }
    if (target.interruption) {
      // The cancel landed: the turn stops with the reason it was stopped for,
      // and what Hermes sends from here on is output again.
      quietUntilPrompt = false;
      finish(target, { error: target.interruption });
      return;
    }
    if (target.steer !== undefined && failure === undefined) {
      const text = target.steer;
      delete target.steer;
      target.cancelRequested = false;
      // The replacement is a prompt of its own: its reply is the turn's text.
      target.slash = text.trimStart().startsWith("/");
      target.lastMessage = "";
      target.said = "";
      sendPrompt(target, [{ type: "text", text }]);
      return;
    }
    if (failure !== undefined) {
      if (target.kind === "compact") {
        const reason = failure.message;
        safeCallback(() => target.callbacks.onCompactionFailed?.({ trigger: "manual", error: reason }));
        finish(target, { error: new HermesTurnError(`Hermes did not compact the session: ${reason}`, { code: "compaction_failed", sessionId, cause: failure }) });
        return;
      }
      finish(target, { error: failure });
      return;
    }
    if (target.kind === "compact" && stopReason === "end_turn") {
      const reply = target.lastMessage.trim();
      if (!reply || NOTHING_COMPRESSED.test(reply)) {
        const reason = reply || "Hermes compressed nothing";
        safeCallback(() => target.callbacks.onCompactionFailed?.({ trigger: "manual", error: reason }));
        finish(target, {
          error: new HermesTurnError(`Hermes did not compact the session: ${reason}`, { code: "compaction_failed", stopReason, sessionId, text: reply }),
        });
        return;
      }
      const after = target.usage?.contextTokens;
      safeCallback(() => target.callbacks.onCompaction?.({
        trigger: "manual",
        ...(target.contextBefore !== undefined ? { preTokens: target.contextBefore } : {}),
        ...(after !== undefined && after !== target.contextBefore ? { postTokens: after } : {}),
      }));
      finish(target, { result: result(target, target.usage) });
      return;
    }
    if (stopReason === "end_turn") {
      const usage = turnUsage ?? target.usage;
      finish(target, { result: result(target, usage) });
      return;
    }
    finish(target, {
      error: withText(new HermesTurnError(
        stopReason === "cancelled" ? "Hermes cancelled the turn" : `Hermes stopped the turn: ${stopReason || "no stop reason"}`,
        { stopReason, sessionId },
      ), target),
    });
  };

  const sendPrompt = (target: Run, blocks: Array<Record<string, unknown>>): void => {
    target.prompting = true;
    target.answered = createDeferred<void>();
    delete target.promptContext;
    quietUntilPrompt = false;
    client.request("session/prompt", { sessionId, prompt: blocks }, null).then(
      (response) => promptAnswered(target, response),
      (error: unknown) => promptAnswered(target, undefined, error),
    );
  };

  /** Cancel the run's prompt; if Hermes doesn't answer it within the grace
   * period, stop the viewer and fail the run with `cancel_unconfirmed`. */
  const cancelPrompt = (target: Run, cause?: Error): void => {
    target.cancelRequested = true;
    client.notify("session/cancel", { sessionId });
    if (target.cancelGrace) return;
    target.cancelGrace = setTimeout(() => {
      delete target.cancelGrace;
      if (target.done.settled) return;
      void closeWith(new HermesTurnError(
        `Hermes did not confirm the cancel within ${interruptGraceMs}ms; the viewer was stopped, and the turn may still run on the gateway`,
        { code: "cancel_unconfirmed", sessionId, ...(cause ? { cause } : {}) },
      ));
    }, interruptGraceMs);
    target.cancelGrace.unref?.();
  };

  const interrupt = (target: Run, error: Error): void => {
    if (target.done.settled) return;
    target.interruption = error;
    target.ended.abort(); // pending permission requests are declined
    if (!target.prompting) {
      finish(target, { error });
      return;
    }
    quietUntilPrompt = true;
    cancelPrompt(target, error);
  };

  // --- incoming updates ----------------------------------------------------

  const handleTool = (target: Run, update: Record<string, unknown>): void => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!id || isPermissionCardId(id)) return;
    const merged = mergeAcpToolCall(toolCalls.get(id), update);
    if (!merged) return;
    toolCalls.set(id, merged);
    if (!target.toolUses.has(id)) {
      target.toolUses.add(id);
      flush(target);
      if (isolated) {
        client.notify("session/cancel", { sessionId });
        void closeWith(new HermesTurnError("The isolated Hermes run tried to use a tool", { code: "tool_used", sessionId }));
        return;
      }
      const use = hermesToolUse(merged, servers);
      safeCallback(() => target.callbacks.onToolUse?.(use));
    }
    if (!isTerminalToolStatus(merged.status)) {
      target.openTools.add(id);
      return;
    }
    target.openTools.delete(id);
    if (!target.toolResults.has(id)) {
      const info = hermesToolResult(merged);
      if (info) {
        target.toolResults.add(id);
        safeCallback(() => target.callbacks.onToolResult?.(info));
      }
    }
    if (target.toolResults.has(id)) toolCalls.delete(id);
  };

  const OUTPUT = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

  const handleUpdate = (update: Record<string, unknown>): void => {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    switch (kind) {
      case "config_option_update":
        applyConfig(update.configOptions);
        return;
      case "usage_update": {
        const used = typeof update.used === "number" ? update.used : undefined;
        if (used === undefined) return;
        lastContext = { used, ...(typeof update.size === "number" && update.size > 0 ? { size: update.size } : {}) };
        const target = run;
        if (!target || opening) return;
        if (target.prompting) target.promptContext = lastContext;
        const snapshot = acpUsage(update, currentModel());
        target.usage = snapshot;
        safeCallback(() => target.callbacks.onUsage?.(snapshot));
        return;
      }
      default:
        break;
    }
    // History replayed while the session opens is the past, not output.
    if (opening || !OUTPUT.has(kind)) return;
    const target = run ?? startContinuation("output");
    if (!target || (quietUntilPrompt && target.kind !== "continuation")) return;
    switch (kind) {
      case "agent_message_chunk": {
        const text = acpChunkText(update);
        if (!text) break;
        target.said += text;
        const messageId = typeof update.messageId === "string" ? update.messageId : target.slash ? "slash" : undefined;
        // Without a message id it is a notice (a tools-changed note, a
        // deferred model pick), not the model's prose.
        if (!messageId) break;
        if (target.bufferMessageId && messageId !== target.bufferMessageId) flush(target);
        target.bufferMessageId = messageId;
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
    if (run === target) armQuiet(target);
  };

  client.onNotification((method, params) => {
    if (method !== "session/update" || !isRecord(params)) return;
    if (sessionId && params.sessionId !== sessionId) return;
    if (isRecord(params.update)) handleUpdate(params.update);
  });

  /** Who answers an approval or a question. The session's callback, while
   * the session applies settings of its own (on open, or putting a turn's
   * back); otherwise the run's callback, then the session's. A request that
   * reaches no run starts a continuation, and without one it is declined. */
  const answerer = (): { target?: Run; session: boolean; ended: AbortSignal } => {
    if (opening || sessionSettings) return { session: true, ended: sessionEnded.signal };
    const target = run ?? startContinuation("permission");
    return target ? { target, session: true, ended: target.ended.signal } : { session: false, ended: sessionEnded.signal };
  };

  const askPermission = async (params: Record<string, unknown>): Promise<unknown> => {
    const choices = permissionOptions(params.options);
    if (yolo) {
      const id = choices.find((choice) => choice.kind === "allow_once")?.optionId;
      return id ? acpSelected(id) : acpRejected("approval", choices);
    }
    if (isolated) return acpRejected("approval", choices);
    const update = isRecord(params.toolCall) ? params.toolCall : {};
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    const call = mergeAcpToolCall(toolCalls.get(toolCallId), update) ?? { toolCallId: toolCallId || "permission" };
    const { target, session, ended } = answerer();
    const callback = target?.callbacks.onPermissionRequest ?? (session ? options.onPermissionRequest : undefined);
    if (target) target.pendingAsks += 1;
    try {
      const paths = hermesPaths(call);
      const response = await askAcpPermission({
        kind: "approval",
        toolCall: hermesToolUse(call, servers),
        choices,
        ...(callback ? { callback } : {}),
        ...(paths.length ? { paths } : {}),
        ended,
      });
      // Hermes keeps waiting on a cancelled approval: decline it instead.
      return response === ACP_CANCELLED ? acpRejected("approval", choices) : response;
    } finally {
      if (target) {
        target.pendingAsks -= 1;
        if (run === target) armQuiet(target);
      }
    }
  };

  const askQuestion = async (params: Record<string, unknown>): Promise<unknown> => {
    if (isolated) return { action: "decline" };
    const { target, session, ended } = answerer();
    const callback = target?.callbacks.onMcpElicitation ?? (session ? options.onMcpElicitation : undefined);
    const message = typeof params.message === "string" ? params.message : "";
    const request: McpElicitationRequest = params.mode === "url" && typeof params.url === "string"
      ? { serverName: "hermes", message, mode: "url", url: params.url }
      : { serverName: "hermes", message, mode: "form", requestedSchema: isRecord(params.requestedSchema) ? params.requestedSchema : {} };
    if (target) target.pendingAsks += 1;
    try {
      return await answerMcpElicitation(callback, request, [ended]);
    } finally {
      if (target) {
        target.pendingAsks -= 1;
        if (run === target) armQuiet(target);
      }
    }
  };

  client.onServerRequest(async (request) => {
    const params = isRecord(request.params) ? request.params : {};
    const foreign = Boolean(sessionId) && typeof params.sessionId === "string" && params.sessionId !== sessionId;
    if (request.method === "session/request_permission") {
      return foreign ? acpRejected("approval", permissionOptions(params.options)) : askPermission(params);
    }
    if (request.method === "elicitation/create") return foreign ? { action: "decline" } : askQuestion(params);
    throw new UnsupportedServerRequestError(request.method);
  });

  client.onStderr((chunk) => {
    const target = run;
    if (target) safeCallback(() => target.callbacks.onStderr?.(chunk));
  });

  client.onClose((error) => {
    clientDead = true;
    // Questions asked while the session opened end with the viewer too.
    sessionEnded.abort();
    if (run) {
      const target = run;
      // A prompt Hermes took and never answered may still be running.
      finish(target, {
        error: target.prompting
          ? new HermesTurnError(`hermes acp exited during the turn, whose outcome is unknown: ${error.message}`, {
            code: "turn_outcome_unknown",
            sessionId,
            cause: error,
          })
          : error,
      });
    }
    if (ready) void close();
  });

  // --- settings ------------------------------------------------------------

  /** What Hermes chose when the session opened, for the model id "default". */
  const defaults: { model?: string | undefined } = {};
  let pendingSettings: Promise<void> = Promise.resolve();
  /** The settings a turn without its own returns to, once the session opened. */
  let baseline: WantedSettings = {};
  /** What the running turn changed, and what each was just before it. */
  let turnChanged: { wanted: WantedSettings; before: WantedSettings } | undefined;
  /** Turns' settings still going back. */
  let restoring = 0;
  /** The effort that puts this session back: its own, or for a new session
   * Hermes's reset value, which makes it follow the profile again. Hermes
   * reports the effort in force either way, so the observed value would pin
   * it. A resumed or forked session may have pinned one: unknown. */
  const sessionEffort = (): string | undefined =>
    options.effort ?? (options.resumeSessionId || options.forkSessionId ? undefined : INHERITED_EFFORT);

  const setOption = async (option: ConfigOption, value: string): Promise<void> => {
    const response = await client.request("session/set_config_option", { sessionId, configId: option.id, value }, SETTING_TIMEOUT_MS);
    if (isRecord(response)) applyConfig(response.configOptions);
  };

  /** A model or effort change makes Hermes rebuild the session's agent,
   * whose token counts start again from zero. */
  const countsRestart = (): void => {
    totals = NO_USAGE;
  };

  const switchModel = async (model: string): Promise<void> => {
    const option = findOption(configOptions, "model");
    if (option?.currentValue === model) return;
    // A listed model goes through the config option, whose answer carries the
    // options that follow it (such as a service tier); any other goes through
    // set_model, whose config_option_update arrives before its answer.
    if (option?.values.some((choice) => choice.value === model)) {
      const response = await client.request("session/set_config_option", { sessionId, configId: option.id, value: model }, MODEL_SWITCH_TIMEOUT_MS);
      if (isRecord(response)) applyConfig(response.configOptions);
    } else {
      await client.request("session/set_model", { sessionId, modelId: model }, MODEL_SWITCH_TIMEOUT_MS);
    }
    // Only a switch Hermes made rebuilds its agent: a declined one keeps the counts.
    countsRestart();
  };

  interface WantedSettings {
    model?: string | undefined;
    effort?: string | undefined;
    serviceTier?: string | undefined;
    mode?: string | undefined;
  }

  const snapshot = (): WantedSettings => ({
    model: currentModel(),
    effort: currentValue("thought_level"),
    serviceTier: findOption(configOptions, "service_tier")?.currentValue,
    mode: currentMode(),
  });

  /** Apply settings: everything checkable is checked before anything
   * changes; the model goes first, then the tier it offers. A failure puts
   * back what changed. */
  const applySettings = async (wanted: WantedSettings): Promise<void> => {
    if (wanted.mode !== undefined) {
      const policy = MODE_POLICIES[wanted.mode];
      const option = findOption(configOptions, "mode");
      if (!policy || !option?.values.some((choice) => choice.value === policy)) {
        throw invalid(`Hermes mode "${wanted.mode}" is not one of ${Object.keys(MODE_POLICIES).join(", ")}`, "mode_unavailable");
      }
    }
    if (wanted.effort !== undefined && wanted.effort !== INHERITED_EFFORT) {
      const levels = findOption(configOptions, "thought_level")?.values.map((choice) => choice.value) ?? [];
      if (!levels.includes(wanted.effort)) {
        throw invalid(`Hermes effort "${wanted.effort}" is not one of ${levels.join(", ") || "none"}`, "effort_unavailable");
      }
    }
    const before = snapshot();
    let touched = false;
    const change = async (category: string, value: string): Promise<void> => {
      const option = findOption(configOptions, category);
      if (!option || option.currentValue === value) return;
      touched = true;
      await setOption(option, value);
      if (category === "thought_level") countsRestart();
    };
    try {
      if (wanted.model !== undefined && wanted.model !== currentModel()) {
        touched = true;
        await switchModel(wanted.model);
      }
      if (wanted.serviceTier !== undefined) {
        const tiers = findOption(configOptions, "service_tier")?.values.map((choice) => choice.value) ?? [];
        if (!tiers.includes(wanted.serviceTier)) {
          throw invalid(
            `Hermes service tier "${wanted.serviceTier}" is not offered by ${currentModel() ?? "this model"}${tiers.length ? `; choose one of ${tiers.join(", ")}` : ""}`,
            "service_tier_unavailable",
          );
        }
      }
      if (wanted.mode !== undefined) await change("mode", MODE_POLICIES[wanted.mode]!);
      if (wanted.effort !== undefined) await change("thought_level", wanted.effort);
      if (wanted.serviceTier !== undefined) await change("service_tier", wanted.serviceTier);
    } catch (error) {
      if (error instanceof TimeoutError) {
        // A request that timed out may still land: what Hermes has is unknown.
        if (ready) void closeWith(error);
        throw error;
      }
      if (touched) {
        try {
          if (before.model !== undefined && currentModel() !== before.model) await switchModel(before.model);
          for (const [category, value] of [
            ["mode", before.mode === undefined ? undefined : MODE_POLICIES[before.mode]],
            ["thought_level", wanted.effort !== undefined && currentValue("thought_level") !== before.effort ? sessionEffort() ?? before.effort : undefined],
            ["service_tier", before.serviceTier],
          ] as const) {
            const option = findOption(configOptions, category);
            const offered = value === INHERITED_EFFORT || option?.values.some((choice) => choice.value === value);
            if (option && value !== undefined && option.currentValue !== value && offered) {
              await setOption(option, value);
              if (category === "thought_level") countsRestart();
            }
          }
        } catch (restoreError) {
          if (ready) void closeWith(hermesRequestError(restoreError, "Hermes could not restore the session's settings", { phase: "open", sessionId }));
        }
      }
      throw error;
    }
  };

  // --- open ----------------------------------------------------------------

  const openParams = { cwd, mcpServers: acpMcpServers(isolated ? [] : options.mcpServers ?? []) };
  let opened: unknown;
  try {
    opened = options.forkSessionId
      ? await client.request("session/fork", { sessionId: options.forkSessionId, ...openParams }, OPEN_TIMEOUT_MS)
      : options.resumeSessionId
        ? await client.request("session/load", { sessionId: options.resumeSessionId, ...openParams }, OPEN_TIMEOUT_MS)
        : await client.request("session/new", openParams, OPEN_TIMEOUT_MS);
  } catch (error) {
    throw hermesRequestError(error, "Hermes could not open the session", {
      phase: "open",
      ...(options.resumeSessionId ?? options.forkSessionId ? { sessionId: options.resumeSessionId ?? options.forkSessionId! } : {}),
    });
  }
  const openedRecord = isRecord(opened) ? opened : {};
  if (!options.resumeSessionId) {
    if (typeof openedRecord.sessionId !== "string" || !openedRecord.sessionId) {
      throw new HermesTurnError("Hermes did not return a session id");
    }
    sessionId = openedRecord.sessionId;
  }
  if (owns) context.owned.push(sessionId);
  // A new session's totals start at zero; a resumed or forked one's are
  // unknown until its first prompt reports them.
  if (!options.resumeSessionId && !options.forkSessionId) totals = NO_USAGE;
  applyConfig(openedRecord.configOptions);
  // Approvals asked while the settings apply (a model-switch warning) still
  // go to the session's callback.
  defaults.model = currentModel();
  try {
    await applySettings({
      model: options.model === "default" ? undefined : options.model,
      effort: options.effort,
      serviceTier: options.serviceTier,
      mode: options.mode ?? (yolo ? "dont_ask" : undefined),
    });
  } catch (error) {
    throw hermesRequestError(error, "Hermes could not apply the session's settings", { phase: "open", sessionId });
  } finally {
    opening = false;
  }

  if (isolated) {
    // A tool the gateway runs can't be called back, so an isolated run needs
    // a profile that offers none.
    let tools = "";
    const listing = newRun("turn", { onAssistantText: (text) => { tools = text; } });
    listing.slash = true;
    run = listing;
    sendPrompt(listing, [{ type: "text", text: "/tools" }]);
    const deadline = setTimeout(() => interrupt(listing, new HermesTurnError(
      `Hermes did not list the isolated run's tools within ${TOOLS_CHECK_MS}ms`,
      { code: "timeout", sessionId },
    )), TOOLS_CHECK_MS);
    try {
      await listing.done.promise;
    } catch (error) {
      throw hermesRequestError(error, "Hermes could not list the isolated run's tools", { phase: "open", sessionId });
    } finally {
      clearTimeout(deadline);
    }
    if (tools.trim() !== NO_TOOLS) {
      throw new HermesTurnError(
        `Hermes profile "${options.profile}" offers tools, so an isolated run is not possible on it: ${tools.trim().split("\n")[0] ?? ""}`,
        { kind: "unsupported", code: "isolated_unsupported", sessionId },
      );
    }
  }

  // A turn without its own settings returns to these.
  baseline = snapshot();

  /** Hermes keeps settings with the session, so a turn's own are put back
   * as it ends: a resume would otherwise inherit them. */
  function restoreBaseline(target: Run): void {
    const changed = turnChanged;
    if (clientDead || !ready || !changed) return;
    // Hermes refuses mode and effort changes while a prompt runs: a turn
    // stopped early waits for its cancelled prompt to answer first.
    const settled = target.prompting && target.answered
      ? Promise.race([target.answered.promise, new Promise((done) => setTimeout(done, interruptGraceMs).unref?.())])
      : undefined;
    turnChanged = undefined;
    // Only what the turn changed goes back: putting an effort back rebuilds
    // Hermes's agent.
    // Each setting the turn moved goes back to what it was just before the
    // turn (a `/model` switch made since the session opened included).
    // Effort goes back to the session's policy, not the value Hermes showed.
    const { wanted, before } = changed;
    const moved = (key: keyof WantedSettings) => wanted[key] !== undefined && wanted[key] !== before[key];
    const back: WantedSettings = {
      ...(moved("model") && before.model !== undefined ? { model: before.model } : {}),
      ...(moved("mode") && before.mode !== undefined ? { mode: before.mode } : {}),
      ...(moved("effort") ? { effort: sessionEffort() } : {}),
      // A model switch can drop the tier with it: it goes back with the model.
      ...((moved("serviceTier") || moved("model")) && before.serviceTier !== undefined ? { serviceTier: before.serviceTier } : {}),
    };
    // The session stays busy for forks, deletes and other handles until
    // its settings are back.
    restoring += 1;
    pendingSettings = pendingSettings
      .then(() => settled)
      .then(async () => {
        if (clientDead) return;
        sessionSettings = true;
        try {
          await applySettings(back);
        } finally {
          sessionSettings = false;
        }
      })
      .finally(() => {
        restoring -= 1;
      })
      .catch((error: unknown) => {
        note(`Hermes would not restore the session's settings: ${errorMessage(error)}`);
        void close();
      });
  }

  // --- turns ---------------------------------------------------------------

  function newRun(kind: RunKind, callbacks: Run["callbacks"]): Run {
    const target: Run = {
      kind,
      callbacks,
      done: createDeferred<RunResult>(),
      prompting: false,
      slash: false,
      buffer: "",
      lastMessage: "",
      said: "",
      toolUses: new Set(),
      toolResults: new Set(),
      openTools: new Set(),
      pendingAsks: 0,
      cancelRequested: false,
      ended: new AbortController(),
    };
    target.done.promise.catch(() => {});
    return target;
  }

  /** Wait for `done`, giving up when `signal` fires or `until` passes. */
  const waitFor = (done: Promise<unknown>, signal: AbortSignal | undefined, until: number | undefined): Promise<"done" | "aborted" | "timeout"> =>
    new Promise((resolveWait) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (outcome: "done" | "aborted" | "timeout") => {
        // Whichever way the wait ends, it leaves no listener or timer behind.
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolveWait(outcome);
      };
      const abort = () => settle("aborted");
      if (signal?.aborted) {
        settle("aborted");
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
      if (until !== undefined) timer = setTimeout(() => settle("timeout"), Math.max(0, until - Date.now()));
      void done.then(() => settle("done"), () => settle("done"));
    });

  const start = async (kind: "turn" | "compact", turnOptions: HermesTurnOptions): Promise<RunResult> => {
    if (closed) throw new Error("Hermes session is closed");
    if (turnOptions.signal?.aborted) throw runAborted("hermes");
    const until = turnOptions.timeoutMs === undefined ? undefined : Date.now() + turnOptions.timeoutMs;
    // Output the gateway started on its own finishes first; the turn's signal
    // and deadline still apply, and leave the continuation alone.
    while (run?.kind === "continuation") {
      const waited = await waitFor(run.done.promise, turnOptions.signal, until);
      if (waited === "aborted") throw runAborted("hermes");
      if (waited === "timeout") throw runTimedOut("hermes", turnOptions.timeoutMs);
    }
    // The continuation's end may have stopped this turn, or used up its time.
    if (turnOptions.signal?.aborted) throw runAborted("hermes");
    if (until !== undefined && Date.now() >= until) throw runTimedOut("hermes", turnOptions.timeoutMs);
    if (closed) throw new Error("Hermes session is closed");
    if (run) throw new Error("Hermes session already has an active turn");
    // This handle's own settings going back don't count: its turn waits for them.
    if (hermesSessions.busy(registryKey, handle)) throw hermesSessionBusyError(sessionId);
    const wanted: WantedSettings = {
      ...(turnOptions.model !== undefined ? { model: turnOptions.model === "default" ? defaults.model : turnOptions.model } : {}),
      ...(turnOptions.mode !== undefined ? { mode: turnOptions.mode } : {}),
      ...(turnOptions.effort !== undefined ? { effort: turnOptions.effort } : {}),
      ...(turnOptions.serviceTier !== undefined ? { serviceTier: turnOptions.serviceTier } : {}),
    };
    if (wanted.effort !== undefined && sessionEffort() === undefined) {
      throw invalid("A turn's effort can't be put back on a resumed or forked session that doesn't name its own: set the session's `effort`", "override_unrestorable");
    }
    if (wanted.serviceTier !== undefined && baseline.serviceTier === undefined) {
      throw invalid("A turn's service tier can't be put back on a session with no tier: set the session's `serviceTier`", "override_unrestorable");
    }
    const target = newRun(kind, turnOptions);
    target.slash = turnOptions.prompt.trimStart().startsWith("/");
    if (lastContext) target.contextBefore = lastContext.used;
    run = target;
    const abort = () => interrupt(target, runAborted("hermes"));
    turnOptions.signal?.addEventListener("abort", abort, { once: true });
    safeCallback(() => turnOptions.onSessionId?.(sessionId));
    const timer = until === undefined
      ? undefined
      : setTimeout(() => interrupt(target, runTimedOut("hermes", turnOptions.timeoutMs)), Math.max(0, until - Date.now()));
    const prepare = async (): Promise<void> => {
      await pendingSettings;
      if (target.done.settled) return;
      if (Object.keys(wanted).length > 0) {
        turnChanged = { wanted, before: snapshot() };
        const applying = applySettings(wanted);
        pendingSettings = applying.catch(() => {});
        await applying;
      }
      if (target.done.settled) return;
      const blocks: Array<Record<string, unknown>> = [{ type: "text", text: turnOptions.prompt }];
      if (turnOptions.imagePaths?.length) {
        const prompt = agent.capabilities.promptCapabilities;
        if (!isRecord(prompt) || prompt.image !== true) {
          throw new HermesTurnError("This Hermes takes no images", { kind: "unsupported", code: "images_unsupported" });
        }
        if (turnOptions.imagePaths.length > 10) throw invalid("Hermes takes at most 10 images per prompt", "too_many_images");
        for (const path of turnOptions.imagePaths) {
          if (path.toLowerCase().endsWith(".bmp")) throw invalid(`Hermes takes png, jpeg and webp images, not ${path}`, "unsupported_image");
          blocks.push(await imageBlock(path, (message, code) => invalid(message, code)));
        }
      }
      if (target.done.settled || target.interruption) return;
      if (kind === "compact") safeCallback(() => turnOptions.onCompactionStart?.({ trigger: "manual" }));
      // The callback may have stopped the turn.
      if (target.done.settled || target.interruption) return;
      sendPrompt(target, blocks);
    };
    try {
      prepare().catch((error: unknown) => finish(target, { error: hermesRequestError(error, "Hermes turn failed", { phase: "open", sessionId }) }));
      return await target.done.promise;
    } finally {
      turnOptions.signal?.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  };

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    const closing = createDeferred<void>();
    closePromise = closing.promise;
    // The session stays held for other handles until its turn has drained and
    // its settings are back.
    sessionEnded.abort();
    const active = run;
    if (active) finish(active, { error: new HermesTurnError("Hermes session closed", { code: "session_closed", sessionId }) });
    void (async () => {
      // The gateway owns a turn and would run on without the viewer: cancel
      // it, and give Hermes the grace period to answer.
      if (active?.prompting && active.answered && !clientDead) {
        client.notify("session/cancel", { sessionId });
        await Promise.race([active.answered.promise, new Promise((done) => setTimeout(done, interruptGraceMs).unref?.())]);
      }
      // Let a turn's settings go back first, so a resume starts from the session's own.
      await Promise.race([pendingSettings, new Promise((done) => setTimeout(done, SETTINGS_RESTORE_MS).unref?.())]);
      client.close();
      await whenExited;
      await context.cleanup();
      await context.removeTempCwd();
    })()
      .finally(() => unregister())
      .catch((error: unknown) => note(`Hermes session close failed: ${errorMessage(error)}`))
      .finally(() => closing.resolve());
    return closePromise;
  }

  const registryKey = hermesSessionKey(options.profile, sessionId);
  const handle = { busy: () => closed || (run !== undefined && run.kind !== "continuation") || restoring > 0 };
  unregister = hermesSessions.register(registryKey, handle);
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
    async compact(compactOptions = {}) {
      const focus = compactOptions.instructions?.trim() ?? "";
      if (/^here\b/i.test(focus) || /(^|\s)--\S/.test(focus)) {
        throw invalid("Compaction focus text can't start with `here` or hold a `--` word, which Hermes reads as options", "invalid_request");
      }
      const { instructions: _instructions, ...rest } = compactOptions;
      return start("compact", { ...rest, prompt: focus ? `/compress ${focus}` : "/compress" });
    },
    async steer({ prompt }) {
      const target = run;
      if (closed || !target || target.kind !== "turn" || !target.prompting || target.done.settled || target.interruption) {
        throw new SteerRejectedError("Hermes session has no prompt running to steer");
      }
      target.steer = target.steer === undefined ? prompt : `${target.steer}\n\n${prompt}`;
      if (!target.cancelRequested) cancelPrompt(target);
    },
    onClose(handler) {
      return client.onClose(handler);
    },
    close,
  };
}
