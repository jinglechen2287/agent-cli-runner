import { describe, expect, it } from "vitest";
import { createAgySession, type ToolResultInfo, type ToolUseInfo } from "../src/index.js";
import { fakeSpawn } from "./helpers/fake-child.js";
import { replay } from "./helpers/replay.js";

describe("a recorded agy 1.5.13 turn", () => {
  it("replays a file read into the shared tool, text and usage shapes", async () => {
    const child = replay("agy/read-file.jsonl");
    const session = await createAgySession({
      cwd: "/tmp/project",
      mode: "accept-edits",
      spawnFn: fakeSpawn(child),
      stepReader: null,
      env: { HOME: "/nonexistent" },
    });
    const uses: ToolUseInfo[] = [];
    const results: ToolResultInfo[] = [];
    const result = await session.runTurn({
      prompt: "Read notes.txt with your file tool, then reply with its contents in one line.",
      onToolUse: (use) => uses.push(use),
      onToolResult: (toolResult) => results.push(toolResult),
    });
    expect(uses).toEqual([
      {
        callId: "call_12993297239072111632",
        name: "Read",
        summary: "/tmp/project/notes.txt",
        input: { Path: "/tmp/project/notes.txt" },
      },
    ]);
    expect(results.map((toolResult) => [toolResult.callId, toolResult.isError])).toEqual([
      ["call_12993297239072111632", undefined],
    ]);
    expect(result).toEqual({
      text: "rivers and mountains",
      exitCode: 0,
      sessionId: "11111111-2222-4333-8444-555555555555",
      usage: {
        contextTokens: 10919,
        inputTokens: 12335,
        cachedInputTokens: 7779,
        outputTokens: 1011,
        model: "gemini-3.8-flash",
        contextWindow: 1_048_576,
      },
    });
    await session.close();
  });
});
