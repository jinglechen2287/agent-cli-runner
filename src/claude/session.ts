import { randomUUID } from "node:crypto";
import { assertAdmissible } from "../admission.js";
import { callbacksUntil } from "../callbacks.js";
import { AbortError, ProviderTurnError, runnerFailure, SteerRejectedError } from "../errors.js";
import { resolveExecutable } from "../executable.js";
import { missingCli } from "../process.js";
import { limitsOf, type RunLimits } from "../run-limits.js";
import { createSessionLife, type SessionLife } from "../session-life.js";
import { refuseUnsupportedSessionOptions } from "../supported-options.js";
import type { AgentCompactOptions, AgentSession, AgentSteerOptions, AgentTurnOptions, RunResult } from "../types.js";
import { createClaudeConnection, type ClaudeConnection } from "./connection.js";
import { claudeElicitationHandler } from "./elicitation.js";
import { createClaudeEndings } from "./endings.js";
import { userMessage } from "./input.js";
import { createClaudeMcpStatus } from "./mcp-status.js";
import { createClaudeTurnReader } from "./messages.js";
import {
  claudeSessionQueryOptions,
  snapshotClaudeSessionOptions,
  validateClaudeSessionOptions,
  type ClaudeQuery,
  type ClaudeSessionTurnOptions,
  type CreateClaudeSessionOptions,
} from "./options.js";
import { claudeSessionKey, claudeSessions } from "./registry.js";
import { loadClaudeSdk } from "./sdk.js";
import { isTurnMessage } from "./stream.js";
import { createClaudeTurn, type ClaudeTurn } from "./turn.js";
import { createClaudeSessionState } from "./usage.js";
import { claudeStartFailure } from "./version.js";

export type { ClaudeSessionTurnOptions } from "./options.js";

/** `instructions` goes after Claude Code's `/compact`, as a user would type it. */
export type ClaudeSessionCompactOptions = AgentCompactOptions;

export type ClaudeSessionSteerOptions = AgentSteerOptions;

