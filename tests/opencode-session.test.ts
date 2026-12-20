import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortError, OpencodeTurnError, SteerRejectedError, TimeoutError } from "../src/errors.js";
import { createOpencodeSession, opencodeSessionBusy, type CreateOpencodeSessionOptions } from "../src/opencode-session.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { answer, CHILD, FORK, fakeOpencode, SESSION, tick, type FakeOpencode, type FakeOpencodeOptions } from "./helpers/fake-opencode.js";

function open(opencode: FakeOpencode, options: Partial<CreateOpencodeSessionOptions> = {}) {
  return createOpencodeSession({ cwd: "/tmp/project", spawnFn: opencode.spawnFn, env: { PATH: "/bin" }, ...options });
}

/** A spawnFn that starts a new fake for every process, recording each. */
function fleet(options: FakeOpencodeOptions = {}) {
  const spawned: FakeOpencode[] = [];
  const envs: Array<Record<string, string>> = [];
  const spawnFn = ((_command: string, _args: readonly string[], spawnOptions: { env?: Record<string, string> }) => {
    const opencode = fakeOpencode(options);
    spawned.push(opencode);
    envs.push(spawnOptions.env ?? {});
    return opencode.child;
  }) as never;
  return { spawned, envs, spawnFn };
}

const promptText = (message: RpcMessage) =>
  ((message.params?.prompt as Array<{ text?: string }>)[0]?.text) ?? "";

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
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Let me " } });
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "look." } });
        // OpenCode 2.4.4's pending update already carries the folder, but not the command yet.
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_1", name: "shell", title: "shell", kind: "execute", status: "pending", rawInput: { cwd: "/tmp/project" } });
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "in_progress", title: "ls", rawInput: { command: "ls", cwd: "/tmp/project" } });
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", rawOutput: { output: "a.txt", metadata: { exit: 0 } } });
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Found " } });
        fake.update({ sessionUpdate: "agent_thought_chunk", messageId: "m2:reasoning", content: { type: "text", text: "hmm" } });
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m3", content: { type: "text", text: "a.txt" } });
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
    expect(uses).toEqual([{ callId: "call_1", name: "Bash", summary: "ls", input: { command: "ls", cwd: "/tmp/project" } }]);
    expect(results).toEqual([{
      callId: "call_1",
      content: { output: "a.txt", metadata: { exit: 0 } },
      structured: { output: "a.txt", metadata: { exit: 0 } },
    }]);
    await session.close();
  });

  it("builds usage from the prompt's totals when the turn sent no snapshot", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.respond(message.id, { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, thoughtTokens: 5, cachedReadTokens: 900 } });
      },
    });
    const session = await open(opencode);
    const usage: unknown[] = [];
    const result = await session.runTurn({ prompt: "a", onUsage: (snapshot) => usage.push(snapshot) });
    expect(result.usage).toMatchObject({ contextTokens: 1000, inputTokens: 100, cachedInputTokens: 900, outputTokens: 25 });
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
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Half an answer" } });
        fake.fail(message.id, { code: -32603, message: "Internal error: 429 Too Many Requests" });
      },
    });
    const session = await open(opencode);
    await expect(session.runTurn({ prompt: "a" })).rejects.toMatchObject({ kind: "usage_limit", text: "Half an answer" });
    await session.close();
  });

  it("retires the process after a turn that left a shell command running in the background", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_1", name: "shell", status: "pending", rawInput: {} });
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "in_progress", rawInput: { command: "npm run dev" } });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_1",
          status: "completed",
          rawOutput: { output: "Running in the background.", metadata: { status: "running", shellID: "sh_1" } },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    await session.runTurn({ prompt: "start the dev server" });
    await vi.waitFor(() => expect(session.closed).toBe(true));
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
    expect(opencodeSessionBusy(SESSION)).toBe(true);
    await session.close();
    await expect(first).rejects.toMatchObject({ code: "session_closed" });
    expect(opencodeSessionBusy(SESSION)).toBe(false);
  });
});

