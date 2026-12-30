/** The Hermes sessions open in this process, so a fork or delete can refuse one with a turn
 * running, and what names a session. */
import { busyError, HermesTurnError } from "../errors.js";
import { dataFolder } from "../folders.js";
import { createSessionRegistry, sessionKey, type SessionKey } from "../session-registry.js";

/** A session's key in the registry: the home it runs with (`HERMES_HOME`), its
 * profile and its id, since each home and each profile keeps its own sessions. */
export function hermesSessionKey(
  {
    profile = "default",
    env = process.env,
    platform = process.platform,
  }: { profile?: string | undefined; env?: NodeJS.ProcessEnv | undefined; platform?: NodeJS.Platform },
  sessionId: string,
): SessionKey {
  return sessionKey(sessionId, [dataFolder(env, "HERMES_HOME", [".hermes"], platform), profile]);
}

/** Hermes sessions open in this process, so a fork or delete can refuse
 * one with a turn running. */
export const hermesSessions = createSessionRegistry(busyError("hermes", "Hermes session"));

/** Something that names a Hermes session; Hermes resolves odd ids itself. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,}$/;
/** The whole id Hermes gives an ACP session. Hermes also deletes by a unique
 * prefix, so a delete takes nothing shorter. */
const FULL_SESSION_ID = /^local-[0-9a-f]{64}$/;

export function assertHermesSessionId(sessionId: string, { full = false }: { full?: boolean } = {}): void {
  if (!(full ? FULL_SESSION_ID : SESSION_ID).test(sessionId)) {
    throw new HermesTurnError(
      full
        ? `"${sessionId}" is not a whole Hermes session id (local-<64 hex>)`
        : `"${sessionId}" is not a Hermes session id`,
      { kind: "invalid_request", code: "invalid_session_id" },
    );
  }
}
