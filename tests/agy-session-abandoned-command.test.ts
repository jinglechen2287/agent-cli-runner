import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancels,
  command,
  errorStep,
  expectEnd,
  expectRelease,
  NOT_FOUND,
  open,
  prompt,
  prompted,
  readFile,
  replyStep,
  schedule,
  steps,
} from "./helpers/agy-session.js";
import { advance, fakeClock, rest } from "./helpers/clock.js";
import type { FakeToolCall } from "./helpers/fake-acp.js";
import { fakeAgy, SESSION, type FakeAgy } from "./helpers/fake-agy.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

const HOLD_MS = 1_000;
const ABANDONED_MS = 100;

const TESTS = command("call_tests", "npm test");
const BUILD = command("call_build", "npm run build");
const READ = readFile("call_read");
const manageTask = (id: string, action: string): FakeToolCall => ({
  toolCallId: id,
  name: "manage_task",
  kind: "other",
  title: "Run manage_task",
  rawInput: { Action: action },
});

const start = (options: Parameters<typeof prompted>[0] = {}) =>
  prompted({ commandHoldMs: HOLD_MS, abandonedCommandHoldMs: ABANDONED_MS, ...options });
function run(agy: FakeAgy, call: FakeToolCall): void {
  agy.startTool(call);
  agy.updateTool(call, "completed");
}
function reply(agy: FakeAgy, text: string): void {
  agy.say(text);
  agy.measure(2_000);
}
/** The model leaves a command running and goes on to another round of tools. */
function abandon(agy: FakeAgy, call = TESTS): void {
  agy.startTool(call);
  agy.measure(1_000);
  run(agy, READ);
}

beforeEach(fakeClock);

describe("abandonedCommandHoldMs", () => {
  it.each([0, -5, Number.NaN])("is refused as %d", async (abandonedCommandHoldMs) => {
    await expect(open(fakeAgy(), { commandHoldMs: 100, abandonedCommandHoldMs })).rejects.toThrow(
      /abandonedCommandHoldMs/,
    );
  });

  it("needs commandHoldMs", async () => {
    await expect(open(fakeAgy(), { abandonedCommandHoldMs: 25 })).rejects.toThrow(/commandHoldMs/);
  });
});

