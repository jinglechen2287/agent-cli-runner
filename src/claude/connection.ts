/** The CLI under a Claude session, run through the Agent SDK: what it is sent,
 * what it writes, and stopping it. */
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createInputQueue } from "./input.js";
import type { ClaudeQuery, ClaudeQueryFn } from "./options.js";
import { createClaudeProcess, type ClaudeProcess } from "./process.js";
import { runnerFailure } from "../errors.js";
import { isRecord } from "../internal.js";
import type { SpawnFn } from "../types.js";

export interface ClaudeConnectionOptions {
  queryFn: ClaudeQueryFn;
  cwd: string;
  spawnFn: SpawnFn | undefined;
  queryOptions: (spawn: ClaudeProcess["spawn"]) => Options;
  onStderr(text: string): void;
  /** Finds out more of why the CLI exited before it said anything, until
   * `signal` fires. Never rejects. */
  explainExit?: ((exit: Error, signal: AbortSignal) => Promise<Error>) | undefined;
}

export interface ClaudeConnectionListeners {
  message(message: unknown): void;
  /** Nothing more is read, with why: the CLI went away by itself, or `message`
   * threw. `started` is false when the CLI never ran at all. */
  end(error: Error, started: boolean): void;
}

export interface ClaudeConnection {
  /** Start the CLI, once. Even where that fails there can be one to `stop`. */
  start(): ClaudeQuery;
  /** Start reading what the CLI writes. */
  listen(listeners: ClaudeConnectionListeners): void;
  send(message: SDKUserMessage): void;
  /** Take back what was sent and has yet to be read: the CLI never sees it.
   * Only on the way to `stop`. */
  withdraw(): SDKUserMessage[];
  /** Read nothing more, and terminate the process tree. Resolves once it has exited. */
  stop(): Promise<void>;
}

/** What a message is, for an error to name it by. */
const messageName = (message: unknown): string =>
  isRecord(message) && typeof message.type === "string" ? `${message.type} message` : "message";

export function createClaudeConnection(options: ClaudeConnectionOptions): ClaudeConnection {
  const input = createInputQueue();
  const cli = createClaudeProcess({ cwd: options.cwd, spawnFn: options.spawnFn, onStderr: options.onStderr });
  let runtime: ClaudeQuery | undefined;
  const stopped = new AbortController();
  let explaining: Promise<Error> | undefined;

  const readMessages = async (messages: ClaudeQuery, listeners: ClaudeConnectionListeners): Promise<void> => {
    const end = (error: Error, started = cli.started): void => {
      if (!stopped.signal.aborted) listeners.end(error, started);
    };
    let heard = false;
    const exited = async (cause?: unknown): Promise<void> => {
      const exit = cli.exitError(cause);
      if (heard || stopped.signal.aborted || !options.explainExit) return end(exit);
      explaining = options.explainExit(exit, stopped.signal);
      end(await explaining);
    };
    try {
      for await (const message of messages) {
        if (stopped.signal.aborted) return;
        heard = true;
        try {
          listeners.message(message);
        } catch (error) {
          // The listener left its work half done, which is no failure of the CLI's.
          return end(runnerFailure("claude", `Claude's ${messageName(message)}`, error), true);
        }
      }
    } catch (error) {
      return exited(error);
    }
    return exited();
  };

  return {
    start() {
      try {
        runtime = options.queryFn({ prompt: input.iterable, options: options.queryOptions(cli.spawn) });
        return runtime;
      } catch (error) {
        throw cli.exitError(error);
      }
    },
    listen(listeners) {
      if (runtime) void readMessages(runtime, listeners);
    },
    send: input.push,
    withdraw: input.withdraw,
    async stop() {
      stopped.abort();
      input.end();
      try {
        runtime?.close();
      } catch {
        // The query may already have shut down.
      }
      await Promise.all([cli.kill(), explaining]);
    },
  };
}
