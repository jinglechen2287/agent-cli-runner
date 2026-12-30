import { describe, expect, it, vi } from "vitest";
import { feed } from "./helpers/fake-claude.js";

describe("createClaudeTurnTranslator tool calls", () => {
  it("emits tool_use events via onToolUse", () => {
    const onToolUse = vi.fn();
    feed({ onToolUse }, [
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "src/Button.tsx" } }],
        },
      },
    ]);
    expect(onToolUse).toHaveBeenCalledWith({
      callId: "t1",
      name: "Edit",
      summary: "src/Button.tsx",
      input: { file_path: "src/Button.tsx" },
      filePaths: ["src/Button.tsx"],
    });
  });

  it.each(["Edit", "MultiEdit"])("names the file of an %s as it was written, however long", (name) => {
    const onToolUse = vi.fn();
    const path = `/work/${"folder with  spaces/".repeat(30)}a.ts`;
    feed({ onToolUse }, [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name, input: { file_path: path } }] } },
    ]);
    expect(onToolUse).toHaveBeenCalledWith(expect.objectContaining({ name, filePaths: [path] }));
  });

  it("reports a replayed call and its result once, with the subagent that made it", () => {
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    const call = {
      type: "assistant",
      parent_tool_use_id: "agent-call",
      message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
    };
    const answer = {
      type: "user",
      parent_tool_use_id: "agent-call",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.ts" }] },
    };
    feed({ onToolUse, onToolResult }, [call, call, answer, call, answer]);
    expect(onToolUse.mock.calls).toEqual([[expect.objectContaining({ callId: "t1", parentToolCallId: "agent-call" })]]);
    expect(onToolResult.mock.calls).toEqual([
      [expect.objectContaining({ callId: "t1", parentToolCallId: "agent-call" })],
    ]);
  });

  it("reports every call that has no id", () => {
    const onToolUse = vi.fn();
    const call = {
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "ls" } }] },
    };
    feed({ onToolUse }, [call, call]);
    expect(onToolUse).toHaveBeenCalledTimes(2);
  });

  it("summarizes each known tool by its most identifying input field", () => {
    const cases: Array<{
      name: string;
      input: Record<string, unknown>;
      summary: string | undefined;
    }> = [
      { name: "Read", input: { file_path: "a.ts" }, summary: "a.ts" },
      { name: "Bash", input: { command: "pnpm test" }, summary: "pnpm test" },
      { name: "Grep", input: { pattern: "TODO" }, summary: "TODO" },
      { name: "WebFetch", input: { url: "https://x.dev" }, summary: "https://x.dev" },
      { name: "WebSearch", input: { query: "vitest" }, summary: "vitest" },
      {
        name: "TaskCreate",
        input: { subject: "Ship task indicators" },
        summary: "Ship task indicators",
      },
      {
        name: "TaskUpdate",
        input: { taskId: "12", status: "in_progress" },
        summary: "Task #12 · in progress",
      },
      { name: "TodoWrite", input: { todos: [] }, summary: undefined },
      { name: "Skill", input: { skill: "code-review" }, summary: "code-review" },
      { name: "Skill", input: { skill: "linear", args: "list" }, summary: "linear · list" },
      { name: "mcp__linear__create_issue", input: { title: "Bug" }, summary: undefined },
    ];

    for (const c of cases) {
      const onToolUse = vi.fn();
      feed({ onToolUse }, [
        {
          type: "assistant",
          message: { content: [{ type: "tool_use", id: "t", name: c.name, input: c.input }] },
        },
      ]);
      expect(onToolUse).toHaveBeenCalledWith({
        callId: "t",
        name: c.name,
        ...(c.summary !== undefined ? { summary: c.summary } : {}),
        input: c.input,
      });
    }
  });

  it("normalizes Claude TodoWrite todos into a plan snapshot", () => {
    const onToolUse = vi.fn();
    feed({ onToolUse }, [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t",
              name: "TodoWrite",
              input: {
                todos: [
                  { content: "Map plumbing", status: "completed", activeForm: "Mapping" },
                  { content: "Wire endpoint", status: "in_progress", activeForm: "Wiring" },
                  { content: "Verify", status: "pending", activeForm: "Verifying" },
                ],
              },
            },
          ],
        },
      },
    ]);
    expect(onToolUse).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "TodoWrite",
        summary: "1/3 steps completed",
        planItems: [
          { text: "Map plumbing", status: "completed" },
          { text: "Wire endpoint", status: "in_progress" },
          { text: "Verify", status: "pending" },
        ],
      }),
    );
  });

  it("normalizes a camelCase todo status the way Codex statuses are", () => {
    const onToolUse = vi.fn();
    feed({ onToolUse }, [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t",
              name: "TodoWrite",
              input: { todos: [{ content: "Wire endpoint", status: "inProgress" }] },
            },
          ],
        },
      },
    ]);
    expect(onToolUse).toHaveBeenCalledWith(
      expect.objectContaining({
        planItems: [{ text: "Wire endpoint", status: "in_progress" }],
      }),
    );
  });

  it("leaves an empty TodoWrite without a plan snapshot", () => {
    const onToolUse = vi.fn();
    feed({ onToolUse }, [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t", name: "TodoWrite", input: { todos: [] } }] },
      },
    ]);
    expect(onToolUse).toHaveBeenCalledWith({ callId: "t", name: "TodoWrite", input: { todos: [] } });
  });

  it("collapses a multiline command into a one-line summary", () => {
    const onToolUse = vi.fn();
    feed({ onToolUse }, [
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "pnpm build\n  && pnpm test" } }],
        },
      },
    ]);
    expect(onToolUse).toHaveBeenCalledWith({
      callId: "t",
      name: "Bash",
      summary: "pnpm build && pnpm test",
      input: { command: "pnpm build\n  && pnpm test" },
    });
  });

  it("omits the summary when the input field is empty or whitespace", () => {
    const onToolUse = vi.fn();
    feed({ onToolUse }, [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "   " } }] },
      },
    ]);
    expect(onToolUse).toHaveBeenCalledWith({ callId: "t", name: "Bash", input: { command: "   " } });
  });

  it("emits Claude tool results with their matching call id", () => {
    const onToolResult = vi.fn();
    feed({ onToolResult }, [
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "task-create-1",
              content: "Task #7 created successfully: Ship task indicators",
              is_error: false,
            },
          ],
        },
      },
    ]);
    expect(onToolResult).toHaveBeenCalledWith({
      callId: "task-create-1",
      content: "Task #7 created successfully: Ship task indicators",
      isError: false,
    });
  });

  it("passes a tool result's structured output through", () => {
    const onToolResult = vi.fn();
    const output = { worktreePath: "/repo/.claude/worktrees/feature", worktreeBranch: "feature", message: "Entered" };
    feed({ onToolResult }, [
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "enter-1", content: "Entered" }] },
        tool_use_result: output,
      },
    ]);
    expect(onToolResult).toHaveBeenCalledWith({ callId: "enter-1", content: "Entered", structured: output });
  });

  it("passes over a user message whose content is plain text", () => {
    const onToolResult = vi.fn();
    const t = feed({ onToolResult }, [{ type: "user", message: { content: "hello" }, tool_use_result: { x: 1 } }]);
    expect(onToolResult).not.toHaveBeenCalled();
    expect(t.done).toBe(false);
  });

  it("leaves structured output off when one message answers several calls", () => {
    const onToolResult = vi.fn();
    feed({ onToolResult }, [
      {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "a", content: "one" },
            { type: "tool_result", tool_use_id: "b", content: "two" },
          ],
        },
        tool_use_result: { worktreePath: "/somewhere" },
      },
    ]);
    expect(onToolResult).toHaveBeenNthCalledWith(1, { callId: "a", content: "one" });
    expect(onToolResult).toHaveBeenNthCalledWith(2, { callId: "b", content: "two" });
  });

  it("names the subagent call behind a subagent's tool use and result", () => {
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    feed({ onToolUse, onToolResult }, [
      {
        type: "assistant",
        parent_tool_use_id: "agent-1",
        message: { content: [{ type: "tool_use", id: "inner", name: "EnterWorktree", input: { name: "x" } }] },
      },
      {
        type: "user",
        parent_tool_use_id: "agent-1",
        message: { content: [{ type: "tool_result", tool_use_id: "inner", content: "Entered" }] },
      },
    ]);
    expect(onToolUse).toHaveBeenCalledWith({
      callId: "inner",
      name: "EnterWorktree",
      input: { name: "x" },
      parentToolCallId: "agent-1",
    });
    expect(onToolResult).toHaveBeenCalledWith({ callId: "inner", content: "Entered", parentToolCallId: "agent-1" });
  });
});
