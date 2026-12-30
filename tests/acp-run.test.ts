import { afterEach, describe, expect, it, vi } from "vitest";
import { appendText, flushText } from "../src/acp/output.js";
import { controlsOf, createAcpRun, graceTimer } from "../src/acp/run.js";

afterEach(() => vi.useRealTimers());

describe("a run's prompts", () => {
  it("go out until it is stopped or its end is decided", () => {
    const runs = [createAcpRun("turn", {}, {}), createAcpRun("turn", {}, {})] as const;
    const [stopped, decided] = [controlsOf(runs[0]), controlsOf(runs[1])];
    expect(stopped.takesPrompts()).toBe(true);
    stopped.interrupt(new Error("aborted"));
    decided.decide({ result: { text: "", exitCode: 0 } });
    expect([stopped.takesPrompts(), decided.takesPrompts()]).toEqual([false, false]);
  });

  it("count as outstanding until answered or given up on", () => {
    const run = createAcpRun("turn", {}, {});
    const answered = controlsOf(run).countPrompt();
    controlsOf(run).countPrompt();
    expect(run.outstanding).toBe(2);
    answered();
    expect(run.outstanding).toBe(1);
    controlsOf(run).forgetPrompts();
    answered();
    expect(run.outstanding).toBe(0);
  });
});

describe("a run's text", () => {
  it("starts a new message at a new id, and keeps the last one with words in it as the answer", () => {
    const texts: string[] = [];
    const run = createAcpRun("turn", { onAssistantText: (text) => texts.push(text) }, {});
    appendText(run, "Hel", "m1");
    appendText(run, "lo", "m1");
    appendText(run, "Bye", "m2");
    flushText(run);
    appendText(run, " \n", "m3");
    expect(flushText(run)).toBeUndefined();
    expect(texts).toEqual(["Hello", "Bye"]);
    expect(run.lastMessage).toBe("Bye");
  });
});

describe("graceTimer", () => {
  it("expires for a run still open after its time, and not for one that ended", async () => {
    vi.useFakeTimers();
    const open = createAcpRun("turn", {}, {});
    const over = createAcpRun("turn", {}, {});
    const expired = vi.fn();
    graceTimer(open, 100, () => expired("open"));
    graceTimer(over, 100, () => expired("over"));
    controlsOf(over).end({ result: { text: "", exitCode: 0 } });
    await vi.advanceTimersByTimeAsync(100);
    expect(expired.mock.calls).toEqual([["open"]]);
  });
});
