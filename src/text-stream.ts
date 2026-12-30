/** Reading a CLI's output, which arrives in chunks that can split a line or a character. */
import { StringDecoder } from "node:string_decoder";

/** How long a line may get: 128 Mi characters. A message
 * that carries images or a tool's whole output runs to tens of millions at most.
 * V8 takes no string over 512 Mi and throws for one, so the limit has to come
 * well before that. */
const MAX_LINE_CHARS = 128 * 1024 * 1024;

export interface LineSplitterOptions {
  /** Told once of a line that is too long to keep. What came of it is dropped, and
   * so is the rest, up to its end. Without this the line is only left out. */
  onTooLong?: (error: Error) => void;
  /** For tests, which can't write the usual length. */
  maxChars?: number;
}

/** Buffers stdout chunks and emits complete newline-terminated lines. */
export function createLineSplitter(
  onLine: (line: string) => void,
  { onTooLong, maxChars = MAX_LINE_CHARS }: LineSplitterOptions = {},
): {
  push(chunk: Buffer | string): void;
  flush(): void;
} {
  /** The start of a line whose end has yet to come: searched already, and
   * only ever added to, so that a long line costs no more than its length. */
  let partial = "";
  let unread = "";
  /** The line under way was too long, and its end has yet to come. */
  let skipping = false;
  /** A drain is reading `unread`: text that arrives meanwhile (an onLine that
   * makes the child write) joins the scan already under way. */
  let draining = false;
  const tooLong = (): void => onTooLong?.(new Error(`The CLI wrote a line of more than ${maxChars} characters`));
  const decoder = createChunkDecoder((text) => {
    unread += text;
    if (draining) return;
    draining = true;
    let start = 0;
    try {
      for (let newline = unread.indexOf("\n"); newline !== -1; newline = unread.indexOf("\n", start)) {
        if (!skipping && partial.length + newline - start > maxChars) tooLong();
        else if (!skipping) onLine(partial + unread.slice(start, newline));
        // Only past a line once onLine has returned: one that throws stays
        // buffered.
        partial = "";
        skipping = false;
        start = newline + 1;
      }
      if (!skipping) partial += unread.slice(start);
      start = unread.length;
    } finally {
      draining = false;
      unread = unread.slice(start);
    }
    if (partial.length <= maxChars) return;
    partial = "";
    skipping = true;
    tooLong();
  });
  return {
    push: decoder.push,
    flush(): void {
      decoder.flush();
      const rest = partial + unread;
      if (rest) onLine(rest);
      partial = "";
      unread = "";
    },
  };
}

/** Decodes stderr (or any text stream) chunk-by-chunk without corrupting a
 * multibyte UTF-8 character split across a chunk boundary: the decoder holds
 * the partial bytes until the rest arrives. */
export function createChunkDecoder(onText: (text: string) => void): {
  push(chunk: Buffer | string): void;
  flush(): void;
} {
  const decoder = new StringDecoder("utf8");
  return {
    push(chunk: Buffer | string): void {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (text) onText(text);
    },
    flush(): void {
      const rest = decoder.end();
      if (rest) onText(rest);
    },
  };
}
