import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolUseInfo } from "../src/index.js";
import { createOpencodeSession } from "../src/opencode/session.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { CHILD, fakeOpencode, SESSION, type FakeOpencode } from "./helpers/fake-opencode.js";
import { open, fleet } from "./helpers/opencode-session.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCode permissions", () => {
  // OpenCode announces the call, then asks about it with a toolCall of its own.
  const ask = (fake: FakeOpencode, sessionId = SESSION) => {
    fake.update(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_s",
        name: "shell",
        title: "shell",
        kind: "execute",
        status: "pending",
        rawInput: {},
      },
      sessionId,
    );
    askOnly(fake, sessionId);
  };
  const askOnly = (fake: FakeOpencode, sessionId = SESSION) =>
    fake.ask(0, "session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "call_s",
        status: "pending",
        title: "echo hi > d.txt",
        kind: "execute",
        rawInput: { command: "echo hi > d.txt" },
      },
      options: [
        { optionId: "once", kind: "allow_once", name: "Allow once" },
        { optionId: "always", kind: "allow_always", name: "Always allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    });
  const answerTo = (fake: FakeOpencode) =>
    fake.requests.find((message) => message.id === 0 && message.method === undefined);

  it("writes the mode's rules into the child's config and asks the turn's callback", async () => {
    const { spawned, envs, spawnFn } = fleet({
      onPrompt(message, fake) {
        ask(fake);
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await createOpencodeSession({
      cwd: "/tmp/project",
      spawnFn,
      env: { PATH: "/bin", OPENCODE: "1" },
      permissionMode: "manual",
    });
    expect(envs[0]!.OPENCODE).toBeUndefined();
    expect(JSON.parse(envs[0]!.OPENCODE_CONFIG_CONTENT!).permissions[0]).toEqual({
      action: "*",
      resource: "*",
      effect: "ask",
    });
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

  it("names every file OpenCode has said an edit is about, not only the last", async () => {
    const edit = (path: string) => ({ toolCallId: "call_e", kind: "edit", locations: [{ path }] });
    const { spawnFn } = fleet({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", name: "edit", title: "edit", status: "pending", ...edit("a.ts") });
        fake.update({ sessionUpdate: "tool_call_update", status: "in_progress", ...edit("b.ts") });
        fake.ask(0, "session/request_permission", {
          sessionId: SESSION,
          toolCall: { status: "pending", title: "edit", ...edit("c.ts") },
          options: [{ optionId: "once", kind: "allow_once", name: "Allow once" }],
        });
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await createOpencodeSession({ cwd: "/tmp/project", spawnFn, permissionMode: "manual" });
    const asked: Array<{ paths: string[] | undefined; files: string[] | undefined }> = [];
    await session.runTurn({
      prompt: "go",
      onPermissionRequest: async ({ paths, toolCall }) => {
        asked.push({ paths, files: toolCall.filePaths });
        return "once";
      },
    });
    expect(asked).toEqual([{ paths: ["a.ts", "b.ts", "c.ts"], files: ["a.ts", "b.ts", "c.ts"] }]);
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
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Writing it." },
        });
        ask(fake);
      },
    });
    const session = await open(opencode);
    try {
      const turn = session.runTurn({ prompt: "write" });
      await vi.waitFor(() =>
        expect(answerTo(opencode)?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } }),
      );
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
      const turn = session.runTurn({
        prompt: "write",
        onPermissionRequest: () =>
          new Promise((resolve) => {
            decide = resolve;
          }),
      });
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
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_sub",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_sub",
          status: "in_progress",
          rawInput: { agent: "general" },
        });
        fake.childUpdate({ type: "status", status: "running" });
        fake.childUpdate({
          type: "update",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `${CHILD}:call_w`,
            name: "write",
            status: "pending",
            rawInput: { path: "x.txt" },
          },
        });
        // OpenCode sends the root session id and names the child in the tool call's meta.
        fake.ask(0, "session/request_permission", {
          sessionId: SESSION,
          toolCall: {
            toolCallId: `${CHILD}:call_w`,
            title: "x.txt",
            kind: "edit",
            _meta: { "opencode/child-session": { id: CHILD, parentID: SESSION } },
          },
          options: [
            { optionId: "once", kind: "allow_once" },
            { optionId: "reject", kind: "reject_once" },
          ],
        });
        fake.childUpdate({ type: "status", status: "completed" });
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const seen: unknown[] = [];
    await session.runTurn({
      prompt: "delegate",
      onPermissionRequest: async (request) => {
        seen.push(request.toolCall);
        return "once";
      },
    });
    expect(seen).toMatchObject([{ name: "Write", parentToolCallId: "call_sub" }]);
  });

  it("names no parent while two calls could have started the subagent that asks, and keeps what is known of its call", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        for (const id of ["call_a", "call_b"]) {
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: id,
            name: "subagent",
            status: "in_progress",
            rawInput: { agent: "general" },
          });
        }
        fake.childUpdate({ type: "status", status: "running" });
        fake.childUpdate({
          type: "update",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `${CHILD}:call_w`,
            name: "write",
            status: "pending",
            rawInput: { path: "x.txt" },
          },
        });
        fake.ask(0, "session/request_permission", {
          sessionId: SESSION,
          toolCall: {
            toolCallId: `${CHILD}:call_w`,
            _meta: { "opencode/child-session": { id: CHILD, parentID: SESSION } },
          },
          options: [{ optionId: "once", kind: "allow_once" }],
        });
        fake.childUpdate({ type: "status", status: "completed" });
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const seen: ToolUseInfo[] = [];
    await session.runTurn({
      prompt: "delegate",
      onPermissionRequest: async ({ toolCall }) => {
        seen.push(toolCall);
        return "once";
      },
    });
    expect(seen).toMatchObject([{ name: "Write", summary: "x.txt" }]);
    expect(seen[0]?.parentToolCallId).toBeUndefined();
    await session.close();
  });

  it("names the subagent that asks before OpenCode has reported it, though its call shares the parent's id", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        for (const id of ["call_a", "call_b"]) {
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: id,
            name: "subagent",
            status: "in_progress",
            rawInput: { agent: "general" },
          });
        }
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_same",
          name: "shell",
          status: "in_progress",
          rawInput: { command: "ls" },
        });
        fake.ask(0, "session/request_permission", {
          sessionId: SESSION,
          toolCall: {
            toolCallId: "call_same",
            name: "write",
            rawInput: { path: "x.txt" },
            _meta: { "opencode/child-session": { id: CHILD, parentID: SESSION } },
          },
          options: [{ optionId: "once", kind: "allow_once" }],
        });
        fake.ask(1, "session/request_permission", {
          sessionId: SESSION,
          toolCall: { toolCallId: "call_same", _meta: { "opencode/child-session": { id: SESSION } } },
          options: [{ optionId: "once", kind: "allow_once" }],
        });
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await open(opencode);
    const seen: ToolUseInfo[] = [];
    await session.runTurn({
      prompt: "delegate",
      onPermissionRequest: async ({ toolCall }) => {
        seen.push(toolCall);
        return "once";
      },
    });
    expect(seen).toEqual([
      { callId: "call_same", name: "Write", summary: "x.txt", input: { path: "x.txt" }, agentId: CHILD },
      { callId: "call_same", name: "Bash", summary: "ls", input: { command: "ls" } },
    ]);
    await session.close();
  });

  it("keeps what a request between turns says of a call out of the next turn", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "call_s", name: "read", status: "in_progress" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    askOnly(opencode);
    await vi.waitFor(() => expect(answerTo(opencode)?.result).toEqual({ outcome: { outcome: "cancelled" } }));
    const uses: ToolUseInfo[] = [];
    await session.runTurn({ prompt: "read", onToolUse: (use) => uses.push(use) });
    expect(uses).toEqual([{ callId: "call_s", name: "Read" }]);
    await session.close();
  });

  it("refuses questions it never declared it could show", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.ask(7, "elicitation/create", {
          mode: "form",
          sessionId: SESSION,
          message: "Questions",
          requestedSchema: {},
        });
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
