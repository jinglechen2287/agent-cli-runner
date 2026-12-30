import { afterEach, describe, expect, it, vi } from "vitest";
import { createTurnLife } from "../src/turn-life.js";

afterEach(() => vi.useRealTimers());

const ok = { result: "done" };

describe("interrupting a turn", () => {
  it("keeps the first reason, and ends what waits on the turn", () => {
    const { turn, controls } = createTurnLife<string>();
    const first = new Error("aborted");
    expect(controls.interrupt(first)).toBe(true);
    expect(controls.interrupt(new Error("timed out"))).toBe(false);
    expect(turn.interruption).toBe(first);
    expect(turn.stopped.aborted).toBe(true);
    expect(turn.over).toBe(false);
  });

  it("does nothing once its end is decided, though it has yet to settle", () => {
    const { turn, controls } = createTurnLife<string>();
    controls.decide(ok);
    expect(controls.interrupt(new Error("aborted"))).toBe(false);
    expect(turn.interruption).toBeUndefined();
    expect(turn.stopped.aborted).toBe(false);
  });
});

describe("ending a turn", () => {
  it("settles on the first outcome that was decided", async () => {
    const { turn, controls } = createTurnLife<string>();
    expect(controls.decide(ok)).toBe(true);
    expect(controls.decide({ error: new Error("late") })).toBe(false);
    expect(turn.over).toBe(false);
    controls.settle();
    expect(turn.over).toBe(true);
    expect(turn.stopped.aborted).toBe(true);
    await expect(turn.ended).resolves.toBe("done");
  });

  it("rejects with the error it ends in", async () => {
    const { turn, controls } = createTurnLife<string>();
    const error = new Error("failed");
    expect(controls.end({ error })).toBe(true);
    expect(controls.end(ok)).toBe(false);
    await expect(turn.ended).rejects.toBe(error);
  });

  it("can't be ended again by a listener of its own stop signal", async () => {
    const { turn, controls } = createTurnLife<string>();
    const again: boolean[] = [];
    turn.stopped.addEventListener("abort", () => {
      again.push(controls.end({ error: new Error("again") }), controls.interrupt(new Error("aborted")));
    });
    controls.end(ok);
    expect(again).toEqual([false, false]);
    await expect(turn.ended).resolves.toBe("done");
  });

  it("does not settle before an outcome is decided", () => {
    const { turn, controls } = createTurnLife<string>();
    controls.settle();
    expect(turn.over).toBe(false);
  });
});

describe("a turn's limits", () => {
  it("are watched until it is over", async () => {
    vi.useFakeTimers();
    const stops: string[] = [];
    const watched = (name: string) => {
      const life = createTurnLife<string>();
      life.controls.watch("codex", { timeoutMs: 100 }, (reason) => stops.push(`${name}: ${reason.name}`));
      return life;
    };
    watched("running");
    watched("ended").controls.end(ok);
    await vi.advanceTimersByTimeAsync(100);
    expect(stops).toEqual(["running: TimeoutError"]);
  });
});
