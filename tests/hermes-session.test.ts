import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortError, HermesTurnError, SteerRejectedError, TimeoutError } from "../src/errors.js";
import { createHermesSession, type CreateHermesSessionOptions } from "../src/hermes-session.js";
import type { HermesExec } from "../src/hermes-sessions.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import {
  answer,
  configOptions,
  FORK,
  fakeHermes,
  promptText,
  SESSION,
  slashReply,
  tick,
  type FakeHermes,
  type FakeHermesOptions,
} from "./helpers/fake-hermes.js";

/** A spawnFn that starts a new fake for every process, recording each. */
function fleet(options: FakeHermesOptions = {}) {
  const spawned: FakeHermes[] = [];
  const args: string[][] = [];
  const spawnFn = ((_command: string, spawnArgs: readonly string[]) => {
    const hermes = fakeHermes(options);
    spawned.push(hermes);
    args.push([...spawnArgs]);
    return hermes.child;
  }) as never;
  return { spawned, args, spawnFn };
}

/** An exec that deletes whatever it is asked to, recording each call. */
function deleter() {
  const calls: string[][] = [];
  const exec: HermesExec = async (args) => {
    calls.push([...args]);
    const id = args[args.indexOf("delete") + 1];
    return { stdout: `Deleted session '${id}'.\n`, stderr: "", exitCode: 0 };
  };
  return { calls, exec };
}

