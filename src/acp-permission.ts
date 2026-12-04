/**
 * Answering an Agent Client Protocol (ACP) agent's `session/request_permission`
 * through the host's callback: shared by every ACP provider, which each decide
 * first whether a request reaches the host at all.
 */
import { pickPermissionOption, type AcpPermissionOption } from "./acp-items.js";
import type { ToolUseInfo } from "./types.js";

export interface AcpPermissionRequest {
  /** `question`: the agent's own question to the user, not an approval. */
  kind: "approval" | "question";
  toolCall: ToolUseInfo;
  options: Array<{ id: string; name: string; kind: string }>;
  /** The files the request is about (its locations and diff targets), when
   * the provider reports them. */
  paths?: string[];
}

/** An option id from the request, or "cancel". */
export type AcpPermissionAnswer = string;

export type AcpPermissionCallback = (
  request: AcpPermissionRequest,
  context: { signal: AbortSignal },
) => Promise<AcpPermissionAnswer>;

/** The response that answers a request without choosing an option. */
export const ACP_CANCELLED = { outcome: { outcome: "cancelled" } } as const;

/** The response that chooses `optionId`. */
export function acpSelected(optionId: string): { outcome: { outcome: "selected"; optionId: string } } {
  return { outcome: { outcome: "selected", optionId } };
}

/** The response that declines a request: the reject option of an approval,
 * or a cancel when there is none, and always a cancel for a question. */
export function acpRejected(kind: AcpPermissionRequest["kind"], choices: readonly AcpPermissionOption[]): unknown {
  if (kind === "question") return ACP_CANCELLED;
  const id = pickPermissionOption(choices, "reject_once");
  return id ? acpSelected(id) : ACP_CANCELLED;
}

export interface AskAcpPermissionInput {
  kind: AcpPermissionRequest["kind"];
  toolCall: ToolUseInfo;
  choices: readonly AcpPermissionOption[];
  callback?: AcpPermissionCallback;
  /** See {@link AcpPermissionRequest.paths}. */
  paths?: string[];
  /** Fires when the answer stops mattering (the turn ended): the request is
   * cancelled and a late answer ignored. */
  ended: AbortSignal;
}

/** Ask the host's callback and turn its answer into the response. With no
 * callback, a throwing one, or an empty answer, the request is declined; an
 * unknown option, "cancel", or the turn ending first cancels it. */
export async function askAcpPermission(input: AskAcpPermissionInput): Promise<unknown> {
  const { kind, choices, callback } = input;
  if (input.ended.aborted) return ACP_CANCELLED;
  if (!callback) return acpRejected(kind, choices);
  const answered = new AbortController();
  const fire = () => answered.abort();
  input.ended.addEventListener("abort", fire, { once: true });
  try {
    const answer = await new Promise<string | undefined>((resolve) => {
      answered.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      if (input.ended.aborted) {
        resolve(undefined);
        return;
      }
      Promise.resolve()
        .then(() => callback({
          kind,
          toolCall: input.toolCall,
          options: choices.map((choice) => ({ id: choice.optionId, name: choice.name ?? choice.optionId, kind: choice.kind ?? "" })),
          ...(input.paths ? { paths: input.paths } : {}),
        }, { signal: answered.signal }))
        .then((value) => resolve(value), () => resolve(undefined));
    });
    if (answered.signal.aborted) return ACP_CANCELLED;
    if (answer === undefined) return acpRejected(kind, choices);
    if (answer === "cancel") return ACP_CANCELLED;
    return choices.some((choice) => choice.optionId === answer) ? acpSelected(answer) : ACP_CANCELLED;
  } finally {
    input.ended.removeEventListener("abort", fire);
  }
}
