import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HermesTurnError } from "../src/errors.js";
import { answer, fakeHermes, SESSION, slashReply, tick } from "./helpers/fake-hermes.js";
import { open } from "./helpers/hermes-session.js";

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
        answer(
          "ok",
          turn === 1
            ? { inputTokens: 1000, cachedReadTokens: 4000, outputTokens: 50 }
            : { inputTokens: 1600, cachedReadTokens: 13_000, outputTokens: 90 },
        )(message, fake);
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
    expect(result.text).toBe("Available tools (2):\n  file: read_file");
    await session.close();
  });

  it("leaves a notice without a message id out of a model turn's text", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.update({
          content: {
            text: "Editor MCP tools changed (servers: x); the new tool list applies from the next turn.",
            type: "text",
          },
          sessionUpdate: "agent_message_chunk",
        });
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
        fake.update({
          content: { text: "Let me check...", type: "text" },
          messageId: "m1",
          sessionUpdate: "agent_thought_chunk",
        });
        fake.update({
          content: { text: "Hello ", type: "text" },
          messageId: "m1",
          sessionUpdate: "agent_message_chunk",
        });
        fake.update({
          content: { text: "still checking", type: "text" },
          messageId: "m1",
          sessionUpdate: "agent_thought_chunk",
        });
        fake.update({
          content: { text: "world", type: "text" },
          messageId: "m1",
          sessionUpdate: "agent_message_chunk",
        });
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
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "a.txt" } }],
        });
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "tc-2",
          title: "mcp__editor_glasses_0a1b2c3d__show: {}",
          kind: "other",
          rawInput: { x: 1 },
        });
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "tc-2", status: "failed" });
        // A permission card's close, never opened as a tool.
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "perm-check-1", status: "completed" });
        answer("done")(message, fake);
      },
    });
    const session = await open(hermes, {
      mcpServers: [
        { type: "http", name: "glasses", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer t" } },
      ],
    });
    const uses: unknown[] = [];
    const results: unknown[] = [];
    await session.runTurn({
      prompt: "go",
      onToolUse: (use) => uses.push(use),
      onToolResult: (info) => results.push(info),
    });
    expect(uses).toEqual([
      { callId: "tc-1", name: "Bash", summary: "ls" },
      { callId: "tc-2", name: "mcp__glasses__show", summary: "{}", input: { x: 1 } },
    ]);
    expect(results).toEqual([
      { callId: "tc-1", content: [{ type: "content", content: { type: "text", text: "a.txt" } }] },
      { callId: "tc-2", content: undefined, isError: true },
    ]);
    expect(hermes.method("session/new")[0]?.params?.mcpServers).toEqual([
      {
        type: "http",
        name: "glasses",
        url: "http://127.0.0.1:1/mcp",
        headers: [{ name: "Authorization", value: "Bearer t" }],
      },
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
        fake.update({
          content: {
            text: "⚠️ Codex token refresh failed: Could not validate your refresh token. Please try signing in again.",
            type: "text",
          },
          messageId: "m1",
          sessionUpdate: "agent_message_chunk",
        });
        fake.fail(message.id, { code: -32603, message: "Internal error", data: { details: "admitted_turn_failed" } });
      },
    });
    const session = await open(hermes);
    const error = await session.runTurn({ prompt: "hi" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HermesTurnError);
    expect(error).toMatchObject({
      kind: "auth_required",
      code: "admitted_turn_failed",
      retryable: false,
      sessionId: SESSION,
    });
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

  it("refuses a bmp image and more than ten images before anything changes", async () => {
    const hermes = fakeHermes();
    const session = await open(hermes);
    const onSessionId = vi.fn();
    await expect(
      session.runTurn({ prompt: "look", model: "anthropic:claude-haiku-5-5", imagePaths: ["/tmp/a.bmp"], onSessionId }),
    ).rejects.toMatchObject({ code: "unsupported_image" });
    await expect(
      session.runTurn({ prompt: "look", imagePaths: Array.from({ length: 11 }, (_, i) => `/tmp/${i}.png`) }),
    ).rejects.toMatchObject({ code: "too_many_images" });
    expect(onSessionId).not.toHaveBeenCalled();
    expect(hermes.method("session/set_config_option")).toHaveLength(0);
    await session.close();
  });
});
