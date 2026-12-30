import { describe, expect, it } from "vitest";
import {
  nextStep,
  type OpencodeOccasion,
  type OpencodeStanding,
  type OpencodeSteps,
} from "../src/opencode/standing.js";

/** A turn whose prompt has answered, with nothing left under way. */
const over: OpencodeStanding = {
  kind: "turn",
  awaiting: undefined,
  agents: false,
  tools: false,
  asking: false,
  replied: false,
  backgroundShell: false,
};
/** It is held, and its subagents have ended. */
const held: Partial<OpencodeStanding> = { awaiting: "reply" };

const cases: Array<[OpencodeOccasion, string, Partial<OpencodeStanding>, OpencodeSteps[OpencodeOccasion]]> = [
  ["answered", "nothing is left", {}, "settle"],
  ["answered", "a subagent runs", { agents: true }, "hold"],
  ["answered", "a subagent and a shell run", { agents: true, backgroundShell: true }, "hold"],
  ["answered", "a shell runs on", { backgroundShell: true }, "settle-and-close"],
  ["answered", "it was a compaction", { kind: "compact", agents: true }, "settle"],
  ["failed", "nothing is left", {}, "settle"],
  ["failed", "a subagent runs", { agents: true }, "settle-and-close"],
  ["failed", "a shell runs on", { backgroundShell: true }, "settle-and-close"],
  ["failed", "the parent may yet reply to its subagents", held, "settle-and-close"],
  ["heard", "a subagent runs", { ...held, agents: true }, "work"],
  ["heard", "a subagent runs and the parent has written", { ...held, agents: true, replied: true }, "work"],
  ["heard", "the parent runs a tool in its reply", { ...held, tools: true, replied: true }, "work"],
  ["heard", "the last subagent has ended", held, "reply"],
  ["heard", "the parent is replying to that", { ...held, replied: true }, "reply-end"],
  ["heard", "a question is with the host", { ...held, asking: true, replied: true }, "host"],
  ["heard", "a question is with the host and a subagent runs", { ...held, asking: true, agents: true }, "host"],
  ["silent", "work was to go on", { awaiting: "work", agents: true }, "time-out"],
  ["silent", "the parent never replied", held, "settle-and-close"],
  ["silent", "the parent's reply is over", { awaiting: "reply-end", replied: true }, "settle-and-close"],
];

describe("nextStep", () => {
  it.each(cases)("%s, when %s", (occasion, _when, standing, step) => {
    expect(nextStep(occasion, { ...over, ...standing })).toBe(step);
  });
});
