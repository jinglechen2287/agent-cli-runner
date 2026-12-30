/** What JSON-RPC's own error codes say a refused request is about. */
import type { ProviderTurnErrorKind } from "./errors.js";

/** A method the agent doesn't have, and parameters it doesn't take. */
const KINDS: ReadonlyMap<unknown, ProviderTurnErrorKind> = new Map([
  [-32601, "unsupported"],
  [-32602, "invalid_request"],
]);

/** The kind of failure a JSON-RPC error code names, or undefined for a code
 * that is the agent's own. */
export function jsonRpcErrorKind(code: unknown): ProviderTurnErrorKind | undefined {
  return KINDS.get(code);
}
