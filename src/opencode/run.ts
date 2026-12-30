/** One run on an OpenCode session (a turn or a compaction), and what the parts of a session share. */
import { createAcpRun, type AcpRun } from "../acp/run.js";
import type { AcpState } from "../acp/session.js";
import type { Clock } from "../timing.js";
import type { TokenUsage } from "../usage.js";
import type { OpencodeWait } from "./standing.js";
import { newTurnTools, type OpencodeTurnTools } from "./tools.js";

export type OpencodeSessionState = AcpState<Run>;

export type RunKind = "turn" | "compact";

/** What keeps a turn open once its prompt has answered. endings.ts alone writes it. */
export interface OpencodeHold {
  /** Runs for as long as the turn may wait for `awaiting`. */
  readonly clock: Clock;
  awaiting: OpencodeWait;
  /** The parent has written or done something since the last subagent ended. */
  replied: boolean;
}

export interface Run extends AcpRun<RunKind> {
  tools: OpencodeTurnTools;
  /** The turn is held for subagents that outlive its prompt. */
  hold?: OpencodeHold;
  /** Permission requests currently awaiting the host's answer during this turn, keyed by RPC
   * request id so `$/cancel_request` can withdraw one. */
  permissionCancels: Map<number | string, AbortController>;
  /** OpenCode reported the compaction this run asked for as failed. */
  compactionFailed?: string;
  /** The runner answered one of OpenCode's requests with a reject option,
   * which makes OpenCode stop the whole turn. */
  rejectedPermission: boolean;
  /** The latest size of the context, unless a compaction has replaced it since. */
  usage?: TokenUsage;
  /** The context was compacted, so the prompt's totals count more than is left. */
  compacted: boolean;
  /** The compactions the host has heard of, by id. */
  compactions: Map<string, "started" | "over">;
}

export function newRun(kind: RunKind, callbacks: Run["callbacks"]): Run {
  return createAcpRun(kind, callbacks, {
    tools: newTurnTools(),
    permissionCancels: new Map(),
    rejectedPermission: false,
    compacted: false,
    compactions: new Map(),
  });
}
