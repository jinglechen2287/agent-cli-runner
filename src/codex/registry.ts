/**
 * The Codex threads this process works on, so that no two turns run on one at
 * once, and what names a thread.
 */
import { busyError } from "../errors.js";
import { createSessionRegistry, sessionKey, type SessionHandle, type SessionKey } from "../session-registry.js";

/** A thread's key in the registry: the home it is saved in and its id, whose case Codex ignores. */
export const codexThreadKey = (home: string, threadId: string): SessionKey =>
  sessionKey(threadId, [home], threadId.toLowerCase());

/** Where the app-server behind each client keeps its threads. */
const homes = new WeakMap<object, string>();
let unknownHomes = 0;

/** Note the home of a client's app-server. */
export function noteCodexHome(client: object, home: string): void {
  homes.set(client, home);
}

/** The home of a client's app-server. A client that a host made up itself
 * doesn't say, so its threads are told only from each other. */
export function homeOfClient(client: object): string {
  const known = homes.get(client);
  if (known !== undefined) return known;
  const unknown = `unknown ${(unknownHomes += 1)}`;
  homes.set(client, unknown);
  return unknown;
}

export const codexThreads = createSessionRegistry(busyError("codex", "Codex thread"));

/** Wait until no session of this process is closing on a thread of `home` that is to be resumed. */
export function threadVacated(home: string, threadId: string, signal: AbortSignal | undefined): Promise<void> {
  return codexThreads.vacated(codexThreadKey(home, threadId), { signal });
}

/** The threads held for one run, or for a session that is opening. A turn on an
 * open session claims nothing: the session itself is in the registry.
 *
 * - A run that resumes a thread claims it before Codex hears of it, since
 *   resuming could change the settings of a turn that runs there. One that
 *   starts its own app-server does so before that, which would be started for
 *   nothing, and its turn then claims the same thread again.
 * - Once its thread is open, a run claims the id Codex answered with. For a new
 *   thread that is the first anyone knows of it.
 * - A session that opens claims the thread it resumes only when it changes the
 *   settings there.
 * - A fork claims nothing: it is a copy of its own. */
export interface ThreadClaims {
  /** Take a thread of `home`, or throw `session_busy`. Nothing else
   * in this process starts a turn on it or changes its settings until the
   * release. Taking one again that is held already does nothing, even when a
   * session that was idle on it has started to close since. */
  claim(home: string, threadId: string): void;
  release(): void;
}

export function createThreadClaims(): ThreadClaims {
  const handle: SessionHandle = { busy: () => true };
  /** How to let go of each thread held, by its key. */
  const held = new Map<string, () => void>();
  return {
    claim(home, threadId) {
      const key = codexThreadKey(home, threadId);
      if (held.has(key.text)) return;
      codexThreads.assertFree(key, handle);
      held.set(key.text, codexThreads.register(key, handle));
    },
    release() {
      for (const release of held.values()) release();
      held.clear();
    },
  };
}
