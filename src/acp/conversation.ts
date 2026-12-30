/**
 * A session's hold on its conversation: that it has it open, so that nothing
 * deletes it meanwhile, and whether the session made it for itself, so that it
 * goes when the session does. Both are decided here and only here.
 */
import { errorMessage } from "../internal.js";
import type { SessionHandle, SessionKey, SessionRegistry } from "../session-registry.js";
import type { SessionSource } from "./open.js";

export interface SessionConversation {
  /** The session made it for itself: a copy, or a new one nobody asked to keep. */
  readonly throwaway: boolean;
  /** The agent has opened it, under this id. */
  opened(sessionId: string): void;
  /** The session on it, which says whether a turn runs on it and until when it
   * closes. Until then it counts as busy. */
  serve(session: SessionHandle): void;
  /** Wait for sessions of this process that are closing it, for no longer than until `signal` fires. */
  vacant(signal?: AbortSignal): Promise<void>;
  /** Throws the provider's busy error when a fork or delete holds it, or
   * another session has a turn running on it. */
  assertFree(): void;
  /** Delete it with `remove`, once, if it is the session's own to delete. One
   * that another session has open stays: whoever opened it has taken it up. */
  discard(remove: (sessionId: string) => Promise<void>): Promise<void>;
  /** The session is done with it. */
  letGo(): void;
}

export interface SessionConversationOptions {
  /** Names the agent in diagnostics, e.g. "OpenCode". */
  label: string;
  source: SessionSource;
  isolated?: boolean | undefined;
  ephemeral?: boolean | undefined;
  registry: SessionRegistry;
  /** A conversation's key in the registry. */
  key: (sessionId: string) => SessionKey;
  diagnose: (message: string) => void;
}

/** Take hold of the conversation a session is about to open. One it resumes
 * counts as open from here on. Throws the provider's busy error for one that is
 * being deleted. */
export function holdConversation(options: SessionConversationOptions): SessionConversation {
  const { label, source, isolated = false, ephemeral = false, registry, key, diagnose } = options;
  // Never one it resumed, whatever its options say.
  const throwaway = source.kind === "fork" || (source.kind === "new" && (isolated || ephemeral));
  let session: SessionHandle | undefined;
  const handle: SessionHandle = { busy: () => session?.busy() ?? true, leaving: () => session?.leaving?.() };
  /** Its key as it was taken: what that is made of, such as an environment, may change meanwhile. */
  let held: { key: SessionKey; untrack: () => void } | undefined;
  let discarded = false;
  const hold = (sessionId: string): void => {
    const taken = key(sessionId);
    held = { key: taken, untrack: registry.register(taken, handle) };
  };
  if (source.kind === "resume") hold(source.sessionId);

  return {
    throwaway,
    opened(sessionId) {
      if (!held) hold(sessionId);
    },
    serve(served) {
      session = served;
    },
    async vacant(signal) {
      if (held) await registry.vacated(held.key, { own: handle, signal });
    },
    assertFree() {
      if (held) registry.assertFree(held.key, handle);
    },
    async discard(remove) {
      if (!throwaway || !held || discarded) return;
      discarded = true;
      const { sessionId } = held.key;
      const release = registry.claimUnopened(held.key, handle);
      if (!release) {
        diagnose(`Kept session ${sessionId}, which another session has open`);
        return;
      }
      try {
        await remove(sessionId);
      } catch (error) {
        diagnose(`Could not delete all of ${label} session ${sessionId}: ${errorMessage(error)}`);
      } finally {
        release();
      }
    },
    letGo() {
      held?.untrack();
    },
  };
}
