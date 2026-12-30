/**
 * Conducts an agy run, from its prompt to its end. What a prompt came to is
 * read in prompts.ts, what is over is decided in standing.ts, and waits.ts says
 * when a wait has passed. What follows from each happens here: a prompt sent
 * again or let go of, a run held or ended, or its session closed. No other part
 * does any of that.
 */
import { runResult, type RunOutcome } from "../acp/run.js";
import type { AcpSession } from "../acp/session.js";
import { AgyTurnError, SteerOutcomeUnknownError, TimeoutError } from "../errors.js";
import { createDeferred } from "../timing.js";
import type { RunResult } from "../types.js";
import { agyRequestError } from "./client.js";
import type { AgyContext } from "./context.js";
import { workspaceUntouched } from "./files.js";
import type { AgyPrompts, PromptBlocks, PromptOutcome } from "./prompts.js";
import { flush, isCurrent, unchangedSince, type AgyOwnState, type PromptStart, type Run } from "./run.js";
import { createNextStep, type AgyQuiet, type AgySteps } from "./standing.js";
import type { AgySubagents } from "./subagents/subagents.js";
import type { AgyTools } from "./tools.js";
import { createAgyWaits, type AgyWait, type AgyWaitLimits } from "./waits.js";

/** What an update shows of agy at work. */
export type AgySign =
  /** Output of the model's, or of a tool it waits for. */
  | "output"
  /** Background work that moved on by itself, not the model. */
  | "background"
  /** agy measured the context, which it does as a reply closes. */
  | "measured";

export interface AgyConductor {
  /** Send a run's own prompt. */
  begin(run: Run, prompt: PromptBlocks): Promise<void>;
  /** Send more input. Settles when agy takes or refuses it. */
  steer(run: Run, prompt: PromptBlocks): Promise<void>;
  /** agy sent something, which `takeIn` takes in. What the run waits for follows from how it stands after that. */
  heard(run: Run, sign: AgySign | undefined, takeIn: () => void): void;
  /** The host answered a question of the run's, which held it open. */
  questionAnswered(run: Run): void;
  /** A turn takes over from a continuation, which ends with what it has. */
  takenOver(run: Run): void;
  /** A run has ended: tell the host what else ended with it. */
  tellRest(run: Run, outcome: RunOutcome): void;
  /** End every wait, as the run they are for ends. */
  stop(): void;
}

export interface AgyConductorOptions {
  session: AcpSession<Run, AgyOwnState>;
  tools: AgyTools;
  agents: AgySubagents;
  context: AgyContext;
  prompts: AgyPrompts;
  /** How long the run waits for each thing agy doesn't say. */
  limits: AgyWaitLimits;
  /** An isolated run's temp folder, which it must leave as it was. */
  isolatedCwd: string | undefined;
  /** The prompt's text as agy gets it. */
  formatPrompt: (prompt: string) => string;
  diagnose: (message: string) => void;
}