export interface ClaudeSession extends AgentSession {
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

/** Why the running turn takes no more input, or undefined when it does. */
function steerRefusal(turn: ClaudeTurn): string | undefined {
  if (turn.interruption) return "Claude turn is being interrupted";
  if (turn.compact) return "Claude is compacting the conversation";
  // Past its result the turn is wrapping up or only waiting on subagents;
  // a steer now would wake the CLI into a turn nobody is waiting for.
  if (turn.translator.progress.resultSeen) return "Claude turn is already finishing";
  return undefined;
}

/** What a session is doing, which its CLI's questions and other sessions on its conversation go by. */
interface ClaudeSessionWork {
  opening: boolean;
  active: ClaudeTurn | undefined;
}

/** A session whose CLI has been started. */
interface OpenedClaudeSession {
  /** No longer shared with the caller. */
  options: CreateClaudeSessionOptions;
  sessionId: string;
  work: ClaudeSessionWork;
  life: SessionLife;
  connection: ClaudeConnection;
  runtime: ClaudeQuery;
  /** Refuse a turn while the session is closed or has one running, while a
   * delete holds the conversation, or while another session on it runs a turn. */
  assertFree(): void;
}

/** Start a long-lived Claude Code session over the Agent SDK. Turns run one at
 * a time through {@link ClaudeSession.runTurn}; the CLI process stays up
 * between them. A CLI that fails as it starts fails the first turn. */
export async function createClaudeSession(given: CreateClaudeSessionOptions): Promise<ClaudeSession> {
  refuseUnsupportedSessionOptions("claude", given);
  const options = snapshotClaudeSessionOptions(given);
  validateClaudeSessionOptions(options);
  const { cwd, signal, env = process.env } = options;
  if (signal?.aborted) throw new AbortError();
  const { executablePath: named = "claude", spawnFn } = options;
  // A host's own spawn may know a CLI that isn't on this machine.
  const executablePath = resolveExecutable(named, env, { cwd }) ?? (spawnFn && named);
  if (!executablePath) throw missingCli("claude", cwd);
  const sessionId = options.resumeSessionId || options.newSessionId || randomUUID();
  const work: ClaudeSessionWork = { opening: true, active: undefined };
  let connection: ClaudeConnection | undefined;
  /** Stop the CLI, and let go of the conversation once it is gone. */
  const putAway = async (): Promise<void> => {
    try {
      await connection?.stop();
    } finally {
      untrack();
    }
  };
  const life = createSessionLife({
    name: "Claude session",
    busy: () => work.opening || work.active !== undefined,
    shut({ reason }) {
      const turn = work.active;
      work.active = undefined;
      turn?.end({ error: turn.interruption ?? reason });
      // Before the CLI is gone, so that the host can resume the conversation at
      // once: the new session waits for this one.
      life.tell(reason);
      return putAway();
    },
  });
  const key = claudeSessionKey(sessionId);
  // Before the CLI starts, so that it opens no session that is being deleted.
  const untrack = claudeSessions.register(key, life.handle);
  let runtime: ClaudeQuery;
  try {
    if (options.resumeSessionId) await claudeSessions.vacated(key, { own: life.handle, signal });
    const queryFn = options.queryFn ?? (await loadClaudeSdk()).query;
    if (signal?.aborted) throw new AbortError();
    connection = createClaudeConnection({
      queryFn,
      cwd,
      spawnFn: options.spawnFn,
      queryOptions: (spawn) => ({
        ...claudeSessionQueryOptions(options, sessionId, executablePath, spawn),
        ...(options.isolated ? {} : { onElicitation: claudeElicitationHandler(() => work.active) }),
      }),
      onStderr: (text) => work.active?.callbacks.onStderr?.(text),
      // A host that starts the CLI its own way may not have this one at all.
      ...(options.spawnFn || options.queryFn
        ? {}
        : {
            explainExit: (exit, stopped) => claudeStartFailure(exit, { executablePath, cwd, env }, stopped),
          }),
    });
    runtime = connection.start();
  } catch (error) {
    await putAway();
    throw error;
  }
  work.opening = false;
  const assertFree = (): void => {
    life.assertFree(work.active);
    claudeSessions.assertFree(key, life.handle);
  };
  // At once, so that the host can start a turn before any of the CLI's output has been read.
  return claudeSession({ options, sessionId, work, life, connection, runtime, assertFree });
}

/** The session as the host drives it. */
function claudeSession(opened: OpenedClaudeSession): ClaudeSession {
  const { options, sessionId, work, life, connection, runtime, assertFree } = opened;
  /** Some `result` of this process named its prompt, so one that names none
   * is never a turn's own. */
  let cliEchoesPromptUuid = false;
  /** Carried across turns: the qualified model and the windows results reported. */
  const sessionState = createClaudeSessionState();
  /** Why the CLI never ran, if it didn't. Every turn fails with this itself:
   * there was no session that could have closed. */
  let neverRan: Error | undefined;
  const closeBecause = (reason: string, how?: { byHost: boolean }): Promise<void> =>
    life.close(new ProviderTurnError("claude", reason, { code: "session_closed" }), how);
  const mcpStatus = createClaudeMcpStatus(runtime, () => work.active);
  const endings = createClaudeEndings({
    runtime,
    session: sessionState,
    graces: options,
    active: () => work.active,
    release: () => {
      work.active = undefined;
    },
    closeBecause: (reason) => void closeBecause(reason),
    failed: (error) => void life.close(runnerFailure("claude", "the end of a Claude turn", error)),
  });

  const handleTurnMessage = (turn: ClaudeTurn, message: unknown): void => {
    turn.translator.handle(message);
    if (turn.translator.echoedPromptUuid) cliEchoesPromptUuid = true;
    endings.check(turn);
  };

  connection.listen({
    message(message) {
      if (work.active) handleTurnMessage(work.active, message);
      else if (isTurnMessage(message)) void closeBecause("Claude produced output outside a turn");
    },
    end(error, started) {
      if (!started) neverRan = error;
      void life.close(error);
    },
  });

  const startTurn = (turnOptions: AgentTurnOptions & RunLimits, compact: boolean): Promise<RunResult> => {
    const limits = limitsOf(turnOptions);
    try {
      if (neverRan) throw neverRan;
      assertAdmissible("claude", compact ? "compaction" : "turn", turnOptions, assertFree);
    } catch (error) {
      return Promise.reject(error);
    }
    // Stamped so the turn's result can be told apart from one the CLI
    // writes for something else — a task an earlier process left running.
    const promptUuid = randomUUID();
    const message = userMessage(turnOptions.prompt, promptUuid);
    const callbacks = callbacksUntil(() => turn.over, turnOptions);
    const turn = createClaudeTurn({
      translator: createClaudeTurnReader(callbacks, {
        promptUuid,
        cliEchoesPromptUuid,
        session: sessionState,
        compact,
        sessionId,
        onMcpServers: mcpStatus.fromInit,
      }),
      callbacks,
      compact,
      limits,
      // A steer that is still unread goes too, or it would follow the interrupt.
      onInterrupt: (error) => endings.stop(turn, error, connection.withdraw().includes(message)),
      onSettle: mcpStatus.stopPoll,
      onSilence: () => endings.silent(turn),
      onGraceOver: () => void closeBecause("Claude did not stop after an interrupt"),
    });
    work.active = turn;
    connection.send(message);
    turn.watchLimits();
    // After the prompt: a callback that steers queues behind it.
    callbacks.onSessionId?.(sessionId);
    mcpStatus.turnStarted();
    return turn.ended;
  };

  return {
    sessionId,
    cwd: options.cwd,
    get closed() {
      return life.closed;
    },
    runTurn: (turnOptions) => startTurn(turnOptions, false),
    compact({ instructions, ...turnOptions } = {}) {
      const focus = instructions?.trim();
      return startTurn({ ...turnOptions, prompt: focus ? `/compact ${focus}` : "/compact" }, true);
    },
    async steer({ prompt }) {
      if (life.closed) throw new SteerRejectedError("Claude session is closed");
      const turn = work.active;
      if (!turn) throw new SteerRejectedError("Claude session has no active turn");
      const refusal = steerRefusal(turn);
      if (refusal) throw new SteerRejectedError(refusal);
      const uuid = randomUUID();
      turn.translator.expectUserMessage(uuid);
      // Read between tool rounds of the running turn, not held until it ends.
      connection.send(userMessage(prompt, uuid, "next"));
    },
    onClose: life.onClose,
    close: () => closeBecause("Claude session closed", { byHost: true }),
  };
}
