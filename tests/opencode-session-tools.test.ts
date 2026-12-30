import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeOpencode, SESSION } from "./helpers/fake-opencode.js";
import { open } from "./helpers/opencode-session.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCode tool reports", () => {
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
    await session.runTurn({ prompt: "read", onToolUse: (use) => paths.push(use.summary) });
    expect(paths).toEqual(["root.ts", "child.ts"]);
    await session.close();
  });

  it("says which subagent a call is of, so that calls with one id stay apart", async () => {
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        const read = { sessionUpdate: "tool_call", name: "read", toolCallId: "r", status: "in_progress" };
        const done = { sessionUpdate: "tool_call_update", toolCallId: "r", status: "completed" };
        fake.update({ ...read, rawInput: { path: "root.ts" } });
        fake.childUpdate({ type: "update", update: { ...read, rawInput: { path: "child.ts" } } });
        fake.childUpdate({ type: "update", update: { ...done, rawOutput: "of the child" } });
        fake.update({ ...done, rawOutput: "of the root" });
        fake.childUpdate({ type: "status", status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode);
    const uses: unknown[] = [];
    const results: unknown[] = [];
    let agent: string | undefined;
    await session.runTurn({
      prompt: "read",
      onToolUse: ({ callId, agentId, summary }) => uses.push([callId, agentId, summary]),
      onToolResult: ({ callId, agentId }) => results.push([callId, agentId]),
      onBackgroundAgentUpdate: ({ id }) => {
        agent = id;
      },
    });
    expect(agent).toBeDefined();
    expect(uses).toEqual([
      ["r", undefined, "root.ts"],
      ["r", agent, "child.ts"],
    ]);
    expect(results).toEqual([
      ["r", agent],
      ["r", undefined],
    ]);
    await session.close();
  });

  it("refines an execute once using structured result metadata", async () => {
    const session = await open(
      fakeOpencode({
        onPrompt(message, fake) {
          fake.update({
            sessionUpdate: "tool_call",
            name: "execute",
            toolCallId: "e",
            status: "in_progress",
            rawInput: { code: "ignored" },
          });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "e",
            status: "completed",
            rawOutput: { metadata: { toolCalls: [{ tool: "parity.ping" }] } },
          });
          fake.respond(message.id, { stopReason: "end_turn" });
        },
      }),
    );
    const seen: unknown[] = [];
    await session.runTurn({
      prompt: "ping",
      onToolUse: (use) => seen.push(use),
      onToolResult: (result) => seen.push(result.refinedUse),
    });
    expect(seen).toMatchObject([
      { name: "execute", traceId: 1 },
      { name: "mcp__parity__ping", traceId: 1 },
    ]);
    await session.close();
  });

  it("keeps edit locations across partial updates and adds completed paths", async () => {
    const session = await open(
      fakeOpencode({
        onPrompt(message, fake) {
          fake.update({
            sessionUpdate: "tool_call",
            name: "patch",
            toolCallId: "p",
            status: "pending",
            locations: [{ path: "first.ts" }],
          });
          fake.update({ sessionUpdate: "tool_call_update", toolCallId: "p", status: "in_progress", locations: [] });
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "p",
            status: "completed",
            rawOutput: { metadata: { files: [{ file: "second.ts" }] } },
          });
          fake.respond(message.id, { stopReason: "end_turn" });
        },
      }),
    );
    const seen: unknown[] = [];
    await session.runTurn({
      prompt: "patch",
      onToolUse: (use) => seen.push(use.summary),
      onToolResult: (result) => seen.push(result.refinedUse?.filePaths),
    });
    expect(seen).toEqual(["first.ts", ["first.ts", "second.ts"]]);
    await session.close();
  });

  it("refines a title-only execute and retains child ownership", async () => {
    const session = await open(
      fakeOpencode({
        onPrompt(message, fake) {
          fake.update({ sessionUpdate: "tool_call", toolCallId: "parent", name: "subagent", status: "in_progress" });
          fake.childUpdate({ type: "status", status: "running" });
          fake.childUpdate({
            type: "update",
            update: { sessionUpdate: "tool_call", title: "execute", toolCallId: "e", status: "in_progress" },
          });
          fake.childUpdate({
            type: "update",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "e",
              status: "completed",
              rawOutput: { metadata: { toolCalls: [{ tool: "demo.lookup" }] } },
            },
          });
          fake.childUpdate({ type: "status", status: "completed" });
          fake.update({ sessionUpdate: "tool_call_update", toolCallId: "parent", status: "completed" });
          fake.respond(message.id, { stopReason: "end_turn" });
        },
      }),
    );
    const updates: unknown[] = [];
    await session.runTurn({
      prompt: "lookup",
      onToolResult: (result) => {
        if (result.refinedUse) updates.push(result.refinedUse);
      },
    });
    expect(updates).toMatchObject([{ name: "mcp__demo__lookup", parentToolCallId: "parent" }]);
    await session.close();
  });

  it("matches relative result paths to the session's absolute edit paths", async () => {
    const first = resolve("/tmp/project", "a.ts");
    const session = await open(
      fakeOpencode({
        onPrompt(message, fake) {
          fake.update({
            sessionUpdate: "tool_call",
            name: "edit",
            toolCallId: "p",
            status: "in_progress",
            rawInput: { path: first },
          });
          const files = [{ file: "a.ts" }, { file: "b.ts" }];
          fake.update({
            sessionUpdate: "tool_call_update",
            toolCallId: "p",
            status: "completed",
            rawOutput: { metadata: { files } },
          });
          fake.respond(message.id, { stopReason: "end_turn" });
        },
      }),
    );
    const edits: unknown[] = [];
    await session.runTurn({ prompt: "patch", onToolResult: (result) => edits.push(result.refinedUse?.filePaths) });
    expect(edits).toEqual([[first, "b.ts"]]);
    await session.close();
  });

  it("resolves permission paths against the session folder with a fresh set per request", async () => {
    const absolute = resolve("/tmp/project", "a.ts");
    const session = await open(
      fakeOpencode({
        onPrompt(message, fake) {
          fake.ask(0, "session/request_permission", {
            sessionId: SESSION,
            toolCall: { toolCallId: "e", name: "edit", rawInput: { path: "a.ts" }, locations: [{ path: absolute }] },
            options: [{ optionId: "once", kind: "allow_once" }],
          });
          setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
        },
      }),
    );
    const edits: unknown[] = [];
    await session.runTurn({
      prompt: "edit",
      onPermissionRequest: async ({ toolCall }) => {
        edits.push(toolCall.filePaths ?? [toolCall.summary]);
        return "once";
      },
    });
    expect(edits).toEqual([[absolute]]);
    await session.close();
  });
});
