/** Promises with their settle functions, and waits that leave no timer or listener behind. */

/** A promise with its settle functions, and whether one has been called. */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  /** True from the first resolve or reject call, synchronously. */
  readonly settled: boolean;
  resolve(value: T): void;
  reject(error: Error): void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let settled = false;
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return {
    promise,
    get settled() {
      return settled;
    },
    resolve(value) {
      settled = true;
      resolvePromise(value);
    },
    reject(error) {
      settled = true;
      rejectPromise(error);
    },
  };
}

/** The first of `contenders` to settle, or `onTimeout()`'s error once `ms`
 * pass. One flat race, returned as it is, so awaiting it costs no more
 * microtask hops than awaiting `Promise.race` directly. The timer is cleared
 * as soon as the race settles, and holds the process open unless `unref`. */
export function raceTimeout<T>(
  contenders: readonly Promise<T>[],
  ms: number,
  onTimeout: () => Error,
  { unref = false }: { unref?: boolean } = {},
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
    if (unref) timer.unref?.();
  });
  const race = Promise.race([...contenders, timeout]);
  const clear = (): void => clearTimeout(timer);
  race.then(clear, clear);
  return race;
}

/** setTimeout's limit; a longer delay fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** Refuse a timing option setTimeout can't hold. `fail` makes the error. */
export function assertTimerMs(name: string, value: number | undefined, fail: (message: string) => Error): void {
  if (value !== undefined && !(Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS)) {
    throw fail(`${name} must be a positive number of milliseconds, at most ${MAX_TIMER_MS}`);
  }
}

/** Refuse a run's time limit that setTimeout can't hold: it would fire at
 * once. Zero is a limit that has already passed. */
export function assertTimeoutMs(value: number | undefined, fail: (message: string) => Error): void {
  if (value !== undefined && !(Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_MS)) {
    throw fail(`timeoutMs must be from 0 to ${MAX_TIMER_MS} milliseconds; leave it out for no limit`);
  }
}

/** Wait `ms`, or until `signal` fires. Resolves true when the whole time
 * passed, and leaves no timer or listener behind either way. */
export function sleep(ms: number, signal?: AbortSignal, { unref = false }: { unref?: boolean } = {}): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const settle = (passed: boolean): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(passed);
    };
    const onAbort = (): void => settle(false);
    const timer = setTimeout(() => settle(true), ms);
    if (unref) timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** A signal for work that may take only so long. */
export interface Deadline {
  /** Fires once the time is up, or as soon as the signal it was made with does. */
  readonly signal: AbortSignal;
  /** The work is over: `signal` won't fire any more. */
  dispose(): void;
}

/** Give work `ms`, and no longer than until `signal` fires. The wait doesn't
 * hold the process open. A run's own limits, which end in a provider's errors,
 * are `watchLimits`' in run-limits.ts. */
export function startDeadline(ms: number, signal?: AbortSignal): Deadline {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  const timer = setTimeout(stop, ms);
  timer.unref?.();
  signal?.addEventListener("abort", stop, { once: true });
  // A listener never hears an abort that came before it.
  if (signal?.aborted) stop();
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    },
  };
}

/** Wait for `work` to settle, however it does, for at most `ms` when given,
 * and no longer than until `signal` fires. */
export async function settledWithin(
  work: Promise<unknown>,
  ms: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const settled = new AbortController();
  const stop = (): void => settled.abort();
  work.then(stop, stop);
  if (signal?.aborted) return;
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await new Promise<void>((resolve) => {
      settled.signal.addEventListener("abort", () => resolve(), { once: true });
      if (ms !== undefined) void sleep(ms, settled.signal, { unref: true }).then(() => resolve());
    });
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/** A wait that can be started again and stopped. */
export interface Clock {
  readonly running: boolean;
  /** Start the wait, over again if it runs. It doesn't hold the process open. */
  start(ms: number): void;
  stop(): void;
}

export function createClock(expired: () => void): Clock {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    get running() {
      return timer !== undefined;
    },
    start(ms) {
      stop();
      timer = setTimeout(() => {
        timer = undefined;
        expired();
      }, ms);
      timer.unref?.();
    },
    stop,
  };
}

/** `ms` since the epoch as an ISO time, or undefined past what a date holds. */
export function isoTime(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}
