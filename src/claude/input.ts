/** What a Claude session sends the CLI: its user messages, in order. */
import type { UUID } from "node:crypto";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/** A user message for the CLI's input, stamped with `uuid`. `priority: "next"`
 * has the CLI read it between tool rounds of the running turn. */
export function userMessage(prompt: string, uuid: UUID, priority?: "next"): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: prompt },
    parent_tool_use_id: null,
    uuid,
    ...(priority ? { priority } : {}),
  };
}

/** A queue the SDK reads user messages from, a moment after they are pushed. */
export interface InputQueue {
  push(message: SDKUserMessage): void;
  /** Take back what has yet to be read, which the CLI then never sees. The
   * SDK may be about to read it, and takes finding nothing for the end: use
   * it only on the way to closing. */
  withdraw(): SDKUserMessage[];
  /** Drops what has yet to be read, and closes the CLI's stdin. */
  end(): void;
  iterable: AsyncIterable<SDKUserMessage>;
}

export function createInputQueue(): InputQueue {
  const pending: SDKUserMessage[] = [];
  let ended = false;
  let wake: (() => void) | undefined;

  /** What the SDK reads next, decided as it looks: it gets to a promised
   * message a few microtasks later, and a stop in between must still find it
   * here. */
  const upcoming = (): IteratorResult<SDKUserMessage> => {
    let read: { message: SDKUserMessage | undefined } | undefined;
    const take = (): SDKUserMessage | undefined => (read ??= { message: pending.shift() }).message;
    return {
      get done() {
        return take() === undefined;
      },
      get value() {
        return take();
      },
    } as IteratorResult<SDKUserMessage>;
  };

  return {
    push(message) {
      pending.push(message);
      wake?.();
    },
    withdraw: () => pending.splice(0),
    end() {
      pending.length = 0;
      ended = true;
      wake?.();
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({
        async next() {
          while (pending.length === 0 && !ended) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          return upcoming();
        },
      }),
    },
  };
}
