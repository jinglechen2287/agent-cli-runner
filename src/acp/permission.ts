/**
 * Answering an Agent Client Protocol (ACP) agent's `session/request_permission`
 * through the host's callback, and deciding first whether a request reaches the
 * host at all, for every ACP provider.
 */
import { askHost } from "../ask-host.js";
import { isRecord, optionalRecord, optionalString } from "../internal.js";
import type { AcpPermissionCallback, AcpPermissionRequest, ToolUseInfo } from "../types.js";

export type { AcpPermissionAnswer, AcpPermissionCallback, AcpPermissionRequest } from "../types.js";

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

/** The options of a permission request, as far as they are well formed. */
export function permissionOptions(value: unknown): AcpPermissionOption[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option) => {
    if (!isRecord(option) || typeof option.optionId !== "string") return [];
    return [
      {
        optionId: option.optionId,
        ...(typeof option.name === "string" ? { name: option.name } : {}),
        ...(typeof option.kind === "string" ? { kind: option.kind } : {}),
      },
    ];
  });
}

/** A `session/request_permission`, read. */
export interface ReadPermissionRequest {
  /** The session it is about, where the agent says. */
  sessionId: string | undefined;
  /** The call it is about, or "" where the agent doesn't say. */
  toolCallId: string;
  /** What it says of the call, as an update of one would. */
  update: Record<string, unknown>;
  choices: AcpPermissionOption[];
}

export function readPermissionRequest(params: Record<string, unknown>): ReadPermissionRequest {
  const update = optionalRecord(params.toolCall) ?? {};
  return {
    sessionId: optionalString(params.sessionId),
    toolCallId: optionalString(update.toolCallId) ?? "",
    update,
    choices: permissionOptions(params.options),
  };
}

/** What a permission request is answered with, in ACP's wire form. */
export type AcpPermissionResponse =
  { outcome: { outcome: "cancelled" } } | { outcome: { outcome: "selected"; optionId: string } };

/** The response that answers a request without choosing an option. */
export const ACP_CANCELLED: AcpPermissionResponse = { outcome: { outcome: "cancelled" } };

/** The response that chooses `optionId`. */
export function acpSelected(optionId: string): AcpPermissionResponse {
  return { outcome: { outcome: "selected", optionId } };
}

/** The response that declines a request: the reject option of an approval,
 * or a cancel when there is none, and always a cancel for a question. */
export function acpRejected(
  kind: AcpPermissionRequest["kind"],
  choices: readonly AcpPermissionOption[],
): AcpPermissionResponse {
  if (kind === "question") return ACP_CANCELLED;
  const id = choices.find((choice) => choice.kind === "reject_once")?.optionId;
  return id ? acpSelected(id) : ACP_CANCELLED;
}

/** The response that allows a request once, for a host that approves
 * everything, or a cancel when the agent offers no such option. */
export function acpAllowedOnce(choices: readonly AcpPermissionOption[]): AcpPermissionResponse {
  const id = choices.find((choice) => choice.kind === "allow_once")?.optionId;
  return id ? acpSelected(id) : ACP_CANCELLED;
}

/** What decides whether a request reaches the host. */
export interface PermissionStance {
  kind: AcpPermissionRequest["kind"];
  /** It is about another conversation than the session's. */
  foreign: boolean;
  /** The run may use no tool, and gets no answers. */
  isolated: boolean;
  /** It may still be of a turn that was stopped. */
  stopped: boolean;
  /** The host allows every tool call without being asked. */
  allowAll: boolean;
}

/** Whether a request is refused, allowed once or put to the host, on every
 * provider. Nothing that is refused is allowed by `allowAll`. */
export function permissionVerdict({
  kind,
  foreign,
  isolated,
  stopped,
  allowAll,
}: PermissionStance): "refuse" | "allow" | "ask" {
  if (foreign || isolated || stopped) return "refuse";
  return allowAll && kind === "approval" ? "allow" : "ask";
}

export interface AskAcpPermissionInput {
  kind: AcpPermissionRequest["kind"];
  toolCall: ToolUseInfo;
  choices: readonly AcpPermissionOption[];
  callback?: AcpPermissionCallback;
  /** See {@link AcpPermissionRequest.paths}. */
  paths?: string[];
  /** Fires when the answer stops mattering (the turn ended, or the agent
   * withdrew the request): the request is cancelled and a late answer ignored.
   * Any one of several does. */
  ended: AbortSignal | readonly AbortSignal[];
}

/** Ask the host's callback and turn its answer into the response. With no
 * callback, a throwing one, or an empty answer, the request is declined; an
 * unknown option, "cancel", or `ended` firing first cancels it. */
export async function askAcpPermission(input: AskAcpPermissionInput): Promise<AcpPermissionResponse> {
  const { kind, choices, callback } = input;
  const signals = input.ended instanceof AbortSignal ? [input.ended] : input.ended;
  if (signals.some((signal) => signal.aborted)) return ACP_CANCELLED;
  if (!callback) return acpRejected(kind, choices);
  const answer = await askHost(
    (context) =>
      callback(
        {
          kind,
          // The runner goes on to use its own.
          toolCall: structuredClone(input.toolCall),
          options: choices.map((choice) => ({
            id: choice.optionId,
            name: choice.name ?? choice.optionId,
            kind: choice.kind ?? "",
          })),
          ...(input.paths?.length ? { paths: input.paths } : {}),
        },
        context,
      ),
    signals,
  );
  if (answer.outcome === "cancelled") return ACP_CANCELLED;
  if (answer.outcome === "threw" || answer.value === undefined) return acpRejected(kind, choices);
  if (answer.value === "cancel") return ACP_CANCELLED;
  return choices.some((choice) => choice.optionId === answer.value) ? acpSelected(answer.value) : ACP_CANCELLED;
}
