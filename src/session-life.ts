/**
 * The life of a session, on any provider: it is open, it closes once, for one
 * reason, and it is gone. It refuses turns, and tells its listeners and the
 * other sessions on its conversation, by that. What a provider stops and puts
 * away as it closes is the provider's own, and so are its runs.
 */
import { createCloseNotice, type CloseNotice } from "./close-notice.js";
import { SessionStateError } from "./errors.js";
import { withoutUndefined } from "./internal.js";
import type { SessionHandle } from "./session-registry.js";
import { createDeferred } from "./timing.js";

/** Why a session closes. */
export interface SessionClose {
  reason: Error;
  /** The host asked for it, rather than the session giving up on its process
   * or the process exiting. */
  byHost: boolean;
}

export interface SessionLifeOptions {
  /** Names the session in errors, e.g. "Claude session". */
  name: string;
  /** Whether the session is still being opened, or a run of its is under way.
   * It isn't asked once the session has closed. */
  busy: () => boolean;
  /** End the run under way, stop the process and put away what the session
   * made. Called once, when the session already counts as closed. Settles once
   * the session is gone. */
  shut: (close: SessionClose) => Promise<void>;
}

/** `told` is why it closed, once its `onClose` listeners have heard. */
export interface SessionLife extends Pick<CloseNotice, "because" | "tell" | "told" | "onClose"> {
  /** It closes or has closed, and takes no more turns. */
  readonly closed: boolean;
  /** The session as others on its conversation see it, for the registry. Busy
   * until it is gone: its process may write to the conversation until then. */
  readonly handle: SessionHandle;
  /** Throws a SessionStateError when the session has closed, or when it has a
   * turn `active` already. */
  assertFree(active: object | undefined): void;
  /** Close the session. Settles once it is gone. Every call after the first
   * changes nothing and answers with the same promise. The listeners hear once
   * the provider calls `tell`, or else once the session is gone. */
  close(reason: Error, how?: { byHost?: boolean }): Promise<void>;
}

export function createSessionLife({ name, busy, shut }: SessionLifeOptions): SessionLife {
  const notice = createCloseNotice();
  let gone: Promise<void> | undefined;
  /** What the session closed over, if its host didn't close it. */
  let closedOver: Error | undefined;

  const putAway = async (close: SessionClose): Promise<void> => {
    try {
      await shut(close);
    } finally {
      notice.tell(close.reason);
    }
  };

  return {
    get closed() {
      return gone !== undefined;
    },
    get told() {
      return notice.told;
    },
    handle: {
      busy: () => gone !== undefined || busy(),
      leaving: () => gone,
    },
    assertFree(active) {
      if (gone) {
        const why = closedOver ? `: ${closedOver.message}` : "";
        throw new SessionStateError("closed", `${name} is closed${why}`, withoutUndefined({ cause: closedOver }));
      }
      if (active) throw new SessionStateError("busy", `${name} already has an active turn`);
    },
    because: notice.because,
    tell: notice.tell,
    onClose: notice.onClose,
    close(reason, { byHost = false } = {}) {
      if (gone) return gone;
      // In place before any of the host's code runs: a turn's rejection, a
      // callback and `onClose` can each close the session again.
      const done = createDeferred();
      gone = done.promise;
      // Nobody waits for this when the session closes by itself, and its
      // failure must not end the host's process then.
      void gone.catch(() => {});
      notice.because(reason);
      const why = notice.reason ?? reason;
      if (!byHost) closedOver = why;
      putAway({ reason: why, byHost }).then(done.resolve, done.reject);
      return done.promise;
    },
  };
}
