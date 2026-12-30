import { afterEach, describe, expect, it, vi } from "vitest";
import { TimeoutError } from "../src/errors.js";
import { opencodeSessionKey, opencodeSessions } from "../src/opencode/registry.js";
import { answer, configOptions, fakeOpencode, SESSION, tick } from "./helpers/fake-opencode.js";
import { open } from "./helpers/opencode-session.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCode session settings", () => {
  it("applies the session's model and effort, and a turn's own only for that turn", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode, { model: "opencode/deepseek-v4.1-flash-free", effort: "high" });
    const sets = () =>
      opencode.method("session/set_config_option").map((message) => [message.params?.configId, message.params?.value]);
    expect(sets()).toEqual([
      ["model", "opencode/deepseek-v4.1-flash-free"],
      ["effort", "high"],
    ]);
    await session.runTurn({ prompt: "a", model: "opencode/big-pickle", mode: "plan" });
    // OpenCode keeps settings with the session, so a turn's own go back as it ends.
    await vi.waitFor(() => expect(sets()).toHaveLength(7));
    await session.runTurn({ prompt: "b" });
    expect(sets().slice(2)).toEqual([
      ["mode", "plan"],
      ["model", "opencode/big-pickle"],
      ["mode", "build"],
      ["model", "opencode/deepseek-v4.1-flash-free"],
      ["effort", "high"],
    ]);
    await session.close();
  });

  it("rejects an effort the turn's model lacks and puts the model back", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode);
    await expect(
      session.runTurn({ prompt: "a", model: "opencode/deepseek-v4.1-flash-free", effort: "ultra" }),
    ).rejects.toMatchObject({ kind: "invalid_request", code: "effort_unavailable" });
    const sets = opencode.method("session/set_config_option").map((message) => message.params?.value);
    expect(sets).toEqual(["opencode/deepseek-v4.1-flash-free", "opencode/big-pickle"]);
    expect(opencode.method("session/prompt")).toHaveLength(0);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("puts back an effort a model switch reset when a later setting fails", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode, { model: "opencode/deepseek-v4.1-flash-free", effort: "high" });
    await expect(session.runTurn({ prompt: "a", model: "opencode/big-pickle", effort: "max" })).rejects.toMatchObject({
      code: "effort_unavailable",
    });
    const sets = opencode
      .method("session/set_config_option")
      .map((message) => [message.params?.configId, message.params?.value]);
    expect(sets.slice(2)).toEqual([
      ["model", "opencode/big-pickle"],
      ["model", "opencode/deepseek-v4.1-flash-free"],
      ["effort", "high"],
    ]);
    await session.close();
  });

  it("retires the process when OpenCode refuses to put a turn's settings back", async () => {
    let turnDone = false;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        answer("ok")(message, fake);
        turnDone = true;
      },
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option" || !turnDone) return false;
        fake.fail(message.id, { code: -32602, message: "no" });
        return true;
      },
    });
    const session = await open(opencode);
    await session.runTurn({ prompt: "a", mode: "plan" });
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("counts as busy until a turn's own settings are back", async () => {
    let restore: (() => void) | undefined;
    const opencode = fakeOpencode({
      onPrompt: answer("ok"),
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option" || message.params?.value !== "build") return false;
        restore = () => fake.respond(message.id, { configOptions: configOptions() });
        return true;
      },
    });
    const session = await open(opencode);
    await session.runTurn({ prompt: "a", mode: "plan" });
    await vi.waitFor(() => expect(restore).toBeDefined());
    expect(opencodeSessions.busy(opencodeSessionKey(SESSION, {}))).toBe(true);
    restore!();
    await vi.waitFor(() => expect(opencodeSessions.busy(opencodeSessionKey(SESSION, {}))).toBe(false));
    await session.close();
  });

  it("rejects an unlisted model or mode before sending anything", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode);
    await expect(session.runTurn({ prompt: "a", model: "openai/gpt-9" })).rejects.toMatchObject({
      code: "model_unavailable",
    });
    await expect(session.runTurn({ prompt: "a", mode: "yolo" })).rejects.toMatchObject({ code: "mode_unavailable" });
    expect(opencode.method("session/set_config_option")).toHaveLength(0);
    await session.close();
  });

  it("skips the session's effort on a model that lacks it", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode, { model: "opencode/deepseek-v4.1-flash-free", effort: "max" });
    await session.runTurn({ prompt: "a", model: "opencode/big-pickle" });
    expect(opencode.method("session/prompt")).toHaveLength(1);
    await session.close();
  });

  it("retires the process when a settings request times out", async () => {
    const opencode = fakeOpencode({
      onRequest: (message) => message.method === "session/set_config_option",
    });
    const session = await open(opencode);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const turn = session.runTurn({ prompt: "a", model: "opencode/deepseek-v4.1-flash-free" });
    turn.catch(() => {});
    await tick();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(turn).rejects.toBeInstanceOf(TimeoutError);
    vi.useRealTimers();
    await tick();
    expect(session.closed).toBe(true);
  });
});
