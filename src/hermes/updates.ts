/** Taking in what Hermes reports as it works, and telling the host about it. */
import { acpOutput, acpUsage, type AcpContext, type AcpUpdate } from "../acp/items.js";
import { appendText, createAcpOutput, reportUsage } from "../acp/output.js";
import { outputRun } from "../acp/runs.js";
import type { AcpSession } from "../acp/session.js";
import type { AcpSettings } from "../acp/settings.js";
import { createAcpToolReport } from "../acp/tool-calls.js";
import { hermesToolResult, hermesToolUse, isPermissionCardId } from "./items.js";
import type { HermesPrompts } from "./prompts.js";
import type { HermesSessionState, Run } from "./run.js";

export interface HermesUpdatesOptions {
  state: HermesSessionState;
  session: Pick<AcpSession<Run>, "refuseTool">;
  settings: AcpSettings;
  prompts: HermesPrompts;
  /** Names of the MCP servers the session passed. */
  servers: readonly string[];
  /** The run may use no tool. */
  isolated: boolean;
  /** A run for output that belongs to none, when the host takes it. */
  startContinuation: () => Run | undefined;
}

/** Answers a function that takes in one `session/update`. */
export function createHermesUpdates(options: HermesUpdatesOptions): (update: AcpUpdate) => void {
  const { state, session, settings, prompts, servers, isolated, startContinuation } = options;

  const reportTool = createAcpToolReport<Run>({
    use: (_run, _id, call) => hermesToolUse(call, servers),
    result: (_run, _id, call) => hermesToolResult(call),
  });

  const handleContext = (context: AcpContext): void => {
    state.lastContext = context;
    const target = state.run;
    if (!target || state.settingUp) return;
    if (target.prompt) target.promptContext = context;
    const snapshot = acpUsage(context, settings.current("model"));
    target.usage = snapshot;
    reportUsage(target, snapshot);
  };

  const report = createAcpOutput<Run>({
    text(target, text, id) {
      target.said += text;
      // Without a message id it is a notice (a tools-changed note, a deferred
      // model pick), not the model's prose.
      const messageId = id ?? (target.slash ? "slash" : undefined);
      if (messageId) appendText(target, text, messageId);
    },
    // A card asks about a tool or an edit, and is answered as a permission request.
    forbidsTool: (id) => isolated && !(id !== undefined && isPermissionCardId(id)),
    refuseTool: session.refuseTool,
    tool(target, id, fields) {
      if (!isPermissionCardId(id)) reportTool(target, id, fields);
    },
  });

  return (update) => {
    if (update.kind === "settings") settings.report(update.configOptions);
    if (update.kind === "context") handleContext(update.context);
    // History replayed while the session opens is the past, not output.
    const output = state.settingUp ? undefined : acpOutput(update);
    if (!output) return;
    const target = outputRun(state) ?? startContinuation();
    if (!target) return;
    report(target, output);
    prompts.armQuiet(target);
  };
}
