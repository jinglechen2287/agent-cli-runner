import { describe, expect, it, vi } from "vitest";
import type { AgyStepReader } from "../src/agy/step-reader.js";
import { AbortError, AgyTurnError, type AgyTurnOptions, type CreateAgySessionOptions } from "../src/index.js";
import {
  errorStep,
  home,
  makeConversationDb,
  NOT_FOUND,
  open,
  prompt,
  prompted,
  QUOTA,
  replyStep,
  steps,
  systemStep,
  toolStep,
} from "./helpers/agy-session.js";
import { advance, fakeClock } from "./helpers/clock.js";
import { promptText } from "./helpers/fake-acp.js";
import { answer, fakeAgy, type FakeAgy, type FakeAgyOptions } from "./helpers/fake-agy.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

const QUOTA_WARNING =
  "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.\n";
const NOT_FOUND_WARNING = `\n⚠ ${NOT_FOUND}\n`;
const QUOTED_WARNING = "The log ended with:\n⚠ Individual quota reached. Resets in 2h46m19s.";

/** An agy that answers each prompt with the next of `said`, and ends it at once. */
function saying(...said: string[]): FakeAgyOptions {
  let next = 0;
  return {
    onPrompt(message, agy) {
      const text = said[next];
      next += 1;
      if (text) agy.say(text);
      agy.respond(message.id, { stopReason: "end_turn" });
    },
  };
}

interface Given extends Partial<CreateAgySessionOptions> {
  script?: FakeAgyOptions;
}

/** A session on a step log told by `reader`, which is read again without a wait. */
async function openOn(reader: AgyStepReader, { script, ...options }: Given = {}) {
  const dir = home();
  makeConversationDb(dir);
  const agy = fakeAgy(script ?? saying());
  const notes: string[] = [];
  const session = await open(agy, {
    env: { HOME: dir },
    stepReader: reader,
    outcomePollDelaysMs: [0, 0],
    onDiagnostic: (note) => notes.push(note),
    ...options,
  });
  return {
    agy,
    session,
    notes,
    run: (turn: Partial<AgyTurnOptions> = {}) => session.runTurn({ prompt: "go", ...turn }),
  };
}

const prompts = (agy: FakeAgy) => agy.prompts().map(promptText);

describe("a failure in agy's step log", () => {
  it("rejects a rate limit as a retryable usage limit", async () => {
    const { session, run } = await openOn(
      steps(4, errorStep(5, "RESOURCE_EXHAUSTED (code 429): Slow down. retryDelay:30s ]")),
    );
    const error = await run().catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      name: "AgyTurnError",
      provider: "agy",
      kind: "usage_limit",
      retryable: true,
      code: "RESOURCE_EXHAUSTED",
    });
    expect((error as AgyTurnError).resetAt).toBeTruthy();
    expect(session.closed).toBe(false);
    expect(session.outcomeSource).toBe("steps-db");
  });

  it("closes the session on a broken conversation", async () => {
    const { session, run } = await openOn(
      steps(4, errorStep(5, "messages.2.content.0: Invalid `signature` in `thinking` block")),
    );
    await expect(run()).rejects.toMatchObject({ broken: true });
    expect(session.closed).toBe(true);
  });

  it("is waited for when agy commits it shortly after end_turn", async () => {
    fakeClock();
    const { turn, notes } = await prompted({
      stepReader: steps(1340, toolStep(1384), errorStep(1385, QUOTA)),
      outcomePollDelaysMs: [25, 50],
      script: saying(QUOTA_WARNING),
    });
    expect(turn.settled).toBe(false);
    await advance(25);
    await expect(turn.promise).rejects.toMatchObject({ kind: "usage_limit", resetAt: "2026-12-02T22:29:39Z" });
    expect(notes).toEqual([expect.stringContaining("step 17")]);
  });
});

