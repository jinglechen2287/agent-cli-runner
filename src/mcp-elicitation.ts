/** Asking the host what an MCP server wants to know. */
import { askHost } from "./ask-host.js";
import { isRecord } from "./internal.js";
import type { AgentCallbacks, McpElicitationRequest, McpElicitationResponse } from "./types.js";

/** Asks a turn's callback for an MCP server's answer. Always settles: no
 * callback declines, and a throw or any of `signals` firing cancels. */
export async function answerMcpElicitation(
  callback: AgentCallbacks["onMcpElicitation"],
  request: McpElicitationRequest,
  signals: readonly AbortSignal[],
): Promise<McpElicitationResponse> {
  if (!callback) return { action: "decline" };
  const answer = await askHost((context) => callback(request, context), signals);
  return answer.outcome === "answered" ? answer.value : { action: "cancel" };
}

/** The schema of a form's fields. A form without one asks only for a yes. */
export const formSchema = (given: unknown): Record<string, unknown> =>
  isRecord(given) && Object.keys(given).length > 0 ? given : { type: "object", properties: {} };