function open(hermes: FakeHermes, options: Partial<CreateHermesSessionOptions> = {}) {
  return createHermesSession({ cwd: "/tmp/project", spawnFn: hermes.spawnFn, env: { PATH: "/bin" }, ...options });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Hermes session turns", () => {
  it("runs a turn: streams prose, reports the turn's usage and the session id", async () => {
    const hermes = fakeHermes({ onPrompt: answer("hello") });
    const session = await open(hermes);
    const deltas: string[] = [];
    const ids: string[] = [];
    const result = await session.runTurn({
      prompt: "Say hello",
      onAssistantTextDelta: (delta) => deltas.push(delta),
      onSessionId: (id) => ids.push(id),
    });
    expect(result).toEqual({
      text: "hello",
      exitCode: 0,
      sessionId: SESSION,
      // A new session's totals start at zero, so the first turn's are its own.
      usage: {
        contextTokens: 9_240,
        inputTokens: 1200,
        cachedInputTokens: 8000,
        outputTokens: 40,
        model: "openai-codex:gpt-5.5",
        contextWindow: 272_000,
      },
    });
    expect(deltas).toEqual(["hello"]);
    expect(ids).toEqual([SESSION]);
    expect(hermes.method("session/new")[0]?.params).toEqual({ cwd: resolve("/tmp/project"), mcpServers: [] });
    await session.close();
  });

  it("reports each later turn's usage as the difference of Hermes's running totals", async () => {
    let turn = 0;
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        turn += 1;
        answer("ok", turn === 1
          ? { inputTokens: 1000, cachedReadTokens: 4000, outputTokens: 50 }
          : { inputTokens: 1600, cachedReadTokens: 13_000, outputTokens: 90 })(message, fake);
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "one" });
    const second = await session.runTurn({ prompt: "two" });
    expect(second.usage).toMatchObject({ inputTokens: 600, cachedInputTokens: 9000, outputTokens: 40 });
    await session.close();
  });

  it("keeps a slash command's reply, which has no message id, as the turn's text", async () => {
    const hermes = fakeHermes({ onPrompt: slashReply("Available tools (2):\n  file: read_file\n") });
    const session = await open(hermes);
    const result = await session.runTurn({ prompt: "/tools" });
    expect(result.text).toBe("Available tools (2):\n  file: read_file\n");
    await session.close();
  });

  it("leaves a notice without a message id out of a model turn's text", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.update({ content: { text: "Editor MCP tools changed (servers: x); the new tool list applies from the next turn.", type: "text" }, sessionUpdate: "agent_message_chunk" });
        answer("the answer")(message, fake);
      },
    });
    const session = await open(hermes);
    expect((await session.runTurn({ prompt: "go" })).text).toBe("the answer");
    await session.close();
  });

  it("streams agent_thought_chunk to onThinkingDelta without splitting or polluting reply prose", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.update({ content: { text: "Let me check...", type: "text" }, messageId: "m1", sessionUpdate: "agent_thought_chunk" });
        fake.update({ content: { text: "Hello ", type: "text" }, messageId: "m1", sessionUpdate: "agent_message_chunk" });
        fake.update({ content: { text: "still checking", type: "text" }, messageId: "m1", sessionUpdate: "agent_thought_chunk" });
        fake.update({ content: { text: "world", type: "text" }, messageId: "m1", sessionUpdate: "agent_message_chunk" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(hermes);
    const thinking: string[] = [];
    const texts: string[] = [];
    const deltas: string[] = [];
    const result = await session.runTurn({
      prompt: "hi",
      onThinkingDelta: (delta) => thinking.push(delta),
      onAssistantTextDelta: (delta) => deltas.push(delta),
      onAssistantText: (text) => texts.push(text),
    });
    expect(thinking).toEqual(["Let me check...", "still checking"]);
    expect(deltas).toEqual(["Hello ", "world"]);
    expect(texts).toEqual(["Hello world"]);
    expect(result.text).toBe("Hello world");
    await session.close();
  });

  it("reports tools in the shared vocabulary, mapping MCP servers back to their names", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "terminal: ls", kind: "execute" });
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a.txt" } }] });
        fake.update({ sessionUpdate: "tool_call", toolCallId: "tc-2", title: "mcp__editor_glasses_0a1b2c3d__show: {}", kind: "other", rawInput: { x: 1 } });
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "failed" });
        // A permission card's close, never opened as a tool.
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "perm-check-1", status: "completed" });
        answer("done")(message, fake);
      },
    });
    const session = await open(hermes, { mcpServers: [{ type: "http", name: "glasses", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer t" } }] });
    const uses: unknown[] = [];
    const results: unknown[] = [];
    await session.runTurn({ prompt: "go", onToolUse: (use) => uses.push(use), onToolResult: (info) => results.push(info) });
    expect(uses).toEqual([
      { callId: "tc-1", name: "Bash", summary: "ls" },
      { callId: "tc-2", name: "mcp__glasses__show", summary: "{}", input: { x: 1 } },
    ]);
    expect(results).toEqual([
      { callId: "tc-1", content: [{ type: "content", content: { type: "text", text: "a.txt" } }] },
      { callId: "tc-2", content: undefined, isError: true },
    ]);
    expect(hermes.method("session/new")[0]?.params?.mcpServers).toEqual([
      { type: "http", name: "glasses", url: "http://127.0.0.1:1/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ]);
    await session.close();
  });

  it("refuses a second turn while one runs", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes);
    const first = session.runTurn({ prompt: "slow" });
    await tick();
    await expect(session.runTurn({ prompt: "again" })).rejects.toThrow("already has an active turn");
    const prompt = hermes.method("session/prompt")[0]!;
    answer("ok")(prompt, hermes);
    await first;
    await session.close();
  });

  it("rejects a failed turn with Hermes's error text, classified", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.update({ content: { text: "⚠️ Codex token refresh failed: Could not validate your refresh token. Please try signing in again.", type: "text" }, messageId: "m1", sessionUpdate: "agent_message_chunk" });
        fake.fail(message.id, { code: -32603, message: "Internal error", data: { details: "admitted_turn_failed" } });
      },
    });
    const session = await open(hermes);
    const error = await session.runTurn({ prompt: "hi" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HermesTurnError);
    expect(error).toMatchObject({ kind: "auth_required", code: "admitted_turn_failed", retryable: false, sessionId: SESSION });
    expect((error as HermesTurnError).text).toContain("signing in again");
    await session.close();
  });

  it("rejects with turn_outcome_unknown when the viewer exits during a prompt", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "go" });
    await tick();
    hermes.exit();
    await expect(turn).rejects.toMatchObject({ code: "turn_outcome_unknown", retryable: false, sessionId: SESSION });
  });

  it("refuses a bmp image and more than ten images", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes);
    await expect(session.runTurn({ prompt: "look", imagePaths: ["/tmp/a.bmp"] })).rejects.toMatchObject({ code: "unsupported_image" });
    await expect(session.runTurn({ prompt: "look", imagePaths: Array.from({ length: 11 }, (_, i) => `/tmp/${i}.png`) })).rejects.toMatchObject({ code: "too_many_images" });
    await session.close();
  });
});

