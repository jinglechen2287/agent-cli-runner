/** Small checks and conversions of values whose shape is not known. */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The value when it is a string, else undefined. */
export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** The value trimmed, when it is a string with anything in it. */
export function trimmedText(value: unknown): string | undefined {
  return optionalString(value)?.trim() || undefined;
}

/** The value when it is a number, else undefined. */
export function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** The value when it is a boolean, else undefined. */
export function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** The value when it is an object, else undefined. */
export function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Only string keys: Object.entries, which makes the copy, skips symbols. */
type WithoutUndefined<T> = { [K in Extract<keyof T, string> as undefined extends T[K] ? never : K]: T[K] } & {
  [K in Extract<keyof T, string> as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** A copy of `value`'s string-keyed entries without the undefined ones, so a
 * set of maybe-given options fits a type whose optional properties may not
 * hold undefined. */
export function withoutUndefined<T extends Record<string, unknown>>(value: T): WithoutUndefined<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as WithoutUndefined<T>;
}

/** Run a host callback without letting an exception escape into the provider
 * stream: a throwing callback must never crash the process, drop the rest of
 * a stdout chunk, or leave the run promise unsettled. An async callback's
 * rejection is swallowed too — an unhandled rejection would otherwise bring
 * down the process just like a synchronous throw. */
export function safeCallback(use: () => unknown): void {
  try {
    const result = use();
    if (result !== null && typeof result === "object" && typeof (result as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Host callbacks must never corrupt the provider stream.
  }
}

/** Collapse a raw tool field into the one-line, non-empty form promised by a
 * tool-use summary. Runs of whitespace (including newlines in a multiline
 * command) become single spaces; an empty or whitespace-only value yields
 * undefined so callers can omit the summary entirely. */
export function normalizeSummary(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const summary = value.replace(/\s+/g, " ").trim();
  return summary || undefined;
}
