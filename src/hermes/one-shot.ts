import { runOnOwnSession, type OneShotOptions } from "../run-options.js";
import type { RunResult } from "../types.js";
import { createHermesSession, type CreateHermesSessionOptions, type HermesTurnOptions } from "./session.js";

export type RunHermesOptions = OneShotOptions<CreateHermesSessionOptions, HermesTurnOptions>;

/** One Hermes turn: open a session (or resume or fork one), run the prompt,
 * close it. The conversation stays with Hermes's gateway unless the session
 * is ephemeral, isolated or a fork. */
export async function runHermes(opts: RunHermesOptions): Promise<RunResult> {
  return runOnOwnSession("hermes", opts, createHermesSession);
}