describe("a command the model went on without, while its prompt stays open", () => {
  it.each<[string, (agy: FakeAgy) => void]>([
    ["a usage update", (agy) => agy.measure(1_000)],
    ["a thought", (agy) => agy.think("Moving on.")],
  ])("is let go of after abandonedCommandHoldMs when %s parts it from the next call", async (_name, boundary) => {
    const started = await start();
    const { agy, turn } = started;
    agy.startTool(TESTS);
    boundary(agy);
    run(agy, READ);
    reply(agy, "All done.");
    await expectRelease(started, ABANDONED_MS, "abandonedCommandHoldMs");
    agy.updateTool(TESTS, "failed");
    agy.endPrompt("cancelled");
    expect((await turn.promise).text).toBe("All done.");
  });

  it("is let go of early too when the next call asks permission before it is announced", async () => {
    const started = await start({ dangerouslySkipPermissions: true });
    const { agy } = started;
    agy.startTool(TESTS);
    agy.measure(1_000);
    agy.ask("p1", "session/request_permission", {
      sessionId: SESSION,
      toolCall: { ...READ, status: "pending" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    await rest();
    run(agy, READ);
    reply(agy, "Done after permission.");
    await expectRelease(started, ABANDONED_MS, "abandonedCommandHoldMs");
  });

  it("is let go of early too when a steer made the model go on", async () => {
    const started = await start();
    const { agy, session } = started;
    agy.startTool(TESTS);
    const steer = session.steer({ prompt: "check something" });
    await rest();
    agy.respond(agy.prompts()[0]!.id, { stopReason: "cancelled" });
    await steer;
    run(agy, READ);
    reply(agy, "Steer reply.");
    await expectRelease(started, ABANDONED_MS, "abandonedCommandHoldMs");
  });

  it("stays left behind across the retry of a 404", async () => {
    const started = await start({ stepReader: steps(10, errorStep(12, NOT_FOUND), replyStep(14)) });
    const { agy, turn } = started;
    abandon(agy);
    agy.say(`\n⚠ ${NOT_FOUND}\n`);
    agy.endPrompt();
    await rest();
    expect(agy.prompts()).toHaveLength(2);
    reply(agy, "Recovered.");
    await expectRelease(started, ABANDONED_MS, "abandonedCommandHoldMs");
    agy.updateTool(TESTS, "failed");
    agy.endPrompt("cancelled");
    expect((await turn.promise).text).toBe("Recovered.");
  });
});

describe("a command the model still waits for", () => {
  it.each<[string, (agy: FakeAgy) => void]>([
    ["no other call follows it", (agy) => agy.startTool(TESTS)],
    [
      "the calls beside it are of the same round",
      (agy) => {
        agy.startTool(TESTS);
        run(agy, READ);
        run(agy, readFile("call_read_b"));
      },
    ],
    [
      "a plan update follows it",
      (agy) => {
        agy.startTool(TESTS);
        agy.update({
          sessionUpdate: "plan",
          entries: [{ content: "Run tests", status: "in_progress", priority: "high" }],
        });
      },
    ],
    [
      "the model checks on it",
      (agy) => {
        agy.startTool(TESTS);
        agy.measure(1_000);
        run(agy, manageTask("call_manage", "status"));
      },
    ],
    [
      "the model kills another command",
      (agy) => {
        agy.startTool(TESTS);
        agy.startTool(BUILD);
        agy.measure(1_000);
        run(agy, manageTask("call_manage", "kill"));
        agy.updateTool(BUILD, "failed");
      },
    ],
    [
      "the model schedules a check on it, and makes it",
      (agy) => {
        agy.startTool(TESTS);
        agy.measure(1_000);
        run(agy, schedule("call_sched"));
        agy.measure(1_200);
        run(agy, manageTask("call_check", "status"));
      },
    ],
  ])("is waited for as long as commandHoldMs when %s", async (_name, script) => {
    const started = await start();
    const { agy, turn } = started;
    script(agy);
    reply(agy, "Waiting on the tests.");
    await expectRelease(started, HOLD_MS, "commandHoldMs");
    agy.endPrompt("cancelled");
    expect((await turn.promise).text).toBe("Waiting on the tests.");
  });

  it("is waited for as long when a steer brought only words", async () => {
    const started = await start();
    const { agy, session } = started;
    agy.startTool(TESTS);
    const steer = session.steer({ prompt: "check something" });
    await rest();
    agy.respond(agy.prompts()[0]!.id, { stopReason: "cancelled" });
    await steer;
    reply(agy, "Steer reply.");
    await expectRelease(started, HOLD_MS, "commandHoldMs");
  });

  it("is waited for as long when a command of an earlier turn ends", async () => {
    const first = await start();
    const { agy, session } = first;
    agy.startTool(TESTS);
    reply(agy, "Turn 1.");
    agy.endPrompt();
    await advance(HOLD_MS);
    expect((await first.turn.promise).text).toBe("Turn 1.");

    const second = { ...first, turn: await prompt(session) };
    agy.startTool(BUILD);
    agy.measure(1_500);
    agy.updateTool(TESTS, "completed");
    reply(agy, "Waiting on turn 2's build.");
    await expectRelease(second, HOLD_MS, "commandHoldMs");
  });
});

describe("a hold on several commands, while the prompt stays open", () => {
  /** The model has left the tests behind, and waits on a build it started since. */
  async function waitingOnBuild() {
    const started = await start();
    started.agy.startTool(TESTS);
    started.agy.measure(1_000);
    started.agy.startTool(BUILD);
    reply(started.agy, "Waiting on the build.");
    // Longer than an abandoned command alone is waited for.
    await advance(ABANDONED_MS * 5);
    expect(cancels(started.agy)).toBe(0);
    return started;
  }

  it("is short once the one waited for has ended and agy has replied", async () => {
    const started = await waitingOnBuild();
    const { agy, turn } = started;
    agy.updateTool(BUILD, "completed");
    agy.think("Build done.");
    reply(agy, "The build finished.");
    await expectRelease(started, ABANDONED_MS, "abandonedCommandHoldMs");
    agy.updateTool(TESTS, "failed");
    agy.endPrompt("cancelled");
    expect((await turn.promise).text).toBe("The build finished.");
  });

  it("starts over, short, when the one waited for ends without a word from agy", async () => {
    const started = await waitingOnBuild();
    started.agy.updateTool(BUILD, "completed");
    await expectRelease(started, ABANDONED_MS, "abandonedCommandHoldMs");
  });

  it("leaves agy that time to reply to the one that ended", async () => {
    const started = await waitingOnBuild();
    const { agy, turn } = started;
    agy.updateTool(BUILD, "completed");
    await advance(ABANDONED_MS - 1);
    agy.think("Build completed.");
    reply(agy, "Build succeeded.");
    await expectRelease(started, ABANDONED_MS, "abandonedCommandHoldMs");
    agy.endPrompt("cancelled");
    expect((await turn.promise).text).toBe("Build succeeded.");
  });

  it("grows to commandHoldMs, less what has passed, when a command of an earlier turn shows it still runs", async () => {
    const first = await start();
    const { agy, session } = first;
    agy.startTool(BUILD);
    agy.say("Turn 1.");
    agy.endPrompt();
    await advance(HOLD_MS);
    expect((await first.turn.promise).text).toBe("Turn 1.");

    const second = { ...first, turn: await prompt(session) };
    abandon(agy);
    reply(agy, "Turn 2 done.");
    await advance(60);
    agy.updateTool(BUILD, "in_progress", { output: "still running" });
    await expectRelease(second, HOLD_MS - 60, "commandHoldMs");
    agy.endPrompt("cancelled");
    expect((await second.turn.promise).text).toBe("Turn 2 done.");
  });
});

describe("a hold after agy answered", () => {
  it("lasts abandonedCommandHoldMs for a command left behind", async () => {
    const { agy, turn } = await start();
    abandon(agy);
    agy.say("Post-answer done.");
    agy.endPrompt();
    await rest();
    await expectEnd({ turn }, ABANDONED_MS);
    expect((await turn.promise).text).toBe("Post-answer done.");
  });

  it("lasts commandHoldMs while a schedule is open too", async () => {
    const { agy, turn } = await start();
    agy.startTool(TESTS);
    agy.measure(1_000);
    agy.startTool(schedule("call_sched"));
    agy.say("Scheduled.");
    agy.endPrompt();
    await rest();
    await expectEnd({ turn }, HOLD_MS);
    expect((await turn.promise).text).toBe("Scheduled.");
  });

  it("shortens when the command waited for ends beside one left behind", async () => {
    const { agy, turn } = await start({ replyQuietMs: 20 });
    agy.startTool(TESTS);
    agy.measure(1_000);
    agy.startTool(BUILD);
    agy.say("Started build.");
    agy.endPrompt();
    await advance(ABANDONED_MS * 5);
    expect(turn.settled).toBe(false);
    agy.updateTool(BUILD, "completed");
    reply(agy, "Build finished.");
    await expectEnd({ turn }, ABANDONED_MS);
    expect((await turn.promise).text).toBe("Build finished.");
  });

  it("lengthens when a new command starts beside one left behind", async () => {
    const { agy, turn } = await start({ replyQuietMs: 20 });
    abandon(agy);
    agy.say("Done.");
    agy.endPrompt();
    await advance(ABANDONED_MS / 2);
    agy.startTool(BUILD);
    agy.measure(1_500);
    await advance(ABANDONED_MS * 5);
    expect(turn.settled).toBe(false);
    agy.updateTool(BUILD, "completed");
    reply(agy, "Fresh command done.");
    await expectEnd({ turn }, ABANDONED_MS);
    expect((await turn.promise).text).toBe("Fresh command done.");
  });
});
