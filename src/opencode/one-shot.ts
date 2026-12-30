import { runOnOwnSession, type OneShotOptions } from "../run-options.js";
import type { RunResult } from "../types.js";
import { createOpencodeSession, type CreateOpencodeSessionOptions, type OpencodeTurnOptions } from "./session.js";

export type RunOpencodeOptions = OneShotOptions<CreateOpencodeSessionOptions, OpencodeTurnOptions>;

/** One OpenCode turn: open a session (or resume or fork one), run the prompt,
 * close it. */
export async function runOpencode(opts: RunOpencodeOptions): Promise<RunResult> {
  return runOnOwnSession("opencode", opts, createOpencodeSession);
}