describe("a 404 from the model's API", () => {
  it("is retried once with continue, reading on from the 404's step", async () => {
    const seenAfter: number[] = [];
    const { agy, session, notes, run } = await openOn(
      {
        lastIndex: () => 950,
        lastStepAfter(_dbPath, index) {
          seenAfter.push(index);
          return index < 961 ? errorStep(961, NOT_FOUND) : replyStep(965);
        },
      },
      { script: saying(NOT_FOUND_WARNING, "Recovered answer") },
    );
    expect((await run({ prompt: "fix it" })).text).toBe("Recovered answer");
    expect(prompts(agy)).toEqual(["fix it", "continue"]);
    expect(seenAfter).toEqual([950, 961]);
    expect(notes.some((note) => note.includes("404") && note.includes("continue"))).toBe(true);
    expect(session.closed).toBe(false);
  });

  it("fails the turn the second time", async () => {
    const { agy, session, run } = await openOn(steps(950, errorStep(961, NOT_FOUND), errorStep(962, NOT_FOUND)));
    await expect(run()).rejects.toMatchObject({ kind: "provider_error", code: "NOT_FOUND", retryable: true });
    expect(agy.prompts()).toHaveLength(2);
    expect(session.closed).toBe(false);
  });

  it("is not retried when the model was never reached", async () => {
    const { agy, run } = await openOn(
      steps(4, { ...errorStep(10, "NOT_FOUND (code 404): bad model"), reachedModel: false }),
    );
    await expect(run()).rejects.toMatchObject({ kind: "provider_error", code: "NOT_FOUND", retryable: false });
    expect(agy.prompts()).toHaveLength(1);
  });

  it.each([{ ephemeral: true }, { isolated: true }])("is not retried on a session with %o", async (options) => {
    const { agy, run } = await openOn(steps(4, errorStep(10, NOT_FOUND)), options);
    await expect(run()).rejects.toMatchObject({ kind: "provider_error", code: "NOT_FOUND", retryable: true });
    expect(agy.prompts()).toHaveLength(1);
  });

  it("is not retried on a /compact", async () => {
    const { agy, session } = await openOn(steps(4, errorStep(10, NOT_FOUND)));
    await expect(session.compact({})).rejects.toMatchObject({ kind: "provider_error", code: "NOT_FOUND" });
    expect(agy.prompts()).toHaveLength(1);
  });

  it("is not retried when the log can't say where the retry would start", async () => {
    let reads = 0;
    const { agy, run } = await openOn({
      lastIndex: () => {
        reads += 1;
        return reads === 1 ? 10 : undefined;
      },
      lastStepAfter: () => ({ type: 17, payload: new TextEncoder().encode(NOT_FOUND), reachedModel: true }),
    });
    await expect(run()).rejects.toMatchObject({ kind: "provider_error", code: "NOT_FOUND" });
    expect(agy.prompts()).toHaveLength(1);
  });

  it("is not retried when onDiagnostic aborts the turn", async () => {
    const controller = new AbortController();
    const { agy, run } = await openOn(steps(4, errorStep(961, NOT_FOUND)), {
      onDiagnostic: (note) => {
        if (note.includes("retrying once")) controller.abort();
      },
    });
    await expect(run({ signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
    expect(agy.prompts()).toHaveLength(1);
  });

  it("rejects with usage_limit when the retry runs out of quota", async () => {
    const { agy, run } = await openOn(steps(950, errorStep(961, NOT_FOUND), errorStep(962, QUOTA)));
    await expect(run()).rejects.toMatchObject({ kind: "usage_limit", resetAt: "2026-12-02T22:29:39Z" });
    expect(agy.prompts()).toHaveLength(2);
  });

  it("drops its warning, and keeps an appended system prompt, on the retry", async () => {
    const { agy, run } = await openOn(steps(950, errorStep(961, NOT_FOUND), replyStep(962)), {
      appendSystemPrompt: "Be brief.",
      // The retry finishes without any new text.
      script: { ...saying(NOT_FOUND_WARNING), appendCapability: false },
    });
    expect((await run({ prompt: "fix it" })).text).toBe("");
    expect(prompts(agy)).toEqual(["Be brief.\n\nfix it", "Be brief.\n\ncontinue"]);
  });

  it("drops what arrives while the log is being read, before it sends continue", async () => {
    fakeClock();
    const { agy, turn } = await prompted({
      stepReader: steps(10, toolStep(11), errorStep(12, NOT_FOUND), replyStep(13)),
      outcomePollDelaysMs: [15, 15],
    });
    agy.endPrompt();
    await advance(2);
    agy.say(NOT_FOUND_WARNING);
    await advance(13);
    expect(prompts(agy)).toEqual(["go", "continue"]);
    agy.say("Recovered answer.");
    agy.endPrompt();
    await expect(turn.promise).resolves.toMatchObject({ text: "Recovered answer.", exitCode: 0 });
  });

  it("keeps the prose before the 404 when the retry adds none", async () => {
    const { run } = await openOn(steps(950, errorStep(961, NOT_FOUND), replyStep(962)), {
      script: saying(`Finished step 1.\n⚠ ${NOT_FOUND}\n`),
    });
    await expect(run()).resolves.toMatchObject({ text: "Finished step 1.", exitCode: 0 });
  });

  it("is found in a step log agy creates only after it answered", async () => {
    fakeClock();
    const dir = home();
    const agy = fakeAgy();
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: steps(-1, errorStep(1, NOT_FOUND), replyStep(2)),
      outcomePollDelaysMs: [10, 10, 10],
    });
    const turn = await prompt(session);
    agy.say(NOT_FOUND_WARNING);
    agy.endPrompt();
    await advance(10);
    makeConversationDb(dir);
    await advance(10);
    expect(prompts(agy)).toEqual(["go", "continue"]);
    agy.say("ok");
    agy.endPrompt();
    await expect(turn.promise).resolves.toMatchObject({ text: "ok", exitCode: 0 });
  });
});

describe("a warning line in agy's text", () => {
  it.each([
    ["a tool call", toolStep(1384)],
    ["a system step", systemStep(1384)],
  ])("fails the turn when the log ends on %s, with no error step", async (_name, last) => {
    const { notes, run } = await openOn(steps(1340, last), { script: saying(QUOTA_WARNING) });
    const error = await run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgyTurnError);
    expect(error).toMatchObject({ kind: "usage_limit", code: "QUOTA_EXHAUSTED", retryable: true });
    expect((error as AgyTurnError).resetAt).toBeTruthy();
    expect(notes.some((note) => note.includes("warning"))).toBe(true);
  });

  it.each<[string, AgyStepReader]>([
    ["the log shows a reply", steps(10, replyStep(12))],
    ["the log showed a reply once and then nothing", steps(10, replyStep(12), undefined)],
    ["the log says nothing", { lastIndex: () => undefined, lastStepAfter: () => undefined }],
  ])("is only quoted when %s", async (_name, stepReader) => {
    const { run } = await openOn(steps(10), { stepReader, script: saying(QUOTED_WARNING) });
    await expect(run()).resolves.toMatchObject({ text: QUOTED_WARNING, exitCode: 0 });
  });

  it("is only quoted when a read failed before the prompt, and the log then shows a reply", async () => {
    let reads = 0;
    const { run } = await openOn(
      {
        lastIndex: () => {
          reads += 1;
          return reads === 1 ? undefined : 10;
        },
        lastStepAfter: () => replyStep(12),
      },
      { script: saying(QUOTED_WARNING) },
    );
    await expect(run()).resolves.toMatchObject({ exitCode: 0 });
    expect(reads).toBe(2);
  });
});

