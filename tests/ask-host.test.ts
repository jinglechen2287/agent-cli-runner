import { describe, expect, it } from "vitest";
import { askHost } from "../src/ask-host.js";
import { createDeferred } from "../src/timing.js";

describe("askHost", () => {
  it("answers with what the callback answered, or what it threw", async () => {
    expect(await askHost(async () => "yes", [])).toEqual({ outcome: "answered", value: "yes" });
    const error = new Error("host broke");
    expect(
      await askHost(() => {
        throw error;
      }, []),
    ).toEqual({ outcome: "threw", error });
    expect(await askHost(() => Promise.reject(error), [])).toEqual({ outcome: "threw", error });
  });

  it("is cancelled by any of its signals, tells the callback, and ignores its late answer", async () => {
    const turn = new AbortController();
    const withdrawn = new AbortController();
    const asked = createDeferred<AbortSignal>();
    const late = createDeferred<string>();
    const answer = askHost(
      ({ signal }) => {
        asked.resolve(signal);
        return late.promise;
      },
      [turn.signal, withdrawn.signal],
    );
    const signal = await asked.promise;
    expect(signal.aborted).toBe(false);
    withdrawn.abort();
    expect(signal.aborted).toBe(true);
    late.resolve("too late");
    expect(await answer).toEqual({ outcome: "cancelled" });
  });

  it("does not ask once a signal has fired", async () => {
    let asked = 0;
    const answer = await askHost(async () => {
      asked += 1;
    }, [new AbortController().signal, AbortSignal.abort()]);
    expect(answer).toEqual({ outcome: "cancelled" });
    expect(asked).toBe(0);
  });

  it("does not ask when a signal fires before the callback has run", async () => {
    let asked = 0;
    const turn = new AbortController();
    const answer = askHost(async () => {
      asked += 1;
    }, [turn.signal]);
    turn.abort();
    expect(await answer).toEqual({ outcome: "cancelled" });
    expect(asked).toBe(0);
  });

  it("stops listening to its signals once it is answered", async () => {
    const ended = new AbortController();
    let signal: AbortSignal | undefined;
    await askHost(
      async (context) => {
        signal = context.signal;
      },
      [ended.signal],
    );
    ended.abort();
    expect(signal?.aborted).toBe(false);
  });
});
