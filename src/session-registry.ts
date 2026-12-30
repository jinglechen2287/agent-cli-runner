/**
 * Which saved sessions this process has open, and which a fork or delete
 * holds. A fork or delete may take only an idle session, no turn starts on a
 * held one, and none is opened while it is being deleted. One registry per
 * provider, keyed however the provider names a session.
 */
import { AbortError } from "./errors.js";
import { settledWithin } from "./timing.js";

/** Names a saved session in its provider's registry. */
export interface SessionKey {
  /** The session's id, as it was given. */
  readonly sessionId: string;
  /** What it is told from others by: `scope` too, where one id can be in two places. */
  readonly text: string;
}

/** `named`: the id as the provider compares it, if not as it was given. */
export const sessionKey = (sessionId: string, scope: readonly string[] = [], named = sessionId): SessionKey => ({
  sessionId,
  text: JSON.stringify([...scope, named]),
});

export interface SessionHandle {
  /** A turn is running on it, or it is still being opened. */
  busy(): boolean;
  /** Settles once a session that is closing has gone. Undefined until it closes. */
  leaving?(): Promise<unknown> | undefined;
}

export interface SessionRegistry {
  /** Track a handle on `key`, from before it opens; the returned function
   * forgets it. Throws the provider's busy error for a session being deleted. */
  register(key: SessionKey, handle: SessionHandle): () => void;
  /** Wait for the handles other than `own` that are closing `key`, or reject with
   * AbortError once `signal` fires: a host that stops a turn and goes on in a new
   * session need not know that the old one is still on its way out. */
  vacated(
    key: SessionKey,
    waiting?: { own?: SessionHandle | undefined; signal?: AbortSignal | undefined },
  ): Promise<void>;
  /** Whether `key` has a busy handle, or is held. A handle asking about its
   * own session passes itself as `except`. */
  busy(key: SessionKey, except?: SessionHandle): boolean;
  /** Throws the provider's busy error for a session {@link busy} says is busy. */
  assertFree(key: SessionKey, except?: SessionHandle): void;
  /** Hold `key` to delete it, unless a handle other than `own` is open on it,
   * idle or not, or it is held already. For a session nobody asked to have deleted. */
  claimUnopened(key: SessionKey, own?: SessionHandle): (() => void) | undefined;
  /** Hold `key` against new turns, and for a delete against being opened, until
   * the returned release runs. Waits for a session that is closing it, as
   * `vacated` does, and throws the provider's busy error for one that is busy.
   * `signal` can still fire once this has answered: look at it again right
   * before what can't be undone. */
  reserve(key: SessionKey, purpose: "copy" | "delete", signal?: AbortSignal): Promise<() => void>;
}

export function createSessionRegistry(busyError: (sessionId: string) => Error): SessionRegistry {
  const open = new Map<string, Set<SessionHandle>>();
  const held = new Map<string, "copy" | "delete">();
  const handles = ({ text }: SessionKey, except?: SessionHandle): SessionHandle[] =>
    [...(open.get(text) ?? [])].filter((handle) => handle !== except);
  const hold = ({ text }: SessionKey, purpose: "copy" | "delete"): (() => void) => {
    held.set(text, purpose);
    return () => {
      held.delete(text);
    };
  };
  const registry: SessionRegistry = {
    register(key, handle) {
      const { text, sessionId } = key;
      if (held.get(text) === "delete") throw busyError(sessionId);
      const all = open.get(text) ?? new Set<SessionHandle>();
      all.add(handle);
      open.set(text, all);
      return () => {
        all.delete(handle);
        if (all.size === 0 && open.get(text) === all) open.delete(text);
      };
    },
    async vacated(key, { own, signal } = {}) {
      const waited = new Set<unknown>();
      // Another may have begun to close meanwhile. One that is gone may still be registered.
      const leaving = () =>
        handles(key, own)
          .flatMap((handle) => handle.leaving?.() ?? [])
          .filter((gone) => !waited.has(gone));
      for (let next = leaving(); next.length > 0 && !signal?.aborted; next = leaving()) {
        for (const gone of next) waited.add(gone);
        await settledWithin(Promise.allSettled(next), undefined, signal);
      }
      if (signal?.aborted) throw new AbortError();
    },
    busy: (key, except) => held.has(key.text) || handles(key, except).some((handle) => handle.busy()),
    assertFree(key, except) {
      if (registry.busy(key, except)) throw busyError(key.sessionId);
    },
    claimUnopened: (key, own) => (handles(key, own).length > 0 || held.has(key.text) ? undefined : hold(key, "delete")),
    async reserve(key, purpose, signal) {
      await registry.vacated(key, { signal });
      // Again: it may have fired since the wait was over.
      if (signal?.aborted) throw new AbortError();
      registry.assertFree(key);
      return hold(key, purpose);
    },
  };
  return registry;
}
