/** Answering what Hermes asks: approvals of its tool calls, and questions of its own or an MCP server's. */
import { mergeAcpToolCall } from "../acp/items.js";
import {
  acpAllowedOnce,
  acpRejected,
  askAcpPermission,
  permissionVerdict,
  readPermissionRequest,
  type AcpPermissionOption,
  type AcpPermissionResponse,
} from "../acp/permission.js";
import { UnsupportedServerRequestError } from "../errors.js";
import { isRecord, optionalString } from "../internal.js";
import type { JsonRpcServerRequestHandler } from "../jsonrpc-process.js";
import { answerMcpElicitation, formSchema } from "../mcp-elicitation.js";
import type { McpElicitationRequest } from "../types.js";
import { hermesPaths, hermesToolUse } from "./items.js";
import type { HermesPrompts } from "./prompts.js";
import type { HermesSessionState, Run } from "./run.js";

/** A question of Hermes's as every provider's hosts are asked one. */
function elicitationRequest(params: Record<string, unknown>): McpElicitationRequest {
  const message = optionalString(params.message) ?? "";
  return params.mode === "url" && typeof params.url === "string"
    ? { serverName: "hermes", message, mode: "url", url: params.url }
    : { serverName: "hermes", message, mode: "form", requestedSchema: formSchema(params.requestedSchema) };
}

/** `response`, declining rather than cancelling: Hermes keeps waiting on a cancelled approval. */
function declined(response: AcpPermissionResponse, choices: readonly AcpPermissionOption[]): AcpPermissionResponse {
  return response.outcome.outcome === "cancelled" ? acpRejected("approval", choices) : response;
}

export interface HermesQuestionsOptions {
  state: HermesSessionState;
  prompts: HermesPrompts;
  /** Names of the MCP servers the session passed. */
  servers: readonly string[];
  /** The session's own callbacks. */
  ofSession: Pick<Run["callbacks"], "onPermissionRequest" | "onMcpElicitation">;
  /** The run may use no tool, and gets no answers. */
  isolated: boolean;
  /** Every approval is allowed once (`dangerouslySkipPermissions`). */
  allowAll: boolean;
  /** Whose settings Hermes is changing right now. */
  settingsChangingFor: () => Run | "session" | undefined;
  /** Fires when the session closes, ending approvals asked outside any run. */
  sessionEnded: AbortSignal;
  /** Fires once a turn's settings are back, or can't be waited for. A closing
   * session still puts them back, which may take an approval. */
  settingsEnded: AbortSignal;
  /** A run for a request that reaches none, when the host takes it. */
  startContinuation: () => Run | undefined;
}

export function createHermesQuestions(options: HermesQuestionsOptions): JsonRpcServerRequestHandler {
  const {
    state,
    prompts,
    servers,
    ofSession,
    isolated,
    allowAll,
    settingsChangingFor,
    sessionEnded,
    settingsEnded,
    startContinuation,
  } = options;

  /** Who answers an approval or a question: whoever caused it. While settings
   * change, that is the session or the turn they change for. Otherwise it is
   * the run under way, then the session's callbacks. A request that reaches no
   * run starts a continuation, and without one it is declined. */
  const answerer = (): { target?: Run; callbacks: Run["callbacks"]; ended: AbortSignal[] } => {
    const changingFor = settingsChangingFor();
    if (state.settingUp) return { callbacks: ofSession, ended: [sessionEnded] };
    if (changingFor === "session") return { callbacks: ofSession, ended: [settingsEnded] };
    const target = changingFor ?? state.run ?? startContinuation();
    return target && !target.over
      ? {
          target,
          callbacks: { ...ofSession, ...target.callbacks },
          ended: [target.stopped, ...(changingFor || !target.prompt ? [] : [target.prompt.questionsOver.signal])],
        }
      : { callbacks: {}, ended: [sessionEnded] };
  };

  /** Ask the host, which holds a continuation open until it answers. */
  const asking = async <T>(target: Run | undefined, ask: () => Promise<T>): Promise<T> => {
    if (!target) return ask();
    target.pendingAsks += 1;
    try {
      return await ask();
    } finally {
      target.pendingAsks -= 1;
      prompts.armQuiet(target);
    }
  };

  /** Whether a request names another conversation of the gateway's. */
  const isForeign = (sessionId: string | undefined): boolean =>
    Boolean(state.sessionId) && sessionId !== undefined && sessionId !== state.sessionId;

  const askPermission = async (params: Record<string, unknown>): Promise<AcpPermissionResponse> => {
    const { sessionId, toolCallId, update, choices } = readPermissionRequest(params);
    const verdict = permissionVerdict({
      kind: "approval",
      foreign: isForeign(sessionId),
      isolated,
      // Settings still go back after a turn was stopped, which may take an approval.
      stopped: state.muted && !settingsChangingFor(),
      allowAll,
    });
    if (verdict === "refuse") return acpRejected("approval", choices);
    if (verdict === "allow") return declined(acpAllowedOnce(choices), choices);
    const { target, callbacks, ended } = answerer();
    const call = mergeAcpToolCall(target?.calls.get(toolCallId), update) ?? { toolCallId: toolCallId || "permission" };
    const paths = hermesPaths(call);
    const response = await asking(target, () =>
      askAcpPermission({
        kind: "approval",
        toolCall: hermesToolUse(call, servers),
        choices,
        ...(callbacks.onPermissionRequest ? { callback: callbacks.onPermissionRequest } : {}),
        paths,
        ended,
      }),
    );
    return declined(response, choices);
  };

  const askQuestion = async (params: Record<string, unknown>): Promise<unknown> => {
    if (isolated || isForeign(optionalString(params.sessionId))) return { action: "decline" };
    const { target, callbacks, ended } = answerer();
    return asking(target, () => answerMcpElicitation(callbacks.onMcpElicitation, elicitationRequest(params), ended));
  };

  return async (request) => {
    const params = isRecord(request.params) ? request.params : {};
    if (request.method === "session/request_permission") return askPermission(params);
    if (request.method === "elicitation/create") return askQuestion(params);
    throw new UnsupportedServerRequestError(request.method);
  };
}
