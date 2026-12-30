import { existsSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAgySession, deleteAgySession, startAgyProcess } from "../src/index.js";
import { writeLaunchMessage, writeReport, writeSubagent } from "./helpers/agy-brain.js";
import {
  cancels,
  command,
  dataRoot,
  home,
  launch,
  makeConversationDb,
  open,
  prompt,
  prompted,
} from "./helpers/agy-session.js";
import { advance, fakeClock, rest } from "./helpers/clock.js";
import { answer, configOptions, fakeAgy, FORK, SESSION, type FakeAgy } from "./helpers/fake-agy.js";
import type { RpcMessage } from "./helpers/fake-child.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

/** An agy that holds the first change of `configId` for the test to answer. */
function holding(configId: string): { agy: FakeAgy; held: RpcMessage[] } {
  const held: RpcMessage[] = [];
  const agy = fakeAgy({
    onRequest(message) {
      if (message.method !== "session/set_config_option" || message.params?.configId !== configId || held.length > 0)
        return false;
      held.push(message);
      return true;
    },
    onPrompt(message, fake) {
      if (fake.prompts().length > 1) answer("mine")(message, fake);
    },
    onCancel: (fake) => fake.endPrompt("cancelled"),
  });
  return { agy, held };
}

describe("a model for an agy session", () => {
  it("refuses a model of the host's when agy offers none to choose from", async () => {
    const agy = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/new") return false;
        fake.respond(message.id, {
          sessionId: SESSION,
          configOptions: configOptions().filter(({ id }) => id !== "model"),
        });
        return true;
      },
      onPrompt: answer("ok"),
    });
    const session = await open(agy);
    await expect(session.runTurn({ prompt: "go", model: "gemini-3.8-flash" })).rejects.toMatchObject({
      kind: "invalid_request",
      code: "model_unavailable",
    });
    await expect(session.runTurn({ prompt: "go", model: "default" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });
});

describe("what agy still sends of a cancelled turn", () => {
  it("reaches neither the next turn nor its permission callback while that turn gets ready", async () => {
    const { agy, held } = holding("mode");
    const session = await open(agy);
    const controller = new AbortController();
    const first = session.runTurn({ prompt: "one", signal: controller.signal });
    const stopped = expect(first).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    controller.abort();
    await stopped;

    const heard: string[] = [];
    const asked: string[] = [];
    const next = session.runTurn({
      prompt: "two",
      mode: "plan",
      onAssistantText: (text) => heard.push(text),
      onPermissionRequest: async ({ toolCall }) => {
        asked.push(toolCall.name);
        return "allow_once";
      },
    });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    agy.say("stale");
    agy.ask("stale-ask", "session/request_permission", {
      sessionId: SESSION,
      options: [{ optionId: "yes", kind: "allow_once" }],
      toolCall: { toolCallId: "t1", title: "rm", kind: "execute" },
    });
    await vi.waitFor(() => expect(agy.reply("stale-ask")?.result).toEqual({ outcome: { outcome: "cancelled" } }));
    agy.respond(held[0]!.id, {});
    expect((await next).text).toBe("mine");
    expect(heard).toEqual(["mine"]);
    expect(asked).toEqual([]);
  });
});

describe("what agy sends by itself after a cancelled turn", () => {
  it("is heard again though the next turn never got its prompt out", async () => {
    fakeClock();
    const { agy, held } = holding("mode");
    const heard: string[] = [];
    const session = await open(agy, {
      replyQuietMs: 1_000,
      onContinuation: () => ({ onAssistantText: (text) => heard.push(text) }),
    });
    const controller = new AbortController();
    const first = session.runTurn({ prompt: "one", signal: controller.signal }).catch((error: Error) => error.name);
    await rest();
    controller.abort();
    expect(await first).toBe("AbortError");
    // It gets ready for longer than agy's quiet time, and then fails.
    const next = session.runTurn({ prompt: "two", mode: "plan" }).catch((error: Error) => error.message);
    await rest();
    expect(held).toHaveLength(1);
    await advance(2_000);
    agy.fail(held[0]!.id, { code: -32603, message: "no such mode" });
    expect(await next).toContain("no such mode");
    expect(agy.prompts()).toHaveLength(1);

    agy.say("The build is done.", "m9");
    agy.measure(10);
    await advance(2_000);
    expect(heard).toEqual(["The build is done."]);
    await session.close();
  });
});

