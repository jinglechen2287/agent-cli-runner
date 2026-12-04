/**
 * Which saved sessions this process has open with a turn running, and which a
 * fork or delete holds. A fork or delete may take only an idle session, and
 * no turn starts on a held one. One registry per provider, keyed however the
 * provider names a session (Hermes adds its profile).
 */

export interface SessionHandle {
  busy(): boolean;
}

export interface SessionRegistry {
  /** Track an open handle on `key`; the returned function forgets it. */
  register(key: string, handle: SessionHandle): () => void;
  /** Whether `key` has a handle with a turn running, or is held. A handle
   * asking about its own session passes itself as `except`. */
  busy(key: string, except?: SessionHandle): boolean;
  /** Hold `key` against new turns until the returned release runs. Throws
   * the provider's busy error for a session that is already busy. */
  reserve(key: string): () => void;
}

export function createSessionRegistry(busyError: (key: string) => Error): SessionRegistry {
  const open = new Map<string, Set<SessionHandle>>();
  const reserved = new Set<string>();
  const busy = (key: string, except?: SessionHandle): boolean =>
    reserved.has(key) || [...(open.get(key) ?? [])].some((handle) => handle !== except && handle.busy());
  return {
    register(key, handle) {
      const handles = open.get(key) ?? new Set<SessionHandle>();
      handles.add(handle);
      open.set(key, handles);
      return () => {
        handles.delete(handle);
        if (handles.size === 0 && open.get(key) === handles) open.delete(key);
      };
    },
    busy,
    reserve(key) {
      if (busy(key)) throw busyError(key);
      reserved.add(key);
      return () => {
        reserved.delete(key);
      };
    },
  };
}
