/**
 * Ending an OpenCode run: how its prompt's answer is read, and what is let go
 * of with it. Whether the run is over is decided in standing.ts, and carried
 * out here.
 */
import { promptFailure } from "../acp/errors.js";
import { acpFinalUsage } from "../acp/items.js";
import { flushText } from "../acp/output.js";
import { runResult } from "../acp/run.js";
import type { AcpSession } from "../acp/session.js";
import { OpencodeTurnError } from "../errors.js";
import { optionalRecord, optionalString, withoutUndefined } from "../internal.js";
import { createClock } from "../timing.js";
import type { RunResult } from "../types.js";
import type { OpencodeChildren } from "./children.js";
import { opencodeRequestError, opencodeTurnError } from "./client.js";
import type { OpencodeSessionState, Run } from "./run.js";
import {
  nextStep,
  type OpencodeOccasion,
  type OpencodeStanding,
  type OpencodeSteps,
  type OpencodeWait,
} from "./standing.js";
import { openCalls, type OpencodeTools } from "./tools.js";

/** How long a held turn waits, after its last subagent finished, for the
 * parent's reply to start. */
const FIRST_REPLY_MS = 60_000;

/** What an update shows of a turn's work. */
export type OpencodeSign =
  /** A subagent is at work, or the parent's context is. */
  | "work"
  /** The parent has written or done something of its own. */
  | "reply"
  /** A subagent has ended, which wakes the parent for another reply. */
  | "agent-ended";

export interface OpencodeEndings {
  /** Let go of what waits on a run that is ending. */
  letGo(target: Run, current: boolean): void;
  /** End a run that failed. */
  fail(target: Run, error: Error): void;
  promptAnswered(target: Run, response: unknown, error?: unknown): void;
  /** A run showed a sign of work, or a question of its own was asked or
   * answered: a held one waits anew, for what it waits for now. */
  heard(target: Run, sign?: OpencodeSign): void;
}

export interface OpencodeEndingsOptions {
  state: OpencodeSessionState;
  session: Pick<AcpSession<Run>, "finish" | "retire">;
  tools: OpencodeTools;
  children: OpencodeChildren;
  replyQuietMs: number;
  subagentHoldMs: number;
  model: () => string | undefined;
  note: (message: string) => void;
}

function holdTimeoutMessage(ms: number): string {
  const minutes = ms / 60_000;
  const wait = Number.isInteger(minutes) && minutes >= 1 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${ms}ms`;
  return `OpenCode stopped waiting for its subagents after ${wait} with no activity`;
}

export function createOpencodeEndings(options: OpencodeEndingsOptions): OpencodeEndings {
  const {
    state,
    session: { finish, retire },
    tools,
    children,
    replyQuietMs,
    subagentHoldMs,
    model,
    note,
  } = options;

  const waitMs: Readonly<Record<OpencodeWait, number | undefined>> = {
    host: undefined,
    work: subagentHoldMs,
    reply: FIRST_REPLY_MS,
    "reply-end": replyQuietMs,
  };

  const standing = (target: Run): OpencodeStanding => ({
    kind: target.kind,
    awaiting: target.hold?.awaiting,
    get agents() {
      return children.active();
    },
    get tools() {
      return openCalls(target, state.sessionId).length > 0;
    },
    asking: target.permissionCancels.size > 0,
    replied: target.hold?.replied ?? false,
    backgroundShell: target.tools.backgroundShell,
  });
  const next = <Occasion extends OpencodeOccasion>(occasion: Occasion, target: Run): OpencodeSteps[Occasion] =>
    nextStep(occasion, standing(target));

  const result = (target: Run, response: Record<string, unknown> | undefined): RunResult => {
    // A usage_update describes the latest model request, while the prompt's
    // answer totals the turn: the snapshot stays as sent, and the totals
    // stand in only when the turn sent none and compacted nothing.
    const totals =
      target.usage || target.compacted
        ? undefined
        : acpFinalUsage(undefined, response?.usage, model(), { addThoughtTokens: true });
    return runResult(target, state.sessionId, target.usage ?? totals);
  };

  /** End a run that failed. What it left running would report into the next
   * turn, so the process is retired along with it. */
  const fail = (target: Run, error: Error): void => {
    // Too late to count: what runs now is another run's.
    if (target.over) return;
    const end = next("failed", target) === "settle" ? finish : retire;
    children.interrupt();
    end(target, { error });
  };

  /** Fail a held turn whose subagents or post-subagent tools went silent for `subagentHoldMs`,
   * rather than resolving silently with stale pre-subagent text. */
  const timeoutHold = (target: Run): void => {
    flushText(target);
    const open = openCalls(target, state.sessionId);
    const reasons = [...children.describeActive(), ...(open.length ? [`open parent tools: ${open.join(", ")}`] : [])];
    children.interrupt();
    retire(target, {
      error: opencodeTurnError(holdTimeoutMessage(subagentHoldMs), {
        code: "subagent_timeout",
        ...(target.lastMessage ? { text: target.lastMessage } : {}),
      }),
    });
    note(`OpenCode held turn timed out (${reasons.join("; ") || "no active hold items"})`);
  };

  /** The run's prompt answered: decide how the run ends. */
  const promptAnswered = (target: Run, response: unknown, error?: unknown): void => {
    if (target.over) return;
    flushText(target);
    const failure = promptFailure(
      target,
      { response, error },
      {
        label: "OpenCode",
        create: opencodeTurnError,
        toError: (given) => opencodeRequestError(given, "OpenCode prompt failed"),
        // OpenCode stops the turn when a permission is rejected: the turn the
        // host declined ends as a turn, not a failure.
        endsWell: (stopReason) =>
          stopReason === "end_turn" || (stopReason === "cancelled" && target.rejectedPermission),
      },
    );
    if (failure) {
      fail(target, failure);
      return;
    }
    const record = optionalRecord(response) ?? {};
    if (target.compactionFailed !== undefined && target.kind === "compact") {
      fail(
        target,
        new OpencodeTurnError(`OpenCode did not compact the session: ${target.compactionFailed || "no reason given"}`, {
          code: "compaction_failed",
          ...withoutUndefined({ stopReason: optionalString(record.stopReason) }),
        }),
      );
      return;
    }
    const step = next("answered", target);
    if (step === "hold") {
      hold(target, record);
      return;
    }
    const end = step === "settle" ? finish : retire;
    end(target, { result: result(target, record) });
  };

  /** Keep a turn open for its subagents. `answer`: its prompt's, which it ends with. */
  const hold = (target: Run, answer: Record<string, unknown>): void => {
    target.hold = { awaiting: "work", replied: false, clock: createClock(() => waitPassed(target, answer)) };
    heard(target);
  };

  const heard = (target: Run, sign?: OpencodeSign): void => {
    const held = target.hold;
    if (!held) return;
    if (sign === "reply" || sign === "agent-ended") held.replied = sign === "reply";
    held.awaiting = next("heard", target);
    const ms = waitMs[held.awaiting];
    if (ms === undefined) held.clock.stop();
    else held.clock.start(ms);
  };

  const waitPassed = (target: Run, answer: Record<string, unknown>): void => {
    if (next("silent", target) === "time-out") {
      timeoutHold(target);
      return;
    }
    flushText(target);
    children.interrupt();
    retire(target, { result: result(target, answer) });
  };

  const letGo = (target: Run, current: boolean): void => {
    target.hold?.clock.stop();
    // What is still heard of the run starts no other wait.
    delete target.hold;
    if (!current) return;
    for (const held of children.endTurn()) tools.releaseHeld(target, held);
  };

  return { letGo, fail, promptAnswered, heard };
}
