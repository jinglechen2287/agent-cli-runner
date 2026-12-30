/** A Claude turn's text and thoughts as they stream in. */
import type { ClaudeStreamEventLine } from "./stream.js";
import type { AgentCallbacks } from "../types.js";

/** Tells the host of each fragment of the parent conversation's. */
export function createClaudeStreaming(callbacks: AgentCallbacks): (line: ClaudeStreamEventLine) => void {
  /** The block streaming in is the model's reasoning. */
  let thinking = false;

  return ({ event, parent_tool_use_id: parent }) => {
    // Subagent prose streams through the parent's stdout tagged with the
    // spawning tool call — it belongs to that agent, not this transcript.
    if (parent) return;
    switch (event.type) {
      // A message's blocks stream one at a time, so a stop ends the block
      // that started last.
      case "content_block_start":
        thinking = event.blockType === "thinking" || event.blockType === "redacted_thinking";
        if (thinking) callbacks.onThinkingStart?.();
        return;
      case "content_block_stop":
        if (thinking) callbacks.onThinkingEnd?.();
        thinking = false;
        return;
      case "content_block_delta": {
        const { type, text, thinking: thought } = event.delta;
        if (type === "text_delta" && text) {
          callbacks.onAssistantTextDelta?.(text);
        } else if (type === "thinking_delta" && thought) {
          callbacks.onThinkingDelta?.(thought);
        }
        return;
      }
      // Such as the start of a message, which the host isn't told of.
      default:
        return;
    }
  };
}
