/** A Hermes run's prompts: sending and cancelling them, reading their answers, and ending the run. */
import { stoppedShort } from "../acp/errors.js";
import { flushText } from "../acp/output.js";
import { runResult } from "../acp/run.js";
import type { AcpSession } from "../acp/session.js";
import { HermesTurnError, SteerRejectedError } from "../errors.js";
import { isRecord, optionalString } from "../internal.js";
import type { JsonRpcClient } from "../jsonrpc-process.js";
import { createClock, createDeferred, settledWithin } from "../timing.js";
import type { RunResult } from "../types.js";
import type { TokenUsage } from "../usage.js";
import { hermesRequestError } from "./client.js";
import { hermesTurnUsage, hermesUsageTotals } from "./items.js";
import type { HermesPrompt, HermesSessionState, Run } from "./run.js";

/** A `/compress` reply that says nothing was compressed ("No changes from
 * compression: N messages …"). */
const NOTHING_COMPRESSED = /^No changes from compression\b|nothing to compress/i;

/** How long a continuation waits for a tool call Hermes says nothing more of.
 * Its end may have been lost, and the next turn waits for the continuation. */
const OPEN_CALL_LIMIT_MS = 10 * 60_000;

export interface HermesPrompts {
  /** Send a prompt of the run's. */
  send(target: Run, prompt: ReadonlyArray<Record<string, unknown>>): void;
  /** Cancel the run's prompt, once, and wait for Hermes to answer. If it doesn't
   * within the grace period, stop the viewer and fail the run with `cancel_unconfirmed`. */
  cancel(target: Run): Promise<void>;
  /** Let go of what waits on a run that is ending. */
  letGo(target: Run, current: boolean): void;
  /** A continuation ends once nothing is pending and Hermes has gone quiet: start that wait again. */
  armQuiet(target: Run): void;
}

export interface HermesPromptsOptions {
  state: HermesSessionState;
  client: JsonRpcClient;
  session: Pick<AcpSession<Run>, "finish" | "requestClose" | "sendPrompt">;
  interruptGraceMs: number;
  replyQuietMs: number;
  model: () => string | undefined;
}

