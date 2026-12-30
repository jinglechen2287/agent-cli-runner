/** Asking the host something the agent waits for, until the answer stops mattering. */

export type HostAnswer<T> =
  { outcome: "answered"; value: T } | { outcome: "threw"; error: unknown } | { outcome: "cancelled" };

/** Asks `callback`, and always settles: any of `signals` firing cancels the
 * question, even one that fired before it was asked. The callback's own signal
 * fires then, and its late answer is ignored. */
export async function askHost<T>(
  callback: (context: { signal: AbortSignal }) => T | Promise<T>,
  signals: readonly AbortSignal[],
): Promise<HostAnswer<T>> {
  const cancelled = { outcome: "cancelled" } as const;
  if (signals.some((signal) => signal.aborted)) return cancelled;
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  for (const signal of signals) signal.addEventListener("abort", cancel, { once: true });
  try {
    const answer = await new Promise<HostAnswer<T>>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(cancelled), { once: true });
      Promise.resolve()
        .then(() => {
          // Cancelled since it was asked: this settles nothing any more.
          controller.signal.throwIfAborted();
          return callback({ signal: controller.signal });
        })
        .then(
          (value) => resolve({ outcome: "answered", value }),
          (error: unknown) => resolve({ outcome: "threw", error }),
        );
    });
    // A signal may fire between the answer and this line.
    return controller.signal.aborted ? cancelled : answer;
  } finally {
    for (const signal of signals) signal.removeEventListener("abort", cancel);
  }
}
