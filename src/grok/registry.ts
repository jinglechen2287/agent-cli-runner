/** The Grok sessions open in this process, so that no two run a turn on one conversation. */
import { busyError } from "../errors.js";
import { dataFolder } from "../folders.js";
import { createSessionRegistry, sessionKey, type SessionKey } from "../session-registry.js";

/** A session's key in the registry: the profile it is kept in (`GROK_HOME`) and its id. */
export function grokSessionKey(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SessionKey {
  return sessionKey(sessionId, [dataFolder(env, "GROK_HOME", [".grok"], platform)]);
}

export const grokSessions = createSessionRegistry(busyError("grok", "Grok session"));
