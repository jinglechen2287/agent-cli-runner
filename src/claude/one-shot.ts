import type { CreateClaudeSessionOptions } from "./options.js";
import { createClaudeSession, type ClaudeSessionTurnOptions } from "./session.js";
import { runOnOwnSession, type OneShotOptions } from "../run-options.js";
import type { RunResult } from "../types.js";

export type RunClaudeOptions = OneShotOptions<CreateClaudeSessionOptions, ClaudeSessionTurnOptions>;

/** Run one Claude Code turn through the Agent SDK: start a session, run the
 * turn, and close the session. Hosts that keep a conversation going should
 * hold a {@link createClaudeSession} session instead, which keeps the CLI up
 * between turns. */
export async function runClaude(opts: RunClaudeOptions): Promise<RunResult> {
  return runOnOwnSession("claude", opts, createClaudeSession);
}
