/**
 * Reporting the tool calls of one OpenCode turn, its subagents' included:
 * each use once, when its arguments are complete, and each result once.
 */
import { isTerminalToolStatus, mergeAcpToolCall, type AcpToolCall } from "../acp/items.js";
import type { AcpRun } from "../acp/run.js";
import { createToolRefinements, type ToolRefinements } from "../acp/tool-calls.js";
import { withoutUndefined } from "../internal.js";
import type { ToolUseInfo } from "../types.js";
import {
  callKey,
  type HeldUpdates,
  type LaunchDetails,
  type OpencodeChild,
  type OpencodeChildren,
} from "./children.js";
import {
  opencodeBackgroundChildId,
  opencodeBackgroundShell,
  opencodeChildSessionId,
  opencodeEditPaths,
  opencodeTargetChildSessionId,
  opencodeToolName,
  opencodeToolResult,
  opencodeToolUse,
} from "./items.js";

/** A call that is not over yet. */
interface OpenCall {
  /** The session whose call it is. */
  owner: string;
  /** False while only a permission request, or an update that is held back, has told of it. */
  started: boolean;
  /** What every word of it so far adds up to. */
  call: AcpToolCall;
  /** The files it edits, by their full path. ACP location updates may be sparse. */
  editPaths: Map<string, string>;
  /** The child that a `subagent` call sends more work to, when that was already there. */
  followUp?: string;
}

/** What a turn knows of its tool calls. What the host has heard of them is in the run's ledger. */
export interface OpencodeTurnTools {
  /** The calls that are not over, by {@link callKey}. A finished one leaves no copy of its output. */
  open: Map<string, OpenCall>;
  /** What a result may still say over the reported use. */
  refinements: ToolRefinements;
  /** A shell command of this turn is still running in the background. */
  backgroundShell: boolean;
}

export function newTurnTools(): OpencodeTurnTools {
  return { open: new Map(), refinements: createToolRefinements("execute"), backgroundShell: false };
}

/** What of a run its tool calls take. */
type ToolRun = Pick<AcpRun, "callbacks" | "reported"> & { tools: OpencodeTurnTools };

/** The ids of the calls that `owner` has started and not finished. */
export function openCalls({ tools }: ToolRun, owner: string): string[] {
  return [...tools.open.values()].flatMap((known) =>
    known.started && known.owner === owner ? [known.call.toolCallId] : [],
  );
}

/** Merge word of a call into what the turn knows of it. Undefined for one
 * without an id, and for a call that is over, which must not open again. */
function note(
  { tools, reported }: ToolRun,
  owner: string,
  update: Record<string, unknown>,
  cwd: string,
): OpenCall | undefined {
  const { toolCallId } = update;
  if (typeof toolCallId !== "string") return undefined;
  const key = callKey(owner, toolCallId);
  if (reported.finished(key)) return undefined;
  const known = tools.open.get(key);
  const call = mergeAcpToolCall(known?.call, update);
  if (!call) return undefined;
  const noted: OpenCall = known ?? { owner, started: false, call, editPaths: new Map() };
  noted.call = call;
  if (opencodeToolName(call) === "Edit") opencodeEditPaths(call, cwd, noted.editPaths);
  tools.open.set(key, noted);
  return noted;
}

/** Take in what a permission request says about a call. Answers the call as
 * known now, with every file it is known to edit. */
export function mentionCall(
  run: ToolRun,
  owner: string,
  update: Record<string, unknown>,
  cwd: string,
): Pick<OpenCall, "call" | "editPaths"> | undefined {
  const noted = note(run, owner, update, cwd);
  if (noted) return noted;
  const call = mergeAcpToolCall(undefined, update);
  return call && { call, editPaths: opencodeToolName(call) === "Edit" ? opencodeEditPaths(call, cwd) : new Map() };
}

export interface OpencodeToolUpdate {
  /** The session whose call it is. */
  owner: string;
  /** The subagent that made the call; absent on the parent's own. */
  child?: OpencodeChild | undefined;
  update: Record<string, unknown>;
}