describe("a turn's settings", () => {
  it("close the session when agy never confirms a change, which may still take effect", async () => {
    const { agy, held } = holding("mode");
    const session = await open(agy);
    fakeClock();
    const outcome = expect(session.runTurn({ prompt: "one", mode: "auto" })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await rest();
    expect(held).toHaveLength(1);
    await advance(60_000);
    await outcome;
    expect(session.closed).toBe(true);
    expect(agy.prompts()).toHaveLength(0);
  });

  it("go back to what they were when agy refuses the last of them", async () => {
    const agy = fakeAgy();
    const session = await open(agy);
    await expect(session.runTurn({ prompt: "one", mode: "auto", effort: "no-such-effort" })).rejects.toMatchObject({
      code: "effort_unavailable",
    });
    const modes = agy
      .method("session/set_config_option")
      .filter(({ params }) => params?.configId === "mode")
      .map(({ params }) => params?.value);
    expect(modes.at(-1) ?? "default").toBe("default");
  });

  it("are not taken by an isolated session, which has its own mode", async () => {
    const session = await open(fakeAgy(), { isolated: true });
    await expect(session.runTurn({ prompt: "one", mode: "auto" })).rejects.toMatchObject({ kind: "invalid_request" });
  });

  it("change nothing when one of them is refused", async () => {
    const agy = fakeAgy();
    const session = await open(agy);
    await expect(session.runTurn({ prompt: "one", mode: "auto", model: "no-such-model" })).rejects.toMatchObject({
      code: "model_unavailable",
    });
    expect(agy.method("session/set_config_option")).toHaveLength(0);
  });
});

describe("a reply agy sends by itself", () => {
  it("goes on when more of it arrives while its subagents' files are read", async () => {
    fakeClock();
    const quiet = 1_000;
    const { agy, root, turn } = await prompted({ replyQuietMs: quiet });
    launch(agy, root, "call_1", "child-1");
    agy.endPrompt();
    await rest();
    writeReport(root, SESSION, "child-1", "m1", "done", new Date().toISOString());
    agy.say("Part one, ");
    agy.measure(100);
    await rest();
    // The quiet time runs out, and the next words come before the files are read.
    vi.advanceTimersByTime(quiet);
    agy.say("part two.");
    await rest();
    expect(turn.settled).toBe(false);
    agy.measure(110);
    await advance(quiet);
    expect((await turn.promise).text).toBe("part two.");
  });
});

describe("a command agy asks about before it announces it", () => {
  it("is not taken for one left running behind a reply", async () => {
    fakeClock();
    const { agy, turn } = await prompted({
      commandHoldMs: 500,
      turn: { onPermissionRequest: async () => "allow_once" },
    });
    const call = command("t1", "npm test");
    agy.say("I'll run the tests.");
    agy.ask("ask-1", "session/request_permission", {
      sessionId: SESSION,
      options: [{ optionId: "yes", kind: "allow_once" }],
      toolCall: call,
    });
    await rest();
    agy.startTool(call);
    agy.measure(100);
    await advance(5_000);
    expect(cancels(agy)).toBe(0);
    expect(turn.settled).toBe(false);
    agy.updateTool(call, "completed", "ok");
    agy.say("All pass.");
    agy.endPrompt();
    expect((await turn.promise).text).toBe("All pass.");
  });
});

describe("a steer from the callback that hears the turn's last words", () => {
  it("is refused, and sends agy nothing", async () => {
    let steered: Promise<unknown> | undefined;
    const agy = fakeAgy();
    const session = await open(agy);
    const turn = session.runTurn({
      prompt: "go",
      onAssistantText() {
        steered = session.steer({ prompt: "one more thing" }).then(
          () => "taken",
          (error: Error) => error.name,
        );
      },
    });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    agy.say("The end.");
    agy.endPrompt();
    expect((await turn).text).toBe("The end.");
    expect(await steered).toBe("SteerRejectedError");
    expect(agy.prompts()).toHaveLength(1);
  });
});

describe("a steer agy has not answered when it exits", () => {
  it("has an unknown outcome", async () => {
    const agy = fakeAgy();
    const session = await open(agy);
    const turn = session.runTurn({ prompt: "go" });
    turn.catch(() => {});
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    const steer = expect(session.steer({ prompt: "more" })).rejects.toMatchObject({ name: "SteerOutcomeUnknownError" });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(2));
    agy.exit();
    await steer;
  });
});

describe("a steer agy has not answered when its turn ends", () => {
  it.each(["close", "abort"] as const)("has an unknown outcome after a host's %s", async (how) => {
    const agy = fakeAgy();
    const session = await open(agy, { interruptGraceMs: 20 });
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    turn.catch(() => {});
    await agy.received("session/prompt");
    const steer = expect(session.steer({ prompt: "more" })).rejects.toMatchObject({ name: "SteerOutcomeUnknownError" });
    await agy.received("session/prompt", 2);
    if (how === "close") await session.close();
    else controller.abort();
    await steer;
  });
});

describe("a session's id", () => {
  it("is the same one to a delete that spells it in capitals", async () => {
    const dir = home();
    const { session, turn } = await prompted({ resumeSessionId: "abc-1", env: { HOME: dir } });
    await expect(deleteAgySession("ABC-1", { env: { HOME: dir } })).rejects.toMatchObject({ code: "session_busy" });
    const stopped = expect(turn.promise).rejects.toMatchObject({ code: "session_closed" });
    await session.close();
    await stopped;
  });
});

