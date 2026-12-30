/** Messages held until it is known whose they are. A CLI that never says could
 * go on adding to them, so both their number and their size are limited. */
import { isRecord } from "./internal.js";

export interface BacklogLimits {
  maxEntries: number;
  /** In characters, as `roughSize` counts them. */
  maxSize: number;
}

/** Normally a backlog holds a handful for some milliseconds. */
export const BACKLOG_LIMITS: BacklogLimits = { maxEntries: 10_000, maxSize: 64 * 1024 * 1024 };

/** What a value takes beside its text. */
const VALUE_SIZE = 16;

/** About how much memory a JSON value takes, in characters. It reads the length
 * of each text and never the text, so it costs far less than writing the value
 * out. It stops counting once past `limit`. What is left to count is in a list
 * of its own: a value can nest deeper than a function may call itself. */
export function roughSize(value: unknown, limit: number): number {
  let size = 0;
  const left = [value];
  while (left.length > 0 && size <= limit) {
    const next = left.pop();
    size += VALUE_SIZE;
    if (typeof next === "string") {
      size += next.length;
    } else if (Array.isArray(next)) {
      for (const entry of next) left.push(entry);
    } else if (isRecord(next)) {
      for (const key of Object.keys(next)) {
        size += key.length;
        left.push(next[key]);
      }
    }
  }
  return size;
}

export interface Backlog<Entry> {
  /** Hold one more. False when there was no room for it. */
  add(entry: Entry): boolean;
  /** Hand over what is held, in order, and hold it no longer. */
  takeAll(): Entry[];
}

export interface BacklogOptions<Entry> extends BacklogLimits {
  /** Make room for a new entry by letting go of the oldest. One that is too large
   * by itself still finds none, so that it doesn't push out all the others. */
  dropOldest?: boolean;
  /** Only the last entry with a key counts, and it takes the place of the one before. */
  keyOf?: (entry: Entry) => string;
}

export function createBacklog<Entry>({
  maxEntries,
  maxSize,
  dropOldest = false,
  keyOf,
}: BacklogOptions<Entry>): Backlog<Entry> {
  const held = new Map<unknown, { entry: Entry; size: number }>();
  let total = 0;
  const letGo = (key: unknown): void => {
    total -= held.get(key)?.size ?? 0;
    held.delete(key);
  };
  return {
    add(entry) {
      const size = roughSize(entry, maxSize);
      // One without a key is like no other.
      const key: unknown = keyOf ? keyOf(entry) : Symbol();
      const replaced = (): number => held.get(key)?.size ?? 0;
      const fits = (): boolean => total - replaced() + size <= maxSize && (held.has(key) || held.size < maxEntries);
      if (size <= maxSize && dropOldest) {
        while (!fits() && held.size > 0) letGo(held.keys().next().value);
      }
      if (!fits()) {
        // What it was to replace is out of date.
        letGo(key);
        return false;
      }
      total += size - replaced();
      held.set(key, { entry, size });
      return true;
    },
    takeAll() {
      const entries = [...held.values()].map(({ entry }) => entry);
      held.clear();
      total = 0;
      return entries;
    },
  };
}
