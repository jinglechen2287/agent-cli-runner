import { expect, it } from "vitest";
import type { ClaudeContextUsage, ToolResultInfo, ToolUseInfo } from "../src/index.js";
import { makeFakeQuery, startSession } from "./helpers/fake-claude.js";
import { readRecording } from "./helpers/replay.js";

type Line = { sent: string } | { measured: ClaudeContextUsage } | { type: string };

/** A fake CLI that replays a recorded session. A line `{"sent": …}` is a prompt
 * it was given, and it writes the lines up to the next once it has that. They
 * name the prompts by `<prompt 1>`, since the runner makes their ids up. */
function replay(file: string) {
  const fake = makeFakeQuery();
  const lines = readRecording<Line>(file);
  const sent = lines.flatMap((line) => ("sent" in line ? [line.sent] : []));
  for (const line of lines) if ("measured" in line) fake.getContextUsage.mockResolvedValue(line.measured);
  const played = (async () => {
    let prompts = 0;
    for (const line of lines) {
      if ("measured" in line) continue;
      if ("sent" in line) await fake.waitForPrompt((prompts += 1));
      else
        fake.emit(
          JSON.parse(
            JSON.stringify(line).replace(/<prompt (\d+)>/g, (_, nth: string) => fake.uuids[Number(nth) - 1] ?? ""),
          ),
        );
    }
  })();
  return { fake, sent, played };
}

it("replays a read, a steer while it ran, and a compaction of Claude Code 2.1.358", async () => {
  const { fake, sent, played } = replay("claude/read-steer-compact.jsonl");
  const session = await startSession(fake, {
    cwd: "/tmp/project",
    newSessionId: "11111111-2222-4333-8444-555555555555",
  });
  const uses: ToolUseInfo[] = [];
  const results: ToolResultInfo[] = [];
  let streamed = "";
  let steered: Promise<void> | undefined;
  const answer = await session.runTurn({
    prompt: "Read a.txt with your Read tool, then reply with the number in it.",
    onAssistantTextDelta: (text) => {
      streamed += text;
    },
    onToolUse(use) {
      uses.push(use);
      steered ??= session.steer({ prompt: "Also end your reply with the word BANANA." });
    },
    onToolResult: (result) => results.push(result),
  });
  await steered;
  expect(answer).toMatchObject({
    text: "The number in a.txt is 42.\n\nBANANA",
    exitCode: 0,
    sessionId: "11111111-2222-4333-8444-555555555555",
    usage: {
      contextTokens: 5_320,
      inputTokens: 2,
      cachedInputTokens: 5_078,
      model: "claude-haiku-5-5",
      contextWindow: 1_000_000,
    },
  });
  expect(streamed).toBe(answer.text);
  expect(uses).toMatchObject([{ callId: "toolu-1", name: "Read", summary: "/tmp/project/a.txt" }]);
  expect(results).toMatchObject([{ callId: "toolu-1", content: "1\tThe answer is 42.\n2\t" }]);
  const compactions: unknown[] = [];
  const compacted = await session.compact({
    onCompactionStart: (info) => compactions.push(info),
    onCompaction: (info) => compactions.push(info),
  });
  expect(compacted).toMatchObject({ text: "", exitCode: 0, usage: { contextTokens: 5_942, contextWindow: 1_000_000 } });
  expect(compactions).toEqual([{ trigger: "manual" }, { trigger: "manual", preTokens: 5_423, postTokens: 892 }]);
  await played;
  expect(fake.prompts).toEqual(sent);
  await session.close();
});
