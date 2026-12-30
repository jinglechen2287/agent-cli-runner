import { safeCallback } from "./internal.js";
import { tellEach } from "./listeners.js";

/** Tells a session's `onClose` listeners, once, why it closed. */
export interface CloseNotice {
  /** The reason the session is closing for. The first one stands, over
   * whatever error the process then ends with. */
  because(reason: Error): void;
  /** The session has closed. `error` is the reason when none was given. */
  tell(error: Error): void;
  /** The reason it closes for, once there is one. */
  readonly reason: Error | undefined;
  /** Why the session closed, once the listeners have been told. */
  readonly told: Error | undefined;
  /** Listen for the close; at once when it already happened. */
  onClose(handler: (error: Error) => void): () => void;
}

export function createCloseNotice(): CloseNotice {
  const handlers = new Set<(error: Error) => void>();
  let reason: Error | undefined;
  let told: Error | undefined;
  return {
    because(error) {
      reason ??= error;
    },
    tell(error) {
      if (told) return;
      const why = reason ?? error;
      told = why;
      tellEach(handlers, (handler) => safeCallback(() => handler(why)));
      handlers.clear();
    },
    get reason() {
      return reason;
    },
    get told() {
      return told;
    },
    onClose(handler) {
      const why = told;
      if (why) {
        safeCallback(() => handler(why));
        return () => {};
      }
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
  };
}
