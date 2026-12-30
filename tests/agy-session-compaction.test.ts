import { describe, expect, it, vi } from "vitest";
import { AbortError, AgyTurnError, TimeoutError } from "../src/index.js";
import { home, makeConversationDb, open, replyStep, steps } from "./helpers/agy-session.js";
import { advance, fakeClock, rest, watch } from "./helpers/clock.js";
import { promptText } from "./helpers/fake-acp.js";
import { answer, fakeAgy, tick, type FakeAgy } from "./helpers/fake-agy.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

/** agy says it has /compact. */
const announce = (agy: FakeAgy) =>
  agy.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] });

describe("compaction", () => {
  it("sends /compact with instructions and reports the drop", async () => {
    let used = 15997;
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text.startsWith("/compact")) used = 10213;
        answer("compacted prose", used)(message, fake);
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    const events: string[] = [];
    const result = await session.compact({
      instructions: "keep API notes",
      onCompactionStart: (info) => events.push(`start:${info.trigger}:${agy.prompts().length}`),
      onCompaction: (info) => {
        compactions.push(info);
        events.push("done");
      },
    });
    expect(agy.prompts().at(-1)?.params?.prompt).toEqual([{ type: "text", text: "/compact keep API notes" }]);
    expect(result.text).toBe("");
    expect(compactions).toEqual([{ trigger: "manual", preTokens: 15997, postTokens: 10213 }]);
    // Started as /compact went out, after the warm-up prompt.
    expect(events).toEqual(["start:manual:1", "done"]);
  });

  // agy 1.5 sends no compaction event, and its one size reading in a /compact
  // run still counts the history the summary replaced: 298,437 before, 298,747
  // during, 38,759 on the next prompt in a real session.
  it("finishes a /compact whose only reading counts the replaced history, and reports no size for it", async () => {
    let used: number | undefined = 298_437;
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text.startsWith("/compact")) used = 298_747;
        else if (text === "after") used = undefined;
        else if (text === "measured") used = 38_759;
        if (used === undefined) {
          fake.say("ok");
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        answer("ok", used)(message, fake);
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const events: string[] = [];
    const result = await session.compact({
      onUsage: (usage) => events.push(`usage:${usage.contextTokens}`),
      onCompaction: (info) => events.push(`done:${JSON.stringify(info)}`),
    });
    expect(events).toEqual([`done:${JSON.stringify({ trigger: "manual", preTokens: 298_437 })}`]);
    expect(result.usage).toBeUndefined();

    // Nothing measured since: no size, rather than the one the summary replaced.
    const next: number[] = [];
    const unmeasured = await session.runTurn({ prompt: "after", onUsage: (usage) => next.push(usage.contextTokens) });
    expect(unmeasured.usage).toBeUndefined();
    expect(next).toEqual([]);

    const measured = await session.runTurn({ prompt: "measured" });
    expect(measured.usage?.contextTokens).toBe(38_759);
  });

  it("keeps the size from before a /compact that fails", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text.startsWith("/compact")) {
          fake.measure(2_000);
          fake.respond(message.id, { stopReason: "cancelled" });
          return;
        }
        if (text === "after") {
          fake.say("ok");
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        answer("ok", 1_500)(message, fake);
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    await expect(session.compact({})).rejects.toBeInstanceOf(Error);
    const after = await session.runTurn({ prompt: "after" });
    expect(after.usage?.contextTokens).toBe(1_500);
  });

  it("reports the size before it as agy measured it, whatever the host did to the last result", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        if (promptText(message).startsWith("/compact"))
          fake.update({ sessionUpdate: "compaction_update", status: "completed" });
        else fake.measure(1_500);
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    const { usage } = await session.runTurn({ prompt: "one" });
    usage!.contextTokens = 7;
    const before: Array<number | undefined> = [];
    await session.compact({ onCompaction: ({ preTokens }) => before.push(preTokens) });
    expect(before).toEqual([1_500]);
  });

  it("keeps a /compact's reading taken after agy says the compaction completed", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "compaction_update", status: "completed" });
        fake.update({ sessionUpdate: "usage_update", used: 400, size: 1_000 });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    // Resumed: nothing measured before the /compact to compare with.
    const session = await open(agy);
    await tick();
    const sizes: number[] = [];
    const result = await session.compact({ onUsage: (usage) => sizes.push(usage.contextTokens) });
    expect(result.usage?.contextTokens).toBe(400);
    expect(sizes.at(-1)).toBe(400);
  });

  it("reports no compaction when agy turns /compact away with a quota warning", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text === "warm up") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        if (text.startsWith("/compact")) {
          fake.say(
            "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.\n",
          );
          fake.measure(1_600);
        } else {
          fake.say("ok");
        }
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    await session.compact({ onCompaction: (info) => compactions.push(info) }).catch(() => {});
    expect(compactions).toEqual([]);
    // The history is as it was, and so is its size.
    const turn = await session.runTurn({ prompt: "next" });
    expect(turn.usage?.contextTokens).toBe(1_500);
  });

  it("fails a /compact, keeping the old size, when agy says the compaction failed", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text === "warm up") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        if (text.startsWith("/compact")) {
          fake.update({ sessionUpdate: "compaction_update", status: "failed" });
          fake.measure(900);
        } else {
          fake.say("ok");
        }
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    const failures: unknown[] = [];
    await expect(
      session.compact({
        onCompaction: (info) => compactions.push(info),
        onCompactionFailed: (info) => failures.push(info),
      }),
    ).rejects.toBeInstanceOf(AgyTurnError);
    expect(compactions).toEqual([]);
    expect(failures).toMatchObject([{ trigger: "manual" }]);
    expect((await session.runTurn({ prompt: "next" })).usage?.contextTokens).toBe(1_500);
  });

  it("fails a /compact agy turned away with a quota warning as a usage limit", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (!text.startsWith("/compact")) {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.say(
          "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 117h54m49s.\n",
        );
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    await expect(session.compact({})).rejects.toMatchObject({ name: "AgyTurnError", kind: "usage_limit" });
  });

  it("reports no size from a /compact agy turned away, even a smaller one", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text !== "/compact") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.say("\n⚠ Individual quota reached. Resets in 2h46m19s.\n");
        fake.measure(900);
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const sizes: number[] = [];
    const result = await session
      .compact({ onUsage: (usage) => sizes.push(usage.contextTokens) })
      .catch(() => undefined);
    expect(result?.usage).toBeUndefined();
    expect(sizes).toEqual([]);
  });

  it("trusts the step log over a quota warning in a /compact's text", async () => {
    const dir = home();
    makeConversationDb(dir);
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (!text.startsWith("/compact")) {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.say("\n⚠ Individual quota reached. Resets in 2h46m19s.\n");
        fake.measure(900);
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: steps(4, replyStep(5)),
      outcomePollDelaysMs: [0, 0],
    });
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    const result = await session.compact({ onCompaction: (info) => compactions.push(info) });
    expect(compactions).toEqual([{ trigger: "manual", preTokens: 1_500, postTokens: 900 }]);
    expect(result.usage?.contextTokens).toBe(900);
  });

  it("reports no compaction for a quota warning the step log could not confirm or deny", async () => {
    const dir = home();
    makeConversationDb(dir);
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (!text.startsWith("/compact")) {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.say("\n⚠ Individual quota reached. Resets in 2h46m19s.\n");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: steps(4, undefined),
      outcomePollDelaysMs: [0, 0],
    });
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    await session.compact({ onCompaction: (info) => compactions.push(info) }).catch(() => {});
    expect(compactions).toEqual([]);
  });

  it("keeps a /compact's replies apart while it holds their sizes back", async () => {
    fakeClock();
    const dir = home();
    makeConversationDb(dir);
    const agy = fakeAgy();
    // No step yet: the outcome check polls, and the replies land meanwhile.
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: steps(4, undefined),
      outcomePollDelaysMs: [20, 20],
    });
    const texts: string[] = [];
    const compacted = watch(session.compact({ onAssistantText: (text) => texts.push(text) }));
    await rest();
    agy.endPrompt();
    await advance(5);
    agy.say("first message");
    agy.measure(900);
    agy.say("second message");
    agy.measure(901);
    await advance(35);
    await compacted.promise;
    expect(texts).toEqual(["first message", "second message"]);
  });

  it("keeps a reading taken after agy says the compaction completed, though the /compact then fails", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text.startsWith("/compact")) {
          fake.update({ sessionUpdate: "compaction_update", status: "completed" });
          fake.update({ sessionUpdate: "usage_update", used: 400, size: 1_000 });
          fake.respond(message.id, { stopReason: "cancelled" });
          return;
        }
        if (text === "warm up") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.say("ok");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    await expect(session.compact({})).rejects.toBeInstanceOf(Error);
    const after = await session.runTurn({ prompt: "after" });
    expect(after.usage?.contextTokens).toBe(400);
  });

  it("keeps the token counts a turn's response carries when nothing has measured the context", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        fake.say("ok");
        fake.respond(message.id, {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 },
        });
      },
    });
    const session = await open(agy);
    const result = await session.runTurn({ prompt: "hi" });
    expect(result.usage).toMatchObject({ inputTokens: 10, cachedInputTokens: 3, outputTokens: 5 });
  });

  it("reports no usage after a /compact until agy measures again, though a turn's response carries counts", async () => {
    let measure = false;
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text === "warm up") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        if (text === "measured") measure = true;
        if (measure) fake.measure(40_000);
        fake.say("ok");
        fake.respond(message.id, {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 },
        });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    await session.compact({});
    expect((await session.runTurn({ prompt: "after" })).usage).toBeUndefined();
    expect((await session.runTurn({ prompt: "measured" })).usage).toMatchObject({
      contextTokens: 40_000,
      inputTokens: 10,
    });
  });

  it("reports no usage, rather than an empty context, from a turn agy compacted and measured nothing after", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text === "warm up") {
          answer("ok", 900)(message, fake);
          return;
        }
        fake.measure(1_600);
        fake.update({ sessionUpdate: "compaction_update", status: "completed" });
        fake.say("ok");
        fake.respond(message.id, {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 },
        });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const sizes: number[] = [];
    const result = await session.runTurn({ prompt: "long", onUsage: (usage) => sizes.push(usage.contextTokens) });
    expect(result.usage).toBeUndefined();
    expect(sizes).toEqual([1_600]);
  });

  it("drops the size measured before a compaction agy reports in a turn", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        const text = promptText(message);
        if (text === "warm up") {
          answer("ok", 900)(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "compaction_update", status: "completed" });
        fake.say("ok");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    const result = await session.runTurn({ prompt: "long", onCompaction: (info) => compactions.push(info) });
    expect(compactions).toEqual([{ trigger: "auto", preTokens: 900 }]);
    expect(result.usage).toBeUndefined();
  });

  it("goes straight to the next turn when onCompactionStart aborts", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const controller = new AbortController();
    await expect(
      session.compact({ signal: controller.signal, onCompactionStart: () => controller.abort() }),
    ).rejects.toBeInstanceOf(AbortError);
    await session.runTurn({ prompt: "next" });
    expect(agy.prompts().map((message) => promptText(message))).toEqual(["warm up", "next"]);
  });

  // A /compact right after the session opens or resumes, as after a restart,
  // can beat agy's announcement of its commands.
  it("waits for agy to announce its commands before deciding it can't compact", async () => {
    const agy = fakeAgy({
      holdCommands: true,
      onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }),
    });
    const session = await open(agy);
    const compacted = session.compact({});
    await tick();
    announce(agy);
    await expect(compacted).resolves.toMatchObject({ exitCode: 0 });
    expect(agy.prompts().at(-1)?.params?.prompt).toEqual([{ type: "text", text: "/compact" }]);
  });

  it("counts a reading from before /compact goes out as the size before it", async () => {
    const agy = fakeAgy({
      holdCommands: true,
      onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }),
    });
    const session = await open(agy);
    const compactions: unknown[] = [];
    const compacted = session.compact({ onCompaction: (info) => compactions.push(info) });
    agy.measure(1_200);
    await tick();
    announce(agy);
    const result = await compacted;
    expect(compactions).toEqual([{ trigger: "manual", preTokens: 1_200 }]);
    expect(result.usage).toBeUndefined();
  });

  it("keeps a reading from before /compact goes out, though the /compact then times out", async () => {
    fakeClock();
    const agy = fakeAgy({
      holdCommands: true,
      onPrompt(message, fake) {
        fake.say("ok");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    const compacted = watch(session.compact({ timeoutMs: 50 }));
    agy.measure(1_200);
    await advance(50);
    await expect(compacted.promise).rejects.toBeInstanceOf(TimeoutError);
    expect((await session.runTurn({ prompt: "next" })).usage?.contextTokens).toBe(1_200);
  });

  it("times out while it waits for agy's commands, and sends nothing when they come", async () => {
    fakeClock();
    const agy = fakeAgy({ holdCommands: true });
    const session = await open(agy);
    const compacted = watch(session.compact({ timeoutMs: 25 }));
    await advance(25);
    await expect(compacted.promise).rejects.toBeInstanceOf(TimeoutError);
    announce(agy);
    await rest();
    expect(agy.prompts()).toEqual([]);
  });

  it("ends with the session closing while it waits for agy's commands", async () => {
    // The clock stands still: nothing but the close can end the wait.
    fakeClock();
    const session = await open(fakeAgy({ holdCommands: true }));
    const compacted = watch(session.compact({}));
    await rest();
    expect(compacted.settled).toBe(false);
    await session.close();
    await expect(compacted.promise).rejects.toThrow("closed");
  });

  it("is refused when agy offers no compact command", async () => {
    const agy = fakeAgy({ commands: ["plan"] });
    const session = await open(agy);
    await tick();
    await expect(session.compact({})).rejects.toMatchObject({ kind: "unsupported", code: "compaction_unsupported" });
  });
});
