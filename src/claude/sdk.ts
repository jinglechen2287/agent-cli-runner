/** The Agent SDK, loaded when Claude is first used: a host that runs other
 * providers doesn't pay for it. */
import { ProviderTurnError } from "../errors.js";
import { errorMessage } from "../internal.js";

export async function loadClaudeSdk(): Promise<typeof import("@anthropic-ai/claude-agent-sdk")> {
  try {
    return await import("@anthropic-ai/claude-agent-sdk");
  } catch (error) {
    throw new ProviderTurnError("claude", `The Claude Agent SDK could not be loaded: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}
