/** What every provider reads of a background agent's status. */
import type { BackgroundAgentStatus } from "./types.js";

/** Whether a background agent has finished, however it ended. */
export function isTerminalAgentStatus(status: BackgroundAgentStatus): boolean {
  return status === "completed" || status === "failed" || status === "interrupted";
}
