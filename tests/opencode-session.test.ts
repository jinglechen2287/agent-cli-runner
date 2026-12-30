import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortError, SteerRejectedError, TimeoutError } from "../src/errors.js";
import { opencodeSessionKey, opencodeSessions } from "../src/opencode/registry.js";
import { answer, configOptions, fakeOpencode, promptText, SESSION } from "./helpers/fake-opencode.js";
import { open } from "./helpers/opencode-session.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCode session turns", () => {
  it("runs a turn: streams prose, reports usage and the session id", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("hello") });
    const session = await open(opencode);
    const deltas: string[] = [];
    const usage: unknown[] = [];
    const ids: string[] = [];
    const result = await session.runTurn({
      prompt: "Say hello",
      onAssistantTextDelta: (delta) => deltas.push(delta),
      onUsage: (snapshot) => usage.push(snapshot),
      onSessionId: (id) => ids.push(id),
    });
    expect(result).toEqual({
      text: "hello",
      exitCode: 0,
      sessionId: SESSION,
      // The latest request's snapshot, as sent: the prompt's answer totals
      // every request of the turn, which a context meter must not mix in.
      usage: {
        contextTokens: 10_539,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        model: "opencode/big-pickle",
        contextWindow: 200_000,
      },
    });
    expect(deltas).toEqual(["hello"]);
    expect(usage).toEqual([result.usage]);
    expect(ids).toEqual([SESSION]);
    expect(opencode.method("initialize")[0]?.params?.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { compaction: {} },
      _meta: { "opencode/child-session-updates": true },
    });
    await session.close();
    expect(opencode.method("session/close")).toHaveLength(1);
    expect(opencode.method("session/delete")).toHaveLength(0);
  });

  it("flushes a message when a new one starts or a tool runs, and reports tools", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Let me " },
        });
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "look." },
        });
        // OpenCode 2.4.4's pending update already carries the folder, but not the command yet.
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_1",
          name: "shell",
          title: "shell",
          kind: "execute",
          status: "pending",
          rawInput: { cwd: "/tmp/project" },
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_1",
          status: "in_progress",
          title: "ls",
          rawInput: { command: "ls", cwd: "/tmp/project" },
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_1",
          status: "completed",
          rawOutput: { output: "a.txt", metadata: { exit: 0 } },
        });
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m2",
          content: { type: "text", text: "Found " },
        });
        fake.update({
          sessionUpdate: "agent_thought_chunk",
          messageId: "m2:reasoning",
          content: { type: "text", text: "hmm" },
        });
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m3",
          content: { type: "text", text: "a.txt" },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const texts: string[] = [];
    const thinking: string[] = [];
    const uses: unknown[] = [];
    const results: unknown[] = [];
    const result = await session.runTurn({
      prompt: "ls",
      onAssistantText: (text) => texts.push(text),
      onThinkingDelta: (delta) => thinking.push(delta),
      onToolUse: (use) => uses.push(use),
      onToolResult: (info) => results.push(info),
    });
    expect(thinking).toEqual(["hmm"]);
    expect(texts).toEqual(["Let me look.", "Found ", "a.txt"]);
    expect(result.text).toBe("a.txt");
    // A pending update's arguments are never complete: the use waits for the call to start.
    expect(uses).toEqual([
      { callId: "call_1", name: "Bash", summary: "ls", input: { command: "ls", cwd: "/tmp/project" } },
    ]);
    expect(results).toEqual([
      {
        callId: "call_1",
        content: { output: "a.txt", metadata: { exit: 0 } },
        structured: { output: "a.txt", metadata: { exit: 0 } },
      },
    ]);
    await session.close();
  });

  it("builds usage from the prompt's totals when the turn sent no snapshot", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.respond(message.id, {
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 5, cachedReadTokens: 900 },
        });
      },
    });
    const session = await open(opencode);
    const usage: unknown[] = [];
    const result = await session.runTurn({ prompt: "a", onUsage: (snapshot) => usage.push(snapshot) });
    expect(result.usage).toMatchObject({
      contextTokens: 1000,
      inputTokens: 100,
      cachedInputTokens: 900,
      outputTokens: 25,
    });
    expect(usage).toEqual([result.usage]);
    await session.close();
  });

  it("reports no usage for a turn OpenCode gave none, rather than the last turn's", async () => {
    let call = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        call += 1;
        if (call === 1) answer("one")(message, fake);
        else fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    expect((await session.runTurn({ prompt: "a" })).usage).toBeDefined();
    expect((await session.runTurn({ prompt: "b" })).usage).toBeUndefined();
    await session.close();
  });

  it("keeps the streamed text on a typed prompt error", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Half an answer" },
        });
        fake.fail(message.id, { code: -32603, message: "Internal error: 429 Too Many Requests" });
      },
    });
    const session = await open(opencode);
    await expect(session.runTurn({ prompt: "a" })).rejects.toMatchObject({
      kind: "usage_limit",
      text: "Half an answer",
    });
    await session.close();
  });

  it("retires the process after a turn that left a shell command running in the background", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_1",
          name: "shell",
          status: "pending",
          rawInput: {},
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_1",
          status: "in_progress",
          rawInput: { command: "npm run dev" },
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_1",
          status: "completed",
          rawOutput: { output: "Running in the background.", metadata: { status: "running", shellID: "sh_1" } },
        });
        fake.respond(message.id, { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } });
      },
    });
    const session = await open(opencode);
    // Nothing of the end may look like a session that is free again.
    let next: Promise<unknown> | undefined;
    await session.runTurn({
      prompt: "start the dev server",
      onUsage: () => {
        next ??= session.runTurn({ prompt: "next" }).catch((error: { code?: string }) => error.code);
      },
    });
    expect(await next).toBe("closed");
    await vi.waitFor(() => expect(session.closed).toBe(true));
    expect(opencode.method("session/prompt")).toHaveLength(1);
  });

  it("puts the host's instructions before a prompt that starts with a path, and not before a command", async () => {
    const opencode = fakeOpencode({
      onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }),
    });
    const session = await open(opencode, { appendSystemPrompt: "RULES" });
    for (const prompt of ["/Users/me/app.ts crashes", "/compact"]) await session.runTurn({ prompt });
    const [path, command] = opencode.method("session/prompt").map((message) => JSON.stringify(message.params));
    expect(path).toContain("RULES");
    expect(command).not.toContain("RULES");
    await session.close();
  });

  it("prepends the system prompt to every prompt but a slash command", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode, { appendSystemPrompt: "Be brief." });
    await session.runTurn({ prompt: "hi" });
    await session.compact({});
    expect(opencode.method("session/prompt").map(promptText)).toEqual(["Be brief.\n\nhi", "/compact"]);
    await session.close();
  });

  it("refuses a second turn while one runs", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode);
    const first = session.runTurn({ prompt: "one" });
    await expect(session.runTurn({ prompt: "two" })).rejects.toThrow("already has an active turn");
    expect(opencodeSessions.busy(opencodeSessionKey(SESSION, {}))).toBe(true);
    await session.close();
    await expect(first).rejects.toMatchObject({ code: "session_closed" });
    expect(opencodeSessions.busy(opencodeSessionKey(SESSION, {}))).toBe(false);
  });
});

