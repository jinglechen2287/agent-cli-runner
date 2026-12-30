import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgyChildReader } from "../src/agy/subagents/children.js";
import { launchStates, type ChildEvent, type ChildHistory, type LaunchState } from "../src/agy/subagents/launches.js";
import { writeLaunchMessage, writeReport, writeSubagent } from "./helpers/agy-brain.js";

vi.mock("../src/agy/subagents/launches.js", { spy: true });

const report = (at: number | undefined, content = `at ${at}`): ChildEvent => ({ kind: "report", content, at });
const canceled = (at: number | undefined): ChildEvent => ({ kind: "canceled", content: "", at });
const history = (launches: Array<number | undefined>, followUps: number[] = []): ChildHistory => ({
  launches: new Map(launches.map((at, index) => [`call_${index}`, at])),
  followUps: new Set(followUps),
  killed: false,
});

describe("where the launches of one subagent stand", () => {
  it.each<[string, ChildHistory, ChildEvent[], LaunchState[]]>([
    [
      "a report without a time counts for each",
      history([10, 20]),
      [report(undefined, "some time")],
      [
        { state: "reported", summary: "some time" },
        { state: "reported", summary: "some time" },
      ],
    ],
    [
      "a report with a time wins over one without",
      history([10, 20]),
      [report(15), report(undefined, "some time")],
      [
        { state: "reported", summary: "at 15", reportedAt: 15 },
        { state: "reported", summary: "some time" },
      ],
    ],
    [
      "a launch without a time has all up to the next one",
      history([undefined, 20]),
      [report(5), report(25)],
      [
        { state: "reported", summary: "at 5", reportedAt: 5 },
        { state: "reported", summary: "at 25", reportedAt: 25 },
      ],
    ],
    [
      "one that a launch without a time follows has no end",
      history([undefined, undefined]),
      [report(25)],
      [
        { state: "reported", summary: "at 25", reportedAt: 25 },
        { state: "reported", summary: "at 25", reportedAt: 25 },
      ],
    ],
    [
      "a follow-up opens its own launch again, and no other",
      history([10, 20], [17]),
      [report(15), report(25)],
      [
        { state: "running", latestFollowUpAt: 17 },
        { state: "reported", summary: "at 25", reportedAt: 25 },
      ],
    ],
    [
      "a cancel ends the launch it falls in",
      history([10, 20]),
      [report(12), canceled(15), report(25)],
      [
        { state: "killed", summary: "at 12", reportedAt: 15 },
        { state: "reported", summary: "at 25", reportedAt: 25 },
      ],
    ],
    [
      "what is sent as the next launch is belongs to that one",
      history([10, 20]),
      [report(20)],
      [{ state: "running" }, { state: "reported", summary: "at 20", reportedAt: 20 }],
    ],
  ])("%s", (_what, child, events, states) => {
    expect([...launchStates(child, events).values()]).toEqual(states);
  });

  it("takes no longer per launch the more of them there are", () => {
    const COUNT = 1_000;
    let looks = 0;
    const events = Array.from({ length: COUNT }, (_, index): ChildEvent => ({
      kind: "report",
      content: "done",
      get at() {
        looks += 1;
        return index * 10 + 5;
      },
    }));
    const times = events.map((_, index) => index * 10);
    const states = launchStates(
      history(
        times,
        times.map((at) => at + 2),
      ),
      events,
    );
    expect([...states.values()].every(({ state }) => state === "reported")).toBe(true);
    // Sorting them looks at each some twenty times.
    expect(looks).toBeLessThan(COUNT * 50);
  });
});

describe("a read of two subagents", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agy-launches-"));
    for (const index of [1, 2]) {
      writeSubagent(root, "parent-1", `c${index}`);
      writeLaunchMessage(root, "parent-1", `c${index}`, `call_${index}`, "2020-01-01T10:00:00.000Z");
    }
    vi.mocked(launchStates).mockClear();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const read = () => createAgyChildReader(root, () => "parent-1").read(() => ["call_1", "call_2"]);

  it("works out where each stands once", async () => {
    expect([...(await read())!.values()].map(({ state }) => state)).toEqual(["running", "running"]);
    expect(launchStates).toHaveBeenCalledTimes(2);
  });

  it("works it out again for the one that an older message is from", async () => {
    writeReport(root, "parent-1", "c1", "old", "done", "2020-01-01T10:01:00.000Z");
    const old = new Date("2020-01-01T10:01:00.000Z");
    utimesSync(join(root, "brain", "parent-1", ".system_generated", "messages", "old.json"), old, old);
    for (let index = 0; index < 256; index += 1)
      writeReport(root, "parent-1", "someone-else", `new-${index}`, "noise", "2026-11-20T22:00:00.000Z");
    expect([...(await read())!.values()].map(({ state }) => state)).toEqual(["reported", "running"]);
    expect(launchStates).toHaveBeenCalledTimes(3);
  });
});
