/** Answering what agy asks: approvals of its tool calls, and questions of its own to the user. */
import { acpPaths } from "../acp/items.js";
import {
  ACP_CANCELLED,
  acpAllowedOnce,
  acpRejected,
  askAcpPermission,
  permissionVerdict,
  readPermissionRequest,
  type AcpPermissionResponse,
} from "../acp/permission.js";
import { outputRun } from "../acp/runs.js";
import type { AgyConductor } from "./conductor.js";
import { agyToolUse } from "./items.js";
import type { AgyPermissionRequest } from "./options.js";
import { isCurrent, type AgySessionState, type Run } from "./run.js";
import type { AgyTools } from "./tools.js";

export interface AgyPermissionsOptions {
  state: AgySessionState;
  tools: AgyTools;
  conductor: AgyConductor;
  /** The run may use no tool, and gets no answers. */
  isolated: boolean;
  /** Every approval is allowed once (`dangerouslySkipPermissions`). */
  allowAll: boolean;
  /** A run for a request that reaches none, when the host takes it. */
  startContinuation: () => Run | undefined;
}

/** Answers a function that answers one `session/request_permission`. */
export function createAgyPermissions(
  options: AgyPermissionsOptions,
): (params: Record<string, unknown>) => Promise<AcpPermissionResponse> {
  const { state, tools, conductor, isolated, allowAll, startContinuation } = options;

  return async (params) => {
    const { sessionId, toolCallId, update, choices } = readPermissionRequest(params);
    const kind: AgyPermissionRequest["kind"] = toolCallId.startsWith("interaction_") ? "question" : "approval";
    const verdict = permissionVerdict({
      kind,
      foreign: sessionId !== state.sessionId,
      isolated,
      stopped: state.muted,
      allowAll,
    });
    if (verdict === "refuse") return ACP_CANCELLED;
    const call = kind === "question" ? tools.describe(toolCallId, update) : tools.merge(toolCallId, update);
    if (verdict === "allow") return acpAllowedOnce(choices);
    const target = outputRun(state) ?? startContinuation();
    // Nobody is there to answer a request that arrives between turns.
    if (!target) return ACP_CANCELLED;
    state.pendingPermissions += 1;
    try {
      const callback = target.callbacks.onPermissionRequest;
      if (!callback || !call) return acpRejected(kind, choices);
      return await askAcpPermission({
        kind,
        toolCall: agyToolUse(call),
        paths: acpPaths(call),
        choices,
        callback,
        ended: target.stopped,
      });
    } finally {
      state.pendingPermissions -= 1;
      if (isCurrent(state, target)) conductor.questionAnswered(target);
    }
  };
}
