/** The Claude sessions open in this process, so a delete can refuse one with a turn running. */
import { busyError } from "../errors.js";
import { createSessionRegistry, sessionKey, type SessionKey } from "../session-registry.js";

/** A session's key in the registry. The id alone: it is a UUID, and one kept
 * for another folder or configuration under the same id is a copy at most. */
export const claudeSessionKey = (sessionId: string): SessionKey => sessionKey(sessionId, [], sessionId.toLowerCase());

export const claudeSessions = createSessionRegistry(busyError("claude", "Claude session"));
