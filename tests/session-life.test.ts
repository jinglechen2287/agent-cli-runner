import { describe, expect, it, vi } from "vitest";
import { createSessionLife, type SessionLifeOptions } from "../src/session-life.js";
import { createDeferred } from "../src/timing.js";

const REASON = new Error("the process exited");

const start = (options: Partial<SessionLifeOptions> = {}) =>
  createSessionLife({ name: "Test session", busy: () => false, shut: async () => {}, ...options });

/** What `assertFree` throws. */
function refusal(life: ReturnType<typeof start>, active?: object): unknown {
  try {
    life.assertFree(active);
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("the life of a session", () => {
  it("takes a turn while it is open and none is running", () => {
    const life = start();
    expect(refusal(life)).toBeUndefined();
    expect(refusal(life, {})).toMatchObject({ name: "SessionStateError", code: "busy" });
  });

  it("closes once, with one promise, for the first reason", async () => {
    const shut = vi.fn(async () => {});
    const life = start({ shut });
    const heard = vi.fn();
    life.onClose(heard);
    const closed = life.close(REASON);
    expect(life.close(new Error("later"), { byHost: true })).toBe(closed);
    await closed;
    expect(shut.mock.calls).toEqual([[{ reason: REASON, byHost: false }]]);
    expect(heard.mock.calls).toEqual([[REASON]]);
  });

  it("is closed already when it shuts, and answers a close from there with the same promise", async () => {
    let inner: Promise<void> | undefined;
    const life = start({
      async shut() {
        expect(life.closed).toBe(true);
        inner = life.close(new Error("again"));
      },
    });
    const outer = life.close(REASON);
    await outer;
    expect(inner).toBe(outer);
  });

  it("refuses a later turn, and says what it closed over", async () => {
    const life = start();
    await life.close(REASON);
    expect(refusal(life)).toMatchObject({ name: "SessionStateError", code: "closed", cause: REASON });
  });

  it("keeps a reason that was noted before it closed", async () => {
    const life = start();
    life.because(REASON);
    expect(life.closed).toBe(false);
    await life.close(new Error("later"));
    expect(life.told).toBe(REASON);
    expect(refusal(life)).toMatchObject({ cause: REASON });
  });

  it("tells its listeners when the provider says so, else once it is gone", async () => {
    const gone = createDeferred();
    const late = start({ shut: () => gone.promise });
    const early = start({
      shut() {
        early.tell(REASON);
        return gone.promise;
      },
    });
    const closing = [late.close(REASON), early.close(REASON)];
    expect([late.told, early.told]).toEqual([undefined, REASON]);
    gone.resolve();
    await Promise.all(closing);
    expect(late.told).toBe(REASON);
  });

  it("counts as busy, and as leaving, until it is gone", async () => {
    let running = true;
    const life = start({ busy: () => running });
    expect(life.handle.busy()).toBe(true);
    running = false;
    expect(life.handle.busy()).toBe(false);
    expect(life.handle.leaving?.()).toBeUndefined();
    const closed = life.close(REASON);
    expect(life.handle.busy()).toBe(true);
    expect(life.handle.leaving?.()).toBe(closed);
    await closed;
  });

  it("tells its listeners also when putting it away fails, which rejects the close", async () => {
    const life = start({
      shut() {
        throw new Error("no such folder");
      },
    });
    await expect(life.close(REASON)).rejects.toThrow("no such folder");
    expect(life.told).toBe(REASON);
  });
});
