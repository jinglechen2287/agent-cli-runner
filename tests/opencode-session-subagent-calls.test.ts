import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClock, playOut } from "./helpers/clock.js";
import { CHILD, fakeOpencode, type FakeOpencode } from "./helpers/fake-opencode.js";
import { open, subagentCall } from "./helpers/opencode-session.js";

beforeEach(fakeClock);
afterEach(() => {
  vi.useRealTimers();
});

describe("the call an OpenCode subagent belongs to", () => {
  it("ties each child to the call that named it when two launch at once", async () => {
    const OTHER = "ses_dc2268622ffeOtherChild000001";
    const result = (callId: string, child: string) => ({
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      content: [
        {
          type: "content",
          content: { type: "text", text: `The subagent is working in the background (sessionID: ${child}).` },
        },
      ],
    });
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        for (const id of ["call_a", "call_b"]) {
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: id,
            name: "subagent",
            status: "pending",
            rawInput: {},
          });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            status: "in_progress",
            rawInput: { agent: "general", description: id },
          });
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
    await playOut(
      session.runTurn({
        prompt: "two at once",
        onBackgroundAgentUpdate: (info) => last.set(info.id, info.parentToolCallId),
      }),
    );
    expect(last.get(CHILD)).toBe("call_a");
    expect(last.get(OTHER)).toBe("call_b");
  });

  /** Two calls start a subagent each, and one reports what it reads before either call names it. */
  const twoCallsAndARead = (fake: FakeOpencode, reads = 1): void => {
    for (const id of ["call_a", "call_b"]) {
      fake.update({ sessionUpdate: "tool_call", toolCallId: id, name: "subagent", status: "pending", rawInput: {} });
      fake.update({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "in_progress",
        rawInput: { agent: "general" },
      });
    }
    fake.childUpdate({ type: "status", status: "running" });
    for (let read = 0; read < reads; read += 1) {
      fake.childUpdate({
        type: "update",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: `r${read}`,
          name: "read",
          status: "in_progress",
          rawInput: { path: "a.ts" },
        },
      });
    }
  };

  it("is not one that failed to start it", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        twoCallsAndARead(fake);
        fake.update({ sessionUpdate: "tool_call_update", toolCallId: "call_a", status: "failed", rawOutput: "no" });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_b",
          status: "completed",
          rawOutput: "done",
        });
        fake.childUpdate({ type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const parents: unknown[] = [];
    await playOut(
      session.runTurn({
        prompt: "two at once",
        onToolUse: ({ name, parentToolCallId }) => {
          if (name === "Read") parents.push(parentToolCallId);
        },
      }),
    );
    expect(parents).toEqual(["call_b"]);
  });

  it("is the likeliest one once there is too much of the child's to hold back", async () => {
    let reads = 0;
    let atOnce = 0;
    const opencode = fakeOpencode({ onPrompt: (_message, fake) => twoCallsAndARead(fake, 1_200) });
    const session = await open(opencode, { replyQuietMs: 10 });
    const turn = session.runTurn({
      prompt: "two at once",
      onToolUse({ name, parentToolCallId }) {
        if (name === "Read" && parentToolCallId === "call_a") reads += 1;
      },
    });
    turn.catch(() => {});
    await vi.waitFor(() => {
      expect(reads).toBeGreaterThan(0);
      atOnce = reads;
      expect(atOnce).toBe(1_200);
    });
    await session.close();
  });

  it("holds a child's tool events until its call is known, then sends them with that call", async () => {
    const OTHER = "ses_dc2268622ffeOtherChild000001";
    const named = (callId: string, child: string) => ({
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      content: [
        {
          type: "content",
          content: { type: "text", text: `The subagent is working in the background (sessionID: ${child}).` },
        },
      ],
    });
    const read = (child: string) => ({
      childSessionId: child,
      type: "update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: `${child}:r`,
        name: "read",
        status: "in_progress",
        rawInput: { path: child },
      },
    });
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        for (const id of ["call_a", "call_b"]) {
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: id,
            name: "subagent",
            status: "pending",
            rawInput: {},
          });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: id,
            status: "in_progress",
            rawInput: { agent: "general" },
          });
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
    await playOut(
      session.runTurn({
        prompt: "two at once",
        onToolUse: (use) => parents.set(use.callId ?? "", use.parentToolCallId),
      }),
    );
    expect(parents.get(`${CHILD}:r`)).toBe("call_a");
    expect(parents.get(`${OTHER}:r`)).toBe("call_b");
    await session.close();
  });

  it("does not requeue a follow-up call as a provisional parent when correcting an interleaved launch", async () => {
    const OLD_CHILD = "ses_oldChild000001";
    const CHILD_1 = "ses_newChild000001";
    const CHILD_2 = "ses_newChild000002";
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        // Follow-up F and launch L1 both announce pending with empty rawInput.
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_followup",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_launch_1",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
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
          content: [
            {
              type: "content",
              content: { type: "text", text: `The subagent is working in the background (sessionID: ${OLD_CHILD}).` },
            },
          ],
        });
        // L1 completes and corrects CHILD_1's parent from call_followup to call_launch_1.
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_launch_1",
          status: "completed",
          rawInput: { agent: "general", description: "Launch 1" },
          content: [
            {
              type: "content",
              content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD_1}).` },
            },
          ],
        });
        // Now a second new launch L2 starts; its child's first tool callback must use call_launch_2, never call_followup.
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_launch_2",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
        fake.childUpdate({ childSessionId: CHILD_2, type: "status", status: "running" });
        fake.childUpdate({
          childSessionId: CHILD_2,
          type: "update",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `${CHILD_2}:r`,
            name: "read",
            status: "in_progress",
            rawInput: { path: "b.txt" },
          },
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_launch_2",
          status: "completed",
          rawInput: { agent: "general", description: "Launch 2" },
          content: [
            {
              type: "content",
              content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD_2}).` },
            },
          ],
        });
        fake.childUpdate({ childSessionId: CHILD_1, type: "status", status: "completed" });
        fake.childUpdate({ childSessionId: CHILD_2, type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const firstParentByTool = new Map<string, string | undefined>();
    await playOut(
      session.runTurn({
        prompt: "interleaved",
        onToolUse: (use) => {
          if (use.callId && !firstParentByTool.has(use.callId)) firstParentByTool.set(use.callId, use.parentToolCallId);
        },
      }),
    );
    expect(firstParentByTool.get(`${CHILD_2}:r`)).toBe("call_launch_2");
    await session.close();
  });

  it("ends a turn once, though a host closes the session on hearing a call held back until then", async () => {
    const OTHER = "ses_dc2268622ffeOtherChild000001";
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
        for (const child of [CHILD, OTHER]) {
          fake.childUpdate({ childSessionId: child, type: "status", status: "running" });
          fake.childUpdate({
            childSessionId: child,
            type: "update",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: `${child}:r`,
              name: "read",
              status: "in_progress",
              rawInput: { path: "a" },
            },
          });
          fake.childUpdate({ childSessionId: child, type: "status", status: "completed" });
        }
        fake.say("done", "m1");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    let closing: Promise<void> | undefined;
    const turn = session.runTurn({
      prompt: "two at once",
      mode: "plan",
      onToolUse: (use) => {
        if (use.parentToolCallId) closing ??= session.close();
      },
    });
    await expect(playOut(turn)).resolves.toMatchObject({ text: "done" });
    await playOut(closing!);
    const modes = opencode.method("session/set_config_option").map(({ params }) => params?.value);
    expect(modes).toEqual(["plan", "build"]);
  });

  it("reuses a same-process child across two turns, clearing endedAt and keeping its launch parent", async () => {
    let turns = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        turns += 1;
        if (turns === 1) {
          subagentCall(fake);
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: "Turn 1 done." },
          });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_followup",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_followup",
          status: "completed",
          rawInput: { agent: "general", sessionID: CHILD, description: "Check one more file" },
          content: [
            {
              type: "content",
              content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD}).` },
            },
          ],
        });
        fake.childUpdate({ type: "status", status: "running" });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({
            sessionUpdate: "agent_message_chunk",
            messageId: "m2",
            content: { type: "text", text: "Turn 2 done." },
          });
        }, 15);
      },
    });
    const session = await open(opencode, { replyQuietMs: 15 });
    const turn1 = await playOut(session.runTurn({ prompt: "start" }));
    expect(turn1.text).toBe("Turn 1 done.");
    expect(session.closed).toBe(false);

    const turn2Agents: Array<{ status: string; parent?: string; endedAt?: number }> = [];
    const turn2 = await playOut(
      session.runTurn({
        prompt: "follow up",
        onBackgroundAgentUpdate: (info) =>
          turn2Agents.push({
            status: info.status,
            ...(info.parentToolCallId !== undefined ? { parent: info.parentToolCallId } : {}),
            ...(info.endedAt !== undefined ? { endedAt: info.endedAt } : {}),
          }),
      }),
    );
    expect(turn2.text).toBe("Turn 2 done.");
    expect(turn2Agents).toEqual([
      { status: "running", parent: "call_sub" },
      { status: "completed", parent: "call_sub", endedAt: expect.any(Number) },
    ]);
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  describe("a follow-up to a subagent that an earlier turn finished", () => {
    const launched = [
      {
        type: "content",
        content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD}).` },
      },
    ];
    const followUp = (fake: FakeOpencode, result: Record<string, unknown>, beforeResult = () => {}): void => {
      fake.update({
        sessionUpdate: "tool_call",
        toolCallId: "call_followup",
        name: "subagent",
        status: "pending",
        rawInput: {},
      });
      fake.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_followup",
        status: "in_progress",
        rawInput: { agent: "general", sessionID: CHILD, description: "Check one more file" },
      });
      beforeResult();
      fake.update({ sessionUpdate: "tool_call_update", toolCallId: "call_followup", ...result });
    };
    /** A session whose first turn ran {@link CHILD} to its end, and what the host hears in its second. */
    const secondTurn = async (
      script: (answer: () => void, fake: FakeOpencode) => void,
      options: Parameters<typeof open>[1] = {},
    ) => {
      let turns = 0;
      const opencode = fakeOpencode({
        onPrompt(message, fake) {
          turns += 1;
          const answer = () => fake.respond(message.id, { stopReason: "end_turn" });
          if (turns > 1) {
            script(answer, fake);
            return;
          }
          subagentCall(fake);
          fake.childUpdate({ type: "status", status: "completed" });
          answer();
        },
      });
      const session = await open(opencode, { replyQuietMs: 15, ...options });
      await playOut(session.runTurn({ prompt: "start" }));
      const agents: Array<{ status: string; parent: string | undefined }> = [];
      const turn = session.runTurn({
        prompt: "follow up",
        onBackgroundAgentUpdate: ({ status, parentToolCallId }) => agents.push({ status, parent: parentToolCallId }),
      });
      return { session, agents, turn };
    };

    it("holds the turn when the parent answers before the subagent reports itself at work", async () => {
      const { agents, turn } = await secondTurn((answer, fake) => {
        followUp(fake, { status: "completed", content: launched });
        fake.say("Asked it again.", "m2");
        answer();
        setTimeout(() => fake.childUpdate({ type: "status", status: "running" }), 100);
        setTimeout(() => {
          fake.childUpdate({ type: "status", status: "completed" });
          fake.say("It found one more.", "m3");
        }, 200);
      });
      await expect(playOut(turn)).resolves.toMatchObject({ text: "It found one more." });
      expect(agents).toEqual([
        { status: "running", parent: "call_sub" },
        { status: "completed", parent: "call_sub" },
      ]);
    });

    it("takes the subagent's end for news, though it never reported itself at work again", async () => {
      const { agents, turn } = await secondTurn(
        (answer, fake) => {
          followUp(fake, { status: "completed", content: launched });
          answer();
          setTimeout(() => {
            fake.childUpdate({ type: "status", status: "completed" });
            fake.say("It found one more.", "m3");
          }, 100);
        },
        { subagentHoldMs: 500 },
      );
      await expect(playOut(turn)).resolves.toMatchObject({ text: "It found one more." });
      expect(agents).toEqual([{ status: "completed", parent: "call_sub" }]);
    });

    it("waits for nothing more when the subagent was done before the call said so", async () => {
      const { session, turn } = await secondTurn((answer, fake) => {
        followUp(fake, { status: "completed", content: launched }, () => {
          fake.childUpdate({ type: "status", status: "running" });
          fake.childUpdate({ type: "status", status: "completed" });
        });
        fake.say("It found one more.", "m2");
        answer();
      });
      await expect(playOut(turn)).resolves.toMatchObject({ text: "It found one more." });
      expect(session.closed).toBe(false);
      await session.close();
    });

    it("fails the turn when the subagent never reports", async () => {
      const { agents, turn } = await secondTurn(
        (answer, fake) => {
          followUp(fake, { status: "completed", content: launched });
          answer();
        },
        { subagentHoldMs: 50 },
      );
      await expect(playOut(turn)).rejects.toMatchObject({ code: "subagent_timeout" });
      expect(agents).toEqual([{ status: "interrupted", parent: "call_sub" }]);
    });

    it.each([
      [
        "ran in the foreground",
        {
          status: "completed",
          rawOutput: { output: "All fine.", metadata: { sessionID: CHILD, status: "completed" } },
        },
      ],
      [
        "only quotes a launch",
        {
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: `The log says (sessionID: ${CHILD}).` } }],
        },
      ],
      ["failed", { status: "failed", content: launched }],
    ])("doesn't hold the turn for one that %s", async (_name, result) => {
      const { session, turn } = await secondTurn((answer, fake) => {
        followUp(fake, result);
        fake.say("That is all.", "m2");
        answer();
      });
      await expect(playOut(turn)).resolves.toMatchObject({ text: "That is all." });
      expect(session.closed).toBe(false);
      await session.close();
    });
  });

  it("clears unresolved subagent calls across turns so turn two links to its own launch", async () => {
    let turns = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        turns += 1;
        if (turns === 1) {
          // A subagent call in turn 1 whose completed result never names a child session.
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_turn_1",
            name: "subagent",
            status: "pending",
            rawInput: {},
          });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_turn_1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "Done inline." } }],
          });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_turn_2",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
        fake.childUpdate({ type: "status", status: "running" });
        fake.childUpdate({ type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    await playOut(session.runTurn({ prompt: "one" }));
    const parents: Array<string | undefined> = [];
    await playOut(
      session.runTurn({ prompt: "two", onBackgroundAgentUpdate: (info) => parents.push(info.parentToolCallId) }),
    );
    expect(parents).toEqual(["call_turn_2", "call_turn_2"]);
    await session.close();
  });

  it("unlinks a newly named call before child_update so a concurrent second child does not inherit it", async () => {
    const CHILD_1 = "ses_namedFirst000001";
    const CHILD_2 = "ses_namedSecond00002";
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_a",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_b",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
        // call_a names CHILD_1 before either child emits child_update.
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_a",
          status: "completed",
          rawInput: { agent: "general", description: "A" },
          content: [
            {
              type: "content",
              content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD_1}).` },
            },
          ],
        });
        // CHILD_2 reports in before call_b completes and before CHILD_1 reports in.
        fake.childUpdate({ childSessionId: CHILD_2, type: "status", status: "running" });
        fake.childUpdate({
          childSessionId: CHILD_2,
          type: "update",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `${CHILD_2}:r`,
            name: "read",
            status: "in_progress",
            rawInput: { path: "x.ts" },
          },
        });
        fake.childUpdate({ childSessionId: CHILD_1, type: "status", status: "running" });
        fake.update({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_b",
          status: "completed",
          rawInput: { agent: "general", description: "B" },
          content: [
            {
              type: "content",
              content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD_2}).` },
            },
          ],
        });
        fake.childUpdate({ childSessionId: CHILD_1, type: "status", status: "completed" });
        fake.childUpdate({ childSessionId: CHILD_2, type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const parents = new Map<string, string | undefined>();
    await playOut(
      session.runTurn({
        prompt: "two launches",
        onToolUse: (use) => {
          if (use.callId) parents.set(use.callId, use.parentToolCallId);
        },
      }),
    );
    expect(parents.get(`${CHILD_2}:r`)).toBe("call_b");
    await session.close();
  });
});
