/** Answering OpenCode's permission requests, its subagents' included. */
import { acpPaths } from "../acp/items.js";
import {
  ACP_CANCELLED,
  acpAllowedOnce,
  askAcpPermission,
  permissionVerdict,
  readPermissionRequest,
  type AcpPermissionResponse,
} from "../acp/permission.js";
import { outputRun } from "../acp/runs.js";
import { optionalString, withoutUndefined } from "../internal.js";
import type { JsonRpcServerRequest } from "../jsonrpc-process.js";
import { childMeta, type OpencodeChildren } from "./children.js";
import { opencodeToolUse } from "./items.js";
import type { OpencodeSessionState, Run } from "./run.js";
import { mentionCall } from "./tools.js";

export interface OpencodePermissionsOptions {
  state: OpencodeSessionState;
  children: OpencodeChildren;
  /** The session's folder, which edited paths are read against. */
  cwd: string;
  /** The run may use no tool, and gets no answers. */
  isolated: boolean;
  /** Every request is allowed once, as the permission mode asks. */
  answerOnce: boolean;
  /** A question was asked or answered, which a held turn waits for. */
  heard: (target: Run) => void;
}

/** Answers a function that asks the turn's callback one request, until it
 * answers, the turn ends, or OpenCode withdraws the request. */
export function createOpencodePermissions(
  options: OpencodePermissionsOptions,
): (params: Record<string, unknown>, request: JsonRpcServerRequest) => Promise<AcpPermissionResponse> {
  const { state, children, cwd, isolated, answerOnce, heard } = options;

  return async (params, request) => {
    const { sessionId: from = "", update, choices } = readPermissionRequest(params);
    const foreign = from !== state.sessionId && !children.get(from);
    const verdict = permissionVerdict({
      kind: "approval",
      foreign,
      isolated,
      stopped: state.muted,
      allowAll: answerOnce,
    });
    if (verdict === "refuse") return ACP_CANCELLED;
    // OpenCode sends a subagent's request with the root session's id and
    // names the child in the tool call's meta.
    const named = children.get(from) ? from : optionalString(childMeta(update)?.id);
    // The child may ask before OpenCode has reported it. The host still has to
    // know that the call isn't the parent's.
    const childId = named === state.sessionId ? undefined : named;
    const target = outputRun(state);
    // One that arrives between turns belongs to none, and tells the next nothing.
    const mentioned = target && mentionCall(target, childId ?? from, update, cwd);
    if (verdict === "allow") return acpAllowedOnce(choices);
    // Nobody is there to answer a request that arrives between turns.
    if (!mentioned || target.stopped.aborted) return ACP_CANCELLED;
    const { call, editPaths } = mentioned;
    const use = opencodeToolUse(call, [...editPaths.values()]);
    const child = childId === undefined ? undefined : children.get(childId);
    // A host may decide by the parent: a guess at it is not told.
    const parentToolCallId = child?.confirmed ? child.info.parentToolCallId : undefined;
    const withdrawn = new AbortController();
    target.permissionCancels.set(request.id, withdrawn);
    heard(target);
    try {
      const response = await askAcpPermission({
        kind: "approval",
        toolCall: { ...use, ...withoutUndefined({ parentToolCallId, agentId: childId }) },
        paths: use.filePaths ?? acpPaths(call),
        choices,
        ...(target.callbacks.onPermissionRequest ? { callback: target.callbacks.onPermissionRequest } : {}),
        ended: [target.stopped, withdrawn.signal],
      });
      const { outcome } = response;
      const chosen =
        outcome.outcome === "selected" ? choices.find((choice) => choice.optionId === outcome.optionId) : undefined;
      if (chosen?.kind?.startsWith("reject")) target.rejectedPermission = true;
      return response;
    } finally {
      if (target.permissionCancels.get(request.id) === withdrawn) target.permissionCancels.delete(request.id);
      heard(target);
    }
  };
}