describe("Hermes session opening", () => {
  it("resumes with session/load, drops the replayed history and reports no usage it can't know", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/load") return false;
        fake.update({ content: { text: "old thought", type: "text" }, messageId: "old", sessionUpdate: "agent_thought_chunk" });
        fake.update({ content: { text: "old reply", type: "text" }, messageId: "old", sessionUpdate: "agent_message_chunk" });
        fake.respond(message.id, { configOptions: [] });
        return true;
      },
      onPrompt: answer("new"),
    });
    const continuation = vi.fn();
    const session = await open(hermes, { resumeSessionId: SESSION, onContinuation: continuation });
    expect(hermes.method("session/load")[0]?.params).toEqual({ sessionId: SESSION, cwd: resolve("/tmp/project"), mcpServers: [] });
    const result = await session.runTurn({ prompt: "go" });
    expect(continuation).not.toHaveBeenCalled();
    expect(result.text).toBe("new");
    // The context snapshot only: the turn's own counts are unknown.
    expect(result.usage).toMatchObject({ contextTokens: 9_240, inputTokens: 0, outputTokens: 0 });
    await session.close();
  });

  it("rejects a missing session with session_not_found and opens nothing in its place", async () => {
    const hermes = fakeHermes({ missing: true });
    await expect(open(hermes, { resumeSessionId: "local-gone0000" })).rejects.toMatchObject({ code: "session_not_found", sessionId: "local-gone0000" });
    expect(hermes.method("session/new")).toHaveLength(0);
  });

  it("applies model, effort, service tier and mode before the first turn", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, { model: "openai-codex:gpt-5.5", effort: "low", serviceTier: "fast", mode: "accept_edits" });
    expect(hermes.config).toEqual({ effort: "low", tier: "fast", policy: "workspace_session" });
    await session.close();
  });

  it("checks effort and mode before changing anything", async () => {
    const hermes = fakeHermes();
    await expect(open(hermes, { model: "anthropic:claude-haiku-5-5", effort: "huge" })).rejects.toMatchObject({ code: "effort_unavailable" });
    expect(hermes.method("session/set_config_option")).toHaveLength(0);
    const other = fakeHermes();
    await expect(open(other, { mode: "plan" })).rejects.toMatchObject({ code: "mode_unavailable" });
  });

  it("checks the tier against the model it switched to, and puts the model back", async () => {
    const hermes = fakeHermes();
    await expect(open(hermes, { model: "anthropic:claude-haiku-5-5", serviceTier: "fast" })).rejects.toMatchObject({ code: "service_tier_unavailable" });
    expect(hermes.config.model).toBe("openai-codex:gpt-5.5");
  });

  it("switches to an unlisted model with session/set_model", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes, { model: "openrouter:some/model" });
    expect(hermes.method("session/set_model")[0]?.params).toEqual({ sessionId: SESSION, modelId: "openrouter:some/model" });
    await session.close();
  });

  it("asks the session's callback about a model-switch warning, and names a refusal", async () => {
    const card = (message: RpcMessage, fake: FakeHermes) => {
      if (message.method !== "session/set_config_option" || message.params?.configId !== "model") return false;
      fake.ask("perm-1", "session/request_permission", {
        sessionId: SESSION,
        toolCall: { toolCallId: "model-confirm-0123456789ab", title: "Expensive Model Warning", kind: "other" },
        options: [{ optionId: "allow_once", kind: "allow_once", name: "Switch" }, { optionId: "deny", kind: "reject_once", name: "Keep" }],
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
          if (outcome.optionId === "deny") fake.fail(pending.id, { code: -32603, message: "Internal error", data: { details: "model_switch_cancelled" } });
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
          options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        });
        setTimeout(() => answer("ok")(message, fake), 5);
      },
    });
    const session = await createHermesSession({ cwd: "/tmp/project", spawnFn, env: {}, profile: "work", dangerouslySkipPermissions: true });
    expect(args[0]).toEqual(["-p", "work", "--yolo", "acp"]);
    expect(spawned[0]!.config.policy).toBe("session");
    await session.runTurn({ prompt: "go" });
    const reply = spawned[0]!.requests.find((m) => m.id === "perm-1" && m.method === undefined);
    expect(reply?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
    await session.close();
    await expect(createHermesSession({ cwd: "/tmp", spawnFn, resumeSessionId: SESSION, dangerouslySkipPermissions: true })).rejects.toMatchObject({ code: "invalid_options" });
  });
});

