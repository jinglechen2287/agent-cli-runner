/** What both ways of running Codex tell a host of the same items. */
import { describe, expect, it } from "vitest";
import { runCodex, type AgentCallbacks, type RunResult } from "../src/index.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { fakeCodex } from "./helpers/fake-codex.js";

type Step = ["started" | "completed", Record<string, unknown>];

/** Runs a turn in which Codex tells of `steps`. */
type Transport = (steps: Step[], callbacks: AgentCallbacks) => Promise<RunResult>;

const transports: Record<string, Transport> = {
  "app-server": (steps, callbacks) => {
    const codex = fakeCodex({
      onTurn(server) {
        for (const [when, item] of steps) server.event(`item/${when}`, { item });
        server.endTurn();
      },
    });
    return runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn, ...callbacks });
  },
  "codex exec": (steps, callbacks) => {
    const child = makeFakeChild();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child), ...callbacks });
    for (const [when, item] of steps) child.stdout.write(`${JSON.stringify({ type: `item.${when}`, item })}\n`);
    child.stdout.end();
    child.exit(0);
    child.closePipes();
    return run;
  },
};

const message = (text: string, id?: string) => ({ type: "agentMessage", text, ...(id ? { id } : {}) });
const command = (run: string, id?: string) => ({ type: "commandExecution", command: run, ...(id ? { id } : {}) });
const page = (id?: string) => ({
  type: "webSearch",
  action: { type: "openPage", url: "https://example.com" },
  ...(id ? { id } : {}),
});

const cases: Array<{ what: string; steps: Step[]; told: string[]; text: string }> = [
  {
    what: "a message told of twice",
    steps: [
      ["started", message("", "m1")],
      ["completed", message("Done", "m1")],
      ["completed", message("Done", "m1")],
    ],
    told: ["Done"],
    text: "Done",
  },
  {
    what: "an earlier message told of again after the last",
    steps: [
      ["completed", message("Looking", "m1")],
      ["completed", message("Found it", "m2")],
      ["completed", message("Looking", "m1")],
    ],
    told: ["Looking", "Found it"],
    text: "Found it",
  },
  {
    what: "two messages alike that have no id",
    steps: [
      ["completed", message("Again")],
      ["completed", message("Again")],
    ],
    told: ["Again", "Again"],
    text: "Again",
  },
  {
    what: "a blank last message",
    steps: [
      ["completed", message("Done", "m1")],
      ["completed", message(" \n", "m2")],
    ],
    told: ["Done"],
    text: "Done",
  },
  {
    what: "a call told of twice",
    steps: [
      ["started", command("ls", "c1")],
      ["completed", command("ls", "c1")],
      ["started", command("ls", "c1")],
      ["completed", command("ls", "c1")],
    ],
    told: ["use Bash ls (1)", "result (1)"],
    text: "",
  },
  {
    what: "calls that have no id",
    steps: [
      ["started", command("ls")],
      ["completed", command("pwd")],
      ["completed", command("ls")],
      ["completed", command("ls")],
    ],
    told: ["use Bash ls (1)", "use Bash pwd (2)", "result (2)", "result (1)", "use Bash ls (3)", "result (3)"],
    text: "",
  },
  {
    what: "a message whose id is the one made up for another",
    steps: [
      ["completed", message("First")],
      ["completed", message("Second", "agentMessage")],
    ],
    told: ["First", "Second"],
    text: "Second",
  },
  {
    what: "a call whose id is the one made up for another",
    steps: [
      ["completed", command("ls")],
      ["started", command("pwd", "commandExecution:Bash")],
      ["completed", command("pwd", "commandExecution:Bash")],
    ],
    told: ["use Bash ls (1)", "result (1)", "use Bash pwd (2)", "result (2)"],
    text: "",
  },
  {
    what: "a failed command and an opened page",
    steps: [
      ["completed", { ...command("false", "c1"), exitCode: 1 }],
      ["completed", page("w1")],
    ],
    told: ["use Bash false (1)", "failure (1)", "use WebFetch https://example.com (2)", "result (2)"],
    text: "",
  },
];

describe.each(Object.entries(transports))("the items of a turn on %s", (_name, run) => {
  it.each(cases)("report $what", async ({ steps, told, text }) => {
    const heard: string[] = [];
    /** Each call by the order it was heard of. */
    const calls: Array<string | undefined> = [];
    const number = (callId: string | undefined): number => {
      if (!calls.includes(callId)) calls.push(callId);
      return calls.indexOf(callId) + 1;
    };
    const result = await run(steps, {
      onAssistantText: (said) => heard.push(said),
      onToolUse: ({ callId, name, summary }) => heard.push(`use ${name} ${summary} (${number(callId)})`),
      onToolResult: ({ callId, isError }) => heard.push(`${isError ? "failure" : "result"} (${number(callId)})`),
    });
    expect(heard).toEqual(told);
    expect(result.text).toBe(text);
  });
});
