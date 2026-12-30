/**
 * Isolated one-shot runs on `codex exec`: its arguments, its JSONL events,
 * and the process's lifecycle.
 */
import { spawn } from "node:child_process";
import { callbacksUntil } from "../callbacks.js";
import { childEnv } from "../child-env.js";
import { CodexTurnError, runnerFailure } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import { spawnCli, spawnFailure, superviseChild, writePrompt } from "../process.js";
import { planToolUse } from "../plan-items.js";
import { limitsOf, startedNow, type RunLimits } from "../run-limits.js";
import { createChunkDecoder, createLineSplitter } from "../text-stream.js";
import { createTurnLife } from "../turn-life.js";
import type { AgentCallbacks, RunResult } from "../types.js";
import type { TokenUsage } from "../usage.js";
import { codexTurnFailure, withCodexErrors } from "./errors.js";
import { createCodexCallReporter, createCodexItemReporter, isReportedItem } from "./item-reporter.js";
import { codexTokenUsage } from "./items.js";
import type { RunCodexOptions } from "./options.js";
import { decodeCodexExecLine, type CodexFailureReport } from "./stream.js";
import type { CodexTodoItem } from "./stream-items.js";

function buildIsolatedArgs(opts: RunCodexOptions): string[] {
  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "read-only",
  ];
  if (opts.model !== undefined) args.push("--model", opts.model);
  if (opts.appendSystemPrompt !== undefined) {
    args.push("-c", `developer_instructions=${JSON.stringify(opts.appendSystemPrompt)}`);
  }
  if (opts.effort !== undefined) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(opts.effort)}`);
  }
  // Joined to its option: `-i <path>` takes every argument after it too, the
  // prompt's `-` included.
  for (const path of opts.imagePaths ?? []) args.push(`--image=${path}`);
  args.push("-");
  return args;
}

/** Why a run that ended without interruption failed, or undefined when it
 * didn't. A process that failed without saying why still failed the run. */
function execFailure(report: CodexFailureReport | undefined, code: number | null): CodexTurnError | undefined {
  // A process that a signal ended has no exit code.
  const exit = code === null ? {} : { exitCode: code };
  if (report) {
    return codexTurnFailure(report.message ? `Codex error: ${report.message}` : "Codex error", report, exit);
  }
  if (code === 0) return undefined;
  return new CodexTurnError(`codex exec ended with ${code === null ? "no exit code" : `code ${code}`}`, {
    code: "process_exited",
    ...exit,
  });
}

/** Tells the host of the run's plan, whole and under one id, each time it has
 * changed. It has no result, as on the app-server. */
function createPlanReporter(callbacks: AgentCallbacks): (item: CodexTodoItem) => void {
  let callId: string | undefined;
  /** The plan the host has, as JSON. */
  let told: string | undefined;
  return ({ id, planItems, raw }) => {
    if (!planItems) return;
    const plan = JSON.stringify(planItems);
    if (plan === told) return;
    told = plan;
    callId ??= id ?? "plan";
    callbacks.onToolUse?.(planToolUse(callId, planItems, raw));
  };
}

/** Run one prompt through `codex exec`, without user config or rules, keeping
 * nothing. `runCodex` has checked its limits. */
export async function runIsolatedCodex(opts: RunCodexOptions): Promise<RunResult> {
  // Counted from here, since starting a process may itself take long.
  const limits = startedNow(limitsOf(opts));
  return withCodexErrors(() => runExec(opts, limits));
}

async function runExec(opts: RunCodexOptions, limits: RunLimits): Promise<RunResult> {
  const child = spawnCli({
    cli: "codex",
    spawnFn: opts.spawnFn ?? spawn,
    command: opts.executablePath ?? "codex",
    args: buildIsolatedArgs(opts),
    cwd: opts.cwd,
    env: childEnv("codex", opts.env ?? process.env),
  });

  let sessionId: string | undefined;
  let latestUsage: TokenUsage | undefined;
  /** What Codex said ended the turn. */
  let turnFailure: CodexFailureReport | undefined;
  /** The last error that Codex may have got over, such as a dropped stream. It
   * is why the turn failed when the process exits without saying how it ended. */
  let lastError: CodexFailureReport | undefined;
  const { turn, controls } = createTurnLife<RunResult>();
  const callbacks = callbacksUntil(() => turn.stopped.aborted, opts);
  const items = createCodexItemReporter({ callbacks, calls: createCodexCallReporter(callbacks) });
  const reportPlan = createPlanReporter(callbacks);
  const supervisor = superviseChild(child, {
    onOutputError: (error) => void controls.interrupt(error),
  });
  const stop = (reason: Error): void => {
    if (controls.interrupt(reason)) supervisor.stop();
  };
  controls.watch("codex", limits, stop);

  const handleLine = (line: string): void => {
    const event = decodeCodexExecLine(line);
    switch (event?.type) {
      case undefined:
        return;
      case "error":
        lastError = event.error;
        return;
      case "turn.failed":
        turnFailure ??= event.error;
        return;
      case "thread.started": {
        const { threadId } = event;
        if (sessionId !== undefined) return;
        sessionId = threadId;
        callbacks.onSessionId?.(threadId);
        return;
      }
      case "turn.completed": {
        // So Codex got over every error before it.
        lastError = undefined;
        turnFailure = undefined;
        // The counts add up every request of the turn, so they show what fills
        // the context only for the single-request turns this path is for.
        const usage = event.counts && codexTokenUsage(event.counts, opts.model, opts.contextWindow);
        if (!usage) return;
        latestUsage = usage;
        callbacks.onUsage?.(usage);
        return;
      }
      case "item.started":
      case "item.updated":
      case "item.completed":
        // An isolated run reports no thoughts, compactions or subagents.
        if (event.item.type === "todoList") reportPlan(event.item);
        else if (isReportedItem(event.item)) items.report(event.item, event.type === "item.completed");
        return;
      default:
        event satisfies never;
    }
  };

  /** Runs what takes in the process's output, until the run is being stopped.
   * The runner's own failure there leaves the run half told, so that is the end
   * of it. */
  const takeIn = (what: string, work: () => void): void => {
    if (turn.interruption) return;
    try {
      work();
    } catch (cause) {
      stop(runnerFailure("codex", what, cause));
    }
  };

  const stdout = createLineSplitter(handleLine, { onTooLong: stop });
  const stderr = createChunkDecoder((chunk) => callbacks.onStderr?.(chunk));
  child.stdout?.on("data", (chunk: Buffer | string) => takeIn("stdout", () => stdout.push(chunk)));
  child.stderr?.on("data", (chunk: Buffer | string) => takeIn("stderr", () => stderr.push(chunk)));
  // A run that was stopped as its process started asks the model nothing.
  if (turn.interruption) child.stdin?.destroy();
  else writePrompt(child, opts.prompt);

  const end = await supervisor.ended;
  if (end.kind !== "failed") {
    takeIn("stdout", stdout.flush);
    takeIn("stderr", stderr.flush);
  }
  const error =
    turn.interruption ??
    (end.kind === "failed"
      ? spawnFailure(end.error, "codex", opts.cwd)
      : execFailure(turnFailure ?? lastError, end.kind === "exited" ? end.code : null));
  controls.end(
    error
      ? { error }
      : {
          result: { text: items.finalText.trim(), exitCode: 0, ...withoutUndefined({ sessionId, usage: latestUsage }) },
        },
  );
  return turn.ended;
}