describe("Hermes permissions and questions", () => {
  const editCard = {
    sessionId: SESSION,
    toolCall: {
      toolCallId: "edit-approval-1",
      title: "Approve edit: /tmp/project/a.ts",
      kind: "edit",
      content: [{ type: "diff", path: "/tmp/project/a.ts", oldText: "a", newText: "b" }],
      rawInput: { tool: "patch", arguments: { path: "/tmp/project/a.ts" } },
    },
    options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }, { optionId: "deny", kind: "reject_once", name: "Deny" }],
  };

  it("asks the turn's callback with the paths, and declines without one", async () => {
    let asks = 0;
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        asks += 1;
        fake.ask(`perm-${asks}`, "session/request_permission", editCard);
        setTimeout(() => answer("ok")(message, fake), 5);
      },
    });
    const session = await open(hermes);
    const requests: unknown[] = [];
    await session.runTurn({
      prompt: "edit",
      onPermissionRequest: async (request) => {
        requests.push(request);
        return "allow_once";
      },
    });
    expect(requests[0]).toMatchObject({ kind: "approval", paths: ["/tmp/project/a.ts"], toolCall: { name: "Edit", summary: "Approve edit: /tmp/project/a.ts", input: { tool: "patch" } } });
    await session.runTurn({ prompt: "edit again" });
    const answers = hermes.requests.filter((m) => m.method === undefined && typeof m.id === "string").map((m) => m.result);
    expect(answers).toEqual([
      { outcome: { outcome: "selected", optionId: "allow_once" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
    ]);
    await session.close();
  });

  it("hands a question to onMcpElicitation as a form from server hermes", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.ask("q-1", "elicitation/create", {
          sessionId: SESSION,
          mode: "form",
          message: "Which file?",
          requestedSchema: { type: "object", properties: { answer: { type: "string", enum: ["a", "b"] } }, required: ["answer"] },
        });
        setTimeout(() => answer("ok")(message, fake), 5);
      },
    });
    const session = await open(hermes);
    const seen: unknown[] = [];
    await session.runTurn({
      prompt: "ask",
      onMcpElicitation: async (request) => {
        seen.push(request);
        return { action: "accept", content: { answer: "a" } };
      },
    });
    expect(seen[0]).toMatchObject({ serverName: "hermes", mode: "form", message: "Which file?" });
    expect(hermes.requests.find((m) => m.id === "q-1" && m.method === undefined)?.result).toEqual({ action: "accept", content: { answer: "a" } });
    await session.close();
  });
});

describe("Hermes turn settings", () => {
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
    expect(sets).toEqual([["reasoning_effort", "high"], ["reasoning_effort", "default"]]);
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
    await expect(noTier.runTurn({ prompt: "go", model: "openai-codex:gpt-5.5", serviceTier: "fast" })).rejects.toMatchObject({ code: "override_unrestorable" });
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
    expect(sets).toEqual([["edit_approval_policy", "session"], ["edit_approval_policy", "ask"]]);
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
    await expect(session.runTurn({ prompt: "go", effort: "high" })).rejects.toMatchObject({ code: "override_unrestorable" });
    await session.close();
  });

  it("puts a turn's mode back only after a cancelled prompt answered, which Hermes requires", async () => {
    let answered = false;
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method === "session/set_config_option" && message.params?.configId === "edit_approval_policy" && message.params.value === "ask") {
          // Hermes refuses a mode change while a prompt runs.
          if (!answered) {
            fake.fail(message.id, { code: -32603, message: "Mode changes apply when the session is idle; try again after this turn." });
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
          fake.fail(message.id, { code: -32603, message: "Internal error", data: { details: "model_switch_cancelled" } });
          return true;
        }
        return false;
      },
      onPrompt: (message, fake) => {
        turn += 1;
        answer("ok", turn === 1
          ? { inputTokens: 100, cachedReadTokens: 9000, outputTokens: 10 }
          : { inputTokens: 200, cachedReadTokens: 18_000, outputTokens: 20 })(message, fake);
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "one" });
    await expect(session.runTurn({ prompt: "two", model: "anthropic:claude-haiku-5-5" })).rejects.toMatchObject({ code: "model_refused" });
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
        fake.update({ content: { text: "Hermes v0.23.6", type: "text" }, sessionUpdate: "agent_message_chunk" }, message.params?.sessionId as string);
        fake.respond(message.id, { stopReason: "end_turn", usage: { inputTokens: 1000, cachedReadTokens: 8000, outputTokens: 50, totalTokens: 9050 } });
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
        answer("ok", turn === 1
          ? { inputTokens: 1000, cachedReadTokens: 8000, outputTokens: 50 }
          : { inputTokens: 2000, cachedReadTokens: 9000, outputTokens: 70 })(message, fake);
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "one" });
    const second = await session.runTurn({ prompt: "two", effort: "high" });
    expect(second.usage).toMatchObject({ inputTokens: 2000, cachedInputTokens: 9000, outputTokens: 70 });
    await session.close();
  });
});

