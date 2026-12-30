import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AbortError, TimeoutError } from "../src/errors.js";
import { openWithin, startedNow, timeLeft, watchLimits } from "../src/run-limits.js";
import { runOneShot, runOnOwnSession } from "../src/run-options.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** An open that ends only when it is told to give up. */
const hang = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("closed")));
  });

describe("watchLimits", () => {
  it("stops the run when its signal fires, and says what is left until then", async () => {
    const controller = new AbortController();
    const stop = vi.fn();
    const watch = watchLimits("agy", { signal: controller.signal, timeoutMs: 100 }, stop);
    await vi.advanceTimersByTimeAsync(40);
    expect(watch.left()).toBe(60);
    controller.abort();
    expect(stop).toHaveBeenCalledExactlyOnceWith(expect.any(AbortError));
  });

  it("stops the run for its first reason only", async () => {
    const controller = new AbortController();
    const stop = vi.fn();
    watchLimits("agy", { signal: controller.signal, timeoutMs: 100 }, stop);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    expect(stop).toHaveBeenCalledExactlyOnceWith(expect.any(TimeoutError));
  });

  it("stops a run at once whose signal has fired already", async () => {
    const stop = vi.fn();
    watchLimits("agy", { signal: AbortSignal.abort(), timeoutMs: 0 }, stop);
    expect(stop).toHaveBeenCalledExactlyOnceWith(expect.any(AbortError));
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("stops a run at once whose time ran out while it was opened", async () => {
    const limits = startedNow({ timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(150);
    const stop = vi.fn();
    expect(watchLimits("agy", limits, stop).left()).toBe(0);
    expect(stop).toHaveBeenCalledExactlyOnceWith(expect.any(TimeoutError));
  });

  it("has no say once it is disposed of", async () => {
    const controller = new AbortController();
    const stop = vi.fn();
    watchLimits("agy", { signal: controller.signal, timeoutMs: 100 }, stop).dispose();
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("openWithin", () => {
  it("leaves the turn what opening did not use of the timeout", async () => {
    const opening = openWithin("agy", { timeoutMs: 100 }, async () => {
      await after(30);
      return "session";
    });
    await vi.advanceTimersByTimeAsync(30);
    const { opened, limits } = await opening;
    expect(opened).toBe("session");
    expect(timeLeft(limits)).toBe(70);
  });

  it("gives up on opening at the deadline", async () => {
    const outcome = expect(openWithin("agy", { timeoutMs: 100 }, hang)).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await outcome;
  });

  it("gives up on opening when aborted, whatever error opening then ends with", async () => {
    const controller = new AbortController();
    const outcome = expect(
      openWithin("agy", { signal: controller.signal, timeoutMs: 100 }, hang),
    ).rejects.toBeInstanceOf(AbortError);
    controller.abort();
    await outcome;
  });

  it("keeps the deadline as the reason when an abort follows while opening is undone", async () => {
    const controller = new AbortController();
    const slowToStop = (signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => setTimeout(() => reject(new Error("closed")), 50));
      });
    const outcome = expect(
      openWithin("agy", { signal: controller.signal, timeoutMs: 100 }, slowToStop),
    ).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await vi.advanceTimersByTimeAsync(50);
    await outcome;
  });

  it("passes on an error of opening's own", async () => {
    const failure = new Error("not installed");
    await expect(openWithin("agy", { timeoutMs: 100 }, () => Promise.reject(failure))).rejects.toBe(failure);
  });
});

describe("runOneShot", () => {
  it("closes the session without a turn when opening used up the timeout", async () => {
    const close = vi.fn(async () => {});
    const runTurn = vi.fn(async () => ({ text: "", exitCode: 0 }));
    const outcome = expect(
      runOneShot({
        provider: "agy",
        limits: { timeoutMs: 100 },
        // Too far along to stop once the deadline comes.
        open: () => after(120).then(() => ({ close })),
        runTurn,
      }),
    ).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(120);
    await outcome;
    expect(runTurn).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("keeps the abort as the reason though opening then goes on past the deadline", async () => {
    const close = vi.fn(async () => {});
    const controller = new AbortController();
    const outcome = expect(
      runOneShot({
        provider: "agy",
        limits: { signal: controller.signal, timeoutMs: 100 },
        open: () => after(120).then(() => ({ close })),
        runTurn: async () => ({ text: "", exitCode: 0 }),
      }),
    ).rejects.toBeInstanceOf(AbortError);
    await vi.advanceTimersByTimeAsync(50);
    controller.abort();
    await vi.advanceTimersByTimeAsync(70);
    await outcome;
    expect(close).toHaveBeenCalledOnce();
  });

  it("closes the session after a turn that failed", async () => {
    const close = vi.fn(async () => {});
    const failure = new Error("turn failed");
    await expect(
      runOneShot({
        provider: "agy",
        limits: {},
        open: async () => ({ close }),
        runTurn: () => Promise.reject(failure),
      }),
    ).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("runOnOwnSession", () => {
  it("hands each option to the session, the turn or both, and its limits to the run", async () => {
    const [onAssistantText, onPermissionRequest, onMcpElicitation] = [vi.fn(), vi.fn(), vi.fn()];
    const seen: { session?: object; turn?: object } = {};
    const run = runOnOwnSession(
      "hermes",
      {
        prompt: "go",
        timeoutMs: 100,
        cwd: "/tmp",
        model: "m",
        effort: undefined,
        imagePaths: ["a.png"],
        onAssistantText,
        onPermissionRequest,
        onMcpElicitation,
      },
      async (session) => {
        seen.session = session;
        await after(30);
        return {
          async runTurn(turn) {
            seen.turn = { ...Object.fromEntries(Object.entries(turn)), left: timeLeft(turn) };
            return { text: "", exitCode: 0 };
          },
          close: async () => {},
        };
      },
    );
    await vi.advanceTimersByTimeAsync(30);
    await run;
    // The CLI may ask before there is a turn to answer for it.
    const asked = { onPermissionRequest, onMcpElicitation };
    expect(seen.session).toEqual({ cwd: "/tmp", model: "m", signal: expect.any(AbortSignal), ...asked });
    expect(seen.turn).toEqual({
      prompt: "go",
      imagePaths: ["a.png"],
      onAssistantText,
      timeoutMs: 100,
      left: 70,
      ...asked,
    });
  });
});
