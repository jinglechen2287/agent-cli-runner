/** Which message or call each event and list of a Codex turn is about. */
import { describe, expect, it } from "vitest";
import { createCodexItemTracker, type ToldItem } from "../src/codex/item-tracker.js";

const call = (identity: string | undefined, id?: string, kind = "command"): ToldItem => ({ id, kind, identity });

describe("the calls of a turn", () => {
  it("are told again only until they are over", () => {
    const tracker = createCodexItemTracker();
    expect([false, false, true, false, true].map((over) => tracker.told(call("ls", "c1"), over))).toEqual([
      "c1",
      "c1",
      "c1",
      undefined,
      undefined,
    ]);
  });

  it("go by either id once both are known", () => {
    const tracker = createCodexItemTracker();
    const id = tracker.told(call("ls"), false);
    expect(tracker.told(call("ls", "c1"), true)).toBe(id);
    expect(tracker.told(call("ls", "c1"), true)).toBeUndefined();
    expect(tracker.listed([call("ls", "c1")])).toEqual([id]);
  });

  it("aren't taken for one of another kind", () => {
    const tracker = createCodexItemTracker();
    tracker.told(call("ls", "c1"), false);
    expect(tracker.told(call("ls", undefined, "edit"), true)).not.toBe("c1");
  });

  it("are found by what is known of them last", () => {
    const tracker = createCodexItemTracker();
    tracker.told(call(undefined, "c1"), false);
    tracker.told(call("ls", "c1"), false);
    tracker.told(call(undefined, "c2"), false);
    expect(tracker.told(call("pwd"), true)).toBe("c2");
    expect(tracker.told(call("ls"), true)).toBe("c1");
  });

  it("are each listed once, whichever of them have an id", () => {
    const tracker = createCodexItemTracker();
    const unnamed = tracker.told(call("ls"), true);
    tracker.told(call("ls", "c1"), true);
    // Only the one without an id can be c2, which leaves c1 for the first.
    expect(tracker.listed([call("ls"), call("ls", "c2")])).toEqual(["c1", unnamed]);
  });

  it("are listed by their gist where Codex told only that of one, then or now", () => {
    const tracker = createCodexItemTracker();
    const [beta, gamma, summed] = [
      { ...call("alpha, beta"), gist: "alpha" },
      { ...call("alpha, gamma"), gist: "alpha" },
      { ...call(undefined), gist: "alpha" },
    ];
    const ids = [beta, summed, gamma].map((item) => tracker.told(item, false));
    expect(tracker.listed([gamma, { ...call("alpha, delta"), gist: "alpha" }, summed])).toEqual([
      ids[2],
      ids[1],
      ids[0],
    ]);
  });

  it("are listed in the order they were first told of", () => {
    const tracker = createCodexItemTracker();
    const ids = [
      tracker.told(call("ls", "c1"), true),
      tracker.told(call("ls"), false),
      tracker.told(call("ls", "c3"), false),
    ];
    expect(tracker.listed([call("ls"), call("ls"), call("ls")])).toEqual(ids);
  });

  it("get an id of their own when only a list has them", () => {
    const tracker = createCodexItemTracker();
    const heard = tracker.told(call("ls"), true);
    const listed = tracker.listed([call("ls"), call("ls"), call("pwd", "c1")]);
    expect(new Set(listed).size).toBe(3);
    expect(listed).toEqual([heard, expect.any(String), "c1"]);
  });
});

describe("an id made up here that Codex gives another item", () => {
  it.each(["message", "command"])("leaves the two %ss apart, each with an id of its own", (kind) => {
    const tracker = createCodexItemTracker();
    const made = tracker.told(call("one", undefined, kind), true)!;
    const given = tracker.told(call("two", made, kind), false);
    expect(given).toEqual(expect.any(String));
    expect(given).not.toBe(made);
    expect(tracker.told(call("two", made, kind), true)).toBe(given);
    expect(tracker.told(call("two", made, kind), true)).toBeUndefined();
    expect(tracker.listed([call("one", undefined, kind), call("two", made, kind)])).toEqual([made, given]);
  });

  it("isn't made up again for an item that comes after", () => {
    const tracker = createCodexItemTracker();
    const made = createCodexItemTracker().told(call("one"), true)!;
    expect(tracker.told(call("one", made), true)).toBe(made);
    expect(tracker.told(call("two"), true)).not.toBe(made);
  });

  it("is told apart in a list that is all Codex says of them", () => {
    const tracker = createCodexItemTracker();
    const made = createCodexItemTracker().told(call("one"), true)!;
    expect(new Set(tracker.listed([call("one"), call("two", made)])).size).toBe(2);
  });
});