describe("Hermes interrupts and steering", () => {
  it("starts nothing for an already-aborted open", async () => {
    const { spawned, spawnFn } = fleet();
    const controller = new AbortController();
    controller.abort();
    await expect(createHermesSession({ cwd: "/tmp", spawnFn, env: {}, signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
    expect(spawned).toHaveLength(0);
  });

  it("cancels a running prompt when the session closes, and waits for Hermes to answer", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "go" }).catch((error: unknown) => error);
    await tick();
    const closing = session.close();
    await vi.waitFor(() => expect(hermes.method("session/cancel")).toHaveLength(1));
    // The viewer waits for Hermes to answer the cancel before it stops.
    expect(hermes.child.kill).not.toHaveBeenCalled();
    hermes.respond(hermes.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
    await closing;
    expect(hermes.child.kill).toHaveBeenCalled();
    expect(await turn).toMatchObject({ code: "session_closed" });
  });

  it("keeps turn_outcome_unknown over the abort when the gateway drops during a cancel", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        fake.fail(fake.method("session/prompt")[0]!.id, { code: -32603, message: "Gateway disconnected; turn outcome is unknown. Resume the session" });
        return true;
      },
    });
    const session = await open(hermes);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    await tick();
    controller.abort();
    await expect(turn).rejects.toMatchObject({ code: "turn_outcome_unknown", sessionId: SESSION });
    await session.close();
  });

  it("gives up on a steer whose cancel goes unanswered", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes, { interruptGraceMs: 20 });
    const turn = session.runTurn({ prompt: "go" });
    await tick();
    await session.steer({ prompt: "instead" });
    await expect(turn).rejects.toMatchObject({ code: "cancel_unconfirmed" });
  });

  it("takes a steer to a slash command's reply as the turn's text", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        fake.update({ content: { text: "partial", type: "text" }, messageId: "m0", sessionUpdate: "agent_message_chunk" });
        fake.respond(fake.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
        return true;
      },
      onPrompt: (message, fake) => {
        if (promptText(message) === "/help") slashReply("Available commands:\n  /help\n")(message, fake);
      },
    });
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "write a story" });
    await tick();
    await session.steer({ prompt: "/help" });
    expect((await turn).text).toBe("Available commands:\n  /help\n");
    await session.close();
  });

  it("cancels on abort and rejects with AbortError once Hermes answers", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        const prompt = fake.method("session/prompt")[0]!;
        fake.respond(prompt.id, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(hermes);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    await tick();
    controller.abort();
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(hermes.method("session/cancel")).toHaveLength(1);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("stops the viewer and rejects with cancel_unconfirmed when the cancel goes unanswered", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes, { interruptGraceMs: 20 });
    const turn = session.runTurn({ prompt: "go", timeoutMs: 5 });
    await expect(turn).rejects.toMatchObject({ code: "cancel_unconfirmed", sessionId: SESSION });
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("steers by cancelling the prompt and sending the new text in the same turn", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        const prompt = fake.method("session/prompt")[0]!;
        fake.update({ content: { text: "partial", type: "text" }, messageId: "m0", sessionUpdate: "agent_message_chunk" });
        fake.respond(prompt.id, { stopReason: "cancelled" });
        return true;
      },
      onPrompt: (message, fake) => {
        if (promptText(message) === "do it in French") answer("bonjour")(message, fake);
      },
    });
    const session = await open(hermes);
    const turn = session.runTurn({ prompt: "say hello" });
    await tick();
    await session.steer({ prompt: "do it in French" });
    const result = await turn;
    expect(result.text).toBe("bonjour");
    expect(hermes.method("session/prompt").map(promptText)).toEqual(["say hello", "do it in French"]);
    await expect(session.steer({ prompt: "late" })).rejects.toBeInstanceOf(SteerRejectedError);
    await session.close();
  });
});

