/** Telling the host what an agent writes, thinks and plans, the same way for every ACP provider. */
import { isDeepStrictEqual } from "node:util";
import type { TokenUsage } from "../usage.js";
import type { AcpOutput } from "./items.js";
import type { AcpRun } from "./run.js";

/** Tell the host of a usage snapshot, unless it is the one it was last told of. */
export function reportUsage(run: AcpRun, usage: TokenUsage): void {
  if (run.over || isDeepStrictEqual(usage, run.reportedUsage)) return;
  run.reportedUsage = usage;
  run.callbacks.onUsage?.(usage);
}

/** The context was compacted: what the host was told of its size is out of date,
 * and the next reading is news whatever it says. */
export function forgetUsage(run: AcpRun): void {
  delete run.reportedUsage;
}

/** Report the message that has arrived, unless it is blank, and answer it. */
export function flushText(run: AcpRun): string | undefined {
  const message = run.buffer;
  run.buffer = "";
  // Whoever ran it has been told how it ended.
  if (run.over) return undefined;
  delete run.bufferMessageId;
  if (!message.trim()) return undefined;
  run.lastMessage = message;
  run.callbacks.onAssistantText?.(message);
  return message;
}

/** Add a fragment of prose, which starts a new message when its id is new. */
export function appendText(
  run: AcpRun,
  text: string,
  messageId?: string,
  flush: () => unknown = () => flushText(run),
): void {
  if (run.over) return;
  if (messageId && run.bufferMessageId && messageId !== run.bufferMessageId) flush();
  if (messageId) run.bufferMessageId = messageId;
  run.buffer += text;
  run.callbacks.onAssistantTextDelta?.(text);
}

export interface AcpOutputParts<Run extends AcpRun> {
  /** Report the message that has arrived, where that takes more than telling the host. */
  flush?: (run: Run) => void;
  /** Take in a fragment of prose, when not every one is the model's. */
  text?: (run: Run, text: string, messageId: string | undefined) => void;
  /** The model has begun to think. */
  thought?: (run: Run) => void;
  /** Whether the run may make no such call, by its id where it has one. Asked
   * before anything else is read of the call: one that can't be told or
   * reported is still a tool at work. */
  forbidsTool?: (id: string | undefined) => boolean;
  /** Refuse the run the tool it reached for. */
  refuseTool?: () => void;
  /** Take in word of a tool call, whose `fields` are the agent's update. */
  tool: (run: Run, id: string, fields: Record<string, unknown>) => void;
}

/** Answers a function that takes in one piece of a run's output. */
export function createAcpOutput<Run extends AcpRun>(parts: AcpOutputParts<Run>) {
  const { flush = flushText, text = (run, words, messageId) => appendText(run, words, messageId, () => flush(run)) } =
    parts;
  return (run: Run, output: AcpOutput): void => {
    switch (output.kind) {
      case "text":
        if (output.text) text(run, output.text, output.messageId);
        return;
      case "thought":
        parts.thought?.(run);
        // A message with an id of its own goes on after it.
        if (!run.bufferMessageId) flush(run);
        if (output.text) run.callbacks.onThinkingDelta?.(output.text);
        return;
      case "plan": {
        const { use } = output;
        if (!use) return;
        flush(run);
        run.callbacks.onToolUse?.(use);
        return;
      }
      case "tool":
        if (parts.forbidsTool?.(output.id)) {
          flush(run);
          parts.refuseTool?.();
          return;
        }
        if (output.id !== undefined) parts.tool(run, output.id, output.fields);
        return;
      default:
        output satisfies never;
    }
  };
}