describe("a stepReader of the host's that can't read the log", () => {
  const unreadable: Array<[string, () => Promise<never>]> = [
    [
      "throws",
      () => {
        throw new Error("locked");
      },
    ],
    ["rejects", () => Promise.reject(new Error("locked"))],
  ];

  it.each(unreadable)("leaves a turn that ended well alone when it %s", async (_how, fail) => {
    const { notes, run } = await openOn({ lastIndex: () => 10, lastStepAfter: fail });
    await expect(run()).resolves.toMatchObject({ exitCode: 0 });
    expect(notes.some((note) => note.includes("locked"))).toBe(true);
  });

  it.each(unreadable)("has agy's warning line fail the turn when it %s", async (_how, fail) => {
    const { run } = await openOn({ lastIndex: () => 10, lastStepAfter: fail }, { script: saying(QUOTA_WARNING) });
    await expect(run()).rejects.toMatchObject({ kind: "usage_limit" });
  });

  it.each(unreadable)("sends the prompt all the same when it %s before it", async (_how, fail) => {
    const { agy, run } = await openOn({ lastIndex: fail, lastStepAfter: () => undefined });
    await expect(run()).resolves.toMatchObject({ exitCode: 0 });
    expect(agy.prompts()).toHaveLength(1);
  });
});

it("takes a stepReader of the host's that answers with promises", async () => {
  const { run } = await openOn({
    lastIndex: () => Promise.resolve(10),
    lastStepAfter: async () => errorStep(12, QUOTA),
  });
  await expect(run()).rejects.toMatchObject({ kind: "usage_limit" });
});

describe("waiting for the step log", () => {
  it("ends when the turn is aborted, without a retry", async () => {
    fakeClock();
    const controller = new AbortController();
    const { agy, turn } = await prompted({
      stepReader: steps(10, toolStep(11), errorStep(12, NOT_FOUND)),
      outcomePollDelaysMs: [50, 50],
      turn: { signal: controller.signal },
      script: saying(NOT_FOUND_WARNING),
    });
    await advance(5);
    expect(turn.settled).toBe(false);
    controller.abort();
    await expect(turn.promise).rejects.toBeInstanceOf(AbortError);
    await advance(100);
    expect(agy.prompts()).toHaveLength(1);
  });

  it("is no inactivity of agy's, even when an update comes late", async () => {
    fakeClock();
    const { agy, session, turn } = await prompted({
      stepReader: steps(10, toolStep(11), toolStep(11), replyStep(12)),
      inactivityTimeoutMs: 25,
      outcomePollDelaysMs: [20, 20],
      script: saying("done"),
    });
    await advance(5);
    agy.measure(10);
    await advance(34);
    expect(turn.settled).toBe(false);
    await advance(1);
    await expect(turn.promise).resolves.toMatchObject({ text: "done", exitCode: 0 });
    expect(session.closed).toBe(false);
  });
});

describe("without a step log", () => {
  it("rejects on the stop reason", async () => {
    const { agy, session, turn } = await prompted();
    expect(session.outcomeSource).toBe("stop-reason");
    agy.endPrompt("refusal");
    await expect(turn.promise).rejects.toMatchObject({ kind: "usage_limit", retryable: true });
  });

  it("rejects on a warning line at the end of agy's text", async () => {
    const { turn } = await prompted({ script: saying(`Finished step 1.${QUOTA_WARNING}`) });
    await expect(turn.promise).rejects.toMatchObject({ kind: "usage_limit", code: "QUOTA_EXHAUSTED" });
  });

  it("resolves on end_turn", async () => {
    const { turn } = await prompted({ script: { onPrompt: answer("fine") } });
    await expect(turn.promise).resolves.toMatchObject({ text: "fine" });
  });
});
