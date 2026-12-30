/** Taking in what Grok reports as it works on a turn, and telling the host about it. */
import { acpFinalUsage, acpOutput, acpToolResult, acpUsage, mergeAcpToolCall, type AcpUpdate } from "../acp/items.js";
import { createAcpOutput, reportUsage } from "../acp/output.js";
import {
  ACP_CANCELLED,
  askAcpPermission,
  permissionVerdict,
  readPermissionRequest,
  type AcpPermissionResponse,
} from "../acp/permission.js";
import { createAcpToolReport } from "../acp/tool-calls.js";
import type { TokenUsage } from "../usage.js";
import { grokPaths, grokToolUse } from "./items.js";
import { currentModel, type GrokSessionState, type Run } from "./run.js";

export interface GrokUpdates {
  /** Take in one `session/update`. */
  update(run: Run, update: AcpUpdate): void;
  /** Take in the token counts the prompt answered with. */
  answered(run: Run, usage: unknown): void;
  /** Ask the host about a tool call. */
  askPermission(
    run: Run | undefined,
    params: Record<string, unknown>,
  ): Promise<AcpPermissionResponse> | AcpPermissionResponse;
}

export function createGrokUpdates(state: GrokSessionState): GrokUpdates {
  const setUsage = (run: Run, usage: TokenUsage | undefined): void => {
    if (!usage) return;
    run.usage = usage;
    reportUsage(run, usage);
  };

  const report = createAcpOutput<Run>({
    tool: createAcpToolReport<Run>({
      use: (run, id, call, over) => run.refinements.report(id, grokToolUse(call), over),
      result(run, id, call) {
        const result = acpToolResult(call);
        const refinedUse = run.refinements.refined(id, () => grokToolUse(call));
        return result && refinedUse ? { ...result, refinedUse } : result;
      },
    }),
  });

  return {
    update(run, update) {
      const output = acpOutput(update);
      if (output) report(run, output);
      else if (update.kind === "context") setUsage(run, acpUsage(update.context, currentModel(state)));
      else if (update.kind === "other" && update.name === "turn_completed")
        setUsage(run, acpFinalUsage(run.usage, update.fields.usage, currentModel(state)));
    },
    answered(run, usage) {
      setUsage(run, acpFinalUsage(run.usage, usage, currentModel(state)));
    },
    askPermission(run, params) {
      const { sessionId, toolCallId, update, choices } = readPermissionRequest(params);
      const verdict = permissionVerdict({
        kind: "approval",
        foreign: sessionId !== state.sessionId,
        isolated: false,
        stopped: state.muted,
        allowAll: false,
      });
      if (verdict === "refuse" || !run) return ACP_CANCELLED;
      const call = mergeAcpToolCall(run.calls.get(toolCallId), update);
      if (!call) return ACP_CANCELLED;
      const { onPermissionRequest } = run.callbacks;
      const use = grokToolUse(call);
      return askAcpPermission({
        kind: "approval",
        toolCall: use,
        paths: use.filePaths ?? grokPaths(call),
        choices,
        ended: run.stopped,
        ...(onPermissionRequest ? { callback: onPermissionRequest } : {}),
      });
    },
  };
}
