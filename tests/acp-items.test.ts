import { describe, expect, it } from "vitest";
import {
  acpFinalUsage,
  acpPlanToolUse,
  acpUsage,
  isTerminalToolStatus,
  mergeAcpToolCall,
  permissionOptions,
  pickPermissionOption,
} from "../src/acp-items.js";

describe("mergeAcpToolCall", () => {
  it("merges updates, later fields winning, and keeps fields an ACP null leaves alone", () => {
    const started = mergeAcpToolCall(undefined, {
      toolCallId: "c1", name: "shell", kind: "execute", title: "shell", status: "pending", rawInput: {},
    })!;
    const running = mergeAcpToolCall(started, {
      toolCallId: "c1", status: "in_progress", title: "ls", rawInput: { command: "ls" },
      locations: [{ path: "/tmp" }, "junk"],
    })!;
    const done = mergeAcpToolCall(running, { toolCallId: "c1", status: "completed", rawOutput: { output: "a" } })!;
    const kept = mergeAcpToolCall(done, { toolCallId: "c1", rawOutput: null, content: null })!;
    expect(kept).toEqual({
      toolCallId: "c1",
      name: "shell",
      kind: "execute",
      title: "ls",
      status: "completed",
      rawInput: { command: "ls" },
      rawOutput: { output: "a" },
      locations: [{ path: "/tmp" }],
    });
  });

  it("answers undefined for an update with no tool call id", () => {
    expect(mergeAcpToolCall(undefined, { status: "pending" })).toBeUndefined();
  });
});

describe("isTerminalToolStatus", () => {
  it("is true for completed and failed only", () => {
    expect(["completed", "failed", "pending", "in_progress", undefined].map(isTerminalToolStatus))
      .toEqual([true, true, false, false, false]);
  });
});

describe("permission options", () => {
  const options = permissionOptions([
    { optionId: "once", kind: "allow_once", name: "Allow once" },
    { optionId: "always", kind: "allow_always", name: "Always allow" },
    { optionId: "reject", kind: "reject_once", name: "Reject" },
    { kind: "allow_once" },
    "junk",
  ]);

  it("keeps the well-formed options", () => {
    expect(options.map((option) => option.optionId)).toEqual(["once", "always", "reject"]);
  });

  it("picks by kind, falling back from an always kind to its once kind", () => {
    expect(pickPermissionOption(options, "allow_once")).toBe("once");
    expect(pickPermissionOption(options, "reject_always")).toBe("reject");
    expect(pickPermissionOption(options.slice(0, 1), "reject_once")).toBeUndefined();
  });
});

describe("acpPlanToolUse", () => {
  it("reports a plan update as a TodoWrite snapshot", () => {
    expect(acpPlanToolUse("s1", {
      entries: [{ content: "Read", status: "completed" }, { content: "Write", status: "in_progress" }],
    })).toMatchObject({ callId: "s1:plan", name: "TodoWrite", summary: "1/2 steps completed" });
  });
});

describe("usage", () => {
  it("reads a usage update as occupancy and window", () => {
    expect(acpUsage({ used: 10_539, size: 200_000 }, "opencode/big-pickle")).toEqual({
      contextTokens: 10_539,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      model: "opencode/big-pickle",
      contextWindow: 200_000,
    });
  });

  it("takes the prompt result's counts, adding thought tokens when output leaves them out", () => {
    const last = acpUsage({ used: 100, size: 1000 }, "m");
    const response = { usage: { inputTokens: 7, cachedReadTokens: 3, outputTokens: 5, thoughtTokens: 2 } };
    expect(acpFinalUsage(last, response.usage, "m")).toMatchObject({ inputTokens: 7, cachedInputTokens: 3, outputTokens: 5 });
    expect(acpFinalUsage(last, response.usage, "m", { addThoughtTokens: true })).toMatchObject({ outputTokens: 7, contextTokens: 100 });
  });

  it("keeps the last snapshot when the prompt reported no usage", () => {
    const last = acpUsage({ used: 100 }, undefined);
    expect(acpFinalUsage(last, undefined, undefined)).toBe(last);
  });
});
