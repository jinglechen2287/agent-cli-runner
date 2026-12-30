/** Taking in an ACP tool call update by update, the same way for every provider. */
import type { ToolCallLedger } from "../tool-calls.js";
import type { ToolResultInfo, ToolUseInfo } from "../types.js";
import { isTerminalToolStatus, mergeAcpToolCall, type AcpToolCall } from "./items.js";
import type { AcpRun } from "./run.js";
import { flushText } from "./output.js";

export interface TrackedToolCall {
  /** The call as every update so far describes it. */
  call: AcpToolCall;
  /** The run has not heard of it before: its use is to be reported. */
  first: boolean;
  /** The agent has finished with it: its result is to be reported, and it won't be heard of again. */
  over: boolean;
}

/** Take in an update of the call `key`, merged into what is known of it by
 * `merge`. Undefined for an update that says nothing, and for a late word on a
 * call that is over, which must not open it again. */
export function trackToolCall(
  ledger: ToolCallLedger,
  key: string,
  merge: () => AcpToolCall | undefined,
): TrackedToolCall | undefined {
  if (ledger.finished(key)) return undefined;
  const call = merge();
  if (!call) return undefined;
  const over = isTerminalToolStatus(call.status);
  const first = ledger.use(key);
  if (over) ledger.result(key);
  return { call, first, over };
}

export interface AcpToolReportParts<Run extends AcpRun> {
  /** `over`: the call was first heard of when it had already ended. */
  use: (run: Run, id: string, call: AcpToolCall, over: boolean) => ToolUseInfo;
  result: (run: Run, id: string, call: AcpToolCall) => ToolResultInfo | undefined;
}

/** Answers a function that takes in word of a tool call and tells the host of
 * its use as it starts, after the text before it, and of its result once it is over. */
export function createAcpToolReport<Run extends AcpRun & { calls: Map<string, AcpToolCall> }>({
  use,
  result,
}: AcpToolReportParts<Run>) {
  return (run: Run, id: string, fields: Record<string, unknown>): void => {
    const tracked = trackToolCall(run.reported, id, () => mergeAcpToolCall(run.calls.get(id), fields));
    if (!tracked) return;
    const { call, first, over } = tracked;
    if (first) {
      flushText(run);
      const info = use(run, id, call, over);
      run.callbacks.onToolUse?.(info);
    }
    if (!over) {
      run.calls.set(id, call);
      return;
    }
    run.calls.delete(id);
    const info = result(run, id, call);
    if (info) run.callbacks.onToolResult?.(info);
  };
}

/** Uses whose result may say more of them than was known when they were
 * reported: more edited files, or the tool behind a bridge. The two are tied by
 * a `traceId`, unique within the turn. */
export interface ToolRefinements {
  /** Note a use as it is reported. Answers it with a `traceId` when it may be refined. */
  report(key: string, use: ToolUseInfo, over: boolean): ToolUseInfo;
  /** What the finished call says over its reported use, if anything. */
  refined(key: string, final: () => ToolUseInfo): (ToolUseInfo & { traceId: number }) | undefined;
}

/** `bridge`: the agent's tool that runs others, named only once one has run. */
export function createToolRefinements(bridge: string): ToolRefinements {
  /** Without the input, which can be a whole patch and is of no use here. */
  const reported = new Map<string, { traceId: number; name: string; files: number }>();
  let traces = 0;
  return {
    report(key, use, over) {
      reported.delete(key);
      if (over || (use.name !== "Edit" && use.name !== bridge)) return use;
      traces += 1;
      reported.set(key, { traceId: traces, name: use.name, files: use.filePaths?.length ?? 0 });
      return { ...use, traceId: traces };
    },
    refined(key, final) {
      const before = reported.get(key);
      if (!before) return undefined;
      reported.delete(key);
      const { input: _input, ...now } = final();
      const says =
        before.name === bridge
          ? now.name !== bridge
          : now.name === "Edit" && (now.filePaths?.length ?? 0) > before.files;
      return says ? { ...now, traceId: before.traceId } : undefined;
    },
  };
}
