import { describe, expect, it } from "vitest";
import { nextStep, replyOf, type AgyOccasion, type AgyStanding, type AgySteps } from "../src/agy/standing.js";

/** A turn with nothing left under way. */
const idle: AgyStanding = {
  kind: "turn",
  phase: "holding",
  agents: false,
  anyAgents: false,
  trackedAgents: false,
  background: false,
  tools: false,
  asking: false,
  replying: false,
  replied: false,
  stopping: false,
  released: false,
  outstanding: 0,
  reply: "none",
  replyTools: false,
  onlyCommands: false,
  counting: false,
};
/** A prompt that agy keeps open behind commands, its reply sent. */
const prompting: Partial<AgyStanding> = { phase: "prompting", outstanding: 1, reply: "whole", onlyCommands: true };

const cases: Array<[AgyOccasion, string, Partial<AgyStanding>, AgySteps[AgyOccasion]]> = [
  ["answered", "nothing is left", { phase: "answered" }, "settle"],
  ["answered", "a subagent runs", { phase: "answered", agents: true }, "hold"],
  ["answered", "a command runs", { phase: "answered", background: true }, "hold"],
  [
    "answered",
    "the prompt was let go of, commands and all",
    { phase: "answered", background: true, released: true },
    "settle",
  ],
  ["answered", "it was a compaction", { kind: "compact", phase: "answered", background: true }, "settle"],
  ["reply-quiet", "nothing is left", {}, "settle"],
  ["reply-quiet", "a command runs", { background: true }, "wait"],
  ["reply-quiet", "a question is with the host", { asking: true }, "wait"],
  ["reply-quiet", "another reply has begun", { replying: true }, "wait"],
  ["reply-quiet", "the prompt is still open", { phase: "prompting" }, "ignore"],
  ["reply-quiet", "it was a continuation", { kind: "continuation", phase: "answered" }, "settle"],
  [
    "reply-quiet",
    "a continuation's subagent has yet to end",
    { kind: "continuation", phase: "answered", agents: true, trackedAgents: true },
    "watch",
  ],
  ["reply-quiet", "a turn's subagent has yet to end", { agents: true, trackedAgents: true }, "wait"],
  ["agent-gone", "that was the last thing", {}, "settle"],
  ["agent-gone", "another subagent runs", { agents: true }, "wait"],
  ["agent-gone", "agy is replying", { replying: true }, "wait"],
  ["overdue", "commands alone hold a run", { background: true }, "settle"],
  ["overdue", "a subagent runs too", { background: true, agents: true }, "wait"],
  ["overdue", "agy is replying about it", { background: true, replying: true, replied: true }, "wait"],
  ["overdue", "quiet is only being waited for", { background: true, replying: true }, "settle"],
  ["overdue", "commands alone keep the prompt open", prompting, "look"],
  ["overdue", "a steer is unanswered too", { ...prompting, outstanding: 2 }, "ignore"],
  ["overdue", "the model has more to say", { ...prompting, reply: "none" }, "ignore"],
  ["overdue", "a tool runs that is no command", { ...prompting, onlyCommands: false }, "ignore"],
  ["overdue", "the host is stopping it", { ...prompting, stopping: true }, "ignore"],
  ["overdue", "it was let go of already", { ...prompting, released: true }, "ignore"],
  ["files-read-again", "the host stopped it meanwhile", { ...prompting, stopping: true }, "ignore"],
  ["files-read-again", "commands alone still keep the prompt open", prompting, "read-log"],
  ["files-read-again", "an earlier turn's subagent runs", { ...prompting, anyAgents: true }, "wait"],
  ["files-read-again", "a question is with the host", { ...prompting, asking: true }, "wait"],
  ["overdue", "agy went on with the prompt", { phase: "prompting" }, "ignore"],
  ["files-read-again", "agy went on with the prompt", { phase: "prompting" }, "ignore"],
  ["reply-logged", "nothing else is under way", { ...prompting }, "release"],
  ["reply-unlogged", "nothing else is under way", prompting, "wait"],
  ["reply-logged", "an earlier turn's subagent has woken", { ...prompting, anyAgents: true }, "wait"],
  ["reply-logged", "a question has gone to the host", { ...prompting, asking: true }, "wait"],
  ["reply-logged", "the host stopped it meanwhile", { ...prompting, stopping: true }, "ignore"],
  ["reply-logged", "agy went on with the prompt", { phase: "prompting" }, "ignore"],
  ["waited-on", "commands alone keep the prompt open", prompting, "start"],
  ["waited-on", "commands alone still keep it open", { ...prompting, counting: true }, "adjust"],
  ["waited-on", "a tool runs that is no command", { ...prompting, onlyCommands: false, counting: true }, "clear"],
  ["waited-on", "agy has gone on writing", { ...prompting, reply: "open", counting: true }, "clear"],
  ["waited-on", "a steer is unanswered too", { ...prompting, outstanding: 2, counting: true }, "clear"],
  ["waited-on", "agy has gone on writing, and nothing was counted", { ...prompting, reply: "open" }, "leave"],
  [
    "waited-on",
    "the prompt has answered since",
    { phase: "checking", onlyCommands: true, reply: "whole", counting: true },
    "clear",
  ],
  ["waited-on", "the run is held", { background: true, counting: true }, "adjust"],
  [
    "waited-on",
    "the run is held, and agy is replying",
    { background: true, replying: true, replied: true, reply: "open", counting: true },
    "adjust",
  ],
  ["waited-on", "the held run's time is up", { background: true }, "leave"],
  ["heard", "the prompt is still open", { ...prompting, reply: "open" }, "ignore"],
  ["heard", "agy is writing a reply of its own", { reply: "open" }, "await-rest"],
  ["heard", "agy has closed that reply", { reply: "whole" }, "await-quiet"],
  ["heard", "agy has closed it with a tool open", { reply: "whole", replyTools: true }, "await-rest"],
  ["heard", "agy writes while its log is read", { phase: "checking", reply: "open" }, "await-rest"],
  [
    "heard",
    "a continuation is being written",
    { kind: "continuation", phase: "answered", reply: "open" },
    "await-rest",
  ],
  ["held", "agy said nothing since it answered", { background: true, reply: "open" }, "ignore"],
  ["held", "agy has begun a reply of its own", { background: true, replied: true, reply: "open" }, "await-rest"],
  ["held", "agy has closed a reply of its own", { background: true, replied: true, reply: "whole" }, "await-quiet"],
  ["held", "that reply is waited for already", { background: true, replied: true, replying: true }, "ignore"],
  ["unanswered", "the prompt is still open", { ...prompting, released: true }, "give-up"],
  ["unanswered", "it was answered", { phase: "checking", released: true }, "ignore"],
  ["unanswered", "it was sent again since", prompting, "ignore"],
  ["unanswered", "the host has stopped it", { ...prompting, released: true, stopping: true }, "ignore"],
  ["host-answered", "a held run waited on that", {}, "await-quiet"],
  ["host-answered", "it was a continuation's", { kind: "continuation", phase: "answered" }, "await-quiet"],
  ["host-answered", "agy had begun a reply of its own", { replied: true, reply: "open" }, "await-rest"],
  ["host-answered", "only the prompt's reply was never closed", { reply: "open" }, "await-quiet"],
  [
    "host-answered",
    "a continuation is being written",
    { kind: "continuation", phase: "answered", reply: "open" },
    "await-rest",
  ],
  ["host-answered", "another question is open", { asking: true }, "ignore"],
  ["host-answered", "agy is replying already", { replying: true }, "ignore"],
  ["host-answered", "the prompt is still open", { phase: "prompting" }, "ignore"],
  ["inactivity-timeout", "nothing is under way", { phase: "prompting" }, "give-up"],
  ["inactivity-timeout", "the host is stopping it", { phase: "prompting", stopping: true }, "wait"],
  ["inactivity-timeout", "a tool runs", { phase: "prompting", tools: true }, "wait"],
  ["inactivity-timeout", "a question is with the host", { phase: "prompting", asking: true }, "wait"],
  ["inactivity-timeout", "the log is being read for how the prompt ended", { phase: "checking" }, "wait"],
  [
    "inactivity-timeout",
    "the prompt has been dealt with, and nothing holds the run yet",
    { phase: "answered" },
    "wait",
  ],
  [
    "inactivity-timeout",
    "a continuation has nothing under way",
    { kind: "continuation", phase: "answered" },
    "give-up",
  ],
];

describe("nextStep", () => {
  it.each(cases)("%s, when %s", (occasion, _when, standing, step) => {
    expect(nextStep(occasion, { ...idle, ...standing })).toBe(step);
  });
});

describe("replyOf", () => {
  it.each([
    ["none", "nothing was written since the last thought or tool", { replyOpen: false, freshReply: false }],
    ["open", "agy sent output that is no text yet", { replyOpen: true, freshReply: false }],
    ["open", "agy has written, and not closed it", { replyOpen: true, freshReply: true }],
    ["whole", "agy has written and closed it", { replyOpen: false, freshReply: true }],
  ])("is %s when %s", (reply, _when, prompt) => {
    expect(replyOf(prompt)).toBe(reply);
  });
});
