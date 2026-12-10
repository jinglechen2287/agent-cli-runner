import { runAborted } from "./errors.js";
import { withoutUndefined } from "./internal.js";
import {
  createOpencodeSession,
  type CreateOpencodeSessionOptions,
  type OpencodeTurnOptions,
} from "./opencode-session.js";
import type { CommonRunOptions, RunResult } from "./types.js";

export type RunOpencodeOptions = CommonRunOptions
  & Omit<CreateOpencodeSessionOptions, "cwd" | "executablePath" | "env" | "spawnFn" | "signal">
  & Pick<OpencodeTurnOptions, "imagePaths" | "onPermissionRequest">;

/** One OpenCode turn: open a session (or resume or fork one), run the prompt,
 * close it. */
export async function runOpencode(opts: RunOpencodeOptions): Promise<RunResult> {
  if (opts.signal?.aborted) throw runAborted("opencode");
  const {
    prompt,
    cwd,
    executablePath,
    env,
    signal,
    timeoutMs,
    spawnFn,
    imagePaths,
    onPermissionRequest,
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
  const session = await createOpencodeSession({
    cwd,
    ...sessionOptions,
    ...withoutUndefined({ executablePath, env, spawnFn, signal }),
  });
  try {
    return await session.runTurn({
      prompt,
      ...withoutUndefined({
        imagePaths,
        signal,
        timeoutMs,
        onPermissionRequest,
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