export function createHermesPrompts(options: HermesPromptsOptions): HermesPrompts {
  const {
    state,
    client,
    session: { finish, requestClose, sendPrompt },
    interruptGraceMs,
    replyQuietMs,
    model,
  } = options;
  /** How long Hermes has said nothing. */
  let silentMs = 0;
  const quiet = createClock(() => {
    const target = state.run;
    if (!target) return;
    silentMs += replyQuietMs;
    if (target.pendingAsks > 0 || (target.calls.size > 0 && silentMs < OPEN_CALL_LIMIT_MS)) {
      quiet.start(replyQuietMs);
      return;
    }
    flushText(target);
    finish(target, { result: result(target, target.usage) });
  });

  const letGo = (target: Run, current: boolean): void => {
    if (current) quiet.stop();
    // It never went out, so the host can send it as the next turn.
    target.steer?.sent.reject(new SteerRejectedError("The Hermes turn ended before the steer was sent"));
  };

  const result = (target: Run, usage: TokenUsage | undefined): RunResult => runResult(target, state.sessionId, usage);

  const armQuiet = (target: Run): void => {
    if (target.kind !== "continuation" || state.run !== target) return;
    silentMs = 0;
    quiet.start(replyQuietMs);
  };

  /** A `/compress` prompt was answered: decide whether it compacted anything. */
  const compactAnswered = (target: Run, stopReason: string): void => {
    const reply = target.lastMessage.trim();
    if (!reply || NOTHING_COMPRESSED.test(reply)) {
      compactFailed(target, reply || "Hermes compressed nothing", { stopReason, text: reply });
      return;
    }
    const before = target.contextBefore;
    const after = target.usage?.contextTokens;
    target.callbacks.onCompaction?.({
      trigger: "manual",
      ...(before !== undefined ? { preTokens: before } : {}),
      ...(after !== undefined && after !== before ? { postTokens: after } : {}),
    });
    finish(target, { result: result(target, target.usage) });
  };

  const compactFailed = (
    target: Run,
    reason: string,
    details: { stopReason?: string; text?: string; cause?: Error },
  ): void => {
    target.callbacks.onCompactionFailed?.({ trigger: "manual", error: reason });
    finish(target, {
      error: new HermesTurnError(`Hermes did not compact the session: ${reason}`, {
        code: "compaction_failed",
        sessionId: state.sessionId,
        ...details,
      }),
    });
  };

  /** The run's prompt answered: send the steer that replaced it, or decide how the run ends. */
  const promptAnswered = (target: Run, response: unknown, error?: unknown): void => {
    target.prompt?.questionsOver.abort();
    target.prompt?.answered.resolve();
    delete target.prompt;
    if (target.over) return;
    flushText(target);
    const record = isRecord(response) ? response : {};
    const current = hermesUsageTotals(record.usage);
    // Only a context reported during this prompt says what it read.
    const usage = hermesTurnUsage(current, state.totals, target.promptContext, model()) ?? target.usage;
    if (current) state.totals = current;
    const failure =
      error === undefined
        ? undefined
        : hermesRequestError(error, "Hermes prompt failed", {
            phase: "prompt",
            sessionId: state.sessionId,
            text: target.lastMessage || target.said,
          });
    // A turn whose outcome is unknown may have run: that outranks the reason
    // it was being stopped for.
    if (failure instanceof HermesTurnError && failure.code === "turn_outcome_unknown") {
      finish(target, { error: failure });
      return;
    }
    if (target.interruption) {
      // The cancel landed: the turn stops with the reason it was stopped for.
      finish(target, { error: target.interruption });
      return;
    }
    if (failure !== undefined) {
      if (target.kind === "compact") compactFailed(target, failure.message, { cause: failure });
      else finish(target, { error: failure });
      return;
    }
    if (target.steer !== undefined) {
      const { text, sent } = target.steer;
      delete target.steer;
      // The replacement is a prompt of its own: its reply is the turn's text.
      target.lastMessage = "";
      target.said = "";
      send(target, [{ type: "text", text }]);
      sent.resolve();
      return;
    }
    const stopReason = optionalString(record.stopReason) ?? "";
    if (target.kind === "compact" && stopReason !== "end_turn") {
      compactFailed(target, `Hermes stopped it: ${stopReason || "no stop reason"}`, {
        stopReason,
        text: target.lastMessage.trim(),
      });
    } else if (stopReason !== "end_turn") {
      finish(target, {
        error: stoppedShort(
          "Hermes",
          stopReason,
          (target.lastMessage || target.said).trim(),
          (message, given) => new HermesTurnError(message, { ...given, sessionId: state.sessionId }),
        ),
      });
    } else if (target.kind === "compact") {
      compactAnswered(target, stopReason);
    } else {
      finish(target, { result: result(target, usage) });
    }
  };

  const send = (target: Run, prompt: ReadonlyArray<Record<string, unknown>>): void => {
    target.prompt = { answered: createDeferred<void>(), questionsOver: new AbortController() };
    target.slash = (optionalString(prompt[0]?.text) ?? "").trimStart().startsWith("/");
    delete target.promptContext;
    sendPrompt(target, prompt, (response, error) => promptAnswered(target, response, error));
  };

  const cancel = async (target: Run): Promise<void> => {
    const { prompt } = target;
    if (!prompt) return;
    prompt.cancelled ??= cancelled(target, prompt);
    await prompt.cancelled;
  };

  const cancelled = async (target: Run, prompt: HermesPrompt): Promise<void> => {
    prompt.questionsOver.abort();
    client.notify("session/cancel", { sessionId: state.sessionId });
    await settledWithin(prompt.answered.promise, interruptGraceMs);
    if (prompt.answered.settled || target.over) return;
    requestClose(
      new HermesTurnError(
        `Hermes did not confirm the cancel within ${interruptGraceMs}ms; the viewer was stopped, and the turn may still run on the gateway`,
        {
          code: "cancel_unconfirmed",
          sessionId: state.sessionId,
          ...(target.interruption ? { cause: target.interruption } : {}),
        },
      ),
    );
  };

  return { send, cancel, letGo, armQuiet };
}