describe("the environment a session was given", () => {
  it("is the one agy and the cleanup both use, though the host changes it while opening", async () => {
    const [first, second] = [home(), home()];
    for (const dir of [first, second]) makeConversationDb(dir);
    const env: NodeJS.ProcessEnv = { HOME: first };
    const agy = fakeAgy();
    const opening = open(agy, { ephemeral: true, env });
    env.HOME = second;
    const session = await opening;
    expect(agy.launch?.env.HOME).toBe(first);
    await session.close();
    expect(existsSync(join(dataRoot(first), "conversations", `${SESSION}.db`))).toBe(false);
    expect(existsSync(join(dataRoot(second), "conversations", `${SESSION}.db`))).toBe(true);
  });
});

describe("an isolated run that uses a tool", () => {
  it("closes the session, whose prompt agy may still be running", async () => {
    const agy = fakeAgy({ onPrompt: (_message, fake) => fake.startTool(command("t1", "ls")) });
    const session = await open(agy, { isolated: true });
    await expect(session.runTurn({ prompt: "go" })).rejects.toMatchObject({ code: "tool_used" });
    expect(session.closed).toBe(true);
    expect(cancels(agy)).toBe(1);
  });
});

describe("a throwaway session's cleanup", () => {
  it("keeps a subagent's conversation that another session has open, turn or no turn", async () => {
    const dir = home();
    const root = dataRoot(dir);
    makeConversationDb(dir);
    writeFileSync(join(root, "conversations", `${FORK}.db`), "");
    writeSubagent(root, SESSION, FORK);
    writeLaunchMessage(root, SESSION, FORK, "call_1");
    const parent = await open(fakeAgy(), { ephemeral: true, env: { HOME: dir } });
    const child = await open(fakeAgy(), { resumeSessionId: FORK, env: { HOME: dir } });
    await parent.close();
    expect(existsSync(join(root, "conversations", `${FORK}.db`))).toBe(true);
    await child.close();
  });
});

describe("a session's data folder", () => {
  it("is the same one to a delete that spells it another way", async () => {
    const dir = home();
    const link = `${dir}-link`;
    symlinkSync(dir, link, "junction");
    try {
      const { agy, turn } = await prompted({ geminiDir: dir });
      await expect(deleteAgySession(SESSION, { geminiDir: relative(process.cwd(), dir) })).rejects.toMatchObject({
        code: "session_busy",
      });
      await expect(deleteAgySession(SESSION, { geminiDir: link })).rejects.toMatchObject({ code: "session_busy" });
      agy.endPrompt();
      await turn.promise;
    } finally {
      unlinkSync(link);
    }
  });

  it("is named to agy by its whole path, since agy runs in another folder", async () => {
    const dir = home();
    const agy = fakeAgy();
    const session = await open(agy, { geminiDir: relative(process.cwd(), dir) });
    const { args = [] } = agy.launch ?? {};
    expect(args[args.indexOf("--gemini-dir") + 1]).toBe(dir);
    await session.close();
  });
});

describe("a subagent that outlives its turn", () => {
  it("stops holding later turns once agy's records of it are gone for good", async () => {
    fakeClock();
    const controller = new AbortController();
    const { agy, session, root, turn } = await prompted({ commandHoldMs: 500, turn: { signal: controller.signal } });
    launch(agy, root, "call_1", "child-1");
    agy.endPrompt();
    await rest();
    const stopped = expect(turn.promise).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await stopped;
    rmSync(join(root, "brain"), { recursive: true, force: true });

    const next = await prompt(session);
    const call = command("t1", "npm run watch");
    agy.startTool(call);
    agy.say("Running.");
    agy.measure(100);
    await advance(500);
    expect(cancels(agy)).toBe(0);
    await advance(5 * 60_000);
    expect(cancels(agy)).toBe(1);
    agy.endPrompt("cancelled");
    expect((await next.promise).text).toBe("Running.");
  });
});

describe("an open on a kept process", () => {
  it("leaves the process running after agy asked the user something", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-kept-"));
    const agy = fakeAgy();
    const kept = await startAgyProcess({ cwd: dir, spawnFn: agy.spawnFn, env: { HOME: dir } });
    const session = await createAgySession({ cwd: dir, process: kept, stepReader: null });
    const turn = session.runTurn({ prompt: "go", onPermissionRequest: async () => "cancel" });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    agy.ask("ask-1", "session/request_permission", {
      sessionId: SESSION,
      options: [{ optionId: "a", kind: "allow_once" }],
      toolCall: { toolCallId: "interaction_1", title: "Which one?" },
    });
    await vi.waitFor(() => expect(agy.reply("ask-1")).toBeDefined());
    agy.say("Done.");
    agy.endPrompt();
    await turn;
    await session.close();
    expect(kept.closed).toBe(false);
    await kept.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves the process free when it is aborted straight away", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-kept-"));
    const agy = fakeAgy();
    const kept = await startAgyProcess({ cwd: dir, spawnFn: agy.spawnFn, env: { HOME: dir } });
    const controller = new AbortController();
    const opening = createAgySession({ cwd: dir, process: kept, stepReader: null, signal: controller.signal });
    controller.abort();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    const session = await createAgySession({ cwd: dir, process: kept, stepReader: null });
    await session.close();
    await kept.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