describe("OpenCode steering, cancel and compaction", () => {
  it("steers a running prompt, and refuses when none runs or OpenCode can't", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode);
    await expect(session.steer({ prompt: "x" })).rejects.toBeInstanceOf(SteerRejectedError);
    const turn = session.runTurn({ prompt: "go" });
    await vi.waitFor(() => expect(opencode.method("session/prompt")).toHaveLength(1));
    await session.steer({ prompt: "also this" });
    expect(opencode.method("_session/steering")[0]?.params).toEqual({
      sessionId: SESSION,
      prompt: [{ type: "text", text: "also this" }],
    });
    opencode.respond(opencode.method("session/prompt")[0]!.id, { stopReason: "end_turn" });
    await turn;
    await session.close();

    const refusing = fakeOpencode({
      onRequest(message, fake) {
        if (message.method !== "_session/steering") return false;
        fake.respond(message.id, { outcome: "promptRequired", reason: "noRunningTurn" });
        return true;
      },
    });
    const other = await open(refusing);
    const running = other.runTurn({ prompt: "go" });
    await vi.waitFor(() => expect(refusing.method("session/prompt")).toHaveLength(1));
    await expect(other.steer({ prompt: "x" })).rejects.toThrow("noRunningTurn");
    await other.close();
    await expect(running).rejects.toThrow();

    const unsteerable = fakeOpencode({ steering: false });
    const third = await open(unsteerable);
    const waiting = third.runTurn({ prompt: "go" });
    await vi.waitFor(() => expect(unsteerable.method("session/prompt")).toHaveLength(1));
    await expect(third.steer({ prompt: "x" })).rejects.toThrow("takes no steering");
    await third.close();
    await expect(waiting).rejects.toThrow();
  });

  it("cancels on abort and rejects with AbortError once OpenCode answers", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "count", signal: controller.signal });
    await vi.waitFor(() => expect(opencode.method("session/prompt")).toHaveLength(1));
    controller.abort();
    await vi.waitFor(() => expect(opencode.method("session/cancel")).toHaveLength(1));
    // Trailing output after the cancel is dropped, not taken for stray output.
    opencode.update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "1 2" } });
    opencode.respond(opencode.method("session/prompt")[0]!.id, { stopReason: "cancelled", _meta: {} });
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("closes the session when a cancelled prompt never answers", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode, { interruptGraceMs: 20 });
    const turn = session.runTurn({ prompt: "count", timeoutMs: 10 });
    await expect(turn).rejects.toBeInstanceOf(TimeoutError);
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("compacts with /compact and reports it, unless OpenCode lists no compact command", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
        fake.update({
          sessionUpdate: "compaction_summary_chunk",
          compactionId: "c1",
          content: { type: "text", text: "## Objective" },
        });
        fake.update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
        fake.update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed", summary: [] });
        fake.update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
        fake.respond(message.id, { stopReason: "end_turn", _meta: {} });
      },
    });
    const session = await open(opencode);
    const events: string[] = [];
    const result = await session.compact({
      onCompactionStart: (info) => events.push(`start:${info.trigger}`),
      onCompaction: (info) => events.push(`done:${info.trigger}`),
    });
    expect(result.text).toBe("");
    expect(events).toEqual(["start:manual", "done:manual"]);
    await session.close();

    const plain = fakeOpencode({ commands: ["init"] });
    const other = await open(plain);
    await expect(other.compact({})).rejects.toMatchObject({ code: "compaction_unsupported" });
    await other.close();
  });

  it("forgets the size the context had before a compaction, and reports the one after it", async () => {
    let measured = false;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "usage_update", used: 180_000, size: 200_000 });
        fake.update({ sessionUpdate: "compaction_update", compactionId: `c${message.id}`, status: "in_progress" });
        fake.update({ sessionUpdate: "compaction_update", compactionId: `c${message.id}`, status: "completed" });
        if (measured) fake.update({ sessionUpdate: "usage_update", used: 20_000, size: 200_000 });
        fake.respond(message.id, {
          stopReason: "end_turn",
          usage: { inputTokens: 190_000, outputTokens: 5, totalTokens: 190_005 },
        });
      },
    });
    const session = await open(opencode);
    expect((await session.runTurn({ prompt: "one" })).usage).toBeUndefined();
    measured = true;
    expect((await session.runTurn({ prompt: "two" })).usage).toMatchObject({ contextTokens: 20_000 });
    await session.close();
  });

  it("rejects a compaction OpenCode reports as failed, and reports an automatic one that failed", async () => {
    let call = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        call += 1;
        fake.update({ sessionUpdate: "compaction_update", compactionId: `c${call}`, status: "in_progress" });
        fake.update({
          sessionUpdate: "compaction_update",
          compactionId: `c${call}`,
          status: "failed",
          error: "Nothing to compact yet",
        });
        if (call === 2)
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m",
            content: { type: "text", text: "still here" },
          });
        fake.respond(message.id, { stopReason: "end_turn", _meta: {} });
      },
    });
    const session = await open(opencode);
    const failures: unknown[] = [];
    await expect(session.compact({ onCompactionFailed: (info) => failures.push(info) })).rejects.toMatchObject({
      code: "compaction_failed",
    });
    const result = await session.runTurn({ prompt: "go on", onCompactionFailed: (info) => failures.push(info) });
    expect(result.text).toBe("still here");
    expect(failures).toEqual([
      { trigger: "manual", error: "Nothing to compact yet" },
      { trigger: "auto", error: "Nothing to compact yet" },
    ]);
    await session.close();
  });

  it("stops waiting for the command list on the compaction's own signal or timeout", async () => {
    const opencode = fakeOpencode({
      onRequest(message, fake) {
        if (message.method !== "session/new") return false;
        fake.respond(message.id, { sessionId: SESSION, configOptions: configOptions() });
        return true;
      },
    });
    const session = await open(opencode);
    await expect(session.compact({ signal: AbortSignal.abort() })).rejects.toBeInstanceOf(AbortError);
    await expect(session.compact({ timeoutMs: 10 })).rejects.toBeInstanceOf(TimeoutError);
    expect(opencode.method("session/prompt")).toHaveLength(0);
    await session.close();
  });

  it("waits for the command list OpenCode sends after the session opens", async () => {
    const opencode = fakeOpencode({
      onRequest(message, fake) {
        if (message.method !== "session/new") return false;
        fake.respond(message.id, { sessionId: SESSION, configOptions: [] });
        setTimeout(
          () => fake.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] }),
          20,
        );
        return true;
      },
      onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }),
    });
    const session = await open(opencode);
    await expect(session.compact({})).resolves.toMatchObject({ exitCode: 0 });
    expect(promptText(opencode.method("session/prompt")[0]!)).toBe("/compact");
    await session.close();
  });
});
