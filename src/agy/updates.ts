/** Taking in what agy reports as it works, and telling the host about it. */
import type { AcpCommands } from "../acp/commands.js";
import { acpOutput, acpToolResult, isTerminalToolStatus, type AcpContext, type AcpUpdate } from "../acp/items.js";
import { appendText, createAcpOutput, reportUsage } from "../acp/output.js";
import { outputRun } from "../acp/runs.js";
import type { AcpSession } from "../acp/session.js";
import { trackToolCall } from "../acp/tool-calls.js";
import { AgyTurnError } from "../errors.js";
import type { AgyConductor, AgySign } from "./conductor.js";
import type { AgyContext } from "./context.js";
import { agyToolUse, isAgySubagentCall } from "./items.js";
import { flush, hasAnswered, type AgySessionState, type Run } from "./run.js";
import type { AgySettings } from "./settings.js";
import type { AgySubagents } from "./subagents/subagents.js";
import { endRound, type AgyTools } from "./tools.js";

/** What agy says of the session, by the name of the update. */
const SESSION_UPDATES: ReadonlySet<string> = new Set([
  "current_mode_update",
  "session_info_update",
  "user_message_chunk",
]);

const ISOLATED_MAX_OUTPUT_CHARS = 128_000;

export interface AgyUpdatesOptions {
  state: AgySessionState;
  session: Pick<AcpSession<Run>, "refuse" | "refuseTool">;
  commands: AcpCommands;
  settings: Pick<AgySettings, "reportOptions" | "reportMode">;
  context: AgyContext;
  tools: AgyTools;
  agents: AgySubagents;
  conductor: AgyConductor;
  /** The run may use no tool and write only so much. */
  isolated: boolean;
  /** A run for output that belongs to none, when the host takes it. */
  startContinuation: () => Run | undefined;
}

/** Answers a function that takes in one `session/update`. */
export function createAgyUpdates(options: AgyUpdatesOptions): (update: AcpUpdate) => void {
  const { state, session, commands, settings, context, tools, agents, conductor, isolated, startContinuation } =
    options;

  /** A call that no run hears of may still hold up the next, or launch a subagent. */
  const noteUnheard = (id: string, update: Record<string, unknown>): void => {
    const call = tools.merge(id, update);
    if (call && isAgySubagentCall(call)) state.launchedSubagent = true;
    if (isTerminalToolStatus(call?.status)) tools.forget(id);
  };

  const handleTool = (target: Run, id: string, update: Record<string, unknown>): void => {
    const tracked = trackToolCall(target.reported, id, () => tools.merge(id, update));
    if (!tracked) return;
    const { call } = tracked;
    const isSubagent = isAgySubagentCall(call);
    if (isSubagent) state.launchedSubagent = true;
    if (tracked.first) {
      // A call of an earlier run's says nothing of what the model does now.
      const inherited = target.tools.inherited.has(id);
      tools.begin(target.tools, id, call);
      if (!inherited) target.progress.wentOn();
      flush(target);
      target.callbacks.onToolUse?.(agyToolUse(call));
    }
    // The title that tells a launch can come after the call. One first known for a
    // launch when it had already failed started no subagent.
    if (isSubagent && call.status !== "failed") agents.launched(target, id, call);
    if (!tracked.over) {
      tools.keepOpen(target.tools, id);
      return;
    }
    tools.end(target.tools, id);
    if (call.status === "failed") agents.launchFailed(id);
    const info = acpToolResult(call);
    if (info) target.callbacks.onToolResult?.(info);
    // Reported in full: keep no copy of its output for the session's life.
    if (target.at.prompt.release?.tools.has(id)) tools.release(target.tools, [id]);
    else tools.forget(id);
  };

  const report = createAcpOutput<Run>({
    flush,
    text(target, text, messageId) {
      target.progress.wrote(text);
      if (isolated && target.at.outputChars > ISOLATED_MAX_OUTPUT_CHARS) {
        session.refuse(new AgyTurnError("The isolated agy run wrote too much", { code: "output_too_large" }));
      } else {
        appendText(target, text, messageId, () => flush(target));
      }
    },
    thought(target) {
      target.progress.wentOn();
      endRound(target.tools);
    },
    forbidsTool: () => isolated,
    refuseTool: session.refuseTool,
    tool: handleTool,
  });

  const handleContext = (target: Run | undefined, reading: AcpContext): void => {
    const usage = context.read(target, reading);
    if (!target) return;
    // A reply agy sends by itself ends at its usage update: its text is
    // one message, whatever the quiet time then decides about the run.
    if (hasAnswered(target)) flush(target);
    if (!usage) return;
    endRound(target.tools);
    reportUsage(target, usage);
  };

  /** Take in what is about the session rather than a run. Answers whether it was. */
  const handleSessionUpdate = (update: AcpUpdate): boolean => {
    switch (update.kind) {
      case "settings":
        settings.reportOptions(update.configOptions);
        return true;
      case "commands":
        commands.report(update.availableCommands);
        return true;
      case "other":
        if (update.name === "current_mode_update") settings.reportMode(update.fields.currentModeId);
        return SESSION_UPDATES.has(update.name);
      default:
        return false;
    }
  };

  /** Whether an update moves on background work of the run's that the model isn't waiting for. */
  const goesOnAlone = (target: Run, update: AcpUpdate): boolean =>
    target.at.phase === "prompting" &&
    update.kind === "tool" &&
    !update.starts &&
    update.id !== undefined &&
    (target.reported.known(update.id) || target.tools.inherited.has(update.id)) &&
    tools.goesOnAlone(update.id, update.fields);

  /** What an update shows of agy at work on a run, if anything. */
  const signOf = (target: Run, update: AcpUpdate): AgySign | undefined => {
    if (update.kind === "context") return "measured";
    if (!acpOutput(update)) return undefined;
    return goesOnAlone(target, update) ? "background" : "output";
  };

  const takeIn = (target: Run | undefined, update: AcpUpdate): void => {
    const output = acpOutput(update);
    if (update.kind === "context") handleContext(target, update.context);
    else if (update.kind === "other" && update.name === "compaction_update")
      context.compactionReported(target, update.fields.status);
    else if (target && output) report(target, output);
    else if (update.kind === "tool" && update.id !== undefined) noteUnheard(update.id, update.fields);
  };

  return (update) => {
    // agy was told to let go of it: what it still says of it is no one's.
    if (update.kind === "tool" && update.id !== undefined && tools.released(update.id)) return;
    if (handleSessionUpdate(update)) return;
    const target = outputRun(state) ?? (acpOutput(update) ? startContinuation() : undefined);
    if (target) conductor.heard(target, signOf(target, update), () => takeIn(target, update));
    else takeIn(undefined, update);
  };
}
