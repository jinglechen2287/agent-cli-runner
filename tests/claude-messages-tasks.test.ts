import { afterEach, describe, expect, it, vi } from "vitest";
import { createClaudeTurnTranslator } from "../src/index.js";
import { feed } from "./helpers/fake-claude.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("createClaudeTurnTranslator background agents", () => {
  it("emits full lifecycle snapshots for background subagents", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const onBackgroundAgentUpdate = vi.fn();
    const t = createClaudeTurnTranslator({ onBackgroundAgentUpdate });

    t.handle({
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      tool_use_id: "tool-1",
      description: "Inspect authentication",
      subagent_type: "Explore",
      task_type: "local_agent",
    });
    vi.setSystemTime(2_000);
    t.handle({
      type: "system",
      subtype: "task_progress",
      task_id: "task-1",
      tool_use_id: "tool-1",
      description: "Inspect authentication",
      subagent_type: "Explore",
      usage: { total_tokens: 1200, tool_uses: 4, duration_ms: 900 },
      last_tool_name: "Grep",
      summary: "Found the session middleware",
    });
    vi.setSystemTime(2_500);
    t.handle({
      type: "system",
      subtype: "task_progress",
      task_id: "task-1",
      usage: { duration_ms: 1_400 },
    });
    vi.setSystemTime(3_000);
    t.handle({
      type: "system",
      subtype: "task_updated",
      task_id: "task-1",
      patch: { status: "completed", end_time: 2_900 },
    });
    vi.setSystemTime(4_000);
    t.handle({
      type: "system",
      subtype: "task_updated",
      task_id: "task-1",
      patch: { status: "completed", end_time: 3_900 },
    });

    const base = {
      id: "task-1",
      provider: "claude",
      parentToolCallId: "tool-1",
      description: "Inspect authentication",
      startedAt: 1_000,
    };
    const progressed = {
      ...base,
      agentType: "Explore",
      summary: "Found the session middleware",
    };
    expect(onBackgroundAgentUpdate.mock.calls).toEqual([
      [{ ...base, agentType: "Explore", status: "running", updatedAt: 1_000 }],
      [
        {
          ...progressed,
          status: "running",
          progress: { totalTokens: 1200, toolUses: 4, durationMs: 900, lastToolName: "Grep" },
          updatedAt: 2_000,
        },
      ],
      [
        {
          ...progressed,
          status: "running",
          progress: { totalTokens: 1200, toolUses: 4, durationMs: 1_400, lastToolName: "Grep" },
          updatedAt: 2_500,
        },
      ],
      [
        {
          ...progressed,
          status: "completed",
          progress: { totalTokens: 1200, toolUses: 4, durationMs: 1_400, lastToolName: "Grep" },
          updatedAt: 3_000,
          endedAt: 2_900,
        },
      ],
      [
        {
          ...progressed,
          status: "completed",
          progress: { totalTokens: 1200, toolUses: 4, durationMs: 1_400, lastToolName: "Grep" },
          updatedAt: 4_000,
          endedAt: 2_900,
        },
      ],
    ]);
  });

  it("contains background-agent callback errors", () => {
    const t = createClaudeTurnTranslator({
      onBackgroundAgentUpdate: () => {
        throw new Error("host callback failed");
      },
    });
    expect(() =>
      t.handle({
        type: "system",
        subtype: "task_started",
        task_id: "task-1",
        description: "Inspect authentication",
        task_type: "local_agent",
      }),
    ).not.toThrow();
  });

  it("does not report background shell tasks as background agents", () => {
    const onBackgroundAgentUpdate = vi.fn();
    feed({ onBackgroundAgentUpdate }, [
      {
        type: "system",
        subtype: "task_started",
        task_id: "bash-1",
        description: "Run tests",
        task_type: "local_bash",
      },
    ]);
    expect(onBackgroundAgentUpdate).not.toHaveBeenCalled();
  });

  it("recognizes an older untyped task by its Agent tool correlation", () => {
    const onBackgroundAgentUpdate = vi.fn();
    feed({ onBackgroundAgentUpdate }, [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tool-legacy",
              name: "Agent",
              input: { description: "Inspect authentication" },
            },
          ],
        },
      },
      {
        type: "system",
        subtype: "task_started",
        task_id: "task-legacy",
        tool_use_id: "tool-legacy",
        description: "Inspect authentication",
      },
      {
        type: "system",
        subtype: "task_updated",
        task_id: "task-legacy",
        patch: { status: "killed", error: "Stopped by parent" },
      },
    ]);
    expect(onBackgroundAgentUpdate).toHaveBeenCalledTimes(2);
    expect(onBackgroundAgentUpdate.mock.calls[1]?.[0]).toMatchObject({
      id: "task-legacy",
      parentToolCallId: "tool-legacy",
      status: "interrupted",
      error: "Stopped by parent",
      endedAt: expect.any(Number),
    });
  });

  it("does not resurrect a finished background agent from a trailing progress rollup", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const onBackgroundAgentUpdate = vi.fn();
    feed({ onBackgroundAgentUpdate }, [
      { type: "system", subtype: "task_started", task_id: "task-1", task_type: "local_agent" },
      {
        type: "system",
        subtype: "task_updated",
        task_id: "task-1",
        patch: { status: "completed", end_time: 900 },
      },
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task-1",
        usage: { total_tokens: 2_000 },
      },
    ]);
    const last = onBackgroundAgentUpdate.mock.calls.at(-1)?.[0];
    expect(last).toMatchObject({
      id: "task-1",
      status: "completed",
      endedAt: 900,
      progress: { totalTokens: 2_000 },
    });
  });

  it("keeps how an agent first ended, taking only details from later updates", () => {
    const onBackgroundAgentUpdate = vi.fn();
    const t = feed({ onBackgroundAgentUpdate }, [
      { type: "system", subtype: "task_started", task_id: "task-1", task_type: "local_agent" },
      { type: "system", subtype: "task_updated", task_id: "task-1", patch: { status: "killed", end_time: 900 } },
      {
        type: "system",
        subtype: "task_updated",
        task_id: "task-1",
        patch: { status: "running", error: "Stopped by parent" },
      },
      { type: "system", subtype: "task_updated", task_id: "task-1", patch: { status: "completed", end_time: 1_900 } },
    ]);
    expect(onBackgroundAgentUpdate.mock.calls.at(-1)?.[0]).toMatchObject({
      status: "interrupted",
      endedAt: 900,
      error: "Stopped by parent",
    });
    expect(t.liveTaskIds.size).toBe(0);
  });

  it("shows an agent running again when the CLI starts its task anew", () => {
    const onBackgroundAgentUpdate = vi.fn();
    const started = { type: "system", subtype: "task_started", task_id: "task-1", task_type: "local_agent" };
    const t = feed({ onBackgroundAgentUpdate }, [
      started,
      { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed" },
      started,
    ]);
    expect(onBackgroundAgentUpdate.mock.calls.at(-1)?.[0]).toMatchObject({ status: "running" });
    expect([...t.liveTaskIds]).toEqual(["task-1"]);
  });
});

