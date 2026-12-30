/**
 * How an agy prompt really ended, read from agy's step log: agy answers
 * `end_turn` even when the model's API failed, and only the log says so. agy
 * writes the last step a moment after it answers, so reading waits for it.
 */
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage, isRecord } from "../internal.js";
import { sleep } from "../timing.js";
import {
  AGY_ERROR_STEP_TYPE,
  AGY_PLANNER_RESPONSE_STEP_TYPE,
  AGY_TOOL_CALL_STEP_TYPE,
  classifyAgyTurnOutcome,
  hasAgyWarningBanner,
  type AgyLastStep,
  type AgyTurnOutcome,
} from "./outcome.js";
import { isAgyId, literalPath } from "./paths.js";
import {
  hostStepReader,
  loadNodeSqliteStepReader,
  type AgyStepReader,
  type StepLogReader,
  type StepRead,
} from "./step-reader.js";

/** Backoff delays while waiting for agy's WAL step 17 commit after end_turn. */
const OUTCOME_POLL_DELAYS_MS: readonly number[] = [25, 50, 100, 200, 400];
/** Backoff delays when reading the initial step index before a prompt hits a transient lock. */
const STEP_INDEX_RETRY_DELAYS_MS: readonly number[] = [50, 100];

export interface AgyPromptEnd {
  /** How the prompt failed, when it did. */
  outcome?: AgyTurnOutcome;
  /** The log shows the model answering, so a warning in the text is only quoted. */
  clean: boolean;
}

export interface AgyStepLog {
  /** False when nothing reads it: outcomes then come from the stop reason, and
   * from a warning of agy's that ends the text. */
  readonly available: boolean;
  /** The newest step before a prompt, or undefined when it can't be told.
   * `stopped` gives up on it. */
  lastIndex(stopped: AbortSignal): Promise<number | undefined>;
  /** Whether the newest step after `index` ends a reply, as far as can be told. */
  replied(index: number | undefined): Promise<boolean>;
  /** How a prompt ended, or undefined when `stopped` first. */
  promptEnd(
    prompt: { stopReason: string; index: number | undefined; said: string; compact: boolean },
    stopped: AbortSignal,
  ): Promise<AgyPromptEnd | undefined>;
}

export interface AgyStepLogOptions {
  root: string;
  /** Replaces the `node:sqlite` reader; null reads no log. */
  reader: AgyStepReader | null | undefined;
  /** Overrides how long to wait between reads. */
  pollDelaysMs: readonly number[] | undefined;
  diagnose: (message: string) => void;
}

