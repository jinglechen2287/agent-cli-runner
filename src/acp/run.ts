/**
 * One run (a turn, a compaction, a continuation) on a long-lived ACP session:
 * what everyone reads of it, and what alone moves it on. What a run waits on,
 * and how its prompt's answer is read, stays with each provider.
 */
import { callbacksUntil } from "../callbacks.js";
import { withoutUndefined } from "../internal.js";
import { createToolCallLedger, type ToolCallLedger } from "../tool-calls.js";
import { createTurnLife, type TurnControls, type TurnOutcome, type TurnState } from "../turn-life.js";
import type { AgentCallbacks, RunResult } from "../types.js";
import type { TokenUsage } from "../usage.js";
import type { AcpPermissionCallback } from "./permission.js";

/** How a run ended. */
export type ContinuationOutcome = TurnOutcome<RunResult>;

/** Every run ends in one of those two ways, a continuation or not. */
export type RunOutcome = ContinuationOutcome;

/** A `continuation` is output the agent sends by itself, with no turn open. */
export type AcpRunKind = "turn" | "compact" | "continuation";

/** What decides the life of each run, which {@link controlsOf} looks up. */
const CONTROLS = new WeakMap<AcpRun, RunControls>();

/** What moves a run on. */
export interface RunControls extends TurnControls<RunResult> {
  /** Whether another prompt of the run's may go out: not once it is stopped or its end is decided. */
  takesPrompts(): boolean;
  /** Count a prompt of the run's as it goes out. Answers what to call when it is answered. */
  countPrompt(): () => void;
  /** The agent won't answer the prompts the run has out. */
  forgetPrompts(): void;
}

/** `stopped` fires as the run is being stopped, though the agent may still
 * answer the cancelled prompt after that. */
export interface AcpRun<Kind extends AcpRunKind = AcpRunKind> extends TurnState<RunResult> {
  readonly kind: Kind;
  readonly callbacks: AcpRunCallbacks;
  /** Prompts of the run's that the agent has yet to answer. */
  readonly outstanding: number;
  /** Prose of the message still arriving. */
  buffer: string;
  bufferMessageId?: string;
  /** The last whole message with any words in it: the run's answer. */
  lastMessage: string;
  /** Which of its tool calls the host has heard of. */
  readonly reported: ToolCallLedger;
  /** The usage the host was last told of. */
  reportedUsage?: TokenUsage;
  /** Hears how a continuation ended. */
  onEnd?: ((outcome: RunOutcome) => void) | undefined;
}

/** What an ACP run calls of its host. */
export type AcpRunCallbacks = AgentCallbacks & { onPermissionRequest?: AcpPermissionCallback };

/** What a provider keeps of its own beside `Shared`, under names of its own: one
 * of the shared names would overwrite what the shared code goes by. */
export type OwnBeside<Shared, Own> = Own & { readonly [Name in keyof Shared]?: never };

/** What a run that ended well answers its host. A compaction's words are the agent's own. */
export function runResult({ kind, lastMessage }: AcpRun, sessionId: string, usage: TokenUsage | undefined): RunResult {
  return { text: kind === "compact" ? "" : lastMessage, exitCode: 0, sessionId, ...withoutUndefined({ usage }) };
}

/** A run with what a provider keeps of its own in it. */
export function createAcpRun<Kind extends AcpRunKind, Own extends object>(
  kind: Kind,
  given: AcpRunCallbacks,
  own: OwnBeside<AcpRun, Own>,
): AcpRun<Kind> & Own {
  const { turn, controls } = createTurnLife<RunResult>();
  let outstanding = 0;
  // A run can fail before anyone waits on it.
  turn.ended.catch(() => {});
  const runControls: RunControls = Object.assign(controls, {
    takesPrompts: () => !controls.outcome && !turn.interruption,
    countPrompt() {
      outstanding += 1;
      return () => {
        // Given up on, it no longer counts.
        if (outstanding > 0) outstanding -= 1;
      };
    },
    forgetPrompts() {
      outstanding = 0;
    },
  });
  const run = Object.assign(
    {
      kind,
      callbacks: {
        ...callbacksUntil(() => turn.over, given),
        ...withoutUndefined({ onPermissionRequest: given.onPermissionRequest }),
      },
      get over() {
        return turn.over;
      },
      ended: turn.ended,
      stopped: turn.stopped,
      get interruption() {
        return turn.interruption;
      },
      get outstanding() {
        return outstanding;
      },
      buffer: "",
      lastMessage: "",
      reported: createToolCallLedger(),
    },
    own,
  );
  CONTROLS.set(run, runControls);
  return run;
}

/** What moves `run` on. For runs.ts alone: a provider ends a run through its session. */
export function controlsOf(run: AcpRun): RunControls {
  const controls = CONTROLS.get(run);
  if (!controls) throw new Error("not a run that createAcpRun made");
  return controls;
}

/** Call `expired` unless the run ends within `ms`. */
export function graceTimer(run: AcpRun, ms: number, expired: () => void): void {
  const timer = setTimeout(() => {
    if (!run.over) expired();
  }, ms);
  timer.unref?.();
  const clear = (): void => clearTimeout(timer);
  run.ended.then(clear, clear);
}