describe("OpenCode session settings", () => {
  it("applies the session's model and effort, and a turn's own only for that turn", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode, { model: "opencode/deepseek-v4.1-flash-free", effort: "high" });
    const sets = () => opencode.method("session/set_config_option").map((message) => [message.params?.configId, message.params?.value]);
    expect(sets()).toEqual([["model", "opencode/deepseek-v4.1-flash-free"], ["effort", "high"]]);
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
    await expect(session.runTurn({ prompt: "a", model: "opencode/deepseek-v4.1-flash-free", effort: "ultra" }))
      .rejects.toMatchObject({ kind: "invalid_request", code: "effort_unavailable" });
    const sets = opencode.method("session/set_config_option").map((message) => message.params?.value);
    expect(sets).toEqual(["opencode/deepseek-v4.1-flash-free", "opencode/big-pickle"]);
    expect(opencode.method("session/prompt")).toHaveLength(0);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("puts back an effort a model switch reset when a later setting fails", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode, { model: "opencode/deepseek-v4.1-flash-free", effort: "high" });
    await expect(session.runTurn({ prompt: "a", model: "opencode/big-pickle", effort: "max" }))
      .rejects.toMatchObject({ code: "effort_unavailable" });
    const sets = opencode.method("session/set_config_option").map((message) => [message.params?.configId, message.params?.value]);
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

  it("rejects an unlisted model or mode before sending anything", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("ok") });
    const session = await open(opencode);
    await expect(session.runTurn({ prompt: "a", model: "openai/gpt-9" })).rejects.toMatchObject({ code: "model_unavailable" });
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

describe("OpenCode steering, cancel and compaction", () => {
  it("steers a running prompt, and refuses when none runs or OpenCode can't", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode);
    await expect(session.steer({ prompt: "x" })).rejects.toBeInstanceOf(SteerRejectedError);
    const turn = session.runTurn({ prompt: "go" });
    await vi.waitFor(() => expect(opencode.method("session/prompt")).toHaveLength(1));
    await session.steer({ prompt: "also this" });
    expect(opencode.method("_session/steering")[0]?.params).toEqual({ sessionId: SESSION, prompt: [{ type: "text", text: "also this" }] });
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
        fake.update({ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "## Objective" } });
        fake.update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed", summary: [] });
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

  it("rejects a compaction OpenCode reports as failed, and reports an automatic one that failed", async () => {
    let call = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        call += 1;
        fake.update({ sessionUpdate: "compaction_update", compactionId: `c${call}`, status: "in_progress" });
        fake.update({ sessionUpdate: "compaction_update", compactionId: `c${call}`, status: "failed", error: "Nothing to compact yet" });
        if (call === 2) fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "still here" } });
        fake.respond(message.id, { stopReason: "end_turn", _meta: {} });
      },
    });
    const session = await open(opencode);
    const failures: unknown[] = [];
    await expect(session.compact({ onCompactionFailed: (info) => failures.push(info) }))
      .rejects.toMatchObject({ code: "compaction_failed" });
    const result = await session.runTurn({ prompt: "go on", onCompactionFailed: (info) => failures.push(info) });
    expect(result.text).toBe("still here");
    expect(failures).toEqual([
      { trigger: "manual", error: "Nothing to compact yet" },
      { trigger: "auto", error: "Nothing to compact yet" },
    ]);
    await session.close();
  });

  it("waits for the command list OpenCode sends after the session opens", async () => {
    const opencode = fakeOpencode({
      onRequest(message, fake) {
        if (message.method !== "session/new") return false;
        fake.respond(message.id, { sessionId: SESSION, configOptions: [] });
        setTimeout(() => fake.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] }), 20);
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

describe("OpenCode permissions", () => {
  // OpenCode announces the call, then asks about it with a toolCall of its own.
  const ask = (fake: FakeOpencode, sessionId = SESSION) => {
    fake.update({ sessionUpdate: "tool_call", toolCallId: "call_s", name: "shell", title: "shell", kind: "execute", status: "pending", rawInput: {} }, sessionId);
    askOnly(fake, sessionId);
  };
  const askOnly = (fake: FakeOpencode, sessionId = SESSION) => fake.ask(0, "session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "call_s", status: "pending", title: "echo hi > d.txt", kind: "execute", rawInput: { command: "echo hi > d.txt" } },
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "always", kind: "allow_always", name: "Always allow" },
      { optionId: "reject", kind: "reject_once", name: "Reject" },
    ],
  });
  const answerTo = (fake: FakeOpencode) => fake.requests.find((message) => message.id === 0 && message.method === undefined);

  it("writes the mode's rules into the child's config and asks the turn's callback", async () => {
    const { spawned, envs, spawnFn } = fleet({
      onPrompt(message, fake) {
        ask(fake);
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await createOpencodeSession({ cwd: "/tmp/project", spawnFn, env: { PATH: "/bin", OPENCODE: "1" }, permissionMode: "manual" });
    expect(envs[0]!.OPENCODE).toBeUndefined();
    expect(JSON.parse(envs[0]!.OPENCODE_CONFIG_CONTENT!).permissions[0]).toEqual({ action: "*", resource: "*", effect: "ask" });
    const requests: unknown[] = [];
    await session.runTurn({
      prompt: "write",
      onPermissionRequest: async (request) => {
        requests.push(request);
        return "once";
      },
    });
    expect(requests).toMatchObject([{ kind: "approval", toolCall: { name: "Bash", summary: "echo hi > d.txt" } }]);
    expect(answerTo(spawned[0]!)?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    await session.close();
  });

  it("rejects without a callback, and allows once in bypassPermissions mode", async () => {
    const rejecting = fakeOpencode({
      onPrompt(message, fake) {
        ask(fake);
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await open(rejecting);
    await session.runTurn({ prompt: "write" });
    expect(answerTo(rejecting)?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    await session.close();

    const allowing = fakeOpencode({
      onPrompt(message, fake) {
        ask(fake);
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const bypass = await open(allowing, { permissionMode: "bypassPermissions" });
    await bypass.runTurn({ prompt: "write", onPermissionRequest: async () => "reject" });
    expect(answerTo(allowing)?.result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
    await bypass.close();
  });

  it("ends a turn OpenCode stops because a permission was rejected as a normal turn", async () => {
    let prompt: RpcMessage | undefined;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        prompt = message;
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Writing it." } });
        ask(fake);
      },
    });
    const session = await open(opencode);
    try {
      const turn = session.runTurn({ prompt: "write" });
      await vi.waitFor(() => expect(answerTo(opencode)?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } }));
      // OpenCode 2.4.4 answers a rejection by stopping the whole turn.
      opencode.respond(prompt!.id, { stopReason: "cancelled", _meta: {} });
      expect(await turn).toMatchObject({ text: "Writing it.", exitCode: 0 });
    } finally {
      await session.close();
    }
  });

  it("cancels a request whose turn ended before the callback answered", async () => {
    let prompt: RpcMessage | undefined;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        prompt = message;
        ask(fake);
      },
    });
    const session = await open(opencode);
    try {
      let decide: ((answer: string) => void) | undefined;
      const turn = session.runTurn({ prompt: "write", onPermissionRequest: () => new Promise((resolve) => { decide = resolve; }) });
      await vi.waitFor(() => expect(decide).toBeDefined());
      opencode.respond(prompt!.id, { stopReason: "end_turn" });
      await turn;
      decide!("once");
      await vi.waitFor(() => expect(answerTo(opencode)?.result).toEqual({ outcome: { outcome: "cancelled" } }));
    } finally {
      await session.close();
    }
  });

  it("ties a subagent's permission request to the call that started it", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_sub", name: "subagent", status: "pending", rawInput: {} });
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "call_sub", status: "in_progress", rawInput: { agent: "general" } });
        fake.childUpdate({ type: "status", status: "running" });
        fake.childUpdate({
          type: "update",
          update: { sessionUpdate: "tool_call", toolCallId: `${CHILD}:call_w`, name: "write", status: "pending", rawInput: { path: "x.txt" } },
        });
        // OpenCode sends the root session id and names the child in the tool call's meta.
        fake.ask(0, "session/request_permission", {
          sessionId: SESSION,
          toolCall: { toolCallId: `${CHILD}:call_w`, title: "x.txt", kind: "edit", _meta: { "opencode/child-session": { id: CHILD, parentID: SESSION } } },
          options: [{ optionId: "once", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
        });
        fake.childUpdate({ type: "status", status: "completed" });
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const seen: unknown[] = [];
    await session.runTurn({ prompt: "delegate", onPermissionRequest: async (request) => { seen.push(request.toolCall); return "once"; } });
    expect(seen).toMatchObject([{ name: "Write", parentToolCallId: "call_sub" }]);
  });

  it("refuses questions it never declared it could show", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.ask(7, "elicitation/create", { mode: "form", sessionId: SESSION, message: "Questions", requestedSchema: {} });
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 10);
      },
    });
    const session = await open(opencode);
    await session.runTurn({ prompt: "ask me" });
    const reply = opencode.requests.find((message) => message.id === 7 && message.method === undefined);
    expect(reply?.error).toMatchObject({ code: -32601 });
    await session.close();
  });
});