describe("createClaudeTurnTranslator task tracking", () => {
  it("tracks every started task until it settles", () => {
    const t = createClaudeTurnTranslator({});
    for (const [taskId, taskType] of [
      ["bash-1", "local_bash"],
      ["bash-2", "local_bash"],
      ["agent-1", "local_agent"],
      ["monitor-1", "monitor"],
      ["agent-2", "local_agent"],
      ["agent-3", "local_agent"],
      ["agent-4", "local_agent"],
    ] as const) {
      t.handle({ type: "system", subtype: "task_started", task_id: taskId, task_type: taskType });
    }
    expect([...t.liveTaskIds].sort()).toEqual([
      "agent-1",
      "agent-2",
      "agent-3",
      "agent-4",
      "bash-1",
      "bash-2",
      "monitor-1",
    ]);

    t.handle({ type: "system", subtype: "task_notification", task_id: "bash-1", status: "completed" });
    t.handle({ type: "system", subtype: "task_notification", task_id: "bash-2", status: "failed" });
    t.handle({ type: "system", subtype: "task_notification", task_id: "monitor-1", status: "stopped" });
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-1", patch: { status: "completed" } });
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-2", patch: { status: "failed" } });
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-3", patch: { status: "killed" } });
    // A non-terminal update leaves the task live.
    t.handle({ type: "system", subtype: "task_updated", task_id: "agent-4", patch: { status: "running" } });

    expect([...t.liveTaskIds]).toEqual(["agent-4"]);
  });

  it("flips done only once the result arrives", () => {
    const t = createClaudeTurnTranslator({});
    t.handle({ type: "system", subtype: "init", session_id: "s" });
    t.handle({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } });
    t.handle({ type: "system", subtype: "task_started", task_id: "x", task_type: "local_bash" });
    expect(t.done).toBe(false);
    t.handle({ type: "result", subtype: "success", result: "hi", session_id: "s" });
    expect(t.done).toBe(true);
  });
});
