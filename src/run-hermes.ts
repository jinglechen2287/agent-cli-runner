import { runAborted, runTimedOut } from "./errors.js";
import {
  createHermesSession,
  type CreateHermesSessionOptions,
  type HermesTurnOptions,
} from "./hermes-session.js";
import { withoutUndefined } from "./internal.js";
import type { CommonRunOptions, RunResult } from "./types.js";

export type RunHermesOptions = CommonRunOptions
  & Omit<CreateHermesSessionOptions, "cwd" | "executablePath" | "env" | "spawnFn" | "signal" | "onContinuation">
  & Pick<HermesTurnOptions, "imagePaths">;

/** One Hermes turn: open a session (or resume or fork one), run the prompt,
 * close it. The conversation stays with Hermes's gateway unless the session
 * is ephemeral, isolated or a fork. */
export async function runHermes(opts: RunHermesOptions): Promise<RunResult> {
  if (opts.signal?.aborted) throw runAborted("hermes");
  const {
    prompt,
    cwd,
    executablePath,
    env,
    signal,
    timeoutMs,
    spawnFn,
    imagePaths,
    onSessionId,
    onAssistantText,
    onAssistantTextDelta,
    onThinkingDelta,
    onToolUse,
    onToolResult,
    onBackgroundAgentUpdate,
    onStderr,
    onUsage,
    onCompaction,
    onCompactionStart,
    onCompactionFailed,
    onMcpStatus,
    onMcpElicitation,
    ...sessionOptions
  } = opts;
  // `timeoutMs` bounds the whole run, opening included.
  const until = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
  const opening = new AbortController();
  const stopOpening = () => opening.abort();
  signal?.addEventListener("abort", stopOpening, { once: true });
  const deadline = timeoutMs === undefined ? undefined : setTimeout(stopOpening, timeoutMs);
  let session: Awaited<ReturnType<typeof createHermesSession>>;
  try {
    session = await createHermesSession({
      cwd,
      ...sessionOptions,
      ...withoutUndefined({ executablePath, env, spawnFn, onMcpElicitation }),
      signal: opening.signal,
    });
  } catch (error) {
    if (signal?.aborted) throw runAborted("hermes");
    if (opening.signal.aborted) throw runTimedOut("hermes", timeoutMs);
    throw error;
  } finally {
    if (deadline) clearTimeout(deadline);
    signal?.removeEventListener("abort", stopOpening);
  }
  try {
    const left = until === undefined ? undefined : until - Date.now();
    // Opening may have used the whole budget: no turn starts past the deadline.
    if (left !== undefined && left <= 0) throw runTimedOut("hermes", timeoutMs);
    return await session.runTurn({
      prompt,
      ...withoutUndefined({
        imagePaths,
        signal,
        timeoutMs: left,
        onSessionId,
        onAssistantText,
        onAssistantTextDelta,
        onThinkingDelta,
        onToolUse,
        onToolResult,
        onBackgroundAgentUpdate,
        onStderr,
        onUsage,
        onCompaction,
        onCompactionStart,
        onCompactionFailed,
        onMcpStatus,
        onMcpElicitation,
      }),
    });
  } finally {
    await session.close();
  }
}
