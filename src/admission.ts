/** Whether a turn or a compaction may start, on every provider. */
import type { AgentProvider } from "./providers.js";
import { checkLimits, type RunLimits } from "./run-limits.js";
import { refuseUnsupportedCompactOptions, refuseUnsupportedTurnOptions } from "./supported-options.js";

/** Refuse a turn or a compaction that can't start. All providers check in this
 * order: a closed or busy session says so whatever it is asked, and a run that
 * is stopped or out of time ends as such whatever else its options say. What a
 * provider checks of its own comes after. `assertFree` throws when the session
 * is closed or busy. */
export function assertAdmissible(
  provider: AgentProvider,
  what: "turn" | "compaction",
  options: RunLimits,
  assertFree: () => void,
): void {
  assertFree();
  checkLimits(provider, options);
  (what === "turn" ? refuseUnsupportedTurnOptions : refuseUnsupportedCompactOptions)(provider, options);
}
