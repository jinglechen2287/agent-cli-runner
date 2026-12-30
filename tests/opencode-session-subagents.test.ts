import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AbortError } from "../src/errors.js";
import { fakeClock, playOut } from "./helpers/clock.js";
import { CHILD, fakeOpencode, SESSION, tick } from "./helpers/fake-opencode.js";
import { open, subagentCall } from "./helpers/opencode-session.js";

beforeEach(fakeClock);
afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCode subagents", () => {
  it("holds the turn while a subagent runs, takes the reply after it, then retires the process", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "I launched it." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({
            type: "update",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: `${CHILD}:call_r`,
              name: "read",
              title: "read",
              kind: "read",
              status: "pending",
              rawInput: { path: "a.txt" },
            },
          });
          fake.childUpdate({
            type: "update",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: `${CHILD}:call_r`,
              status: "completed",
              rawOutput: { output: "hello" },
            },
          });
          fake.childUpdate({
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "c1",
              content: { type: "text", text: "child prose" },
            },
          });
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "It says hello." },
          });
        }, 20);
      },
    });
    const session = await open(opencode, { replyQuietMs: 30 });
    const agents: unknown[] = [];
    const uses: unknown[] = [];
    const closed = vi.fn();
    session.onClose(closed);
    const result = await playOut(
      session.runTurn({
        prompt: "delegate",
        onBackgroundAgentUpdate: (info) =>
          agents.push({ status: info.status, parent: info.parentToolCallId, type: info.agentType }),
        onToolUse: (use) => uses.push(use),
      }),
    );
    expect(result.text).toBe("It says hello.");
    expect(agents).toEqual([
      { status: "running", parent: "call_sub", type: "general" },
      { status: "completed", parent: "call_sub", type: "general" },
    ]);
    expect(uses).toContainEqual({
      callId: `${CHILD}:call_r`,
      name: "Read",
      summary: "a.txt",
      input: { path: "a.txt" },
      parentToolCallId: "call_sub",
      agentId: CHILD,
    });
    await vi.waitFor(() => expect(session.closed).toBe(true));
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
  });

  it("waits for the parent's reply to start after its subagent ends, however long it takes", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => fake.childUpdate({ type: "status", status: "completed" }), 10);
        // The parent is slower to start than replyQuietMs.
        setTimeout(
          () =>
            fake.update({
              sessionUpdate: "agent_message_chunk",
              messageId: "m2",
              content: { type: "text", text: "Done." },
            }),
          80,
        );
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const result = await playOut(session.runTurn({ prompt: "delegate" }));
    expect(result.text).toBe("Done.");
  });

  it("holds a turn for a child its call named before the child reported in", async () => {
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
          status: "completed",
          rawInput: { agent: "explore", description: "Look around" },
          content: [
            {
              type: "content",
              content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD}).` },
            },
          ],
        });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "running" });
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "Found it." },
          });
        }, 20);
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const agents: unknown[] = [];
    const result = await playOut(
      session.runTurn({
        prompt: "delegate",
        onBackgroundAgentUpdate: (info) =>
          agents.push({ status: info.status, type: info.agentType, parent: info.parentToolCallId }),
      }),
    );
    expect(result.text).toBe("Found it.");
    expect(agents).toContainEqual({ status: "completed", type: "explore", parent: "call_sub" });
  });

  it("doesn't hold a turn for a session that a subagent's words only mention", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_sub",
          name: "subagent",
          status: "in_progress",
          rawInput: { agent: "explore" },
        });
        fake.childUpdate({ type: "status", status: "running" });
        fake.childUpdate({ type: "status", status: "completed" });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_sub",
          status: "completed",
          content: [
            { type: "content", content: { type: "text", text: "Example subagent in the logs (sessionID: ses_Fake)" } },
          ],
        });
        fake.say("Read the logs.", "m1");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    await expect(playOut(session.runTurn({ prompt: "delegate" }))).resolves.toMatchObject({ text: "Read the logs." });
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("holds a turn for a child that only the call's metadata names", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_sub",
          name: "subagent",
          status: "in_progress",
          rawInput: { agent: "explore" },
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_sub",
          status: "completed",
          rawOutput: { metadata: { sessionID: CHILD, status: "running" } },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.say("Found it.", "m2");
        }, 20);
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    await expect(playOut(session.runTurn({ prompt: "delegate" }))).resolves.toMatchObject({ text: "Found it." });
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
    const turn = session.runTurn({
      prompt: "delegate",
      signal: controller.signal,
      onBackgroundAgentUpdate: (info) => agents.push(info.status),
    });
    await vi.waitFor(() => expect(opencode.method("session/prompt")).toHaveLength(1));
    await tick();
    controller.abort();
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    await vi.waitFor(() => expect(session.closed).toBe(true));
    expect(agents).toEqual(["running", "interrupted"]);
  });

  it("retires the process when a prompt fails while its subagent runs", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.fail(message.id, { code: -32003, message: "Weekly limit reached" });
      },
    });
    const session = await open(opencode);
    const agents: string[] = [];
    await expect(
      playOut(session.runTurn({ prompt: "delegate", onBackgroundAgentUpdate: (info) => agents.push(info.status) })),
    ).rejects.toMatchObject({ kind: "usage_limit" });
    expect(agents.at(-1)).toBe("interrupted");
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
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_resume",
            name: "subagent",
            status: "pending",
            rawInput: {},
          });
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
            content: [
              {
                type: "content",
                content: { type: "text", text: `The subagent is working in the background (sessionID: ${OLD_CHILD}).` },
              },
            ],
          });
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_stop",
            name: "subagent",
            status: "pending",
            rawInput: {},
          });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_stop",
            status: "completed",
            rawInput: { agent: "general", sessionID: OLD_CHILD, description: "Stop phase 5a1 subagent" },
            content: [
              {
                type: "content",
                content: { type: "text", text: `The subagent is working in the background (sessionID: ${OLD_CHILD}).` },
              },
            ],
          });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "Handed off to a new thread." },
          });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m2",
          content: { type: "text", text: "Next turn works." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode, { resumeSessionId: SESSION, subagentHoldMs: 500 });
    const first = await playOut(session.runTurn({ prompt: "how is it going?" }));
    expect(first.text).toBe("Handed off to a new thread.");
    expect(session.closed).toBe(false);
    const second = await playOut(session.runTurn({ prompt: "next" }));
    expect(second.text).toBe("Next turn works.");
    await session.close();
  });
});
