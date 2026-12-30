import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createHermesSession } from "../src/hermes/session.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { answer, fakeHermes, SESSION, type FakeHermes } from "./helpers/fake-hermes.js";
import { fleet, open } from "./helpers/hermes-session.js";

describe("Hermes session opening", () => {
  it("resumes with session/load, drops the replayed history and reports no usage it can't know", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/load") return false;
        fake.update({
          content: { text: "old thought", type: "text" },
          messageId: "old",
          sessionUpdate: "agent_thought_chunk",
        });
        fake.update({
          content: { text: "old reply", type: "text" },
          messageId: "old",
          sessionUpdate: "agent_message_chunk",
        });
        fake.respond(message.id, { configOptions: [] });
        return true;
      },
      onPrompt: answer("new"),
    });
    const continuation = vi.fn();
    const session = await open(hermes, { resumeSessionId: SESSION, onContinuation: continuation });
    expect(hermes.method("session/load")[0]?.params).toEqual({
      sessionId: SESSION,
      cwd: resolve("/tmp/project"),
      mcpServers: [],
    });
    const result = await session.runTurn({ prompt: "go" });
    expect(continuation).not.toHaveBeenCalled();
    expect(result.text).toBe("new");
    // The context snapshot only: the turn's own counts are unknown.
    expect(result.usage).toMatchObject({ contextTokens: 9_240, inputTokens: 0, outputTokens: 0 });
    await session.close();
  });

  it("rejects a missing session with session_not_found and opens nothing in its place", async () => {
    const hermes = fakeHermes({ missing: true });
    await expect(open(hermes, { resumeSessionId: "local-gone0000" })).rejects.toMatchObject({
      code: "session_not_found",
      sessionId: "local-gone0000",
    });
    expect(hermes.method("session/new")).toHaveLength(0);
  });

  it("applies model, effort, service tier and mode before the first turn", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, {
      model: "openai-codex:gpt-5.5",
      effort: "low",
      serviceTier: "fast",
      mode: "accept_edits",
    });
    expect(hermes.config).toEqual({ effort: "low", tier: "fast", policy: "workspace_session" });
    await session.close();
  });

  it("checks effort and mode before changing anything", async () => {
    const hermes = fakeHermes();
    await expect(open(hermes, { model: "anthropic:claude-haiku-5-5", effort: "huge" })).rejects.toMatchObject({
      code: "effort_unavailable",
    });
    expect(hermes.method("session/set_config_option")).toHaveLength(0);
    const other = fakeHermes();
    await expect(open(other, { mode: "plan" as never })).rejects.toMatchObject({ code: "mode_unavailable" });
  });

  it("checks the tier against the model it switched to, and puts the model back", async () => {
    const hermes = fakeHermes();
    await expect(open(hermes, { model: "anthropic:claude-haiku-5-5", serviceTier: "fast" })).rejects.toMatchObject({
      code: "service_tier_unavailable",
    });
    expect(hermes.config.model).toBe("openai-codex:gpt-5.5");
  });

  it.each([
    { name: "pinned to the session", config: { effort: "low" }, after: "low" },
    { name: "followed from the profile", config: {}, after: undefined },
  ])(
    "puts back the effort a resumed session had, $name, when Hermes refuses the tier it is opened with",
    async ({ config, after }) => {
      const hermes = fakeHermes({
        config,
        onRequest: (message, fake) => {
          if (message.params?.configId !== "service_tier") return false;
          fake.fail(message.id, { code: -32603, message: "Internal error", data: { details: "refused" } });
          return true;
        },
      });
      await expect(open(hermes, { resumeSessionId: SESSION, effort: "high", serviceTier: "fast" })).rejects.toThrow(
        "refused",
      );
      expect(hermes.config.effort).toBe(after);
    },
  );

  it("switches to an unlisted model with session/set_model", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes, { model: "openrouter:some/model" });
    expect(hermes.method("session/set_model")[0]?.params).toEqual({
      sessionId: SESSION,
      modelId: "openrouter:some/model",
    });
    await session.close();
  });

  it("rejects when Hermes answers a switch to an unlisted model and keeps the old one", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/set_model") return false;
        fake.respond(message.id, {});
        return true;
      },
    });
    await expect(open(hermes, { model: "openrouter:some/model" })).rejects.toThrow("openrouter:some/model");
  });

  it("asks the session's callback about a model-switch warning, and names a refusal", async () => {
    const card = (message: RpcMessage, fake: FakeHermes) => {
      if (message.method !== "session/set_config_option" || message.params?.configId !== "model") return false;
      fake.ask("perm-1", "session/request_permission", {
        sessionId: SESSION,
        toolCall: { toolCallId: "model-confirm-0123456789ab", title: "Expensive Model Warning", kind: "other" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Switch" },
          { optionId: "deny", kind: "reject_once", name: "Keep" },
        ],
      });
      return true;
    };
    const asked: unknown[] = [];
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (card(message, fake)) return true;
        if (message.id === "perm-1") {
          const outcome = (message.result as { outcome: { optionId?: string } }).outcome;
          const pending = fake.method("session/set_config_option").find((m) => m.params?.configId === "model")!;
          if (outcome.optionId === "deny")
            fake.fail(pending.id, {
              code: -32603,
              message: "Internal error",
              data: { details: "model_switch_cancelled" },
            });
          else fake.respond(pending.id, { configOptions: [] });
          return true;
        }
        return false;
      },
    });
    const error = await open(hermes, {
      model: "anthropic:claude-haiku-5-5",
      onPermissionRequest: async (request) => {
        asked.push(request.toolCall.name);
        return "deny";
      },
    }).catch((e: unknown) => e);
    expect(asked).toEqual(["ModelSwitch"]);
    expect(error).toMatchObject({ code: "model_refused" });
  });

  it("starts the viewer with the profile and --yolo, in mode dont_ask, allowing every approval", async () => {
    const { spawned, args, spawnFn } = fleet({
      onPrompt: (message, fake) => {
        fake.ask("perm-1", "session/request_permission", {
          sessionId: SESSION,
          toolCall: { toolCallId: "perm-check-1", title: "delete: rm -rf build", kind: "execute" },
          options: [
            { optionId: "allow_once", kind: "allow_once" },
            { optionId: "deny", kind: "reject_once" },
          ],
        });
        setTimeout(() => answer("ok")(message, fake), 5);
      },
    });
    const session = await createHermesSession({
      cwd: "/tmp/project",
      spawnFn,
      env: {},
      profile: "work",
      dangerouslySkipPermissions: true,
    });
    expect(args[0]).toEqual(["-p", "work", "--yolo", "acp"]);
    expect(spawned[0]!.config.policy).toBe("session");
    await session.runTurn({ prompt: "go" });
    const reply = spawned[0]!.requests.find((m) => m.id === "perm-1" && m.method === undefined);
    expect(reply?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
    await session.close();
    await expect(
      createHermesSession({ cwd: "/tmp", spawnFn, resumeSessionId: SESSION, dangerouslySkipPermissions: true }),
    ).rejects.toMatchObject({ code: "invalid_options" });
  });
});