/** Load what reads agy's log. Answers a function that opens the log of a session. */
export async function loadAgyStepLog(options: AgyStepLogOptions): Promise<(sessionId: () => string) => AgyStepLog> {
  const { root, diagnose } = options;
  const pollDelaysMs = options.pollDelaysMs ?? OUTCOME_POLL_DELAYS_MS;
  const indexDelaysMs = options.pollDelaysMs?.slice(0, STEP_INDEX_RETRY_DELAYS_MS.length) ?? STEP_INDEX_RETRY_DELAYS_MS;
  const { reader: given } = options;
  const reader: StepLogReader | undefined = given
    ? hostStepReader(given)
    : given === null
      ? undefined
      : await loadNodeSqliteStepReader();
  // A host that passes null knows already.
  if (!reader && given !== null) {
    diagnose(
      "can't read agy's step log without node:sqlite; a failed turn only shows in agy's stop reason or a warning at the end of its text",
    );
  }
  const noted = <Found>(op: keyof StepLogReader, read: StepRead<Found>): StepRead<Found> => {
    if (read.kind === "failed") diagnose(`step log ${op} failed: ${errorMessage(read.error)}`);
    return read;
  };

  return (sessionId) => {
    const newestAfter = async (index: number): Promise<StepRead<AgyLastStep>> => {
      const path = await literalPath(root, ["conversations", `${sessionId()}.db`]);
      return path && reader ? noted("lastStepAfter", await reader.lastStepAfter(path, index)) : { kind: "none" };
    };

    /** The prompt's last step, waiting for agy to write it. A step that can't be
     * the last one, or a warning the log has yet to confirm, is worth waiting on.
     * `unread`: a read on the way failed. Undefined when `stopped` first. */
    const settledStep = async (
      index: number,
      warned: boolean,
      compact: boolean,
      stopped: AbortSignal,
    ): Promise<{ step?: AgyLastStep; unread: boolean } | undefined> => {
      const seen: { step?: AgyLastStep; unread: boolean } = { unread: false };
      const look = async (): Promise<AgyLastStep | undefined> => {
        const read = await newestAfter(index);
        if (read.kind === "found") seen.step = read.found;
        else if (read.kind === "failed") seen.unread = true;
        return seen.step;
      };
      const first = await look();
      const unfinished = first === undefined || (!compact && first.type === AGY_TOOL_CALL_STEP_TYPE);
      if (first?.type === AGY_ERROR_STEP_TYPE || !(warned || unfinished)) return seen;
      const startedAt = Date.now();
      for (const [attempt, delayMs] of pollDelaysMs.entries()) {
        if (!(await sleep(delayMs, stopped, { unref: true }))) return undefined;
        const step = await look();
        if (step?.type === AGY_ERROR_STEP_TYPE) {
          diagnose(`step 17 appeared after ${attempt + 1} poll(s) (${Date.now() - startedAt}ms)`);
          return seen;
        }
        if (!warned && step?.type === AGY_PLANNER_RESPONSE_STEP_TYPE) return seen;
      }
      return seen;
    };

    return {
      available: reader !== undefined,
      async lastIndex(stopped) {
        if (!reader || !isAgyId(sessionId())) return undefined;
        const folder = join(root, "conversations");
        const path = join(folder, `${sessionId()}.db`);
        try {
          // Neither may lead out of agy's own data.
          for (const part of [folder, path]) if ((await lstat(part)).isSymbolicLink()) return undefined;
        } catch (error) {
          // Nothing there yet: the prompt creates the log.
          return isRecord(error) && error.code === "ENOENT" ? -1 : undefined;
        }
        for (const delayMs of [0, ...indexDelaysMs]) {
          if (delayMs > 0 && !(await sleep(delayMs, stopped, { unref: true }))) return undefined;
          const read = noted("lastIndex", await reader.lastIndex(path));
          if (read.kind === "found") return read.found;
        }
        diagnose("could not read step log index before prompt");
        return undefined;
      },
      async replied(index) {
        // Without the step it began after, the log can't tell this prompt's from
        // earlier ones, and never will: as without a log, its words have to do.
        if (!reader || index === undefined) return true;
        const read = await newestAfter(index);
        return (
          read.kind === "found" &&
          (read.found.type === AGY_PLANNER_RESPONSE_STEP_TYPE || read.found.type === AGY_ERROR_STEP_TYPE)
        );
      },
      async promptEnd({ stopReason, index, said, compact }, stopped) {
        const seen =
          reader && index !== undefined
            ? await settledStep(index, hasAgyWarningBanner(said), compact, stopped)
            : undefined;
        if (stopped.aborted) return undefined;
        const step = seen?.step;
        const clean = step?.type === AGY_PLANNER_RESPONSE_STEP_TYPE;
        // With a log to read, the warning in the text counts only when that shows
        // no reply, and either couldn't be read or ends on a step that ends no
        // turn, such as a tool call (132) or a system step (101).
        const corroborated = seen !== undefined && !clean && (seen.unread || step !== undefined);
        // Without a reader the warning is the only sign of a failure there is. A
        // reply that ends by quoting one fails too, which loses less than taking
        // a failed turn for a good one. Whether a compaction failed is told in
        // context.ts, which also knows what agy said of it.
        const unchecked = reader === undefined && !compact;
        const outcome = classifyAgyTurnOutcome(
          stopReason,
          step,
          new Date(),
          corroborated || unchecked ? said : undefined,
        );
        if (outcome?.source === "warning-text") {
          diagnose(`classified turn outcome from streamed warning banner (${outcome.error.kind})`);
        }
        return { clean, ...(outcome ? { outcome } : {}) };
      },
    };
  };
}
