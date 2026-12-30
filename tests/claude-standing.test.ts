import { describe, expect, it } from "vitest";
import { nextStep, type ClaudeOccasion, type ClaudeStanding, type ClaudeSteps } from "../src/claude/standing.js";

/** A turn whose prompt Claude is working on. */
const working: ClaudeStanding = {
  resultSeen: false,
  inputOwed: true,
  agents: false,
  tasks: false,
  reports: "answered",
  answering: false,
  stopping: false,
  measuring: false,
  unread: false,
};
/** Its result is in, and nothing is left. */
const over: Partial<ClaudeStanding> = { resultSeen: true, inputOwed: false };
/** Its result is in, and a steer was not part of it. */
const steered: Partial<ClaudeStanding> = { resultSeen: true, inputOwed: true };
const agent: Partial<ClaudeStanding> = { agents: true, tasks: true };

const cases: Array<[ClaudeOccasion, string, Partial<ClaudeStanding>, ClaudeSteps[ClaudeOccasion]]> = [
  ["read", "the prompt is unanswered", {}, "hold"],
  ["read", "nothing is left", over, "settle"],
  ["read", "only a shell still runs", { ...over, tasks: true }, "settle"],
  ["read", "a subagent runs", { ...over, ...agent }, "hold"],
  ["read", "a subagent runs and a steer is unanswered", { ...steered, ...agent }, "hold"],
  ["read", "a subagent has reported", { ...over, reports: "owed" }, "await-answer"],
  ["read", "a subagent's report is being answered", { ...over, reports: "owed", answering: true }, "hold"],
  ["read", "the last answer may have covered the report", { ...over, reports: "perhaps-answered" }, "await-absorbed"],
  [
    "read",
    "one report may be covered, and a subagent runs",
    { ...over, ...agent, reports: "perhaps-answered" },
    "hold",
  ],
  ["read", "a steer is unanswered", steered, "await-steer"],
  ["read", "a steer and a report are unanswered", { ...steered, reports: "owed" }, "await-steer"],
  ["read", "a steer is being answered", { ...steered, answering: true }, "hold"],
  ["read", "the host is stopping it", { stopping: true }, "leave"],
  [
    "read",
    "the interrupted answer has its result",
    { ...steered, ...agent, reports: "owed", stopping: true },
    "settle",
  ],
  [
    "read",
    "the interrupted answer has yet to end",
    { ...over, reports: "owed", answering: true, stopping: true },
    "leave",
  ],
  ["read", "its context is being counted", { ...over, measuring: true }, "leave"],
  ["silent", "a report was never answered", { ...over, reports: "owed" }, "settle"],
  ["silent", "a steer was never answered", steered, "settle"],
  ["silent", "its context is being counted", { ...over, measuring: true }, "leave"],
  ["stopped", "Claude is at work", {}, "interrupt"],
  ["stopped", "Claude never read the prompt", { unread: true }, "close"],
  ["stopped", "it waits on a subagent", { ...over, ...agent }, "interrupt-and-close"],
  ["stopped", "it waits on a steer", steered, "interrupt-and-close"],
  ["stopped", "Claude is answering a report", { ...over, reports: "owed", answering: true }, "interrupt"],
  ["stopped", "its context is being counted", { ...over, measuring: true }, "end"],
  ["settled", "nothing is left", over, "end"],
  ["settled", "a report was never answered", { ...over, reports: "owed" }, "end"],
  ["settled", "a shell still runs", { ...over, tasks: true }, "end-and-close"],
  ["settled", "a steer was never answered", steered, "steer-lost"],
  ["settled", "the host stopped it", { ...steered, tasks: true, stopping: true }, "interrupted"],
];

describe("nextStep", () => {
  it.each(cases)("%s, when %s", (occasion, _when, standing, step) => {
    expect(nextStep(occasion, { ...working, ...standing })).toBe(step);
  });
});
