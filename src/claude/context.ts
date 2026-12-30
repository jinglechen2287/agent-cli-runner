/** Asking the Claude CLI how much its context holds. */
import type { ClaudeQuery } from "./options.js";
import { knownContextWindow, type ClaudeSessionState } from "./usage.js";
import { raceTimeout } from "../timing.js";
import { toContextWindow, tokenUsage, type TokenUsage } from "../usage.js";

/** How long measuring the context after a compaction may take before the
 * turn settles without a size. */
const CONTEXT_MEASURE_TIMEOUT_MS = 10_000;

/** What the context holds now, by the CLI's own count; undefined when it
 * can't say in time. Best effort: a size is never worth failing a turn. */
export async function measureClaudeContext(
  runtime: Pick<ClaudeQuery, "getContextUsage">,
  session: ClaudeSessionState,
): Promise<TokenUsage | undefined> {
  if (!runtime.getContextUsage) return undefined;
  try {
    const measured = await raceTimeout(
      [runtime.getContextUsage({ detail: "full" })],
      CONTEXT_MEASURE_TIMEOUT_MS,
      () => new Error("timed out"),
      { unref: true },
    );
    const total = measured.totalTokens;
    if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return undefined;
    // The init line's model keeps its window marker (`[1m]`); the answer's
    // may not.
    const model = session.model ?? measured.model;
    return tokenUsage(
      { contextTokens: Math.round(total), inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      model,
      knownContextWindow(session, model, toContextWindow(measured.maxTokens)),
    );
  } catch {
    return undefined;
  }
}
