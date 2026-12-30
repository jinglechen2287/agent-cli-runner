/** Taking in what OpenCode reports as it works, and telling the host about it. */
import type { AcpCommands } from "../acp/commands.js";
import { acpOutput, acpUsage, readAcpUpdate, type AcpOutput, type AcpUpdate } from "../acp/items.js";
import { createAcpOutput, flushText, forgetUsage, reportUsage } from "../acp/output.js";
import { outputRun } from "../acp/runs.js";
import type { AcpSession } from "../acp/session.js";
import type { AcpSettings } from "../acp/settings.js";
import { isTerminalAgentStatus } from "../background-agents.js";
import { OpencodeTurnError } from "../errors.js";
import { optionalRecord, optionalString, withoutUndefined } from "../internal.js";
import { childMeta, type OpencodeChild, type OpencodeChildren } from "./children.js";
import type { OpencodeSign } from "./endings.js";
import { opencodeAgentStatus } from "./items.js";
import type { OpencodeSessionState, Run } from "./run.js";
import type { OpencodeTools } from "./tools.js";

/** What OpenCode adds to ACP: how a compaction gets on. */
const COMPACTION_UPDATES: ReadonlySet<string> = new Set(["compaction_update", "compaction_summary_chunk"]);

export interface OpencodeUpdates {
  /** Take in one `session/update`, with the `fields` it was read from. */
  update(update: AcpUpdate, fields: Record<string, unknown>): void;
  /** Take in one update of a subagent's own session. */
  childUpdate(params: Record<string, unknown>): void;
}

export interface OpencodeUpdatesOptions {
  state: OpencodeSessionState;
  settings: AcpSettings;
  commands: AcpCommands;
  tools: OpencodeTools;
  children: OpencodeChildren;
  session: Pick<AcpSession<Run>, "refuseTool" | "requestClose">;
  /** The run may use no tool. */
  isolated: boolean;
  /** A run showed a sign of work. */
  heard: (target: Run, sign: OpencodeSign) => void;
}

export function createOpencodeUpdates(options: OpencodeUpdatesOptions): OpencodeUpdates {
  const { state, settings, commands, tools, children, session, isolated, heard } = options;

  function handleTool(target: Run, update: Record<string, unknown>, child?: OpencodeChild): void {
    tools.update(target, { owner: child?.info.id ?? state.sessionId, child, update }, () => {
      if (!child) flushText(target);
    });
  }

  /** A compaction's progress, which the host hears of once per compaction.
   * Answers whether the update said anything. */
  const handleCompaction = (target: Run, update: Record<string, unknown>): boolean => {
    const id = optionalString(update.compactionId) ?? "";
    const trigger = target.kind === "compact" ? "manual" : "auto";
    if (update.status === "in_progress") {
      if (target.compactions.has(id)) return true;
      target.compactions.set(id, "started");
      target.callbacks.onCompactionStart?.({ trigger });
      return true;
    }
    if ((update.status !== "completed" && update.status !== "failed") || target.compactions.get(id) === "over")
      return false;
    target.compactions.set(id, "over");
    if (update.status === "completed") {
      const preTokens = target.usage?.contextTokens;
      target.compacted = true;
      delete target.usage;
      forgetUsage(target);
      target.callbacks.onCompaction?.({ trigger, ...withoutUndefined({ preTokens }) });
      return true;
    }
    const reason = optionalString(update.error) ?? optionalString(update.message);
    if (target.kind === "compact") target.compactionFailed = reason ?? "";
    target.callbacks.onCompactionFailed?.({ trigger, ...(reason ? { error: reason } : {}) });
    return true;
  };

  /** What the parent itself writes and does in a turn. */
  const report = createAcpOutput<Run>({
    forbidsTool: () => isolated,
    refuseTool: session.refuseTool,
    tool: (target, _id, fields) => handleTool(target, fields),
  });

  const handleUpdate = (
    target: Run | undefined,
    update: AcpUpdate,
    fields: Record<string, unknown>,
  ): OpencodeSign | undefined => {
    // Without the child-session capability, OpenCode tags a child's updates instead.
    const meta = childMeta(fields);
    if (meta) {
      return handleChildUpdate(target, {
        childSessionId: meta.id,
        parentSessionId: meta.parentID,
        title: meta.title,
        type: "update",
        update: fields,
      });
    }
    switch (update.kind) {
      case "settings":
        settings.report(update.configOptions);
        return undefined;
      case "commands":
        commands.report(update.availableCommands);
        return undefined;
      case "context": {
        if (!target) return undefined;
        const usage = acpUsage(update.context, settings.current("model"));
        target.usage = usage;
        reportUsage(target, usage);
        return "work";
      }
      case "other":
        if (!target || !COMPACTION_UPDATES.has(update.name)) return undefined;
        return update.name !== "compaction_update" || handleCompaction(target, fields) ? "work" : undefined;
      case "text":
      case "thought":
      case "tool":
      case "plan":
        return handleOutput(target, update);
      default:
        return update satisfies never;
    }
  };

  const handleOutput = (target: Run | undefined, output: AcpOutput): OpencodeSign | undefined => {
    if (target) {
      report(target, output);
      return "reply";
    }
    if (!state.muted && state.phase === "open") {
      session.requestClose(
        new OpencodeTurnError("OpenCode sent output with no turn open", { code: "unexpected_output" }),
      );
    }
    return undefined;
  };

  const handleChildUpdate = (target: Run | undefined, params: Record<string, unknown>): OpencodeSign | undefined => {
    // Every turn ends with its subagents, so a child heard from between turns
    // is one OpenCode already finished, or one whose parent's own reply will
    // show up as output.
    if (!target) return undefined;
    if (isolated) {
      // Only a tool call starts a subagent, and an isolated run may make none.
      session.refuseTool();
      return undefined;
    }
    const reported = children.reported(params);
    if (!reported) return undefined;
    const { child, isNew } = reported;
    if (params.type === "status") {
      const status = opencodeAgentStatus(optionalString(params.status) ?? "");
      if (!status) return undefined;
      // A subagent's first word is a sign of work, whatever it says.
      if (!children.setStatus(child, status)) return isNew ? "work" : undefined;
      return isTerminalAgentStatus(status) ? "agent-ended" : "work";
    }
    const update = readAcpUpdate(state.sessionId, optionalRecord(params.update) ?? {});
    const atWork =
      acpOutput(update) !== undefined ||
      update.kind === "context" ||
      (update.kind === "other" && COMPACTION_UPDATES.has(update.name));
    if (update.kind === "tool") handleTool(target, update.fields, child);
    // A subagent that was not known yet has just started, whatever its first word is.
    return atWork || isNew ? "work" : undefined;
  };

  /** Every update goes through here, so that no kind of it can be left out of
   * what a held turn hears: a handler answers with the sign the update showed. */
  const takeIn = (handle: (target: Run | undefined) => OpencodeSign | undefined): void => {
    const target = outputRun(state);
    const sign = handle(target);
    if (target && sign) heard(target, sign);
  };

  return {
    update: (update, fields) => takeIn((target) => handleUpdate(target, update, fields)),
    childUpdate: (params) => takeIn((target) => handleChildUpdate(target, params)),
  };
}
