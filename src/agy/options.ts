/** What an agy session and its turns take, and which options go together. */
import { checkAcpOptions } from "../acp/options.js";
import type { AcpPermissionAnswer, AcpPermissionCallback, AcpPermissionRequest } from "../acp/permission.js";
import type { ContinuationOutcome } from "../acp/run.js";
import { invalidOptions } from "../errors.js";
import type {
  AcpMcpServer,
  AgentCallbacks,
  AgentCompactOptions,
  AgentSession,
  AgentSteerOptions,
  AgentTurnOptions,
  RunResult,
} from "../types.js";
import type { AgyProcess, AgyProcessLaunch } from "./process.js";
import type { AgyStepReader } from "./step-reader.js";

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
  onEnd?: (outcome: ContinuationOutcome) => void;
}

export interface CreateAgySessionOptions extends AgyProcessLaunch {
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

export type AgyTurnOptions = AgentTurnOptions & {
  mode?: AgyMode;
};

export type AgyCompactOptions = AgentCompactOptions;

export interface AgySession extends AgentSession {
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

export const invalidAgyOptions = (message: string, code?: string) => invalidOptions("agy", message, code);

/** Refuses options that don't go together. */
export function checkAgyOptions(options: CreateAgySessionOptions): void {
  checkAcpOptions(options, {
    label: "agy",
    invalid: invalidAgyOptions,
    timers: ["interruptGraceMs", "replyQuietMs", "inactivityTimeoutMs", "commandHoldMs", "abandonedCommandHoldMs"],
  });
  if (options.abandonedCommandHoldMs !== undefined && options.commandHoldMs === undefined) {
    throw invalidAgyOptions("abandonedCommandHoldMs requires commandHoldMs");
  }
  if (options.process && (options.isolated || options.ephemeral || options.forkSessionId)) {
    throw invalidAgyOptions("an agy session that keeps no files needs a process of its own");
  }
}