describe("Hermes continuations", () => {
  it("hands output with no turn open to onContinuation, which ends after quiet with nothing pending", async () => {
    const hermes = fakeHermes({ onPrompt: answer("turn reply") });
    const ends: unknown[] = [];
    const texts: string[] = [];
    const session = await open(hermes, {
      replyQuietMs: 20,
      onContinuation: () => ({ onAssistantText: (text) => texts.push(text), onEnd: (outcome) => ends.push(outcome) }),
    });
    hermes.update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "process: wait", kind: "execute" });
    hermes.update({ content: { text: "The build finished.", type: "text" }, messageId: "bg", sessionUpdate: "agent_message_chunk" });
    // The next turn waits for the continuation, which a running tool holds open.
    const turn = session.runTurn({ prompt: "next" });
    await new Promise((done) => setTimeout(done, 50));
    expect(ends).toHaveLength(0);
    expect(hermes.method("session/prompt")).toHaveLength(0);
    hermes.update({ sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed" });
    expect((await turn).text).toBe("turn reply");
    expect(texts).toEqual(["The build finished."]);
    expect(ends).toEqual([{ result: { text: "The build finished.", exitCode: 0, sessionId: SESSION } }]);
    await session.close();
  });

  it("hands an inter-turn agent_thought_chunk to onContinuation and streams it to onThinkingDelta", async () => {
    const hermes = fakeHermes({ onPrompt: answer("turn reply") });
    const thinking: string[] = [];
    const ends: unknown[] = [];
    const session = await open(hermes, {
      replyQuietMs: 15,
      onContinuation: () => ({
        onThinkingDelta: (delta) => thinking.push(delta),
        onEnd: (outcome) => ends.push(outcome),
      }),
    });
    hermes.update({ content: { text: "checking background task", type: "text" }, messageId: "bg", sessionUpdate: "agent_thought_chunk" });
    await vi.waitFor(() => expect(ends).toHaveLength(1));
    expect(thinking).toEqual(["checking background task"]);
    await session.close();
  });

  it("lets a turn waiting on a continuation stop on its own signal or deadline", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, { replyQuietMs: 10, onContinuation: () => ({}) });
    hermes.update({ sessionUpdate: "tool_call", toolCallId: "bg-1", title: "process: wait" });
    await tick();
    await expect(session.runTurn({ prompt: "next", timeoutMs: 20 })).rejects.toBeInstanceOf(TimeoutError);
    const controller = new AbortController();
    const waiting = session.runTurn({ prompt: "next", signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(AbortError);
    expect(hermes.method("session/prompt")).toHaveLength(0);
    hermes.update({ sessionUpdate: "tool_call_update", toolCallId: "bg-1", status: "completed" });
    expect((await session.runTurn({ prompt: "now" })).text).toBe("ok");
    await session.close();
  });

  it("declines an approval with no turn open unless continuations are taken", async () => {
    const asked = vi.fn(async () => "allow_once");
    const hermes = fakeHermes();
    const session = await open(hermes, { onPermissionRequest: asked });
    hermes.ask("perm-bg", "session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "perm-check-9", title: "delete: rm -rf x", kind: "execute" },
      options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    });
    await vi.waitFor(() => expect(hermes.requests.some((m) => m.id === "perm-bg" && m.method === undefined)).toBe(true));
    expect(asked).not.toHaveBeenCalled();
    expect(hermes.requests.find((m) => m.id === "perm-bg" && m.method === undefined)?.result).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    await session.close();
  });

  it("asks the session, not the next turn, about a model switch made to put settings back", async () => {
    const sessionAsked: string[] = [];
    const turnAsked: string[] = [];
    let switches = 0;
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method === "session/set_config_option" && message.params?.configId === "model") {
          switches += 1;
          if (switches === 2) {
            // Putting the model back raises a warning card.
            fake.ask("perm-restore", "session/request_permission", {
              sessionId: SESSION,
              toolCall: { toolCallId: "model-confirm-aaaaaaaaaaaa", title: "Expensive Model Warning" },
              options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
            });
            fake.config.model = message.params.value as string;
            fake.respond(message.id, { configOptions: configOptions(fake.config) });
            return true;
          }
        }
        return false;
      },
      onPrompt: answer("ok"),
    });
    const session = await open(hermes, { onPermissionRequest: async (request) => (sessionAsked.push(request.toolCall.name), "allow_once") });
    await session.runTurn({ prompt: "one", model: "anthropic:claude-haiku-5-5" });
    await session.runTurn({ prompt: "two", onPermissionRequest: async (request) => (turnAsked.push(request.toolCall.name), "deny") });
    expect(sessionAsked).toEqual(["ModelSwitch"]);
    expect(turnAsked).toEqual([]);
    await session.close();
  });

  it("takes background output again once Hermes confirmed a cancel", async () => {
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/cancel") return false;
        fake.respond(fake.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
        return true;
      },
    });
    const started = vi.fn(() => ({}));
    const session = await open(hermes, { replyQuietMs: 10, onContinuation: started });
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal }).catch(() => {});
    await tick();
    controller.abort();
    await turn;
    hermes.update({ content: { text: "The build finished.", type: "text" }, messageId: "bg", sessionUpdate: "agent_message_chunk" });
    await tick();
    expect(started).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("drops output with no turn open when nobody takes continuations", async () => {
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes);
    hermes.update({ content: { text: "stray", type: "text" }, messageId: "bg", sessionUpdate: "agent_message_chunk" });
    expect((await session.runTurn({ prompt: "go" })).text).toBe("ok");
    await session.close();
  });
});

