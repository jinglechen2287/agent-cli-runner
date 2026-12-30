/** The one run of a Grok session, and what the parts of a session share. */
import type { AcpModelDescriptor } from "../acp/config.js";
import type { AcpToolCall } from "../acp/items.js";
import { createAcpRun, type AcpRun } from "../acp/run.js";
import type { AcpState } from "../acp/session.js";
import { createToolRefinements, type ToolRefinements } from "../acp/tool-calls.js";
import type { TokenUsage } from "../usage.js";
import { MCP_BRIDGE } from "./items.js";

export interface Run extends AcpRun {
  /** Tool calls under way. */
  calls: Map<string, AcpToolCall>;
  refinements: ToolRefinements;
  usage?: TokenUsage;
}

/** What the parts of a Grok session share beside what every ACP session has. */
export interface GrokOwnState {
  /** The models Grok reported as the session opened. */
  models: AcpModelDescriptor[];
}

export type GrokSessionState = AcpState<Run, GrokOwnState>;

/** The model Grok runs the session on. */
export const currentModel = ({ models }: GrokOwnState): string | undefined =>
  models.find((choice) => choice.isCurrent)?.id;

export const newRun = (callbacks: Run["callbacks"]): Run =>
  createAcpRun("turn", callbacks, {
    calls: new Map(),
    refinements: createToolRefinements(MCP_BRIDGE),
  });
