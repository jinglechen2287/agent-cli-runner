import { runOnOwnSession, type OneShotOptions } from "../run-options.js";
import type { RunResult } from "../types.js";
import { createGrokSession, type CreateGrokSessionOptions, type GrokTurnOptions } from "./session.js";

export type RunGrokOptions = OneShotOptions<CreateGrokSessionOptions, GrokTurnOptions>;

/** One Grok turn: open a session (or resume one), run the prompt, close it. */
export async function runGrok(opts: RunGrokOptions): Promise<RunResult> {
  return runOnOwnSession("grok", opts, createGrokSession);
}
