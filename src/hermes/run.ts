/** One run on a Hermes session (a turn, a compaction, a continuation), and what the parts of a session share. */
import type { AcpToolCall } from "../acp/items.js";
import { createAcpRun, type AcpRun, type AcpRunKind } from "../acp/run.js";
import type { AcpState } from "../acp/session.js";
import type { Deferred } from "../timing.js";
import type { TokenUsage } from "../usage.js";
import type { HermesContext, HermesUsageTotals } from "./items.js";

/** What the parts of a Hermes session share beside what every ACP session has. */
export interface HermesOwnState {
  /** The conversation is being opened, or its settings applied: replayed
   * history is dropped, and approvals go to the session's callback. */
  settingUp: boolean;
  lastContext: HermesContext | undefined;
  /** Hermes's running totals after the last prompt; undefined until known. A
   * new session's start at zero; a resumed or forked one's are unknown until
   * its first prompt reports them. */
  totals: HermesUsageTotals | undefined;
}

export type HermesSessionState = AcpState<Run, HermesOwnState>;

/** A prompt Hermes has yet to answer. */
export interface HermesPrompt {
  answered: Deferred<void>;
  /** Settles once its cancel was answered, or its time to be is up. Undefined until it is cancelled. */
  cancelled?: Promise<void>;
  /** Fires once it is answered or cancelled, which ends what Hermes asked for it. */
  questionsOver: AbortController;
}

export interface Run extends AcpRun {
  /** The prompt is a slash command, whose reply carries no message id. */
  slash: boolean;
  /** Every piece of text, notices included, for an error's message. */
  said: string;
  /** Its tool calls that have not ended, as Hermes has described them so far. */
  calls: Map<string, AcpToolCall>;
  pendingAsks: number;
  /** Text steers asked for: sent as the turn's next prompt once the cancelled
   * one answers. */
  steer?: { text: string; sent: Deferred<void> };
  /** The run's `session/prompt` that has yet to answer. */
  prompt?: HermesPrompt;
  usage?: TokenUsage;
  /** Context occupancy when the run started, for a compaction's `preTokens`. */
  contextBefore?: number;
  /** The context Hermes reported during the current prompt, if it did. */
  promptContext?: HermesContext;
}

export function newRun(kind: AcpRunKind, callbacks: Run["callbacks"]): Run {
  return createAcpRun(kind, callbacks, {
    slash: false,
    said: "",
    calls: new Map(),
    pendingAsks: 0,
  });
}
