/**
 * The life of a Codex session, on top of `src/session-life.ts`: the turn or
 * compaction under way, and archiving its thread as it closes.
 */
import { CodexTurnError } from "../errors.js";
import { safeCallback } from "../internal.js";
import { createSessionLife, type SessionClose, type SessionLife } from "../session-life.js";
import { settledWithin } from "../timing.js";
import type { CodexAppServerClient } from "./client.js";
import { codexExit } from "./errors.js";
import type { CreateCodexAppServerSessionOptions } from "./options.js";
import { codexThreadKey, codexThreads, homeOfClient } from "./registry.js";
import type { RunningCodexTurn } from "./turn.js";

/** How long a closing session waits for `thread/archive`. */
const ARCHIVE_TIMEOUT_MS = 2000;

/** `turn` is there once it can be steered or ended. A compaction takes no more input. */
export interface CodexSessionRun {
  start: "turn" | "compact";
  turn?: RunningCodexTurn | undefined;
}

export interface CodexSessionLife extends Pick<SessionLife, "closed" | "told" | "onClose"> {
  /** The turn or compaction under way. */
  readonly running: CodexSessionRun | undefined;
  /** Throws unless a turn can start now. */
  assertFree(): void;
  /** A turn starts, in a session that is free. */
  begin(start: CodexSessionRun["start"]): CodexSessionRun;
  /** The turn is over. */
  finish(run: CodexSessionRun): void;
  /** A turn was asked of Codex: from then on it may have saved the thread. */
  turnStartSent(): void;
  /** Close the session, on whose app-server a turn may be running that nobody
   * watches, or for the error that the runner failed with. */
  retire(why: "start" | "stop" | Error): void;
  /** Why the session closed, when `error` is what its connection ended with. */
  whyClosed(error: unknown): Error | undefined;
  /** Close the session for its host. */
  close(): Promise<void>;
}

export interface CodexSessionLifeOptions extends Pick<
  CreateCodexAppServerSessionOptions,
  "archive" | "archiveTimeoutMs" | "onArchiveError"
> {
  client: CodexAppServerClient;
  threadId: string;
  /** Stop the app-server, and wait until it is gone. */
  stop: () => Promise<void>;
}

const sessionClosed = (reason: string): CodexTurnError => new CodexTurnError(reason, { code: "session_closed" });

export function createCodexSessionLife(options: CodexSessionLifeOptions): CodexSessionLife {
  const { client, threadId, stop, archive = false, archiveTimeoutMs = ARCHIVE_TIMEOUT_MS, onArchiveError } = options;
  const key = codexThreadKey(homeOfClient(client), threadId);
  let running: CodexSessionRun | undefined;
  /** What the client failed with as it closed, as whatever was waiting on it did. */
  let clientError: Error | undefined;
  let turnStarted = false;

  /** Ask Codex to archive the thread, which moves its file away. Not under a
   * turn that another session runs there. Other turns are refused until this
   * session is gone, since a closing session counts as busy. */
  const archiveThread = async (): Promise<void> => {
    const deadline = Date.now() + archiveTimeoutMs;
    // Another session that is closing as well may be archiving it.
    if (codexThreads.busy(key, life.handle))
      await settledWithin(codexThreads.vacated(key, { own: life.handle }), archiveTimeoutMs);
    codexThreads.assertFree(key, life.handle);
    await client.request("thread/archive", { threadId }, Math.max(1, deadline - Date.now()));
  };

  /** Archive the thread, and tell the host when that fails. The session closes
   * all the same. */
  const archiveOnClose = async (byHost: boolean): Promise<void> => {
    try {
      if (!byHost) throw new Error("The Codex app-server went away before the thread was archived");
      await archiveThread();
    } catch (error) {
      safeCallback(() => onArchiveError?.(threadId, error instanceof Error ? error : new Error(String(error))));
    }
  };

  const shut = async ({ reason, byHost }: SessionClose): Promise<void> => {
    try {
      // Before the archive, which may take its time: a turn may not go on, let
      // alone succeed, on a session that is closing. When the app-server has
      // gone the turn hears of that itself, and reports what it still holds.
      if (byHost) running?.turn?.end(reason);
      // A thread on which no turn has started has no file to move. One whose
      // `turn/start` went unanswered may have one, so it counts too. With
      // nothing to archive, the app-server is told to go at once.
      if (archive && turnStarted) await archiveOnClose(byHost);
      await stop();
    } finally {
      untrack();
    }
  };

  const life = createSessionLife({ name: "Codex app-server session", busy: () => running !== undefined, shut });
  const untrack = codexThreads.register(key, life.handle);
  client.onClose((error) => {
    clientError = error;
    const exit = codexExit(error);
    void life.close(exit);
    // At once: the process may take a moment more to go.
    life.tell(exit);
  });

  return {
    get told() {
      return life.told;
    },
    get closed() {
      return life.closed;
    },
    get running() {
      return running;
    },
    assertFree() {
      life.assertFree(running);
      codexThreads.assertFree(key, life.handle);
    },
    begin(start) {
      running = { start };
      return running;
    },
    finish(run) {
      if (running === run) running = undefined;
    },
    turnStartSent() {
      turnStarted = true;
    },
    retire(why) {
      void life.close(
        why instanceof Error
          ? why
          : sessionClosed(`Codex app-server session closed: the ${why} of a turn was never confirmed`),
      );
    },
    whyClosed: (error) => (error === clientError ? life.told : undefined),
    onClose: life.onClose,
    close: () => life.close(sessionClosed("Codex app-server session closed"), { byHost: true }),
  };
}
