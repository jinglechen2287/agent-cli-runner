import { describe, expect, it } from "vitest";
import {
  hermesPaths,
  hermesToolName,
  hermesToolResult,
  hermesToolUse,
  hermesTurnUsage,
  hermesUsageTotals,
  isPermissionCardId,
  NO_USAGE,
} from "../src/hermes/items.js";

describe("hermesToolName", () => {
  it("maps Hermes's own tools to the shared names, from the title before the colon", () => {
    expect(hermesToolName({ toolCallId: "1", title: "terminal: ls -la" })).toBe("Bash");
    expect(hermesToolName({ toolCallId: "2", title: "read_file: /tmp/a.txt" })).toBe("Read");
    expect(hermesToolName({ toolCallId: "3", title: "patch (replace): /tmp/a.txt" })).toBe("Edit");
    expect(hermesToolName({ toolCallId: "4", title: "delegate_task: research" })).toBe("Agent");
    expect(hermesToolName({ toolCallId: "5", title: "vision_analyze" })).toBe("vision_analyze");
  });

  it("names an editor MCP tool after the server the session passed", () => {
    const call = { toolCallId: "1", title: "mcp__editor_my_server_0a1b2c3d__show_screen: {}" };
    expect(hermesToolName(call, ["my-server"])).toBe("mcp__my-server__show_screen");
    // One that could be read as another server's tool keeps Hermes's own name.
    expect(hermesToolName(call, ["my__server"])).toBe("mcp__editor_my_server_0a1b2c3d__show_screen");
    expect(hermesToolName(call, ["other"])).toBe("mcp__editor_my_server_0a1b2c3d__show_screen");
  });

  it("leaves a name Hermes cut to 64 characters as Hermes sent it", () => {
    const clamped = `mcp__editor_glasses_0a1b2c3d__${"x".repeat(25)}_deadbeef`;
    expect(clamped).toHaveLength(64);
    expect(hermesToolName({ toolCallId: "1", title: clamped }, ["glasses"])).toBe(clamped);
  });

  it("keeps a tool named after an Object property as it is", () => {
    expect(hermesToolName({ toolCallId: "1", title: "constructor: x" })).toBe("constructor");
    expect(hermesToolName({ toolCallId: "2", title: "toString" })).toBe("toString");
  });

  it("unwraps the first call of the tool-search bridge", () => {
    const call = {
      toolCallId: "1",
      title: "tool_call",
      rawInput: { calls: [{ name: "mcp__editor_glasses_0a1b2c3d__reply", arguments: {} }] },
    };
    expect(hermesToolName(call, ["glasses"])).toBe("mcp__glasses__reply");
  });
});

describe("Hermes tool events", () => {
  it("reports a use with the title's preview and a result from the content", () => {
    const call = {
      toolCallId: "tc-1",
      title: "terminal: echo hi",
      kind: "execute",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "hi" } }],
    };
    expect(hermesToolUse(call)).toEqual({ callId: "tc-1", name: "Bash", summary: "echo hi" });
    expect(hermesToolResult(call)).toEqual({ callId: "tc-1", content: call.content });
  });

  it("collects the paths of locations and diffs, splitting a multi-file patch", () => {
    expect(
      hermesPaths({
        toolCallId: "edit-approval-1",
        locations: [{ path: "/w/a.ts" }],
        content: [{ type: "diff", path: "/w/b.ts,/w/c.ts", oldText: "", newText: "x" }],
      }),
    ).toEqual(["/w/a.ts", "/w/b.ts", "/w/c.ts"]);
  });

  it.each([
    ["/w/a,b.ts", ["/w/a,b.ts"]],
    ["/w/a,b.ts,/w/c.ts", ["/w/a,b.ts", "/w/c.ts"]],
    ["C:\\w\\a,b.ts,C:\\w\\c.ts", ["C:\\w\\a,b.ts", "C:\\w\\c.ts"]],
    ["a.ts,lib/b.ts", ["a.ts", "lib/b.ts"]],
  ])("reads the files that a patch of %s names", (path, files) => {
    expect(
      hermesPaths({ toolCallId: "edit-approval-1", content: [{ type: "diff", path, oldText: "", newText: "x" }] }),
    ).toEqual(files);
  });

  it("names every file of an edit", () => {
    const edit = {
      toolCallId: "tc-2",
      title: "patch (replace): /w/a.ts",
      locations: [{ path: "/w/a.ts" }, { path: "/w/b.ts" }],
    };
    expect(hermesToolUse(edit)).toMatchObject({ name: "Edit", filePaths: ["/w/a.ts", "/w/b.ts"] });
  });

  it("tells permission cards from tools", () => {
    expect(isPermissionCardId("perm-check-3")).toBe(true);
    expect(isPermissionCardId("edit-approval-1")).toBe(true);
    expect(isPermissionCardId("model-confirm-0123456789ab")).toBe(true);
    expect(isPermissionCardId("tc-1")).toBe(false);
  });
});

