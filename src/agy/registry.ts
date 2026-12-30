/** The agy sessions open in this process, so a delete can refuse one with a turn running. */
import { busyError } from "../errors.js";
import { realFolder } from "../folders.js";
import { createSessionRegistry, sessionKey, type SessionKey } from "../session-registry.js";

/** A session's key in the registry: its data folder and id, since each folder
 * keeps its own sessions. One folder has one key, however a caller names it:
 * a delete must not miss a session that is running. */
export function agySessionKey(root: string, sessionId: string): SessionKey {
  // Ids are file names, which most disks here don't tell apart by case.
  return sessionKey(sessionId, [realFolder(root)], sessionId.toLowerCase());
}

export const agySessions = createSessionRegistry(busyError("agy", "agy session"));
