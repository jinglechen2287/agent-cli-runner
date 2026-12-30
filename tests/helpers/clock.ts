/**
 * A clock tests move by hand. Timers and Date are faked; pipes stay real, so
 * moving the clock waits for what each timer set off to be read. A suite whose
 * code uses node:fs/promises meanwhile also has it watched, as `file-work.ts`
 * says, or a slow disk would fall behind the clock.
 */
import { vi } from "vitest";
import { tick } from "./fake-acp.js";
import { filesUnderWay } from "./file-work.js";

export function fakeClock(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
}

/** Shorter than Vitest's own limit for a test, which would not say what it waited for. */
const FILES_LIMIT_MS = 4_000;

/** Waits until nothing moves by itself any more: messages have been read, files
 * are done with, and only the clock can bring the next change. */
export async function rest(filesLimitMs = FILES_LIMIT_MS): Promise<void> {
  // Not faked, unlike Date.
  const since = performance.now();
  for (let quiet = 0; quiet < 3;) {
    await tick();
    const files = filesUnderWay();
    quiet = files.length > 0 ? 0 : quiet + 1;
    if (files.length > 0 && performance.now() - since > filesLimitMs) {
      throw new Error(
        `Still waiting for files after ${filesLimitMs} ms: ${files.map(({ name, path }) => `${name} ${path}`).join(", ")}`,
      );
    }
  }
}

/** Moves the faked clock on by exactly `ms`, one timer at a time, resting after each. */
export async function advance(ms: number): Promise<void> {
  await rest();
  let there = false;
  setTimeout(() => {
    there = true;
  }, ms);
  while (!there) {
    await vi.advanceTimersToNextTimerAsync();
    await rest();
  }
}

/** Moves the faked clock on, one timer at a time, until `promise` settles. */
export async function playOut<T>(promise: Promise<T>): Promise<T> {
  const watched = watch(promise);
  await rest();
  while (!watched.settled) {
    if (vi.getTimerCount() === 0) throw new Error("no timer is left to settle the promise");
    await vi.advanceTimersToNextTimerAsync();
    await rest();
  }
  return promise;
}

/** A promise, and whether it has settled yet. */
export interface Watched<T> {
  promise: Promise<T>;
  settled: boolean;
}

export function watch<T>(promise: Promise<T>): Watched<T> {
  const watched: Watched<T> = { promise, settled: false };
  const settle = (): void => {
    watched.settled = true;
  };
  promise.then(settle, settle);
  return watched;
}
