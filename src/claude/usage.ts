/** How full a Claude session's context is: live from each message, settled by
 * the turn's `result`. */
import type { ClaudeAssistantLine, ClaudeModelUsage, ClaudeResultLine, ClaudeUsage } from "./stream.js";
import { contextWindowForModel, toContextWindow, tokenUsage, toTokenCount, type TokenUsage } from "../usage.js";

/** What a Claude session learns in one turn and the next turn needs: the
 * start-up line names the qualified model only once per process, and a
 * `result` reports each model's real window only at the end of a turn. */
export interface ClaudeSessionState {
  /** The init line's fully-qualified model id, variant marker included. */
  model?: string;
  /** The window each model's `result` reported, keyed by its exact id, so
   * a later turn's live usage matches what its result will report. */
  contextWindows: Map<string, number>;
  /** When the usage limit in force resets, in seconds since the epoch: the CLI
   * may say it once, and refuse several turns. */
  limitResetsAt?: number | undefined;
}

/** Fresh state for a new Claude session. */
export function createClaudeSessionState(): ClaudeSessionState {
  return { contextWindows: new Map() };
}

/** The window a result reported for the model this session, else the one
 * `reported` now, else a guess from its id. */
export function knownContextWindow(
  session: ClaudeSessionState,
  model: string | undefined,
  reported?: number,
): number | undefined {
  return (
    (model !== undefined ? session.contextWindows.get(model) : undefined) ?? reported ?? contextWindowForModel(model)
  );
}

/** Normalize a Claude usage block into the shared shape. Context occupancy is
 * fresh input plus both cache lanes; only cache *reads* count as "cached". */
function toClaudeUsage(usage: ClaudeUsage, model: string | undefined, contextWindow: number | undefined): TokenUsage {
  const input = toTokenCount(usage.input_tokens);
  const cacheRead = toTokenCount(usage.cache_read_input_tokens);
  const cacheCreation = toTokenCount(usage.cache_creation_input_tokens);
  return tokenUsage(
    {
      contextTokens: input + cacheRead + cacheCreation,
      inputTokens: input,
      cachedInputTokens: cacheRead,
      outputTokens: toTokenCount(usage.output_tokens),
    },
    model,
    contextWindow,
  );
}

/** Drop a Claude model id's `[...]` variant marker so `claude-opus-4-8` (from
 * an assistant message) matches `claude-opus-4-8[1m]` (a modelUsage key). */
function baseModelId(model: string): string {
  return model.replace(/\[[^\]]*\]$/, "");
}

/** Restore the variant marker an assistant message dropped. Claude Code names
 * the qualified model (`claude-opus-4-8[1m]`) once, on the init line, and
 * reports the bare id on every assistant message — and that marker is the only
 * thing that tells a 1M session apart from the 200k default, so guessing the
 * live window from the bare id reads a 1M turn as 200k until the result event
 * corrects it. Only the same base model inherits the marker: a sub-agent or a
 * mid-turn switch keeps its own id. */
function qualifyModel(model: string | undefined, sessionModel: string | undefined): string | undefined {
  if (!model) return sessionModel;
  if (!sessionModel) return model;
  return baseModelId(sessionModel) === baseModelId(model) ? sessionModel : model;
}

/** Match the responding model in the result's per-model rollup. On success
 * we can fall back to the largest window when the model is unknown. A failed
 * result can list only helper calls, so it requires a match. */
function pickPrimaryModel(
  modelUsage: Record<string, ClaudeModelUsage>,
  preferred: string | undefined,
  allowFallback: boolean,
): { model: string; contextWindow: number | undefined } | undefined {
  const entries = Object.entries(modelUsage);
  if (preferred) {
    // Exact first: the bare id and its `[1m]` variant can both be listed.
    const base = baseModelId(preferred);
    const match = entries.find(([key]) => key === preferred) ?? entries.find(([key]) => baseModelId(key) === base);
    if (match) return { model: match[0], contextWindow: toContextWindow(match[1].contextWindow) };
  }
  let best = entries[0];
  if (!allowFallback || !best) return undefined;
  for (const entry of entries) {
    if ((toContextWindow(entry[1].contextWindow) ?? 0) > (toContextWindow(best[1].contextWindow) ?? 0)) {
      best = entry;
    }
  }
  return { model: best[0], contextWindow: toContextWindow(best[1].contextWindow) };
}

