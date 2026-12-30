import { describe, expect, it } from "vitest";
import { AbortError } from "../src/errors.js";
import { createSessionRegistry, sessionKey } from "../src/session-registry.js";
import { createDeferred } from "../src/timing.js";
import { tick } from "./helpers/fake-acp.js";

describe("holding a session to delete it", () => {
  it("is given up when the signal fires right after the call, and leaves the session free", async () => {
    const sessions = createSessionRegistry((id) => new Error(`${id} is busy`));
    const key = sessionKey("one");
    const controller = new AbortController();
    const reserving = sessions.reserve(key, "delete", controller.signal);
    controller.abort();
    await expect(reserving).rejects.toBeInstanceOf(AbortError);
    expect(sessions.busy(key)).toBe(false);
  });

  it("waits for every session that is closing on it, those that begin meanwhile and those that fail at it included", async () => {
    const sessions = createSessionRegistry((id) => new Error(`${id} is busy`));
    const key = sessionKey("one");
    /** A session on it, which closes when told to. */
    const session = () => {
      let leaving: Promise<void> | undefined;
      const gone = createDeferred<void>();
      const untrack = sessions.register(key, { busy: () => leaving !== undefined, leaving: () => leaving });
      return {
        close: () => {
          leaving = gone.promise;
        },
        end: () => {
          untrack();
          gone.resolve();
        },
        fail: () => {
          untrack();
          gone.reject(new Error("won't stop"));
        },
      };
    };
    const [first, second, third] = [session(), session(), session()];
    first.close();
    second.close();
    let held = false;
    const reserving = sessions.reserve(key, "delete").then(() => {
      held = true;
    });
    first.fail();
    await tick();
    third.close();
    second.end();
    await tick();
    expect(held).toBe(false);
    third.end();
    await reserving;
    expect(held).toBe(true);
  });
});