describe("hermesTurnUsage", () => {
  const context = { used: 9_000, size: 272_000 };

  it("reports the difference between running totals, input fresh and cached apart", () => {
    const before = { inputTokens: 1000, cachedReadTokens: 5000, outputTokens: 100 };
    const after = { inputTokens: 1300, cachedReadTokens: 13_000, outputTokens: 160 };
    expect(hermesTurnUsage(after, before, context, "openai-codex:gpt-5.5")).toEqual({
      contextTokens: 9_000,
      inputTokens: 300,
      cachedInputTokens: 8000,
      outputTokens: 60,
      model: "openai-codex:gpt-5.5",
      contextWindow: 272_000,
    });
  });

  it("takes totals that went down as the turn's own: Hermes restarted its counts", () => {
    const before = { inputTokens: 5000, cachedReadTokens: 5000, outputTokens: 500 };
    const after = { inputTokens: 200, cachedReadTokens: 0, outputTokens: 20 };
    expect(hermesTurnUsage(after, before, undefined, undefined)).toEqual({
      contextTokens: 200,
      inputTokens: 200,
      cachedInputTokens: 0,
      outputTokens: 20,
    });
  });

  it("reports nothing without a starting total, or without totals", () => {
    const totals = { inputTokens: 1, cachedReadTokens: 0, outputTokens: 1 };
    expect(hermesTurnUsage(totals, undefined, context, undefined)).toBeUndefined();
    expect(hermesTurnUsage(undefined, NO_USAGE, context, undefined)).toBeUndefined();
  });

  it("catches a restart that left every total higher: a turn reads its whole context at least once", () => {
    // Live, Claude Haiku: a turn's own effort made Hermes rebuild its agent,
    // and the new turn alone outgrew the earlier totals.
    const before = { inputTokens: 4, cachedReadTokens: 12_591, outputTokens: 3 };
    const after = { inputTokens: 4, cachedReadTokens: 16_143, outputTokens: 3 };
    expect(hermesTurnUsage(after, before, { used: 16_164 }, undefined)).toMatchObject({
      inputTokens: 4,
      cachedInputTokens: 16_143,
      outputTokens: 3,
    });
  });

  it("reads the totals of a prompt response", () => {
    expect(hermesUsageTotals({ inputTokens: 5, outputTokens: 2, cachedReadTokens: 9, totalTokens: 16 })).toEqual({
      inputTokens: 5,
      cachedReadTokens: 9,
      outputTokens: 2,
    });
    expect(hermesUsageTotals(undefined)).toBeUndefined();
    expect(hermesUsageTotals({})).toBeUndefined();
  });

  it("counts cache writes, which only totalTokens includes, as fresh input", () => {
    // Live, Claude Haiku's first turn: 16k tokens written to the cache.
    expect(hermesUsageTotals({ inputTokens: 4, outputTokens: 4, cachedReadTokens: 0, totalTokens: 16_198 })).toEqual({
      inputTokens: 16_194,
      cachedReadTokens: 0,
      outputTokens: 4,
    });
  });

  it("reads no totals from a cancelled prompt's zeros", () => {
    expect(hermesUsageTotals({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })).toBeUndefined();
  });
});
