/** A host's callbacks, and how long a run may call them. */
import { safeCallback, withoutUndefined } from "./internal.js";
import type { AgentCallbacks } from "./types.js";

/** A copy for the host to keep and change. The runner still goes by its own: it
 * builds the next snapshot from the last one, and a call's input decides what a
 * turn waits for and what a permission request is about. */
const copied = <Told>(told: Told): [Told] => [structuredClone(told)];

/** Every callback there is, with those `given` made silent once the run is
 * `over`. What the host throws stops here, so whoever tells it needs no guard. */
function guarded(over: () => boolean, given: AgentCallbacks) {
  const tell = <Args extends unknown[]>(
    callback: ((...args: Args) => unknown) | undefined,
    handOver: (...args: Args) => Args = (...args) => args,
  ) =>
    callback &&
    ((...args: Args): void => {
      if (over()) return;
      // Outside what is forgiven the host: failing to copy is a failure of the runner's.
      const own = handOver(...args);
      safeCallback(() => callback.apply(given, own));
    });
  // A new callback fails to compile until it is here.
  return {
    onSessionId: tell(given.onSessionId),
    onAssistantText: tell(given.onAssistantText),
    onAssistantTextDelta: tell(given.onAssistantTextDelta),
    onThinkingDelta: tell(given.onThinkingDelta),
    onThinkingStart: tell(given.onThinkingStart),
    onThinkingEnd: tell(given.onThinkingEnd),
    onToolUse: tell(given.onToolUse, copied),
    // Made for the host alone: the runner is done with a call once it has its result.
    onToolResult: tell(given.onToolResult),
    onBackgroundAgentUpdate: tell(given.onBackgroundAgentUpdate, copied),
    onStderr: tell(given.onStderr),
    onUsage: tell(given.onUsage, copied),
    onCompaction: tell(given.onCompaction),
    onCompactionStart: tell(given.onCompactionStart),
    onCompactionFailed: tell(given.onCompactionFailed),
    onMcpStatus: tell(given.onMcpStatus, copied),
    onMcpElicitation: given.onMcpElicitation,
  } satisfies Record<keyof AgentCallbacks, unknown>;
}

/** The callbacks among `given`, silent once the run is `over`: one message of a
 * CLI can make several calls, and any of them may be where the host closes the
 * session or stops the run. The one that answers a question goes through as it
 * is, since `askHost` ends that with the run. Each snapshot and each tool use is the
 * host's own. */
export const callbacksUntil = (over: () => boolean, given: AgentCallbacks): AgentCallbacks =>
  withoutUndefined(guarded(over, given));
