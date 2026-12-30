/** The OpenCode sessions open in this process, and what names one. */
import { busyError } from "../errors.js";
import { dataFolder } from "../folders.js";
import { createSessionRegistry, sessionKey, type SessionKey } from "../session-registry.js";

/** Every handle open on each session id in this process, so a lasting fork
 * can refuse a busy source however many times it was resumed. */
export const opencodeSessions = createSessionRegistry(busyError("opencode", "OpenCode session"));

/** A session's key in the registry. OpenCode keeps its sessions in one database
 * per data folder. */
export function opencodeSessionKey(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SessionKey {
  return sessionKey(sessionId, [dataFolder(env, "XDG_DATA_HOME", [".local", "share"], platform)]);
}