describe("Hermes compaction", () => {
  it("compacts with focus text and reports the context before and after", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        if (promptText(message).startsWith("/compress")) {
          fake.update({ sessionUpdate: "usage_update", used: 2_000, size: 272_000 });
          slashReply("Compressed 40 messages into a summary.\n")(message, fake);
          return;
        }
        answer("ok")(message, fake);
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "go" });
    const events: unknown[] = [];
    const result = await session.compact({
      instructions: "the API decisions",
      onCompactionStart: (info) => events.push(["start", info]),
      onCompaction: (info) => events.push(["done", info]),
    });
    expect(promptText(hermes.method("session/prompt").at(-1)!)).toBe("/compress the API decisions");
    expect(result.text).toBe("");
    expect(events).toEqual([
      ["start", { trigger: "manual" }],
      ["done", { trigger: "manual", preTokens: 9_240, postTokens: 2_000 }],
    ]);
    await session.close();
  });

  it("fails a compaction that compressed nothing, and refuses focus text Hermes reads as options", async () => {
    const hermes = fakeHermes({ onPrompt: slashReply("No changes from compression: 4 messages (~900 tokens).\n") });
    const session = await open(hermes);
    const failed = vi.fn();
    await expect(session.compact({ onCompactionFailed: failed })).rejects.toMatchObject({ code: "compaction_failed" });
    expect(failed).toHaveBeenCalledWith({ trigger: "manual", error: "No changes from compression: 4 messages (~900 tokens)." });
    await expect(session.compact({ instructions: "--preview" })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(session.compact({ instructions: "keep decisions --dry-run" })).rejects.toMatchObject({ code: "invalid_request" });
    await session.close();
  });

  it("doesn't report a compaction Hermes cancelled as done", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.update({ content: { text: "Compressing…", type: "text" }, sessionUpdate: "agent_message_chunk" }, message.params?.sessionId as string);
        fake.respond(message.id, { stopReason: "cancelled" });
      },
    });
    const session = await open(hermes);
    const done = vi.fn();
    await expect(session.compact({ onCompaction: done })).rejects.toMatchObject({ stopReason: "cancelled" });
    expect(done).not.toHaveBeenCalled();
    await session.close();
  });

  it("fails a compaction Hermes refuses with an error", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => fake.fail(message.id, { code: -32603, message: "Internal error", data: { details: "nothing_to_compress" } }),
    });
    const session = await open(hermes);
    const failed = vi.fn();
    await expect(session.compact({ onCompactionFailed: failed })).rejects.toMatchObject({ code: "compaction_failed" });
    expect(failed).toHaveBeenCalledWith({ trigger: "manual", error: "nothing_to_compress" });
    await session.close();
  });
});