describe("OpenCode subagents", () => {
  const subagentCall = (fake: FakeOpencode) => {
    fake.update({ sessionUpdate: "tool_call", toolCallId: "call_sub", name: "subagent", title: "subagent", kind: "think", status: "pending", rawInput: {} });
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_sub",
      status: "in_progress",
      rawInput: { agent: "general", description: "Read a.txt and report", prompt: "Read a.txt" },
    });
    fake.childUpdate({ type: "status", status: "created" });
    fake.update({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_sub",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD}).` } }],
    });
    fake.childUpdate({ type: "status", status: "running" });
  };

  it("holds the turn while a subagent runs, takes the reply after it, then retires the process", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "I launched it." } });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({
            type: "update",
            update: { sessionUpdate: "tool_call", toolCallId: `${CHILD}:call_r`, name: "read", title: "read", kind: "read", status: "pending", rawInput: { path: "a.txt" } },
          });
          fake.childUpdate({
            type: "update",
            update: { sessionUpdate: "tool_call_update", toolCallId: `${CHILD}:call_r`, status: "completed", rawOutput: { output: "hello" } },
          });
          fake.childUpdate({ type: "update", update: { sessionUpdate: "agent_message_chunk", messageId: "c1", content: { type: "text", text: "child prose" } } });
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "It says hello." } });
        }, 20);
      },
    });
    const session = await open(opencode, { replyQuietMs: 30 });
    const agents: unknown[] = [];
    const uses: unknown[] = [];
    const closed = vi.fn();
    session.onClose(closed);
    const result = await session.runTurn({
      prompt: "delegate",
      onBackgroundAgentUpdate: (info) => agents.push({ status: info.status, parent: info.parentToolCallId, type: info.agentType }),
      onToolUse: (use) => uses.push(use),
    });
    expect(result.text).toBe("It says hello.");
    expect(agents).toEqual([
      { status: "running", parent: "call_sub", type: "general" },
      { status: "completed", parent: "call_sub", type: "general" },
    ]);
    expect(uses).toContainEqual({ callId: `${CHILD}:call_r`, name: "Read", summary: "a.txt", input: { path: "a.txt" }, parentToolCallId: "call_sub" });
    await vi.waitFor(() => expect(session.closed).toBe(true));
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it("ties each child to the call that named it when two launch at once", async () => {
    const OTHER = "ses_dc2268622ffeOtherChild000001";
    const result = (callId: string, child: string) => ({
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${child}).` } }],
    });
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        for (const id of ["call_a", "call_b"]) {
          fake.update({ sessionUpdate: "tool_call", toolCallId: id, name: "subagent", status: "pending", rawInput: {} });
          fake.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress", rawInput: { agent: "general", description: id } });
        }
        // B's child shows up first.
        fake.childUpdate({ childSessionId: OTHER, type: "status", status: "running" });
        fake.childUpdate({ type: "status", status: "running" });
        fake.update(result("call_a", CHILD));
        fake.update(result("call_b", OTHER));
        fake.childUpdate({ childSessionId: OTHER, type: "status", status: "completed" });
        fake.childUpdate({ type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const last = new Map<string, string | undefined>();
    await session.runTurn({ prompt: "two at once", onBackgroundAgentUpdate: (info) => last.set(info.id, info.parentToolCallId) });
    expect(last.get(CHILD)).toBe("call_a");
    expect(last.get(OTHER)).toBe("call_b");
  });

  it("holds a child's tool events until its call is known, then sends them with that call", async () => {
    const OTHER = "ses_dc2268622ffeOtherChild000001";
    const named = (callId: string, child: string) => ({
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${child}).` } }],
    });
    const read = (child: string) => ({
      childSessionId: child,
      type: "update",
      update: { sessionUpdate: "tool_call", toolCallId: `${child}:r`, name: "read", status: "in_progress", rawInput: { path: child } },
    });
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        for (const id of ["call_a", "call_b"]) {
          fake.update({ sessionUpdate: "tool_call", toolCallId: id, name: "subagent", status: "pending", rawInput: {} });
          fake.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress", rawInput: { agent: "general" } });
        }
        // B's child shows up first, and both read before either call names its child.
        fake.childUpdate({ childSessionId: OTHER, type: "status", status: "running" });
        fake.childUpdate({ type: "status", status: "running" });
        fake.childUpdate(read(OTHER));
        fake.childUpdate(read(CHILD));
        fake.update(named("call_a", CHILD));
        fake.update(named("call_b", OTHER));
        fake.childUpdate({ childSessionId: OTHER, type: "status", status: "completed" });
        fake.childUpdate({ type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const parents = new Map<string, string | undefined>();
    await session.runTurn({ prompt: "two at once", onToolUse: (use) => parents.set(use.callId ?? "", use.parentToolCallId) });
    expect(parents.get(`${CHILD}:r`)).toBe("call_a");
    expect(parents.get(`${OTHER}:r`)).toBe("call_b");
    await session.close();
  });

  it("waits for the parent's reply to start after its subagent ends, however long it takes", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => fake.childUpdate({ type: "status", status: "completed" }), 10);
        // The parent is slower to start than replyQuietMs.
        setTimeout(() => fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Done." } }), 80);
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const result = await session.runTurn({ prompt: "delegate" });
    expect(result.text).toBe("Done.");
  });

  it("holds a turn for a child its call named before the child reported in", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_sub", name: "subagent", status: "pending", rawInput: {} });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_sub",
          status: "completed",
          rawInput: { agent: "explore", description: "Look around" },
          content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD}).` } }],
        });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "running" });
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Found it." } });
        }, 20);
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const agents: unknown[] = [];
    const result = await session.runTurn({
      prompt: "delegate",
      onBackgroundAgentUpdate: (info) => agents.push({ status: info.status, type: info.agentType, parent: info.parentToolCallId }),
    });
    expect(result.text).toBe("Found it.");
    expect(agents).toContainEqual({ status: "completed", type: "explore", parent: "call_sub" });
  });

  it("rejects a held turn with subagent_timeout once the subagent hold runs out", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Launching." } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode, { subagentHoldMs: 30 });
    const agents: string[] = [];
    await expect(
      session.runTurn({ prompt: "delegate", onBackgroundAgentUpdate: (info) => agents.push(info.status) }),
    ).rejects.toMatchObject({ name: "OpencodeTurnError", code: "subagent_timeout", text: "Launching." });
    await vi.waitFor(() => expect(session.closed).toBe(true));
    // The subagent stops with the retired process.
    expect(agents).toEqual(["running", "interrupted"]);
  });

  it("resets the subagent hold on child tool and prose progress past subagentHoldMs", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({
            type: "update",
            update: { sessionUpdate: "tool_call", toolCallId: `${CHILD}:call_1`, name: "read", status: "in_progress", rawInput: { path: "a.txt" } },
          });
        }, 25);
        setTimeout(() => {
          fake.childUpdate({
            type: "update",
            update: { sessionUpdate: "agent_thought_chunk", messageId: "c1", content: { type: "text", text: "thinking" } },
          });
        }, 50);
        setTimeout(() => {
          fake.childUpdate({
            type: "update",
            update: { sessionUpdate: "tool_call_update", toolCallId: `${CHILD}:call_1`, status: "completed", rawOutput: { output: "ok" } },
          });
        }, 75);
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "All done." } });
        }, 100);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 55, replyQuietMs: 15 });
    const thinking: string[] = [];
    const result = await session.runTurn({ prompt: "delegate", onThinkingDelta: (delta) => thinking.push(delta) });
    expect(result.text).toBe("All done.");
    expect(thinking).toEqual([]);
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("resets the subagent hold on streaming compaction and a new child's first created status", async () => {
    const SECOND = "ses_dc2268622ffeSecondChild001";
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "update", update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" } });
        }, 25);
        setTimeout(() => {
          fake.childUpdate({ type: "update", update: { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "summary" } } });
        }, 50);
        setTimeout(() => {
          fake.update({ sessionUpdate: "compaction_summary_chunk", compactionId: "p1", content: { type: "text", text: "parent summary" } });
        }, 75);
        setTimeout(() => {
          // A second subagent reports created at 105ms; completion at 140ms is strictly past 75+50ms without the reset and inside 105+50ms with it.
          fake.childUpdate({ childSessionId: SECOND, type: "status", status: "created" });
        }, 105);
        setTimeout(() => {
          fake.childUpdate({ childSessionId: SECOND, type: "status", status: "completed" });
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Done." } });
        }, 140);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 50, replyQuietMs: 15 });
    const result = await session.runTurn({ prompt: "delegate" });
    expect(result.text).toBe("Done.");
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("does not reset the subagent hold on repeated identical status notifications", async () => {
    let ping: ReturnType<typeof setInterval> | undefined;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        ping = setInterval(() => {
          fake.childUpdate({ type: "status", status: "running" });
        }, 15);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 50 });
    try {
      await expect(session.runTurn({ prompt: "delegate" })).rejects.toMatchObject({
        name: "OpencodeTurnError",
        code: "subagent_timeout",
      });
      await vi.waitFor(() => expect(session.closed).toBe(true));
    } finally {
      if (ping) clearInterval(ping);
    }
  });

  it("suspends held-turn timers while awaiting a subagent permission approval", async () => {
    let decide: ((choice: string) => void) | undefined;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.ask(11, "session/request_permission", {
            sessionId: SESSION,
            toolCall: { toolCallId: `${CHILD}:call_w`, title: "x.txt", kind: "edit", _meta: { "opencode/child-session": { id: CHILD, parentID: SESSION } } },
            options: [{ optionId: "once", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
          });
        }, 10);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 40, replyQuietMs: 15 });
    const turn = session.runTurn({
      prompt: "delegate",
      onPermissionRequest: () => new Promise<string>((resolve) => { decide = resolve; }),
    });
    await vi.waitFor(() => expect(decide).toBeDefined());
    // Wait longer than subagentHoldMs while the approval is open.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(session.closed).toBe(false);
    decide!("once");
    await tick();
    opencode.childUpdate({ type: "status", status: "completed" });
    opencode.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Approved and done." } });
    const result = await turn;
    expect(result.text).toBe("Approved and done.");
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("suspends quiet completion while awaiting a parent permission arriving before tool_use", async () => {
    let decide: ((choice: string) => void) | undefined;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Checking" } });
          // Parent asks permission before any tool_call notification puts it into openTools.
          fake.ask(12, "session/request_permission", {
            sessionId: SESSION,
            toolCall: { toolCallId: "call_parent_w", title: "y.txt", kind: "edit" },
            options: [{ optionId: "once", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
          });
        }, 10);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 40, replyQuietMs: 15 });
    const turn = session.runTurn({
      prompt: "delegate",
      onPermissionRequest: () => new Promise<string>((resolve) => { decide = resolve; }),
    });
    await vi.waitFor(() => expect(decide).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(session.closed).toBe(false);
    decide!("once");
    await tick();
    opencode.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: " — finished." } });
    const result = await turn;
    expect(result.text).toBe("Checking — finished.");
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("resumes held-turn timers when OpenCode cancels a pending approval via $/cancel_request", async () => {
    let asked: (() => void) | undefined;
    const sawAsk = new Promise<void>((resolve) => { asked = resolve; });
    let aborted = false;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        queueMicrotask(() => {
          fake.ask(17, "session/request_permission", {
            sessionId: SESSION,
            toolCall: { toolCallId: `${CHILD}:call_w`, title: "x.txt", kind: "edit", _meta: { "opencode/child-session": { id: CHILD, parentID: SESSION } } },
            options: [{ optionId: "once", kind: "allow_once" }],
          });
        });
      },
    });
    const session = await open(opencode, { subagentHoldMs: 500, replyQuietMs: 15 });
    const turn = session.runTurn({
      prompt: "delegate",
      onPermissionRequest: (_request, { signal }) => {
        signal.addEventListener("abort", () => { aborted = true; }, { once: true });
        asked!();
        return new Promise<string>(() => {});
      },
    });
    await sawAsk;
    opencode.notify("$/cancel_request", { requestId: 17 });
    opencode.childUpdate({ type: "status", status: "interrupted" });
    opencode.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Child was interrupted." } });
    const result = await turn;
    expect(result.text).toBe("Child was interrupted.");
    expect(aborted).toBe(true);
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("does not let a short subagentHoldMs reject a completed subagent waiting on the parent reply", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Finished" } });
        }, 10);
        // Arrives past subagentHoldMs (25ms) but inside replyQuietMs (60ms).
        setTimeout(() => {
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: " cleanly." } });
        }, 45);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 25, replyQuietMs: 60 });
    const result = await session.runTurn({ prompt: "delegate" });
    expect(result.text).toBe("Finished cleanly.");
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("times out a held turn when a post-subagent parent tool stalls silently", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Running check." } });
          fake.update({ sessionUpdate: "tool_call", toolCallId: "call_hang", name: "shell", status: "in_progress", rawInput: { command: "sleep 999" } });
        }, 10);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 50, replyQuietMs: 15 });
    await expect(session.runTurn({ prompt: "delegate" })).rejects.toMatchObject({
      name: "OpencodeTurnError",
      code: "subagent_timeout",
      text: "Running check.",
    });
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("stops a held turn on abort and closes the session with its subagents", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const controller = new AbortController();
    const agents: string[] = [];
    const turn = session.runTurn({ prompt: "delegate", signal: controller.signal, onBackgroundAgentUpdate: (info) => agents.push(info.status) });
    await vi.waitFor(() => expect(opencode.method("session/prompt")).toHaveLength(1));
    await tick();
    controller.abort();
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    await vi.waitFor(() => expect(session.closed).toBe(true));
    expect(agents).toEqual(["running", "interrupted"]);
  });

  it("closes the session when OpenCode writes output with no turn open, but not for metadata", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("done") });
    const session = await open(opencode);
    await session.runTurn({ prompt: "a" });
    opencode.update({ sessionUpdate: "session_info_update", title: "Title" });
    opencode.update({ sessionUpdate: "usage_update", used: 1, size: 2 });
    await tick();
    expect(session.closed).toBe(false);
    opencode.update({ sessionUpdate: "agent_message_chunk", messageId: "late", content: { type: "text", text: "late" } });
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("finishes immediately when a resumed session follows up on a prior-process child with no child updates", async () => {
    const OLD_CHILD = "ses_db37d40c5ffeAx1jfwpzg9253V";
    let turns = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        turns += 1;
        if (turns === 1) {
          // Replay both follow-ups (Resume + Stop), including a completed update that replaces rawInput with {}.
          fake.update({ sessionUpdate: "tool_call", toolCallId: "call_resume", name: "subagent", status: "pending", rawInput: {} });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_resume",
            status: "in_progress",
            rawInput: { agent: "general", sessionID: OLD_CHILD, description: "Resume phase 5a1" },
          });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_resume",
            status: "completed",
            rawInput: {},
            content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${OLD_CHILD}).` } }],
          });
          fake.update({ sessionUpdate: "tool_call", toolCallId: "call_stop", name: "subagent", status: "pending", rawInput: {} });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_stop",
            status: "completed",
            rawInput: { agent: "general", sessionID: OLD_CHILD, description: "Stop phase 5a1 subagent" },
            content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${OLD_CHILD}).` } }],
          });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Handed off to a new thread." } });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Next turn works." } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode, { resumeSessionId: SESSION, subagentHoldMs: 500 });
    const first = await session.runTurn({ prompt: "how is it going?" });
    expect(first.text).toBe("Handed off to a new thread.");
    expect(session.closed).toBe(false);
    const second = await session.runTurn({ prompt: "next" });
    expect(second.text).toBe("Next turn works.");
    await session.close();
  });

  it("does not requeue a follow-up call as a provisional parent when correcting an interleaved launch", async () => {
    const OLD_CHILD = "ses_oldChild000001";
    const CHILD_1 = "ses_newChild000001";
    const CHILD_2 = "ses_newChild000002";
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        // Follow-up F and launch L1 both announce pending with empty rawInput.
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_followup", name: "subagent", status: "pending", rawInput: {} });
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_launch_1", name: "subagent", status: "pending", rawInput: {} });
        // L1's child shows up first and provisionally shifts call_followup.
        fake.childUpdate({ childSessionId: CHILD_1, type: "status", status: "running" });
        // Follow-up reveals its existing sessionID, then completes.
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_followup",
          status: "in_progress",
          rawInput: { agent: "general", sessionID: OLD_CHILD, description: "Follow-up" },
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_followup",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${OLD_CHILD}).` } }],
        });
        // L1 completes and corrects CHILD_1's parent from call_followup to call_launch_1.
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_launch_1",
          status: "completed",
          rawInput: { agent: "general", description: "Launch 1" },
          content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD_1}).` } }],
        });
        // Now a second new launch L2 starts; its child's first tool callback must use call_launch_2, never call_followup.
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_launch_2", name: "subagent", status: "pending", rawInput: {} });
        fake.childUpdate({ childSessionId: CHILD_2, type: "status", status: "running" });
        fake.childUpdate({
          childSessionId: CHILD_2,
          type: "update",
          update: { sessionUpdate: "tool_call", toolCallId: `${CHILD_2}:r`, name: "read", status: "in_progress", rawInput: { path: "b.txt" } },
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_launch_2",
          status: "completed",
          rawInput: { agent: "general", description: "Launch 2" },
          content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD_2}).` } }],
        });
        fake.childUpdate({ childSessionId: CHILD_1, type: "status", status: "completed" });
        fake.childUpdate({ childSessionId: CHILD_2, type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const firstParentByTool = new Map<string, string | undefined>();
    await session.runTurn({
      prompt: "interleaved",
      onToolUse: (use) => {
        if (use.callId && !firstParentByTool.has(use.callId)) firstParentByTool.set(use.callId, use.parentToolCallId);
      },
    });
    expect(firstParentByTool.get(`${CHILD_2}:r`)).toBe("call_launch_2");
    await session.close();
  });

  it("reuses a same-process child across two turns, clearing endedAt and keeping its launch parent", async () => {
    let turns = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        turns += 1;
        if (turns === 1) {
          subagentCall(fake);
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Turn 1 done." } });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_followup", name: "subagent", status: "pending", rawInput: {} });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_followup",
          status: "completed",
          rawInput: { agent: "general", sessionID: CHILD, description: "Check one more file" },
          content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD}).` } }],
        });
        fake.childUpdate({ type: "status", status: "running" });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "Turn 2 done." } });
        }, 15);
      },
    });
    const session = await open(opencode, { replyQuietMs: 15 });
    const turn1 = await session.runTurn({ prompt: "start" });
    expect(turn1.text).toBe("Turn 1 done.");
    expect(session.closed).toBe(false);

    const turn2Agents: Array<{ status: string; parent?: string; endedAt?: number }> = [];
    const turn2 = await session.runTurn({
      prompt: "follow up",
      onBackgroundAgentUpdate: (info) => turn2Agents.push({
        status: info.status,
        ...(info.parentToolCallId !== undefined ? { parent: info.parentToolCallId } : {}),
        ...(info.endedAt !== undefined ? { endedAt: info.endedAt } : {}),
      }),
    });
    expect(turn2.text).toBe("Turn 2 done.");
    expect(turn2Agents).toEqual([
      { status: "running", parent: "call_sub" },
      { status: "completed", parent: "call_sub", endedAt: expect.any(Number) },
    ]);
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("clears unresolved subagent calls across turns so turn two links to its own launch", async () => {
    let turns = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        turns += 1;
        if (turns === 1) {
          // A subagent call in turn 1 whose completed result never names a child session.
          fake.update({ sessionUpdate: "tool_call", toolCallId: "call_turn_1", name: "subagent", status: "pending", rawInput: {} });
          fake.update({ sessionUpdate: "tool_call_update", toolCallId: "call_turn_1", status: "completed", content: [{ type: "content", content: { type: "text", text: "Done inline." } }] });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_turn_2", name: "subagent", status: "pending", rawInput: {} });
        fake.childUpdate({ type: "status", status: "running" });
        fake.childUpdate({ type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    await session.runTurn({ prompt: "one" });
    const parents: Array<string | undefined> = [];
    await session.runTurn({ prompt: "two", onBackgroundAgentUpdate: (info) => parents.push(info.parentToolCallId) });
    expect(parents).toEqual(["call_turn_2", "call_turn_2"]);
    await session.close();
  });

  it("unlinks a newly named call before child_update so a concurrent second child does not inherit it", async () => {
    const CHILD_1 = "ses_namedFirst000001";
    const CHILD_2 = "ses_namedSecond00002";
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_a", name: "subagent", status: "pending", rawInput: {} });
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_b", name: "subagent", status: "pending", rawInput: {} });
        // call_a names CHILD_1 before either child emits child_update.
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_a",
          status: "completed",
          rawInput: { agent: "general", description: "A" },
          content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD_1}).` } }],
        });
        // CHILD_2 reports in before call_b completes and before CHILD_1 reports in.
        fake.childUpdate({ childSessionId: CHILD_2, type: "status", status: "running" });
        fake.childUpdate({
          childSessionId: CHILD_2,
          type: "update",
          update: { sessionUpdate: "tool_call", toolCallId: `${CHILD_2}:r`, name: "read", status: "in_progress", rawInput: { path: "x.ts" } },
        });
        fake.childUpdate({ childSessionId: CHILD_1, type: "status", status: "running" });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_b",
          status: "completed",
          rawInput: { agent: "general", description: "B" },
          content: [{ type: "content", content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD_2}).` } }],
        });
        fake.childUpdate({ childSessionId: CHILD_1, type: "status", status: "completed" });
        fake.childUpdate({ childSessionId: CHILD_2, type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const parents = new Map<string, string | undefined>();
    await session.runTurn({
      prompt: "two launches",
      onToolUse: (use) => {
        if (use.callId) parents.set(use.callId, use.parentToolCallId);
      },
    });
    expect(parents.get(`${CHILD_2}:r`)).toBe("call_b");
    await session.close();
  });

  it("reports a diagnostic on subagent_timeout after settling, even if the handler closes the session", async () => {
    const timeoutDiagnostics: string[] = [];
    let session: Awaited<ReturnType<typeof open>> | undefined;
    const stalled = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "Partial reply." } });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.update({ sessionUpdate: "tool_call", toolCallId: "call_parent_hang", name: "shell", status: "in_progress", rawInput: { command: "sleep 999" } });
        }, 5);
      },
    });
    session = await open(stalled, {
      subagentHoldMs: 30,
      onDiagnostic: (msg) => {
        timeoutDiagnostics.push(msg);
        void session?.close();
      },
    });
    await expect(session.runTurn({ prompt: "delegate" })).rejects.toMatchObject({
      name: "OpencodeTurnError",
      code: "subagent_timeout",
      text: "Partial reply.",
    });
    expect(timeoutDiagnostics).toHaveLength(1);
    expect(timeoutDiagnostics[0]).toContain(CHILD);
    expect(timeoutDiagnostics[0]).toContain("call_parent_hang");
  });
});

describe("OpenCode owned sessions", () => {
  it("opens a side fork read-only and deletes it on close", async () => {
    const { spawned, envs, spawnFn } = fleet({ onPrompt: answer("PINEAPPLE") });
    const session = await createOpencodeSession({
      cwd: "/tmp/project",
      spawnFn,
      env: {},
      forkSessionId: SESSION,
      permissionMode: "bypassPermissions",
    });
    expect(session.sessionId).toBe(FORK);
    expect(envs[0]!.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(JSON.parse(envs[0]!.OPENCODE_CONFIG_CONTENT!).policies[0]).toEqual({ action: "tool.use", resource: "*", effect: "deny" });
    const sets = spawned[0]!.method("session/set_config_option").map((message) => [message.params?.configId, message.params?.value]);
    expect(sets).toEqual([["mode", "plan"]]);
    await session.close();
    expect(spawned[0]!.method("session/delete")[0]?.params).toEqual({ sessionId: FORK });
  });

  it("deletes an ephemeral session through a fresh process when its own died", async () => {
    const { spawned, spawnFn } = fleet();
    const notes: string[] = [];
    const session = await createOpencodeSession({ cwd: "/tmp/project", spawnFn, env: {}, ephemeral: true, onDiagnostic: (note) => notes.push(note) });
    spawned[0]!.exit();
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    await vi.waitFor(() => expect(spawned[1]!.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION }));
    await session.close();
    expect(notes).toEqual([]);
  });

  it("retries a delete through a fresh process when its own dies mid-request", async () => {
    let first = true;
    const { spawned, spawnFn } = fleet({
      onRequest(message, fake) {
        if (message.method !== "session/delete" || !first) return false;
        first = false;
        fake.exit();
        return true;
      },
    });
    const session = await createOpencodeSession({ cwd: "/tmp/project", spawnFn, env: {}, ephemeral: true });
    await session.close();
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION });
  });

  it("deletes the session it opened when opening fails afterwards", async () => {
    const opencode = fakeOpencode();
    await expect(open(opencode, { ephemeral: true, model: "openai/gpt-9" })).rejects.toMatchObject({ code: "model_unavailable" });
    expect(opencode.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION });
  });

  it("runs an isolated turn in a temp folder and fails it on any tool call", async () => {
    const opencode = fakeOpencode({
      onPrompt(_message, fake) {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_1", name: "read", title: "read", kind: "read", status: "pending", rawInput: {} });
      },
    });
    const session = await open(opencode, { isolated: true });
    expect(session.cwd).not.toBe("/tmp/project");
    expect(existsSync(session.cwd)).toBe(true);
    await expect(session.runTurn({ prompt: "title" })).rejects.toMatchObject({ code: "tool_used" });
    expect(opencode.method("session/cancel")).toHaveLength(1);
    // Retired with the turn: nothing the process does after counts.
    expect(session.closed).toBe(true);
    await session.close();
    expect(existsSync(session.cwd)).toBe(false);
    expect(opencode.method("session/delete")).toHaveLength(1);
  });

  it("rejects options that cannot go together, and owned sessions OpenCode cannot delete", async () => {
    const opencode = fakeOpencode({ without: ["delete"] });
    await expect(open(opencode, { isolated: true, config: {} })).rejects.toThrow("cannot take config");
    await expect(open(opencode, { forkSessionId: "a", resumeSessionId: "b" })).rejects.toThrow("both resume and fork");
    await expect(open(opencode, { mcpServers: [{ type: "sse", name: "s", url: "https://x" }] }))
      .rejects.toMatchObject({ code: "mcp_sse_unsupported" });
    await expect(open(opencode, { ephemeral: true })).rejects.toMatchObject({ code: "delete_unsupported" });
  });

  it("rejects a timing option setTimeout cannot hold", async () => {
    await expect(open(fakeOpencode(), { subagentHoldMs: 2_147_483_648 })).rejects.toThrow("subagentHoldMs");
  });

  it("opens in an absolute folder", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode, { cwd: "project" });
    expect(opencode.method("session/new")[0]?.params?.cwd).toBe(resolve("project"));
    expect(session.cwd).toBe(resolve("project"));
    await session.close();
  });

  it("counts a turn on any handle open on a session as busy", async () => {
    const first = fakeOpencode({ onPrompt: () => {} });
    const running = await open(first);
    const turn = running.runTurn({ prompt: "busy" });
    turn.catch(() => {});
    const second = await open(fakeOpencode(), { resumeSessionId: SESSION });
    try {
      expect(opencodeSessionBusy(SESSION)).toBe(true);
      await expect(second.runTurn({ prompt: "also" })).rejects.toMatchObject({ code: "session_busy" });
      await second.close();
      expect(opencodeSessionBusy(SESSION)).toBe(true);
    } finally {
      await running.close();
    }
    expect(opencodeSessionBusy(SESSION)).toBe(false);
  });

  it("is closed by the time close() tells a subagent's listener", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_sub", name: "subagent", status: "pending", rawInput: {} });
        fake.childUpdate({ type: "status", status: "running" });
      },
    });
    const session = await open(opencode);
    const seen: Array<[string, boolean]> = [];
    const turn = session.runTurn({ prompt: "delegate", onBackgroundAgentUpdate: (info) => seen.push([info.status, session.closed]) });
    turn.catch(() => {});
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await session.close();
    expect(seen).toEqual([["running", false], ["interrupted", true]]);
  });
});

describe("OpenCode session opening and failures", () => {
  it("resumes a session by id", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("PINEAPPLE") });
    const session = await open(opencode, { resumeSessionId: "ses_old" });
    expect(session.sessionId).toBe("ses_old");
    expect(opencode.method("session/resume")[0]?.params).toMatchObject({ sessionId: "ses_old", cwd: resolve("/tmp/project"), mcpServers: [] });
    await session.close();
  });

  it("refuses an OpenCode that is not 2.x", async () => {
    const opencode = fakeOpencode({ version: "1.19.6" });
    await expect(open(opencode)).rejects.toMatchObject({ kind: "unsupported", code: "unsupported_version" });
  });

  it("classifies a failed prompt and a stop reason other than end_turn", async () => {
    let call = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        call += 1;
        if (call === 1) fake.fail(message.id, { code: -32603, message: "Internal error: 429 Too Many Requests" });
        else fake.respond(message.id, { stopReason: "max_tokens" });
      },
    });
    const session = await open(opencode);
    await expect(session.runTurn({ prompt: "a" })).rejects.toMatchObject({ kind: "usage_limit", retryable: true });
    const stopped = session.runTurn({ prompt: "b" });
    await expect(stopped).rejects.toBeInstanceOf(OpencodeTurnError);
    await expect(stopped).rejects.toMatchObject({ stopReason: "max_tokens" });
    await session.close();
  });

  it("refuses images when OpenCode takes none", async () => {
    const opencode = fakeOpencode({ image: false });
    const session = await open(opencode);
    await expect(session.runTurn({ prompt: "a", imagePaths: ["/tmp/a.png"] })).rejects.toMatchObject({ code: "images_unsupported" });
    await session.close();
  });

  it("fails the running turn when the process exits", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode);
    const turn = session.runTurn({ prompt: "a" });
    await vi.waitFor(() => expect(opencode.method("session/prompt")).toHaveLength(1));
    opencode.exit();
    await expect(turn).rejects.toThrow("exited");
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });
});

it("tracks the same tool id independently in a child and its parent", async () => {
  const opencode = fakeOpencode({
    onPrompt(message, fake) {
      const read = { sessionUpdate: "tool_call", name: "read", toolCallId: "r", status: "completed" };
      fake.update({ ...read, rawInput: { path: "root.ts" } });
      fake.childUpdate({ type: "update", update: { ...read, rawInput: { path: "child.ts" } } });
      fake.childUpdate({ type: "status", status: "completed" });
      fake.respond(message.id, { stopReason: "end_turn" });
    },
  });
  const session = await open(opencode);
  const paths: (string | undefined)[] = [];
  await session.runTurn({ prompt: "read", onToolUse: use => paths.push(use.summary) });
  expect(paths).toEqual(["root.ts", "child.ts"]);
  await session.close();
});

it("refines an execute once using structured result metadata", async () => {
  const session = await open(fakeOpencode({
    onPrompt(message, fake) {
      fake.update({ sessionUpdate: "tool_call", name: "execute", toolCallId: "e", status: "in_progress", rawInput: { code: "ignored" } });
      fake.update({ sessionUpdate: "tool_call_update", toolCallId: "e", status: "completed", rawOutput: { metadata: { toolCalls: [{ tool: "parity.ping" }] } } });
      fake.respond(message.id, { stopReason: "end_turn" });
    },
  }));
  const seen: unknown[] = [];
  await session.runTurn({ prompt: "ping", onToolUse: use => seen.push(use), onToolResult: result => seen.push(result.refinedUse) });
  expect(seen).toMatchObject([{ name: "execute", traceId: 1 }, { name: "mcp__parity__ping", traceId: 1 }]);
  await session.close();
});

it("keeps edit locations across partial updates and adds completed paths", async () => {
  const session = await open(fakeOpencode({
    onPrompt(message, fake) {
      fake.update({ sessionUpdate: "tool_call", name: "patch", toolCallId: "p", status: "pending", locations: [{ path: "first.ts" }] });
      fake.update({ sessionUpdate: "tool_call_update", toolCallId: "p", status: "in_progress", locations: [] });
      fake.update({ sessionUpdate: "tool_call_update", toolCallId: "p", status: "completed", rawOutput: { metadata: { files: [{ file: "second.ts" }] } } });
      fake.respond(message.id, { stopReason: "end_turn" });
    },
  }));
  const seen: unknown[] = [];
  await session.runTurn({ prompt: "patch", onToolUse: use => seen.push(use.summary), onToolResult: result => seen.push(result.refinedUse?.filePaths) });
  expect(seen).toEqual(["first.ts", ["first.ts", "second.ts"]]);
  await session.close();
});

it("refines a title-only execute and retains child ownership", async () => {
  const session = await open(fakeOpencode({
    onPrompt(message, fake) {
      fake.update({ sessionUpdate: "tool_call", toolCallId: "parent", name: "subagent", status: "in_progress" });
      fake.childUpdate({ type: "status", status: "running" });
      fake.childUpdate({ type: "update", update: { sessionUpdate: "tool_call", title: "execute", toolCallId: "e", status: "in_progress" } });
      fake.childUpdate({ type: "update", update: { sessionUpdate: "tool_call_update", toolCallId: "e", status: "completed", rawOutput: { metadata: { toolCalls: [{ tool: "demo.lookup" }] } } } });
      fake.childUpdate({ type: "status", status: "completed" });
      fake.update({ sessionUpdate: "tool_call_update", toolCallId: "parent", status: "completed" });
      fake.respond(message.id, { stopReason: "end_turn" });
    },
  }));
  const updates: unknown[] = [];
  await session.runTurn({ prompt: "lookup", onToolResult: result => { if (result.refinedUse) updates.push(result.refinedUse); } });
  expect(updates).toMatchObject([{ name: "mcp__demo__lookup", parentToolCallId: "parent" }]);
  await session.close();
});

it("matches relative result paths to the session's absolute edit paths", async () => {
  const first = resolve("/tmp/project", "a.ts");
  const session = await open(fakeOpencode({
    onPrompt(message, fake) {
      fake.update({ sessionUpdate: "tool_call", name: "edit", toolCallId: "p", status: "in_progress", rawInput: { path: first } });
      const files = [{ file: "a.ts" }, { file: "b.ts" }];
      fake.update({ sessionUpdate: "tool_call_update", toolCallId: "p", status: "completed", rawOutput: { metadata: { files } } });
      fake.respond(message.id, { stopReason: "end_turn" });
    },
  }));
  const edits: unknown[] = [];
  await session.runTurn({ prompt: "patch", onToolResult: result => edits.push(result.refinedUse?.filePaths) });
  expect(edits).toEqual([[first, "b.ts"]]);
  await session.close();
});

it("resolves permission paths against the session folder with a fresh set per request", async () => {
  const absolute = resolve("/tmp/project", "a.ts");
  const session = await open(fakeOpencode({
    onPrompt(message, fake) {
      fake.ask(0, "session/request_permission", {
        sessionId: SESSION,
        toolCall: { toolCallId: "e", name: "edit", rawInput: { path: "a.ts" }, locations: [{ path: absolute }] },
        options: [{ optionId: "once", kind: "allow_once" }],
      });
      setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
    },
  }));
  const edits: unknown[] = [];
  await session.runTurn({ prompt: "edit", onPermissionRequest: async ({ toolCall }) => {
    edits.push(toolCall.filePaths ?? [toolCall.summary]);
    return "once";
  } });
  expect(edits).toEqual([[absolute]]);
  await session.close();
});
