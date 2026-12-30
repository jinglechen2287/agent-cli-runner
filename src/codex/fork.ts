/**
 * Lasting forks of Codex threads: a copy that a new session carries on from.
 * A run's `forkSessionId` makes a throwaway copy instead.
 */
import { resolve } from "node:path";
import { withCodexAppServer } from "./client.js";
import type { RunCodexOptions } from "./options.js";
import { forkedThreadId } from "./thread.js";
import { withoutUndefined } from "../internal.js";
import { openWithin } from "../run-limits.js";

/** Copying a thread is quick; this bounds an app-server that hangs. */
const DEFAULT_FORK_TIMEOUT_MS = 60_000;

export interface ForkCodexThreadOptions {
  cwd: string;
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  /** Bounds the whole fork, the app-server's start included. Default 60 s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  spawnFn?: RunCodexOptions["spawnFn"];
}

/** Fork a Codex thread into a new one that is kept, as one `resumeSessionId`
 * continues, through a one-shot app-server that is closed however the fork
 * ends. Answers the new thread's id. */
export async function forkCodexThread(threadId: string, options: ForkCodexThreadOptions): Promise<string> {
  const { signal, timeoutMs = DEFAULT_FORK_TIMEOUT_MS } = options;
  const cwd = resolve(options.cwd);
  let copy: string | undefined;
  try {
    // One deadline for starting the app-server and forking together.
    const { opened } = await openWithin("codex", { ...withoutUndefined({ signal }), timeoutMs }, (stop) =>
      withCodexAppServer(
        {
          cwd,
          requestTimeoutMs: timeoutMs,
          signal: stop,
          ...withoutUndefined({
            executablePath: options.executablePath,
            env: options.env,
            spawnFn: options.spawnFn,
          }),
        },
        async (client) => {
          copy = forkedThreadId(
            await client.request("thread/fork", { threadId, cwd, ephemeral: false, excludeTurns: true }),
            threadId,
          );
          return copy;
        },
      ),
    );
    return opened;
  } catch (error) {
    // Once the copy exists only this call knows its id, which neither the time
    // limit nor the signal may lose.
    if (copy !== undefined) return copy;
    throw error;
  }
}
