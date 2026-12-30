import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClock, playOut } from "./helpers/clock.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { answer, configOptions, fakeHermes, SESSION, tick, type FakeHermes } from "./helpers/fake-hermes.js";
import { open } from "./helpers/hermes-session.js";

afterEach(() => {
  vi.useRealTimers();
});

/** The settings Hermes was asked for, in order. */
const changes = (hermes: FakeHermes) =>
  hermes.method("session/set_config_option").map(({ params }) => [params?.configId, params?.value]);

/** Refuses each change of one setting. */
const refusing =
  (configId: string) =>
  (message: RpcMessage, hermes: FakeHermes): boolean => {
    if (message.method !== "session/set_config_option" || message.params?.configId !== configId) return false;
    hermes.fail(message.id, { code: -32603, message: "Internal error", data: { details: "refused" } });
    return true;
  };

/** Answers a change of `configId` to `value` without making it. */
const keeping =
  (configId: string, value: string) =>
  (message: RpcMessage, hermes: FakeHermes): boolean => {
    if (
      message.method !== "session/set_config_option" ||
      message.params?.configId !== configId ||
      message.params.value !== value
    )
      return false;
    hermes.respond(message.id, { configOptions: configOptions(hermes.config) });
    return true;
  };

describe("Hermes turn settings", () => {
  it("closes the session when Hermes answers a turn's mode going back with that mode still in force", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok"), onRequest: keeping("edit_approval_policy", "ask") });
    const session = await open(hermes);
    await session.runTurn({ prompt: "go", mode: "dont_ask" });
    await expect(session.runTurn({ prompt: "again" })).rejects.toMatchObject({ name: "HermesTurnError" });
    expect(session.closed).toBe(true);
    expect(hermes.method("session/prompt")).toHaveLength(1);
    await session.close();
  });

  it("puts a turn's mode back though Hermes answers changes without saying what is in force", async () => {
    const hermes = fakeHermes({
      onPrompt: answer("ok"),
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option") return false;
        fake.config.policy = message.params?.value as string;
        fake.respond(message.id, { configOptions: [] });
        return true;
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "go", mode: "dont_ask" });
    await session.runTurn({ prompt: "again" });
    expect(hermes.config.policy).toBe("ask");
    await session.close();
  });

  it("closes the session when a turn's mode can't go back, because Hermes no longer offers one", async () => {
    const hermes = fakeHermes({
      onPrompt(message, fake) {
        fake.update({ configOptions: [], sessionUpdate: "config_option_update" });
        answer("ok")(message, fake);
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "go", mode: "dont_ask" });
    await expect(session.runTurn({ prompt: "again" })).rejects.toThrow();
    expect(session.closed).toBe(true);
    expect(hermes.method("session/prompt")).toHaveLength(1);
  });

  it("refuses a turn's mode while Hermes doesn't say which one is in force", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes);
    hermes.update({
      configOptions: configOptions(hermes.config).map(({ currentValue, ...option }) =>
        "category" in option && option.category === "mode" ? option : { ...option, currentValue },
      ),
      sessionUpdate: "config_option_update",
    });
    await tick();
    await expect(session.runTurn({ prompt: "go", mode: "dont_ask" })).rejects.toMatchObject({
      name: "HermesTurnError",
      code: "override_unrestorable",
    });
    expect(hermes.method("session/set_config_option")).toHaveLength(0);
    await expect(session.runTurn({ prompt: "again" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });

  it("fails a turn whose mode Hermes answers without taking it, and sends no prompt", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok"), onRequest: keeping("edit_approval_policy", "session") });
    const session = await open(hermes);
    await expect(session.runTurn({ prompt: "go", mode: "dont_ask" })).rejects.toMatchObject({
      name: "HermesTurnError",
    });
    expect(hermes.method("session/prompt")).toHaveLength(0);
    await session.runTurn({ prompt: "again" });
    await session.close();
  });

  it("puts a turn's own model and mode back when it ends", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes);
    await session.runTurn({ prompt: "go", model: "anthropic:claude-haiku-5-5", mode: "dont_ask" });
    await session.runTurn({ prompt: "again" });
    const sets = hermes.method("session/set_config_option").map((m) => [m.params?.configId, m.params?.value]);
    expect(sets).toEqual([
      ["model", "anthropic:claude-haiku-5-5"],
      ["edit_approval_policy", "session"],
      ["model", "openai-codex:gpt-5.5"],
      ["edit_approval_policy", "ask"],
    ]);
    await session.close();
  });

  it("puts back an effort the session follows from its profile with Hermes's reset value", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes);
    await session.runTurn({ prompt: "go", effort: "high" });
    await session.runTurn({ prompt: "again" });
    const sets = hermes.method("session/set_config_option").map((m) => [m.params?.configId, m.params?.value]);
    expect(sets).toEqual([
      ["reasoning_effort", "high"],
      ["reasoning_effort", "default"],
    ]);
    await session.close();
  });

  it("puts back the session's own effort, and refuses a turn's tier on a session with none", async () => {
    const pinned = fakeHermes({ onPrompt: answer("ok") });
    const withEffort = await open(pinned, { effort: "low" });
    await withEffort.runTurn({ prompt: "go", effort: "high" });
    await withEffort.runTurn({ prompt: "again" });
    expect(pinned.config.effort).toBe("low");
    await withEffort.close();
    const haiku = fakeHermes({ onPrompt: answer("ok") });
    const noTier = await open(haiku, { model: "anthropic:claude-haiku-5-5" });
    await expect(
      noTier.runTurn({ prompt: "go", model: "openai-codex:gpt-5.5", serviceTier: "fast" }),
    ).rejects.toMatchObject({ code: "override_unrestorable" });
    await noTier.close();
  });

  it("puts back what a turn moved to its value just before the turn, and nothing it left alone", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes);
    // The model changed since the session opened (a `/model` switch).
    hermes.config.model = "anthropic:claude-haiku-5-5";
    hermes.update({ configOptions: configOptions(hermes.config), sessionUpdate: "config_option_update" });
    await tick();
    await session.runTurn({ prompt: "go", model: "anthropic:claude-haiku-5-5", mode: "dont_ask" });
    await session.runTurn({ prompt: "again" });
    const sets = hermes.method("session/set_config_option").map((m) => [m.params?.configId, m.params?.value]);
    expect(sets).toEqual([
      ["edit_approval_policy", "session"],
      ["edit_approval_policy", "ask"],
    ]);
    await session.close();
  });

  it("puts the session's tier back with the model a turn switched", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, { serviceTier: "fast" });
    await session.runTurn({ prompt: "go", model: "anthropic:claude-haiku-5-5" });
    await session.runTurn({ prompt: "again" });
    expect(hermes.config).toMatchObject({ model: "openai-codex:gpt-5.5", tier: "fast" });
    await session.close();
  });

  it("refuses a turn's own effort on a resumed session that names none, whose pin is unknown", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, { resumeSessionId: SESSION });
    await expect(session.runTurn({ prompt: "go", effort: "high" })).rejects.toMatchObject({
      code: "override_unrestorable",
    });
    await session.close();
  });

  it("puts a turn's mode back only after a cancelled prompt answered, which Hermes requires", async () => {
    let answered = false;
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (
          message.method === "session/set_config_option" &&
          message.params?.configId === "edit_approval_policy" &&
          message.params.value === "ask"
        ) {
          // Hermes refuses a mode change while a prompt runs.
          if (!answered) {
            fake.fail(message.id, {
              code: -32603,
              message: "Mode changes apply when the session is idle; try again after this turn.",
            });
            return true;
          }
        }
        if (message.method !== "session/cancel") return false;
        setTimeout(() => {
          answered = true;
          fake.respond(fake.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
        }, 10);
        return true;
      },
    });
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "go", mode: "dont_ask" }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(hermes.method("session/prompt")).toHaveLength(1));
    await session.close();
    await turn;
    expect(hermes.config.policy).toBe("ask");
  });

  it("keeps the usage baseline when Hermes declines a model switch", async () => {
    let turn = 0;
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method === "session/set_config_option" && message.params?.configId === "model") {
          fake.fail(message.id, {
            code: -32603,
            message: "Internal error",
            data: { details: "model_switch_cancelled" },
          });
          return true;
        }
        return false;
      },
      onPrompt: (message, fake) => {
        turn += 1;
        answer(
          "ok",
          turn === 1
            ? { inputTokens: 100, cachedReadTokens: 9000, outputTokens: 10 }
            : { inputTokens: 200, cachedReadTokens: 18_000, outputTokens: 20 },
        )(message, fake);
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "one" });
    await expect(session.runTurn({ prompt: "two", model: "anthropic:claude-haiku-5-5" })).rejects.toMatchObject({
      code: "model_refused",
    });
    const third = await session.runTurn({ prompt: "three" });
    expect(third.usage).toMatchObject({ inputTokens: 100, cachedInputTokens: 9000, outputTokens: 10 });
    await session.close();
  });

  it("charges a prompt that read nothing nothing, whatever context came before", async () => {
    let turn = 0;
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        turn += 1;
        if (turn === 1) {
          answer("ok", { inputTokens: 1000, cachedReadTokens: 8000, outputTokens: 50 })(message, fake);
          return;
        }
        // A slash command: no model request, no usage update, totals unchanged.
        fake.update(
          { content: { text: "Hermes v0.23.6", type: "text" }, sessionUpdate: "agent_message_chunk" },
          message.params?.sessionId as string,
        );
        fake.respond(message.id, {
          stopReason: "end_turn",
          usage: { inputTokens: 1000, cachedReadTokens: 8000, outputTokens: 50, totalTokens: 9050 },
        });
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "one" });
    const version = await session.runTurn({ prompt: "/version" });
    expect(version.usage).toMatchObject({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
    await session.close();
  });

  it("counts a turn's usage from zero after its own model or effort change", async () => {
    let turn = 0;
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        turn += 1;
        // Hermes rebuilt its agent for the second turn's effort: its counts restarted.
        answer(
          "ok",
          turn === 1
            ? { inputTokens: 1000, cachedReadTokens: 8000, outputTokens: 50 }
            : { inputTokens: 2000, cachedReadTokens: 9000, outputTokens: 70 },
        )(message, fake);
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "one" });
    const second = await session.runTurn({ prompt: "two", effort: "high" });
    expect(second.usage).toMatchObject({ inputTokens: 2000, cachedInputTokens: 9000, outputTokens: 70 });
    await session.close();
  });

  it("leaves the settings and the usage baseline alone after a turn refused for its effort", async () => {
    let turns = 0;
    const hermes = fakeHermes({
      // Hermes reports the profile's effort in force, not that it is inherited.
      onRequest: (message, fake) => {
        if (message.method !== "session/new") return false;
        const options = configOptions().map((option) =>
          option.id === "reasoning_effort" ? { ...option, currentValue: "medium" } : option,
        );
        fake.respond(message.id, { sessionId: SESSION, configOptions: options });
        return true;
      },
      onPrompt: (message, fake) => {
        turns += 1;
        answer("ok", { inputTokens: turns * 100, cachedReadTokens: turns * 9_200, outputTokens: turns * 10 })(
          message,
          fake,
        );
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "one" });
    await expect(session.runTurn({ prompt: "two", effort: "bogus" })).rejects.toMatchObject({
      code: "effort_unavailable",
    });
    const third = await session.runTurn({ prompt: "three" });
    expect(changes(hermes)).toEqual([]);
    expect(third.usage).toMatchObject({ inputTokens: 100, cachedInputTokens: 9_200, outputTokens: 10 });
    await session.close();
  });

  it("puts a turn's settings back once when one of them is refused partway", async () => {
    const hermes = fakeHermes({ onRequest: refusing("reasoning_effort"), onPrompt: answer("ok") });
    const session = await open(hermes);
    await expect(session.runTurn({ prompt: "go", effort: "high", serviceTier: "fast" })).rejects.toThrow("refused");
    expect(hermes.config.tier).toBe("normal");
    await session.runTurn({ prompt: "again" });
    expect(changes(hermes)).toEqual([
      ["service_tier", "fast"],
      ["reasoning_effort", "high"],
      ["service_tier", "normal"],
    ]);
    await session.close();
  });

  it("leaves the edit policy as it was before a turn, though another setting won't go back", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) =>
        message.params?.configId === "reasoning_effort" &&
        message.params.value === "default" &&
        refusing("reasoning_effort")(message, fake),
      onPrompt: answer("ok"),
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "go", mode: "dont_ask", effort: "high" });
    await vi.waitFor(() => expect(session.closed).toBe(true));
    expect(hermes.config.policy).toBe("ask");
  });

  it("asks the session about a model that goes back because another setting was refused", async () => {
    const usual = "openai-codex:gpt-5.5";
    const hermes = fakeHermes({
      confirmModel: (model) => model === usual,
      onRequest: (message, fake) => message.params?.value === "high" && refusing("reasoning_effort")(message, fake),
      onPrompt: answer("ok"),
    });
    const asked: string[] = [];
    const answers = (who: string) => async () => (asked.push(who), who === "session" ? "allow_once" : "deny");
    const session = await open(hermes, { onPermissionRequest: answers("session") });
    await expect(
      session.runTurn({
        prompt: "go",
        model: "anthropic:claude-haiku-5-5",
        effort: "high",
        onPermissionRequest: answers("turn"),
      }),
    ).rejects.toThrow("refused");
    expect(asked).toEqual(["session"]);
    expect(hermes.config.model).toBe(usual);
    expect((await session.runTurn({ prompt: "again" })).text).toBe("ok");
    await session.close();
  });

  it("puts back a model whose switch needs approval, though the host closes the session meanwhile", async () => {
    const usual = "openai-codex:gpt-5.5";
    const hermes = fakeHermes({ confirmModel: (model) => model === usual, onPrompt: answer("ok") });
    const asked: string[] = [];
    let allow = (): void => {};
    const session = await open(hermes, {
      onPermissionRequest: (request) => {
        asked.push(request.toolCall.name);
        return new Promise((resolve) => {
          allow = () => resolve("allow_once");
        });
      },
    });
    await session.runTurn({ prompt: "go", model: "anthropic:claude-haiku-5-5", mode: "dont_ask" });
    await vi.waitFor(() => expect(asked).toEqual(["ModelSwitch"]));
    const closing = session.close();
    await tick();
    allow();
    await closing;
    expect(hermes.config).toMatchObject({ model: usual, policy: "ask" });
  });

  it("puts back the settings of a turn aborted while they were still being applied", async () => {
    const hermes = fakeHermes({
      onRequest: (message) => message.params?.configId === "reasoning_effort" && message.params.value === "high",
      onPrompt: answer("ok"),
    });
    const session = await open(hermes);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", effort: "high", signal: controller.signal });
    const change = await hermes.received("session/set_config_option");
    controller.abort();
    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
    hermes.respond(change.id, { configOptions: configOptions({ effort: "high" }) });
    await session.runTurn({ prompt: "again" });
    expect(changes(hermes)).toEqual([
      ["reasoning_effort", "high"],
      ["reasoning_effort", "default"],
    ]);
    await session.close();
  });

  it("puts back the model of a turn whose next setting got no answer, before the session closes", async () => {
    fakeClock();
    const hermes = fakeHermes({
      onRequest: (message) => message.params?.configId === "edit_approval_policy",
      onPrompt: answer("ok"),
    });
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "go", model: "anthropic:claude-haiku-5-5", mode: "dont_ask" });
    await expect(playOut(turn)).rejects.toThrow();
    await playOut(session.close());
    expect(hermes.config.model).toBe("openai-codex:gpt-5.5");
  });
});
