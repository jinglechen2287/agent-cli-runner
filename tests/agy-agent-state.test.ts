import { describe, expect, it } from "vitest";
import {
  interruptedAgent,
  isLost,
  launchedAgent,
  LOST_AGENT_MS,
  observeAgent,
  UNHEARD_REPORT_MS,
  type AgentState,
  type Sighting,
} from "../src/agy/subagents/agent-state.js";
import type { AgyChildState } from "../src/agy/subagents/launches.js";

const launched = launchedAgent({ id: "a", provider: "agy", status: "running", startedAt: 0, updatedAt: 0 });
const child = (state: AgyChildState["state"], more: Partial<AgyChildState> = {}): AgyChildState => ({
  childId: "c",
  state,
  ...more,
});
const reported = child("reported", { summary: "done", reportedAt: 5 });
/** What several sightings in a row make of a fresh subagent, one second apart. */
const after = (...seen: Array<[Sighting, AgyChildState | undefined]>): AgentState =>
  seen.reduce(
    (state, [sighting, found], index) => observeAgent(state, found, sighting, (index + 1) * 1_000).state,
    launched,
  );

describe("a subagent agy's files show", () => {
  it.each<[string, Sighting, AgyChildState, string | undefined, AgentState["info"]["status"]]>([
    ["running", "settled", child("running"), undefined, "running"],
    ["reported, once agy has answered", "settled", reported, "completed", "completed"],
    ["reported, while its run is held", "held", reported, undefined, "running"],
    ["reported, while the prompt runs", "preview", reported, "completed", "running"],
    ["killed, once agy has answered", "settled", child("killed"), "interrupted", "interrupted"],
    ["killed, while its run is held", "held", child("killed"), "interrupted", "interrupted"],
  ])("as %s", (_how, sighting, found, told, status) => {
    const observed = observeAgent(launched, found, sighting, 1_000);
    expect(observed.told?.status).toBe(told);
    expect(observed.state.info.status).toBe(status);
  });

  it("ends on its report alone once agy has said nothing about that for long, counted anew when it went back to work", () => {
    const held = after(["held", reported]);
    expect(observeAgent(held, reported, "held", 1_000 + UNHEARD_REPORT_MS - 1).state.info.status).toBe("running");
    expect(observeAgent(held, reported, "held", 1_000 + UNHEARD_REPORT_MS).told).toMatchObject({
      status: "completed",
      summary: "done",
    });
    const again = after(
      ["held", reported],
      ["held", child("running", { latestFollowUpAt: 7 })],
      ["held", { ...reported, latestFollowUpAt: 7 }],
    );
    expect(observeAgent(again, reported, "held", 1_000 + UNHEARD_REPORT_MS).state.info.status).toBe("running");
    expect(observeAgent(again, reported, "held", 3_000 + UNHEARD_REPORT_MS).state.info.status).toBe("completed");
  });

  it("is told of once, however often it is seen", () => {
    for (const sighting of ["settled", "preview"] as const) {
      expect(observeAgent(after([sighting, reported]), reported, sighting, 9_000).told).toBeUndefined();
    }
  });

  it("goes back to work for a newer message, and not for one its end accounts for", () => {
    const ended = after(["settled", { ...reported, latestFollowUpAt: 3 }]);
    expect(observeAgent(ended, child("running", { latestFollowUpAt: 3 }), "settled", 9_000).told).toBeUndefined();
    const { told } = observeAgent(ended, child("running", { latestFollowUpAt: 7 }), "settled", 9_000);
    expect(told).toMatchObject({ status: "running" });
    expect(told).not.toHaveProperty("endedAt");
    expect(told).not.toHaveProperty("summary");
  });

  it("takes back an end it only showed", () => {
    const shown = after(["preview", reported]);
    expect(observeAgent(shown, child("running", { latestFollowUpAt: 7 }), "preview", 9_000).told).toMatchObject({
      status: "running",
    });
  });

  it("keeps an end it showed when the session closes", () => {
    expect(interruptedAgent(after(["preview", reported]), 9_000).told).toMatchObject({
      status: "completed",
      summary: "done",
    });
    expect(interruptedAgent(launched, 9_000).told).toMatchObject({ status: "interrupted", endedAt: 9_000 });
  });
});

describe("a subagent agy's files don't show", () => {
  it("is given up on two minutes after its launch, or after it was last seen", () => {
    expect(isLost(launched, LOST_AGENT_MS - 1)).toBe(false);
    expect(isLost(launched, LOST_AGENT_MS)).toBe(true);
    const gone = after(["settled", child("running")], ["settled", undefined], ["settled", undefined]);
    expect(isLost(gone, 2_000 + LOST_AGENT_MS - 1)).toBe(false);
    expect(isLost(gone, 2_000 + LOST_AGENT_MS)).toBe(true);
  });

  it("starts the two minutes again once it shows up", () => {
    const back = after(["settled", child("running")], ["settled", undefined], ["settled", child("running")]);
    expect(isLost(back, 10 * LOST_AGENT_MS)).toBe(false);
  });
});