export interface OpencodeTools {
  /** Report one update. `onFirst` runs when the call is new, before anything is reported. */
  update(run: ToolRun, input: OpencodeToolUpdate, onFirst: () => void): void;
  /** Report updates of a child's that were held back. */
  releaseHeld(run: ToolRun, held: HeldUpdates): void;
}

/** What a `subagent` call says about the child it launches. */
function launchDetails(call: AcpToolCall): LaunchDetails {
  const { description, agent } = call.rawInput ?? {};
  return {
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof agent === "string" ? { agentType: agent } : {}),
  };
}

export function createOpencodeTools(cwd: string, children: OpencodeChildren): OpencodeTools {
  /** A finished `subagent` call says which child it started, unless it failed to start one. */
  const settleLaunch = (run: ToolRun, { owner, call, followUp }: OpenCall): void => {
    if (call.status === "failed") {
      children.launchFailed(owner, call.toolCallId);
      return;
    }
    if (followUp && opencodeBackgroundChildId(call) === followUp) children.assigned(owner, call.toolCallId, followUp);
    const childId = opencodeChildSessionId(call, (id) => children.get(id) !== undefined);
    if (!childId || childId === followUp) return;
    const held = children.name(owner, call.toolCallId, childId);
    if (held) tools.releaseHeld(run, held);
  };

  const tools: OpencodeTools = {
    releaseHeld(run, { child, updates }) {
      const owner = child.info.id;
      // Told from the start, as if none had been held back.
      for (const { toolCallId } of updates)
        if (typeof toolCallId === "string") run.tools.open.delete(callKey(owner, toolCallId));
      for (const update of updates) tools.update(run, { owner, child, update }, () => {});
    },
    update(run, { owner, child, update }, onFirst) {
      const { callbacks, reported, tools: turn } = run;
      const noted = note(run, owner, update, cwd);
      if (!noted) return;
      if (child && !child.confirmed) {
        // Reported later. It is noted already for a permission request that asks about it now.
        if (child.deferred.add(update)) return;
        const held = children.settleFor(child);
        if (held) tools.releaseHeld(run, held);
        tools.update(run, { owner, child, update }, onFirst);
        return;
      }
      const { call } = noted;
      const id = call.toolCallId;
      const key = callKey(owner, id);
      const over = isTerminalToolStatus(call.status);
      if (over) {
        reported.result(key);
        turn.open.delete(key);
      }
      const first = !noted.started;
      noted.started = true;
      const name = opencodeToolName(call);
      const isSubagent = name === "Agent";
      const ownership = withoutUndefined({ parentToolCallId: child?.info.parentToolCallId, agentId: child?.info.id });
      const displayUse = (): ToolUseInfo => ({ ...opencodeToolUse(call, [...noted.editPaths.values()]), ...ownership });
      if (isSubagent) {
        children.describeLaunch(owner, id, launchDetails(call));
        const target = opencodeTargetChildSessionId(call);
        if (target) {
          noted.followUp = target;
          children.followsUp(owner, id);
        }
      }
      if (first) {
        onFirst();
        if (isSubagent && call.status !== "failed" && !noted.followUp) children.awaitChild(owner, id);
      }
      // OpenCode's pending update carries only some arguments (2.4.4 sends a
      // shell call's cwd before its command), so the use waits until the call
      // is under way or over, when its arguments are complete.
      if (call.status !== undefined && call.status !== "pending" && reported.use(key)) {
        const use = turn.refinements.report(key, displayUse(), over);
        callbacks.onToolUse?.(use);
      }
      if (!over) return;
      if (!child && opencodeBackgroundShell(call)) turn.backgroundShell = true;
      if (isSubagent) settleLaunch(run, noted);
      const info = opencodeToolResult(call);
      const refinedUse = turn.refinements.refined(key, displayUse);
      if (info) callbacks.onToolResult?.({ ...info, ...ownership, ...withoutUndefined({ refinedUse }) });
    },
  };
  return tools;
}
