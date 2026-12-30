/** How long a run may take and the signal that stops it, on every provider. */
import { invalidOptions, runAborted, runTimedOut, type AbortError, type TimeoutError } from "./errors.js";
import { withoutUndefined } from "./internal.js";
import type { AgentProvider } from "./providers.js";
import { assertTimeoutMs } from "./timing.js";
import type { TurnLimits } from "./types.js";

/** Keyed by a symbol because limits travel on the turn's own options, where a
 * host's record may hold a `startedAt` of its own. A spread keeps it, and
 * `withoutUndefined` drops it. */
const STARTED_AT = Symbol("startedAt");

/** How long a run may take, and the signal that stops it. */
export interface RunLimits extends TurnLimits {
  /** When the timeout counts from, for a run whose session was opened within
   * it. From when the turn starts without it. */
  [STARTED_AT]?: number;
}

/** `options` with the timeout counting from now, unless it already counts from earlier. */
export function startedNow<T extends RunLimits>(options: T): T {
  return { [STARTED_AT]: Date.now(), ...options };
}

/** Only the limits among a turn's options. */
export function limitsOf(options: RunLimits): RunLimits {
  const { signal, timeoutMs, [STARTED_AT]: startedAt } = options;
  return {
    ...withoutUndefined({ signal, timeoutMs }),
    ...(startedAt === undefined ? {} : { [STARTED_AT]: startedAt }),
  };
}

/** Refuse a run that is already stopped or out of time, or whose limit can't be kept. */
export function checkLimits(provider: AgentProvider, limits: RunLimits): void {
  const { signal, timeoutMs } = limits;
  assertTimeoutMs(timeoutMs, (message) => invalidOptions(provider, message));
  if (signal?.aborted) throw runAborted(provider);
  if (timeLeft(limits) === 0) throw runTimedOut(provider, timeoutMs);
}

/** What is left of a run's time, or undefined when it has no limit. */
export function timeLeft({ timeoutMs, [STARTED_AT]: startedAt }: RunLimits, now = Date.now()): number | undefined {
  return timeoutMs === undefined ? undefined : Math.max(0, timeoutMs - (startedAt === undefined ? 0 : now - startedAt));
}

/** A run's limits, being watched. */
export interface LimitWatch {
  /** What is left of the run's time, or undefined when it has no limit. It can
   * be 0 a moment before `stop` is called for it. */
  left(): number | undefined;
  /** Stop watching: `stop` is not called any more. */
  dispose(): void;
}

/** Call `stop` once, for whichever comes first: the signal fires, or the time
 * runs out. For limits that are already reached that is before this returns,
 * the signal first. The time counts from now, unless `startedNow` noted an
 * earlier start. */
export function watchLimits(
  provider: AgentProvider,
  limits: RunLimits,
  stop: (reason: AbortError | TimeoutError) => void,
): LimitWatch {
  const started = startedNow(limits);
  const { signal, timeoutMs } = started;
  const left = (): number | undefined => timeLeft(started);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };
  const stopFor = (reason: AbortError | TimeoutError): void => {
    dispose();
    stop(reason);
  };
  const onAbort = (): void => stopFor(runAborted(provider));
  const onTimeout = (): void => stopFor(runTimedOut(provider, timeoutMs));

  const ms = left();
  if (signal?.aborted) onAbort();
  else if (ms === 0) onTimeout();
  else {
    signal?.addEventListener("abort", onAbort, { once: true });
    if (ms !== undefined) timer = setTimeout(onTimeout, ms);
  }
  return { left, dispose };
}

/** Start what a run needs, with the run's own signal and timeout counting from
 * here. Answers the limits with that start noted, so the turn counts from it too,
 * and why opening was given up, when it got through all the same. */
export async function openWithin<T>(
  provider: AgentProvider,
  limits: RunLimits,
  open: (signal: AbortSignal) => Promise<T>,
): Promise<{ opened: T; limits: RunLimits; gaveUp: Error | undefined }> {
  checkLimits(provider, limits);
  const started = startedNow(limits);
  const opening = new AbortController();
  /** Why opening was given up. */
  let gaveUp: Error | undefined;
  const watch = watchLimits(provider, started, (reason) => {
    gaveUp = reason;
    opening.abort();
  });
  try {
    const opened = await open(opening.signal);
    return { opened, limits: started, gaveUp };
  } catch (error) {
    throw gaveUp ?? error;
  } finally {
    watch.dispose();
  }
}
