/** What a backlog keeps of the messages held until someone can take them. */
import { describe, expect, it } from "vitest";
import { createBacklog, roughSize } from "../src/backlog.js";

const letters = (text: string) => ({ text });

describe("a backlog", () => {
  it("hands over what it holds in order, once", () => {
    const backlog = createBacklog<string>({ maxEntries: 3, maxSize: 1_000 });
    for (const entry of ["a", "b", "c"]) expect(backlog.add(entry)).toBe(true);
    expect([backlog.takeAll(), backlog.takeAll()]).toEqual([["a", "b", "c"], []]);
  });

  it("says that an entry has no room, by number or by size, and holds the others", () => {
    const few = createBacklog<string>({ maxEntries: 2, maxSize: 1_000 });
    expect(["a", "b", "c"].map(few.add)).toEqual([true, true, false]);
    expect(few.takeAll()).toEqual(["a", "b"]);

    const small = createBacklog<string>({ maxEntries: 100, maxSize: 1_000 });
    expect(["a", "b", "c"].map((letter) => small.add(letter.repeat(400)))).toEqual([true, true, false]);
    expect(small.takeAll()).toHaveLength(2);
  });

  it("lets go of the oldest for a new one, as many as it takes", () => {
    const few = createBacklog<string>({ maxEntries: 2, maxSize: 1_000, dropOldest: true });
    expect(["a", "b", "c"].map(few.add)).toEqual([true, true, true]);
    expect(few.takeAll()).toEqual(["b", "c"]);

    const small = createBacklog<string>({ maxEntries: 100, maxSize: 1_000, dropOldest: true });
    const entries = ["a".repeat(300), "b".repeat(300), "c".repeat(800), "d"];
    entries.forEach(small.add);
    expect(small.takeAll()).toEqual(entries.slice(2));
  });

  it("keeps the others when an entry alone is too large", () => {
    const backlog = createBacklog<string>({ maxEntries: 100, maxSize: 1_000, dropOldest: true });
    expect(["a", "b".repeat(1_001), "c"].map(backlog.add)).toEqual([true, false, true]);
    expect(backlog.takeAll()).toEqual(["a", "c"]);
  });

  it("has all its room again once it has handed over what it held", () => {
    const backlog = createBacklog<string>({ maxEntries: 1, maxSize: 1_000 });
    const entry = "a".repeat(900);
    for (let round = 0; round < 3; round += 1) {
      expect(backlog.add(entry)).toBe(true);
      expect(backlog.takeAll()).toEqual([entry]);
    }
  });

  it("holds the last of the entries with one key, in the place and the room of the first", () => {
    const backlog = createBacklog<{ name: string; text: string }>({
      maxEntries: 2,
      maxSize: 1_000,
      dropOldest: true,
      keyOf: ({ name }) => name,
    });
    for (let round = 0; round < 5; round += 1) {
      for (const name of ["a", "b"]) backlog.add({ name, text: `${round}`.repeat(300) });
    }
    expect(backlog.takeAll()).toEqual(["a", "b"].map((name) => ({ name, text: "4".repeat(300) })));
  });
});

describe("the rough size of a message", () => {
  it("grows with its text, its keys and how much it holds", () => {
    const sizes = [
      letters("a"),
      letters("a".repeat(100)),
      { ["k".repeat(1_000)]: "a" },
      { list: Array.from({ length: 500 }, () => 0) },
    ].map((value) => roughSize(value, 1_000_000));
    expect(sizes).toEqual([...sizes].sort((one, other) => one - other));
    expect(roughSize(letters("a".repeat(5_000)), 1_000_000) - roughSize(letters(""), 1_000_000)).toBe(5_000);
  });

  it("is told of one that nests deeper than a function may call itself", () => {
    let nested: unknown = "deep";
    for (let depth = 0; depth < 100_000; depth += 1) nested = [nested];
    expect(roughSize(nested, 100_000_000)).toBeGreaterThan(100_000);
  });
});
