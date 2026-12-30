import { describe, expect, it } from "vitest";
import { createCodexAppServerSession, type ToolResultInfo, type ToolUseInfo } from "../src/index.js";
import { fakeSpawn } from "./helpers/fake-child.js";
import { replay } from "./helpers/replay.js";

const TURN = { effort: "low", sandboxPolicy: { type: "readOnly" } } as const;
const open = (file: string) =>
  createCodexAppServerSession({ cwd: "/tmp/project", archive: true, env: {}, spawnFn: fakeSpawn(replay(file)) });

describe("recorded Codex 0.180.0 sessions", () => {
  it("replay a command, a steer while it ran, and a compaction", async () => {
    const session = await open("codex/command-steer-compact.jsonl");
    const uses: ToolUseInfo[] = [];
    const results: ToolResultInfo[] = [];
    const said: string[] = [];
    let steered: Promise<void> | undefined;
    const answer = await session.runTurn({
      ...TURN,
      prompt: "Run a shell command that prints a.txt, then reply with the number in it.",
      onAssistantText: (text) => said.push(text),
      onToolUse(use) {
        uses.push(use);
        steered ??= session.steer({ prompt: "Also end your reply with the word BANANA." });
      },
      onToolResult: (result) => results.push(result),
    });
    await steered;
    expect(answer).toMatchObject({
      text: "42 BANANA",
      exitCode: 0,
      sessionId: "thread-1",
      usage: {
        contextTokens: 14_560,
        inputTokens: 83,
        cachedInputTokens: 14_477,
        outputTokens: 7,
        model: "gpt-6.2-astra",
        contextWindow: 828_400,
      },
    });
    expect(said).toEqual(["I\u2019ll print `a.txt` to read the number.", "42 BANANA"]);
    expect(uses).toMatchObject([{ callId: "exec-1", name: "Bash" }]);
    expect(results).toMatchObject([
      { callId: "exec-1", content: { aggregatedOutput: "The answer is 42.\n", exitCode: 0 } },
    ]);
    const compactions: string[] = [];
    const compacted = await session.compact({
      onCompactionStart: () => compactions.push("start"),
      onCompaction: () => compactions.push("done"),
    });
    expect(compacted).toMatchObject({ text: "", exitCode: 0, usage: { contextTokens: 18_243 } });
    expect(compactions).toEqual(["start", "done"]);
    await session.close();
  });

  it("replay a stopped turn, and the next on the same session", async () => {
    const session = await open("codex/interrupt.jsonl");
    const controller = new AbortController();
    await expect(
      session.runTurn({
        ...TURN,
        prompt: "Count from 1 to 300, one number per line, without using any tool.",
        signal: controller.signal,
        onAssistantTextDelta: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(session.closed).toBe(false);
    await expect(session.runTurn({ ...TURN, prompt: "Reply with the single word READY." })).resolves.toMatchObject({
      text: "READY",
    });
    await session.close();
  });
});
