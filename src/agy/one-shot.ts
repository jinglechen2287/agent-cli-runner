import { runOnOwnSession, type OneShotOptions } from "../run-options.js";
import type { RunResult } from "../types.js";
import { createAgySession, type AgyTurnOptions, type CreateAgySessionOptions } from "./session.js";

export type RunAgyOptions = OneShotOptions<CreateAgySessionOptions, AgyTurnOptions>;

/** One agy turn: open a session (or resume one), run the prompt, close it. */
export async function runAgy(opts: RunAgyOptions): Promise<RunResult> {
  return runOnOwnSession("agy", opts, createAgySession);
}