export function createAgyConductor(options: AgyConductorOptions): AgyConductor {
  const { session, tools, agents, context, prompts, limits, isolatedCwd, formatPrompt, diagnose } = options;
  const { inactivityTimeoutMs, abandonedCommandHoldMs } = limits;
  const { state } = session;

  const waits = createAgyWaits({
    limits,
    abandoned: () => state.run !== undefined && tools.abandoned(state.run.tools),
    passed(wait) {
      const { run } = state;
      // Nobody waits on what follows. Failing at it ends the run, and the session
      // with it, since what agy was about to do is not known.
      if (run)
        waitPassed(run, wait).catch((error: unknown) =>
          session.retire(run, { error: agyRequestError(error, "agy turn failed") }),
        );
    },
  });

  const next = createNextStep({ state, tools, agents, waits, limitsAbandoned: abandonedCommandHoldMs !== undefined });

  // --- a prompt goes out ----------------------------------------------------

  const begin = async (run: Run, prompt: PromptBlocks): Promise<void> => {
    const after = await prompts.lastStep(run);
    // Ended while the step log was read: a newer measure of the context may have come.
    if (run.over) return;
    // Before the last check, so an abort from its callback sends nothing.
    if (run.kind === "compact") context.compactionStarts(run);
    if (!run.over) send(run, prompt, { after });
  };

  const send = (run: Run, prompt: PromptBlocks, start: PromptStart): void => {
    waits.promptSent();
    waits.awaitSign();
    prompts.send(run, prompt, start, (outcome) => promptAnswered(run, outcome));
    agents.watchPrompt();
  };

  // --- agy answers it -------------------------------------------------------

  const promptAnswered = async (run: Run, outcome: PromptOutcome): Promise<void> => {
    if (run.over || outcome.kind === "late") return;
    if (outcome.kind === "pending") {
      countCommands(run);
      return;
    }
    // When that was the answer to a cancel, the commands may still run.
    if (outcome.kind === "rejected") {
      session.finish(run, { error: outcome.error });
      return;
    }
    // The commands of a prompt that was let go of are no one's any more.
    const { release } = run.at.prompt;
    if (release) tools.release(run.tools, release.tools);
    switch (outcome.kind) {
      case "stopped":
        session.finish(run, { error: outcome.reason });
        return;
      case "failed": {
        const { error } = outcome;
        if (error.broken) session.retire(run, { error }, error);
        else session.finish(run, { error });
        return;
      }
      case "retry":
        diagnose(`transient NOT_FOUND (404); retrying once with "${outcome.text}"`);
        // Whoever hears that note may have stopped the turn.
        if (!run.over)
          send(run, [{ type: "text", text: formatPrompt(outcome.text) }], { after: outcome.index, retry: true });
        return;
      case "well":
        run.progress.enter("answered");
        if (!release && run.kind !== "compact") await agents.refresh();
        if (run.over) return;
        if (next("answered", run) === "settle") await settle(run, outcome.clean);
        else hold(run);
        return;
      default:
        outcome satisfies never;
    }
  };

  /** Keep a run open for work that outlives its prompt. */
  const hold = (run: Run): void => {
    run.progress.enter("holding");
    waits.awaitSign();
    waits.watchAgents();
    // A reply agy sent while its files were read has no check left to end the
    // hold once its quiet time ran out: start one.
    awaitReply(next("held", run));
    waits.countCommands();
  };

  /** End a run whose prompts and background work are done. `clean`: agy's log
   * shows its prompt ended well. */
  const settle = async (run: Run, clean = false): Promise<void> => {
    flush(run);
    if (isolatedCwd !== undefined && run.kind !== "continuation" && !(await workspaceUntouched(isolatedCwd))) {
      session.finish(run, {
        error: new AgyTurnError("The isolated agy run changed its workspace", { code: "workspace_modified" }),
      });
      return;
    }
    // It may have been stopped on hearing its last words, or while the folder was checked.
    if (run.over) return;
    const failure = run.kind === "compact" ? context.settleCompaction(run, clean) : undefined;
    session.finish(run, failure ? { error: failure } : { result: resultOf(run) });
  };

  /** What a run answers that ends with what it has. */
  const resultOf = (run: Run): RunResult => runResult(run, state.sessionId, context.finalUsage(run));

  const tellRest = (run: Run, { error }: RunOutcome): void => {
    for (const steer of run.at.steers) {
      // It has gone out: agy may have taken it, though it never said.
      steer.reject(new SteerOutcomeUnknownError("The agy turn ended before agy answered the steer"));
    }
    const compacting = run.kind === "compact" && run.at.phase !== "preparing" && run.context.compaction !== "completed";
    if (error && compacting && !run.interruption)
      run.callbacks.onCompactionFailed?.({ trigger: "manual", error: error.message });
  };

  // --- agy is at work, or waits ---------------------------------------------

  const heard = (run: Run, sign: AgySign | undefined, takeIn: () => void): void => {
    waits.awaitSign();
    run.progress.heard({ output: sign === "output", measured: sign === "measured" });
    takeIn();
    // The host may have ended the run on hearing of it.
    if (!sign || !isCurrent(state, run)) return;
    awaitReply(next("heard", run));
    countCommands(run);
  };

  /** Wait for the end of a reply agy sends by itself. */
  const awaitReply = (step: AgyQuiet): void => {
    if (step !== "ignore") waits.awaitQuiet(step === "await-rest");
  };

  /** Count how long commands alone keep the open prompt, or stop counting. */
  const countCommands = (run: Run): void => {
    const step = next("waited-on", run);
    switch (step) {
      case "start":
        waits.countCommands();
        return;
      case "adjust":
        waits.recountCommands();
        return;
      case "clear":
        waits.forgetCommands();
        return;
      case "leave":
        return;
      default:
        step satisfies never;
    }
  };

  const questionAnswered = (run: Run): void => {
    waits.awaitSign();
    awaitReply(next("host-answered", run));
  };

  // --- a wait has passed ----------------------------------------------------
  // agy says nothing when its background work ends, so what seems to hold a run
  // may be over: its files are read again before the run is ended or let go of.

  const waitPassed = async (run: Run, wait: AgyWait): Promise<void> => {
    switch (wait) {
      case "inactivity-timeout":
        if (next("inactivity-timeout", run) === "wait") waits.awaitSign();
        else session.requestClose(new TimeoutError(`agy sent nothing for ${inactivityTimeoutMs}ms`));
        return;
      case "reply-quiet":
        await wentQuiet(run);
        return;
      case "agents":
        await lookAfterAgents(run);
        return;
      case "commands":
        await commandsOverdue(run);
        return;
      case "cancel":
        await cancelUnanswered(run);
        return;
      default:
        wait satisfies never;
    }
  };

  /** A reply agy sent by itself ended: check the background work again. */
  const wentQuiet = async (run: Run): Promise<void> => {
    flush(run);
    const unchanged = unchangedSince(state, run);
    await agents.refresh();
    // agy went on while its files were read, which started a wait of its own.
    if (!unchanged()) return;
    const step = next("reply-quiet", run);
    if (step === "settle") await settle(run);
    else if (step === "watch" && !waits.watchingAgents) waits.watchAgents();
  };

  /** End a held run whose last subagent is gone. */
  const lookAfterAgents = async (run: Run): Promise<void> => {
    waits.watchAgents();
    const change = await agents.checkHeld(run, () => !isCurrent(state, run));
    if (!change || run.over || next("agent-gone", run) !== "settle") return;
    // What agy said of a subagent it lost track of may still be unread.
    if (change === "lost") await wentQuiet(run);
    else await settle(run);
  };

  /** Commands may have held the run for long enough: stop waiting on them, if nothing else holds it. */
  const commandsOverdue = async (run: Run): Promise<void> => {
    const overdue = next("overdue", run);
    const step = overdue === "look" ? await lookAgain(run) : overdue;
    switch (step) {
      case "settle":
        await settle(run);
        return;
      case "release":
        release(run);
        return;
      case "wait":
        waits.countCommands();
        return;
      case "ignore":
        return;
      default:
        step satisfies never;
    }
  };

  /** Read agy's files again, then its log, before a prompt that commands keep
   * open is let go of. Answers "ignore" when agy went on meanwhile. */
  const lookAgain = async (run: Run): Promise<AgySteps["reply-logged"]> => {
    const unchanged = unchangedSince(state, run);
    await agents.refresh();
    const step = unchanged() ? next("files-read-again", run) : "ignore";
    if (step !== "read-log") return step;
    const replyLogged = await prompts.replied(run);
    return unchanged() ? next(replyLogged ? "reply-logged" : "reply-unlogged", run) : "ignore";
  };

  /** Cancel a prompt that waits on background commands alone, so it answers
   * and the turn can end with the reply agy already gave. */
  const release = (run: Run): void => {
    const limit =
      abandonedCommandHoldMs !== undefined && tools.abandoned(run.tools)
        ? "abandonedCommandHoldMs while abandoned"
        : "commandHoldMs while";
    prompts.release(run);
    waits.awaitCancel();
    diagnose(`releasing prompt after ${limit} background command(s) stayed open`);
  };

  /** The cancel that was to let go of the prompt has had its time: go on without agy's answer, if there is none. */
  const cancelUnanswered = async (run: Run): Promise<void> => {
    if (next("unanswered", run) !== "give-up") return;
    // The run goes on as if agy had answered, and agy can't be trusted with
    // another. That comes before the log is read, so no failure in it is retried.
    session.distrust();
    session.giveUpPrompts(run);
    await promptAnswered(run, await prompts.endUnanswered(run));
    diagnose("agy did not answer session/cancel after commandHoldMs; closing session");
    session.requestClose();
  };

  const stop = (): void => {
    waits.stop();
    // The next run reads on its own schedule.
    agents.stopWatching();
  };

  return {
    begin,
    async steer(run, prompt) {
      const taken = createDeferred();
      send(run, prompt, { steer: taken });
      await taken.promise;
    },
    heard,
    questionAnswered,
    takenOver(run) {
      // The new turn starts on waits of its own.
      stop();
      flush(run);
      session.finish(run, { result: resultOf(run) });
    },
    tellRest,
    stop,
  };
}
