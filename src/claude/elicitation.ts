/** MCP servers' questions to the user, handed to whichever turn is running. */
import type { ElicitationRequest, ElicitationResult, Options } from "@anthropic-ai/claude-agent-sdk";
import { answerMcpElicitation, formSchema } from "../mcp-elicitation.js";
import type { AgentCallbacks, McpElicitationRequest } from "../types.js";

/** What a host can answer, or undefined for a URL request with no URL. */
function claudeElicitationRequest(request: ElicitationRequest): McpElicitationRequest | undefined {
  const { serverName, message } = request;
  if (request.mode === "url") {
    return request.url ? { serverName, message, mode: "url", url: request.url } : undefined;
  }
  return {
    serverName,
    message,
    mode: "form",
    requestedSchema: formSchema(request.requestedSchema),
  };
}

/** The SDK's elicitation callback. A request with no turn to ask is declined;
 * one still waiting when its turn is stopped or ends (`stopped` fires) is cancelled. */
export function claudeElicitationHandler(
  activeTurn: () => { callbacks: AgentCallbacks; stopped: AbortSignal } | undefined,
): NonNullable<Options["onElicitation"]> {
  return (request, { signal }) => {
    const turn = activeTurn();
    const elicitation = claudeElicitationRequest(request);
    if (!turn || !elicitation) return Promise.resolve({ action: "decline" });
    // A host's answer is typed loosely on purpose; the MCP server validates it.
    return answerMcpElicitation(turn.callbacks.onMcpElicitation, elicitation, [
      signal,
      turn.stopped,
    ]) as Promise<ElicitationResult>;
  };
}
