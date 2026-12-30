import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advance, fakeClock, playOut } from "./helpers/clock.js";
import { CHILD, fakeOpencode, SESSION, tick } from "./helpers/fake-opencode.js";
import { open, subagentCall } from "./helpers/opencode-session.js";

beforeEach(fakeClock);
afterEach(() => {
  vi.useRealTimers();
});

describe("the time OpenCode subagents hold a turn open", () => {
  it("rejects a held turn with subagent_timeout once the subagent hold runs out", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Launching." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode, { subagentHoldMs: 30 });
    const agents: string[] = [];
    await expect(
      playOut(session.runTurn({ prompt: "delegate", onBackgroundAgentUpdate: (info) => agents.push(info.status) })),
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
            update: {
              sessionUpdate: "tool_call",
              toolCallId: `${CHILD}:call_1`,
              name: "read",
              status: "in_progress",
              rawInput: { path: "a.txt" },
            },
          });
        }, 25);
        setTimeout(() => {
          fake.childUpdate({
            type: "update",
            update: {
              sessionUpdate: "agent_thought_chunk",
              messageId: "c1",
              content: { type: "text", text: "thinking" },
            },
          });
        }, 50);
        setTimeout(() => {
          fake.childUpdate({
            type: "update",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: `${CHILD}:call_1`,
              status: "completed",
              rawOutput: { output: "ok" },
            },
          });
        }, 75);
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "All done." },
          });
        }, 100);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 55, replyQuietMs: 15 });
    const thinking: string[] = [];
    const result = await playOut(
      session.runTurn({ prompt: "delegate", onThinkingDelta: (delta) => thinking.push(delta) }),
    );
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
          fake.childUpdate({
            type: "update",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" },
          });
        }, 25);
        setTimeout(() => {
          fake.childUpdate({
            type: "update",
            update: {
              sessionUpdate: "compaction_summary_chunk",
              compactionId: "c1",
              content: { type: "text", text: "summary" },
            },
          });
        }, 50);
        setTimeout(() => {
          fake.update({
            sessionUpdate: "compaction_summary_chunk",
            compactionId: "p1",
            content: { type: "text", text: "parent summary" },
          });
        }, 75);
        setTimeout(() => {
          // A second subagent reports created at 105ms; completion at 140ms is strictly past 75+50ms without the reset and inside 105+50ms with it.
          fake.childUpdate({ childSessionId: SECOND, type: "status", status: "created" });
        }, 105);
        setTimeout(() => {
          fake.childUpdate({ childSessionId: SECOND, type: "status", status: "completed" });
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "Done." },
          });
        }, 140);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 50, replyQuietMs: 15 });
    const result = await playOut(session.runTurn({ prompt: "delegate" }));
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
      await expect(playOut(session.runTurn({ prompt: "delegate" }))).rejects.toMatchObject({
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
        }, 10);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 40, replyQuietMs: 15 });
    const turn = session.runTurn({
      prompt: "delegate",
      onPermissionRequest: () =>
        new Promise<string>((resolve) => {
          decide = resolve;
        }),
    });
    await vi.waitFor(() => expect(decide).toBeDefined());
    // Wait longer than subagentHoldMs while the approval is open.
    await advance(80);
    expect(session.closed).toBe(false);
    decide!("once");
    await tick();
    opencode.childUpdate({ type: "status", status: "completed" });
    opencode.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "m2",
      content: { type: "text", text: "Approved and done." },
    });
    const result = await playOut(turn);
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
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "Checking" },
          });
          // Parent asks permission before any tool_call notification puts it into openTools.
          fake.ask(12, "session/request_permission", {
            sessionId: SESSION,
            toolCall: { toolCallId: "call_parent_w", title: "y.txt", kind: "edit" },
            options: [
              { optionId: "once", kind: "allow_once" },
              { optionId: "reject", kind: "reject_once" },
            ],
          });
        }, 10);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 40, replyQuietMs: 15 });
    const turn = session.runTurn({
      prompt: "delegate",
      onPermissionRequest: () =>
        new Promise<string>((resolve) => {
          decide = resolve;
        }),
    });
    await vi.waitFor(() => expect(decide).toBeDefined());
    await advance(80);
    expect(session.closed).toBe(false);
    decide!("once");
    await tick();
    opencode.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "m2",
      content: { type: "text", text: " — finished." },
    });
    const result = await playOut(turn);
    expect(result.text).toBe("Checking — finished.");
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("resumes held-turn timers when OpenCode cancels a pending approval via $/cancel_request", async () => {
    let asked: (() => void) | undefined;
    const sawAsk = new Promise<void>((resolve) => {
      asked = resolve;
    });
    let aborted = false;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        queueMicrotask(() => {
          fake.ask(17, "session/request_permission", {
            sessionId: SESSION,
            toolCall: {
              toolCallId: `${CHILD}:call_w`,
              title: "x.txt",
              kind: "edit",
              _meta: { "opencode/child-session": { id: CHILD, parentID: SESSION } },
            },
            options: [{ optionId: "once", kind: "allow_once" }],
          });
        });
      },
    });
    const session = await open(opencode, { subagentHoldMs: 500, replyQuietMs: 15 });
    const turn = session.runTurn({
      prompt: "delegate",
      onPermissionRequest: (_request, { signal }) => {
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
          },
          { once: true },
        );
        asked!();
        return new Promise<string>(() => {});
      },
    });
    await sawAsk;
    opencode.notify("$/cancel_request", { requestId: 17 });
    opencode.childUpdate({ type: "status", status: "interrupted" });
    opencode.update({
      sessionUpdate: "agent_message_chunk",
      messageId: "m2",
      content: { type: "text", text: "Child was interrupted." },
    });
    const result = await playOut(turn);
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
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "Finished" },
          });
        }, 10);
        // Arrives past subagentHoldMs (25ms) but inside replyQuietMs (60ms).
        setTimeout(() => {
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: " cleanly." },
          });
        }, 45);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 25, replyQuietMs: 60 });
    const result = await playOut(session.runTurn({ prompt: "delegate" }));
    expect(result.text).toBe("Finished cleanly.");
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("gives the parent a minute to reply to each subagent that ends, though it has replied to an earlier one", async () => {
    const SECOND = "ses_dc2268622ffeSecondChild001";
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.childUpdate({ childSessionId: SECOND, type: "status", status: "running" });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "One is done." },
          });
        }, 10);
        setTimeout(() => fake.childUpdate({ childSessionId: SECOND, type: "status", status: "completed" }), 20);
        setTimeout(() => {
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "Both are done." },
          });
        }, 30_000);
      },
    });
    const session = await open(opencode, { replyQuietMs: 15 });
    await expect(playOut(session.runTurn({ prompt: "delegate" }))).resolves.toMatchObject({ text: "Both are done." });
  });

  it("waits for a subagent whose first word is only its title, though the parent has replied to another", async () => {
    const SECOND = "ses_dc2268622ffeSecondChild001";
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "One more to go." },
          });
        }, 10);
        setTimeout(() => {
          fake.childUpdate({
            childSessionId: SECOND,
            type: "update",
            update: { sessionUpdate: "session_info_update", title: "Check again" },
          });
        }, 20);
        setTimeout(() => {
          fake.childUpdate({ childSessionId: SECOND, type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "All done." },
          });
        }, 100);
      },
    });
    const session = await open(opencode, { replyQuietMs: 15 });
    await expect(playOut(session.runTurn({ prompt: "delegate" }))).resolves.toMatchObject({ text: "All done." });
  });

  it("counts word of the context as activity of a held turn", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        for (const at of [25, 50, 75])
          setTimeout(() => fake.update({ sessionUpdate: "usage_update", used: 1_000 + at, size: 200_000 }), at);
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "All done." },
          });
        }, 100);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 40, replyQuietMs: 15 });
    await expect(playOut(session.runTurn({ prompt: "delegate" }))).resolves.toMatchObject({ text: "All done." });
  });

  it("times out a held turn when a post-subagent parent tool stalls silently", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "Running check." },
          });
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_hang",
            name: "shell",
            status: "in_progress",
            rawInput: { command: "sleep 999" },
          });
        }, 10);
      },
    });
    const session = await open(opencode, { subagentHoldMs: 50, replyQuietMs: 15 });
    await expect(playOut(session.runTurn({ prompt: "delegate" }))).rejects.toMatchObject({
      name: "OpencodeTurnError",
      code: "subagent_timeout",
      text: "Running check.",
    });
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("reports a diagnostic on subagent_timeout after settling, even if the handler closes the session", async () => {
    const timeoutDiagnostics: string[] = [];
    let session: Awaited<ReturnType<typeof open>> | undefined;
    const stalled = fakeOpencode({
      onPrompt(message, fake) {
        subagentCall(fake);
        fake.update({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Partial reply." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_parent_hang",
            name: "shell",
            status: "in_progress",
            rawInput: { command: "sleep 999" },
          });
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
    await expect(playOut(session.runTurn({ prompt: "delegate" }))).rejects.toMatchObject({
      name: "OpencodeTurnError",
      code: "subagent_timeout",
      text: "Partial reply.",
    });
    expect(timeoutDiagnostics).toHaveLength(1);
    expect(timeoutDiagnostics[0]).toContain(CHILD);
    expect(timeoutDiagnostics[0]).toContain("call_parent_hang");
  });
});