/** Whether a usage block counts any prompt or output tokens. */
function countsTokens(usage: ClaudeUsage): boolean {
  return (
    (usage.input_tokens ?? 0) > 0 ||
    (usage.output_tokens ?? 0) > 0 ||
    (usage.cache_read_input_tokens ?? 0) > 0 ||
    (usage.cache_creation_input_tokens ?? 0) > 0
  );
}

export interface ClaudeUsageMeter {
  /** The usage last reported for the turn, unless a compaction outdated it. */
  readonly last: TokenUsage | undefined;
  /** An assistant message of the parent conversation. */
  message(message: NonNullable<ClaudeAssistantLine["message"]>): void;
  /** The conversation was compacted. */
  compacted(): void;
  /** The turn's `result`. */
  result(line: ClaudeResultLine, isError: boolean): void;
}

/** Follows one turn's context usage, telling `onUsage` each time it is known
 * anew. What a `result` teaches about each model's window goes into `session`. */
export function createClaudeUsageMeter(
  session: ClaudeSessionState,
  onUsage: (usage: TokenUsage) => void,
): ClaudeUsageMeter {
  let lastAssistantModel: string | undefined;
  let lastMessageUsage: ClaudeUsage | undefined;
  let last: TokenUsage | undefined;
  /** The turn's summed counts include requests made before a compaction. */
  let totalsSpanCompaction = false;

  const emit = (usage: TokenUsage): void => {
    last = usage;
    onUsage(usage);
  };

  return {
    get last() {
      return last;
    },
    message(message) {
      // Synthetic notices, such as usage limits, carry no model output and
      // would overwrite real usage.
      if (message.model === "<synthetic>") return;
      const model = qualifyModel(message.model, session.model);
      // Track the responding model even on messages without usage, so the
      // result event can attribute usage to it rather than the largest-window
      // model in a multi-model turn.
      if (model) lastAssistantModel = model;
      if (!message.usage) return;
      // Live window is what an earlier result reported for the model, else
      // a guess from its id; the `result` event corrects it with the
      // authoritative modelUsage window.
      lastMessageUsage = message.usage;
      emit(toClaudeUsage(message.usage, model, knownContextWindow(session, model)));
    },
    compacted() {
      // Every size measured so far describes the history just replaced. Only
      // a request made after the boundary says how full the context is now.
      totalsSpanCompaction = true;
      lastMessageUsage = undefined;
      last = undefined;
    },
    result(line, isError) {
      // Remembered whether or not this result reports usage, so the next
      // turn's live window is the one Claude Code really runs the model at.
      for (const [key, entry] of Object.entries(line.modelUsage)) {
        const window = toContextWindow(entry.contextWindow);
        if (window !== undefined) session.contextWindows.set(key, window);
      }
      // The result event's usage sums every request in the turn, so it does
      // not describe context occupancy on a multi-request turn — the last
      // per-message usage does. Take only the authoritative model/window
      // from here, falling back to the summed counts when no message carried
      // usage (then the turn had a single request and they coincide).
      // Skip zero totals and totals across a compaction. A failure can count
      // helper calls even when the parent never ran. Require a matching
      // per-model entry before using its totals.
      const preferred = lastAssistantModel ?? session.model;
      const primary = pickPrimaryModel(line.modelUsage, preferred, !isError);
      const totalsUsable = !totalsSpanCompaction && (!isError || primary !== undefined);
      const occupancy =
        lastMessageUsage ?? (totalsUsable && line.usage && countsTokens(line.usage) ? line.usage : undefined);
      if (!occupancy) return;
      const model = primary?.model ?? (isError ? preferred : lastAssistantModel);
      emit(toClaudeUsage(occupancy, model, primary?.contextWindow ?? knownContextWindow(session, model)));
    },
  };
}
