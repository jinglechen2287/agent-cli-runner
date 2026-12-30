import { describe, expect, it } from "vitest";
import { callbacksUntil } from "../src/callbacks.js";
import type { BackgroundAgentInfo, TokenUsage, ToolUseInfo } from "../src/index.js";

describe("callbacksUntil", () => {
  const agent = (): BackgroundAgentInfo => ({
    id: "agent-1",
    provider: "claude",
    status: "running",
    startedAt: 1,
    updatedAt: 2,
    progress: { toolUses: 3 },
  });
  const usage = (): TokenUsage => ({ contextTokens: 100, inputTokens: 90, cachedInputTokens: 0, outputTokens: 10 });

  const use = (): ToolUseInfo => ({
    callId: "t1",
    name: "Edit",
    filePaths: ["a.txt"],
    input: { path: "a.txt", edits: [{ old: "one", new: "two" }] },
  });

  it("keeps what a host does to a snapshot from the runner's own", () => {
    const told = callbacksUntil(() => false, {
      onUsage: (own) => {
        own.contextTokens = 0;
      },
      onBackgroundAgentUpdate(own) {
        own.status = "failed";
        own.progress!.toolUses = 0;
      },
      onToolUse(own) {
        own.filePaths?.push("b.txt");
        Object.assign(own.input!, { path: "b.txt" });
        (own.input!.edits as object[]).pop();
      },
    });
    const kept = { usage: usage(), agent: agent(), use: use() };
    told.onUsage?.(kept.usage);
    told.onBackgroundAgentUpdate?.(kept.agent);
    told.onToolUse?.(kept.use);
    expect(kept).toEqual({ usage: usage(), agent: agent(), use: use() });
  });

  it("keeps what the runner does to a snapshot later from the host's", () => {
    const heard: unknown[] = [];
    const told = callbacksUntil(() => false, {
      onUsage: (own) => heard.push(own),
      onBackgroundAgentUpdate: (own) => heard.push(own),
    });
    const kept = { usage: usage(), agent: agent() };
    told.onUsage?.(kept.usage);
    told.onBackgroundAgentUpdate?.(kept.agent);
    kept.usage.contextTokens = 0;
    kept.agent.progress!.toolUses = 0;
    expect(heard).toEqual([usage(), agent()]);
  });

  it("tells nothing more once the run is over", () => {
    let over = false;
    const heard: string[] = [];
    const told = callbacksUntil(() => over, { onAssistantText: (text) => heard.push(text) });
    told.onAssistantText?.("one");
    over = true;
    told.onAssistantText?.("two");
    expect(heard).toEqual(["one"]);
  });

  it("goes on when the host throws or rejects, and not when it can't be handed its own copy", async () => {
    const told = callbacksUntil(() => false, {
      onAssistantText: () => {
        throw new Error("the host's");
      },
      // Typed as if it answered nothing, which a host's async function gets past.
      onUsage: (async () => {
        throw new Error("the host's");
      }) as () => void,
      onToolUse: () => {},
    });
    expect(() => told.onAssistantText?.("one")).not.toThrow();
    expect(() => told.onUsage?.(usage())).not.toThrow();
    // A function can't be cloned.
    expect(() => told.onToolUse?.({ name: "Bash", input: { run: () => {} } })).toThrow();
  });
});
