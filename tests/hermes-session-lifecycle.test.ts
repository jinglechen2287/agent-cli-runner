import { afterEach, describe, expect, it, vi } from "vitest";
import { createHermesSession, deleteHermesSession, forkHermesSession, type ToolUseInfo } from "../src/index.js";
import { fakeClock, playOut } from "./helpers/clock.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { answer, configOptions, fakeHermes, SESSION, tick, type FakeHermes } from "./helpers/fake-hermes.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

const open = ({ spawnFn }: FakeHermes, options = {}) =>
  createHermesSession({
    cwd: "/tmp/project",
    spawnFn,
    env: {},
    exec: async () => ({ stdout: `Deleted session '${SESSION}'`, stderr: "", exitCode: 0 }),
    ...options,
  });

afterEach(() => vi.useRealTimers());

describe("opening an isolated Hermes session", () => {
  it("fails when Hermes answers neither /tools nor the cancel", async () => {
    fakeClock();
    const hermes = fakeHermes();
    await expect(playOut(open(hermes, { isolated: true, profile: "plain" }))).rejects.toMatchObject({
      provider: "hermes",
      code: "cancel_unconfirmed",
    });
    expect(hermes.child.kill).toHaveBeenCalled();
  });

  it("fails when Hermes uses a tool instead of listing them", async () => {
    fakeClock();
    const hermes = fakeHermes({
      onPrompt: (_message, fake) =>
        fake.startTool({ toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" } }),
    });
    await expect(playOut(open(hermes, { isolated: true, profile: "plain" }))).rejects.toMatchObject({
      code: "tool_used",
    });
  });
});

describe("a second turn while the first waits for a continuation", () => {
  it("is refused at once, and the first goes on", async () => {
    const hermes = fakeHermes({ onPrompt: answer("mine") });
    let ended = false;
    const session = await open(hermes, {
      onContinuation: () => ({
        onEnd: () => {
          ended = true;
        },
      }),
      replyQuietMs: 40,
    });
    hermes.say("background news", "m1");
    await tick();
    const first = session.runTurn({ prompt: "a" });
    await expect(session.runTurn({ prompt: "b" })).rejects.toMatchObject({ code: "busy" });
    expect(ended).toBe(false);
    expect((await first).text).toBe("mine");
    await session.close();
  });
});

describe("what Hermes asks about a turn's settings", () => {
  it("is declined once that turn has ended, whoever runs next", async () => {
    let change: RpcMessage | undefined;
    const hermes = fakeHermes({
      onRequest(message) {
        if (message.method !== "session/set_config_option" || message.params?.configId !== "model") return false;
        change = message;
        return true;
      },
      onPrompt: answer("mine"),
    });
    const session = await open(hermes);
    const controller = new AbortController();
    const asked: string[] = [];
    const asking = (name: string) => async () => {
      asked.push(name);
      return "allow_once" as const;
    };
    const first = session.runTurn({
      prompt: "a",
      model: "anthropic:claude-haiku-5-5",
      signal: controller.signal,
      onPermissionRequest: asking("first"),
    });
    const stopped = expect(first).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(change).toBeDefined());
    controller.abort();
    await stopped;
    const second = session.runTurn({ prompt: "b", onPermissionRequest: asking("second") });
    await tick();
    hermes.ask("ask-1", "session/request_permission", {
      sessionId: SESSION,
      options: [
        { optionId: "yes", kind: "allow_once" },
        { optionId: "no", kind: "reject_once" },
      ],
      toolCall: { toolCallId: "model-confirm-1", title: "Expensive Model Warning" },
    });
    await vi.waitFor(() =>
      expect(hermes.reply("ask-1")?.result).toEqual({ outcome: { outcome: "selected", optionId: "no" } }),
    );
    hermes.fail(change!.id, { code: -32603, message: "Internal error", data: { details: "model_switch_cancelled" } });
    expect((await second).text).toBe("mine");
    expect(asked).toEqual([]);
    await session.close();
  });
});

describe("a Hermes steer", () => {
  it("is refused when the turn ends before Hermes has been sent it", async () => {
    const hermes = fakeHermes({
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.fail(fake.method("session/prompt")[0]!.id, { code: -32603, message: "the model is down" });
        return true;
      },
    });
    const session = await open(hermes);
    const turn = expect(session.runTurn({ prompt: "a" })).rejects.toMatchObject({ provider: "hermes" });
    await hermes.received("session/prompt");
    await expect(session.steer({ prompt: "more" })).rejects.toMatchObject({ name: "SteerRejectedError" });
    await turn;
    expect(hermes.method("session/prompt")).toHaveLength(1);
    await session.close();
  });
});

describe("a turn's service tier", () => {
  const open2 = async (config: { model: string }) => {
    const hermes = fakeHermes({ onPrompt: answer("ok"), config });
    return { hermes, session: await open(hermes) };
  };
  const moveTo = async (hermes: FakeHermes, model: string) => {
    hermes.config.model = model;
    hermes.update({ sessionUpdate: "config_option_update", configOptions: configOptions(hermes.config) });
    await tick();
  };

  it("is taken once the session has moved to a model with tiers", async () => {
    const { hermes, session } = await open2({ model: "anthropic:claude-haiku-5-5" });
    await moveTo(hermes, "openai-codex:gpt-5.5");
    await expect(session.runTurn({ prompt: "a", serviceTier: "fast" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });

  it("is refused once it has moved to one without", async () => {
    const { hermes, session } = await open2({ model: "openai-codex:gpt-5.5" });
    await moveTo(hermes, "anthropic:claude-haiku-5-5");
    await expect(session.runTurn({ prompt: "a", serviceTier: "fast" })).rejects.toMatchObject({
      code: "override_unrestorable",
    });
    await session.close();
  });
});

describe("a Hermes tool call", () => {
  it("takes nothing from a cancelled turn's call with the same id", async () => {
    const hermes = fakeHermes({
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.respond(fake.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
        return true;
      },
      onPrompt(message, fake) {
        if (fake.method("session/prompt").length === 1) {
          fake.startTool({
            toolCallId: "t1",
            title: "rm -rf build",
            kind: "execute",
            rawInput: { command: "rm -rf build" },
          });
          return;
        }
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", title: "ls", status: "completed" });
        answer("done")(message, fake);
      },
    });
    const session = await open(hermes);
    const controller = new AbortController();
    const uses: ToolUseInfo[] = [];
    const first = session.runTurn({ prompt: "one", signal: controller.signal, onToolUse: (use) => uses.push(use) });
    const stopped = expect(first).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(uses).toHaveLength(1));
    controller.abort();
    await stopped;
    const later: ToolUseInfo[] = [];
    await session.runTurn({ prompt: "two", onToolUse: (use) => later.push(use) });
    expect(JSON.stringify(later)).not.toContain("rm -rf");
    await session.close();
    await tick();
  });
});

describe.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])("a timeoutMs of %s", (timeoutMs) => {
  it("is refused before Hermes is asked to copy or delete anything", async () => {
    const hermes = fakeHermes();
    const exec = vi.fn();
    await expect(
      forkHermesSession(SESSION, { cwd: "/tmp/project", spawnFn: hermes.spawnFn, env: {}, timeoutMs }),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    await expect(deleteHermesSession(SESSION, { env: {}, exec, timeoutMs })).rejects.toMatchObject({
      kind: "invalid_request",
    });
    expect(hermes.launch).toBeUndefined();
    expect(exec).not.toHaveBeenCalled();
  });
});
