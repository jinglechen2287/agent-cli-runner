import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandHold, type CommandHoldOptions } from "../src/agy/waits.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** A hold of 1,000 ms, or 100 ms for as long as `state.abandoned`. */
function setup(options: Partial<CommandHoldOptions> = {}) {
  const state = { abandoned: false };
  const expired = vi.fn();
  const hold = createCommandHold({
    commandHoldMs: 1_000,
    abandonedCommandHoldMs: 100,
    abandoned: () => state.abandoned,
    expired,
    ...options,
  });
  /** Expires `ms` from now, no earlier. */
  const expectExpiry = (ms: number) => {
    vi.advanceTimersByTime(ms - 1);
    expect(expired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(expired).toHaveBeenCalledOnce();
    expect(hold.waiting).toBe(false);
  };
  return { state, expired, hold, expectExpiry };
}

describe("createCommandHold", () => {
  it("never waits without a commandHoldMs", () => {
    const { hold } = setup({ commandHoldMs: undefined });
    hold.arm();
    expect(hold.waiting).toBe(false);
  });

  it("waits commandHoldMs, less what has already passed", () => {
    const { hold, expectExpiry } = setup();
    hold.arm(300);
    expectExpiry(700);
  });

  it("waits the shorter of the two limits for abandoned commands", () => {
    const { state, hold, expectExpiry } = setup({ abandonedCommandHoldMs: 5_000 });
    state.abandoned = true;
    hold.arm();
    expectExpiry(1_000);
  });

  it("starts over at the shorter limit when the commands become abandoned", () => {
    const { state, hold, expectExpiry } = setup();
    hold.arm();
    vi.advanceTimersByTime(500);
    state.abandoned = true;
    hold.adjust();
    expectExpiry(100);
  });

  it("counts what has passed towards the longer limit when they no longer are", () => {
    const { state, hold, expectExpiry } = setup();
    state.abandoned = true;
    hold.arm();
    vi.advanceTimersByTime(60);
    state.abandoned = false;
    hold.adjust();
    expectExpiry(940);
  });

  it("waits out the longer limit when it applies again by the time the shorter one ends", () => {
    const { state, expired, hold, expectExpiry } = setup();
    state.abandoned = true;
    hold.arm();
    state.abandoned = false;
    vi.advanceTimersByTime(100);
    expect(expired).not.toHaveBeenCalled();
    expectExpiry(900);
  });

  it("neither starts nor restarts a wait on adjust alone", () => {
    const { hold, expectExpiry } = setup();
    hold.adjust();
    expect(hold.waiting).toBe(false);
    hold.arm();
    vi.advanceTimersByTime(400);
    hold.adjust();
    expectExpiry(600);
  });

  it("stops waiting once cleared", () => {
    const { expired, hold } = setup();
    hold.arm();
    hold.clear();
    expect(hold.waiting).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(expired).not.toHaveBeenCalled();
  });
});