describe("Hermes forks, ephemeral and isolated sessions", () => {
  it("opens a side fork with session/fork and deletes it by its exact id on close", async () => {
    const { calls, exec } = deleter();
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, { forkSessionId: SESSION, exec, profile: "work" });
    expect(session.sessionId).toBe(FORK);
    expect(hermes.method("session/fork")[0]?.params).toMatchObject({ sessionId: SESSION });
    await session.close();
    expect(calls).toEqual([["-p", "work", "sessions", "delete", FORK, "--yes"]]);
  });

  it("refuses MCP servers whose names read the same to Hermes", async () => {
    await expect(open(fakeHermes(), {
      mcpServers: [{ type: "http", name: "docs-api", url: "http://a" }, { type: "http", name: "docs_api", url: "http://b" }],
    })).rejects.toMatchObject({ code: "invalid_options" });
  });

  it("deletes with the same Hermes it opened with, a relative path resolved against cwd", async () => {
    const seen: string[] = [];
    const { spawnFn } = fleet();
    const spawnWithPath = ((command: string, args: readonly string[], spawnOptions: never) => {
      seen.push(command);
      return (spawnFn as unknown as (c: string, a: readonly string[], o: never) => unknown)(command, args, spawnOptions);
    }) as never;
    const session = await createHermesSession({ cwd: "/tmp/project", spawnFn: spawnWithPath, env: {}, executablePath: "./bin/hermes", ephemeral: true, exec: deleter().exec });
    await session.close();
    expect(seen[0]).toBe(resolve("/tmp/project", "bin/hermes"));
  });

  it("deletes an ephemeral session on close, and refuses one that would resume", async () => {
    const { calls, exec } = deleter();
    const hermes = fakeHermes();
    const session = await open(hermes, { ephemeral: true, exec });
    await session.close();
    expect(calls).toEqual([["sessions", "delete", SESSION, "--yes"]]);
    await expect(open(fakeHermes(), { ephemeral: true, resumeSessionId: SESSION })).rejects.toMatchObject({ code: "invalid_options" });
  });

  it("reports a delete Hermes refused to onDiagnostic without throwing", async () => {
    const notes: string[] = [];
    const exec: HermesExec = async () => ({ stdout: "Cannot delete session 'x': boom\n", stderr: "", exitCode: 1 });
    const session = await open(fakeHermes(), { ephemeral: true, exec, onDiagnostic: (message) => notes.push(message) });
    await session.close();
    expect(notes[0]).toContain(SESSION);
  });

  it("needs a profile for an isolated run, and refuses one whose profile offers tools", async () => {
    await expect(open(fakeHermes(), { isolated: true })).rejects.toMatchObject({ code: "isolated_unsupported" });
    const { calls, exec } = deleter();
    const hermes = fakeHermes({ onPrompt: slashReply("Available tools (1):\n  terminal: terminal\n") });
    await expect(open(hermes, { isolated: true, profile: "bare", exec })).rejects.toMatchObject({ code: "isolated_unsupported" });
    expect(calls).toEqual([["-p", "bare", "sessions", "delete", SESSION, "--yes"]]);
  });

  it("runs an isolated turn on a tool-free profile and fails it on any tool call", async () => {
    const { exec } = deleter();
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        if (promptText(message) === "/tools") {
          slashReply("No tools available.\n")(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "terminal: ls" });
      },
    });
    const session = await open(hermes, { isolated: true, profile: "bare", exec });
    expect(session.cwd).toContain("agent-cli-runner-hermes-");
    await expect(session.runTurn({ prompt: "go" })).rejects.toMatchObject({ code: "tool_used" });
  });
});
