import { describe, expect, it, vi } from "vitest";
import { feed } from "./helpers/fake-claude.js";

describe("createClaudeTurnTranslator", () => {
  it("emits the session id from the system.init event and returns it in the outcome", () => {
    const onSessionId = vi.fn();
    const t = feed({ onSessionId }, [{ type: "system", subtype: "init", session_id: "sess-1" }]);
    expect(onSessionId).toHaveBeenCalledWith("sess-1");
    expect(onSessionId).toHaveBeenCalledTimes(1);
    expect(t.finish().sessionId).toBe("sess-1");
  });

  it("deduplicates the session id across init and result within one turn", () => {
    const onSessionId = vi.fn();
    const t = feed({ onSessionId }, [
      { type: "system", subtype: "init", session_id: "sess-1" },
      { type: "result", subtype: "success", result: "ok", session_id: "sess-1" },
    ]);
    expect(onSessionId).toHaveBeenCalledTimes(1);
    expect(t.finish().sessionId).toBe("sess-1");
  });

  it("emits assistant text via onAssistantText", () => {
    const onAssistantText = vi.fn();
    feed({ onAssistantText }, [{ type: "assistant", message: { content: [{ type: "text", text: "Hello there" }] } }]);
    expect(onAssistantText).toHaveBeenCalledWith("Hello there");
  });

  it("ignores non-object input", () => {
    const onAssistantText = vi.fn();
    const t = feed({ onAssistantText }, [
      null,
      "x",
      42,
      ["assistant"],
      { type: "assistant", message: { content: [{ type: "text", text: "ok" }] } },
    ]);
    expect(onAssistantText).toHaveBeenCalledTimes(1);
    expect(onAssistantText).toHaveBeenCalledWith("ok");
    expect(t.done).toBe(false);
  });

  it("emits text deltas in order and still reports the completed message", () => {
    const onAssistantTextDelta = vi.fn();
    const onAssistantText = vi.fn();
    feed({ onAssistantTextDelta, onAssistantText }, [
      ...["Hello", " there"].map((text) => ({
        type: "stream_event",
        event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } },
      })),
      { type: "assistant", message: { content: [{ type: "text", text: "Hello there" }] } },
    ]);
    expect(onAssistantTextDelta.mock.calls.map(([chunk]) => chunk)).toEqual(["Hello", " there"]);
    expect(onAssistantText).toHaveBeenCalledWith("Hello there");
  });

  // Extended thinking and streamed tool input share the content_block_delta
  // envelope; only text_delta belongs in the transcript.

  it("ignores thinking, signature, and tool-input deltas", () => {
    const onAssistantTextDelta = vi.fn();
    const deltas = [
      { type: "thinking_delta", thinking: "pondering" },
      { type: "signature_delta", signature: "sig" },
      { type: "input_json_delta", partial_json: '{"a":' },
    ];
    feed(
      { onAssistantTextDelta },
      deltas.map((delta) => ({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta },
      })),
    );
    expect(onAssistantTextDelta).not.toHaveBeenCalled();
  });

  it("reports where each of the parent's thinking blocks starts and ends, with or without text", () => {
    const calls: string[] = [];
    const block = (index: number, type: string, parent: string | null = null) => [
      {
        type: "stream_event",
        event: { type: "content_block_start", index, content_block: { type } },
        parent_tool_use_id: parent,
      },
      { type: "stream_event", event: { type: "content_block_stop", index }, parent_tool_use_id: parent },
    ];
    const [start, stop] = block(0, "thinking");
    feed(
      {
        onThinkingStart: () => calls.push("start"),
        onThinkingDelta: (delta) => calls.push(delta),
        onThinkingEnd: () => calls.push("end"),
      },
      [
        ...block(0, "thinking", "toolu_123"),
        start!,
        {
          type: "stream_event",
          event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "step 1" } },
        },
        stop!,
        ...block(1, "redacted_thinking"),
        ...block(2, "text"),
        ...block(3, "tool_use"),
      ],
    );
    expect(calls).toEqual(["start", "step 1", "end", "start", "end"]);
  });

  it("streams parent thinking_delta to onThinkingDelta and ignores subagent thinking", () => {
    const onThinkingDelta = vi.fn();
    const onAssistantTextDelta = vi.fn();
    feed({ onThinkingDelta, onAssistantTextDelta }, [
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "subagent thought" },
        },
        parent_tool_use_id: "toolu_123",
      },
      {
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "step 1" } },
        parent_tool_use_id: null,
      },
      {
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } },
      },
      {
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " step 2" } },
      },
    ]);
    expect(onThinkingDelta.mock.calls.map(([chunk]) => chunk)).toEqual(["step 1", " step 2"]);
    expect(onAssistantTextDelta).not.toHaveBeenCalled();
  });

  // Background subagents stream through the parent's output tagged with the
  // spawning tool call; their prose is not the parent turn's transcript.

  it("ignores text deltas emitted by a background subagent", () => {
    const onAssistantTextDelta = vi.fn();
    feed({ onAssistantTextDelta }, [
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "subagent prose" },
        },
        parent_tool_use_id: "toolu_123",
      },
      {
        type: "stream_event",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "main prose" },
        },
        parent_tool_use_id: null,
      },
    ]);
    expect(onAssistantTextDelta.mock.calls.map(([chunk]) => chunk)).toEqual(["main prose"]);
  });

  it("keeps subagent prose out of onAssistantText and the final text fallback", () => {
    const onAssistantText = vi.fn();
    const onToolUse = vi.fn();
    const t = feed({ onAssistantText, onToolUse }, [
      { type: "assistant", message: { content: [{ type: "text", text: "parent" }] } },
      // The subagent's completed message arrives after the parent's; its tool
      // calls still belong in the parent transcript, but its prose does not.
      {
        type: "assistant",
        parent_tool_use_id: "toolu_1",
        message: {
          content: [
            { type: "text", text: "subagent prose" },
            { type: "tool_use", id: "toolu_sub", name: "Read", input: { file_path: "/tmp/a" } },
          ],
        },
      },
      // No `result` string on the result event: the fallback must be the
      // parent's last message, not the subagent's.
      { type: "result", session_id: "s1" },
    ]);
    expect(onAssistantText.mock.calls.map(([message]) => message)).toEqual(["parent"]);
    expect(onToolUse).toHaveBeenCalledWith(expect.objectContaining({ callId: "toolu_sub" }));
    expect(t.finish().text).toBe("parent");
  });

  it("concatenates multiple text blocks in one assistant message", () => {
    const onAssistantText = vi.fn();
    feed({ onAssistantText }, [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Part one. " },
            { type: "text", text: "Part two." },
          ],
        },
      },
    ]);
    expect(onAssistantText).toHaveBeenCalledWith("Part one. Part two.");
  });

  it("returns the result event's text and session id", () => {
    const t = feed({}, [
      { type: "assistant", message: { content: [{ type: "text", text: "Working on it" }] } },
      { type: "result", result: "Final answer", session_id: "sess-9" },
    ]);
    expect(t.finish()).toEqual({
      text: "Final answer",
      sessionId: "sess-9",
      isError: false,
      errors: [],
    });
  });

  it("falls back to the last assistant text when no result event arrives", () => {
    const t = feed(
      {},
      ["First message", "Second message"].map((text) => ({
        type: "assistant",
        message: { content: [{ type: "text", text }] },
      })),
    );
    expect(t.finish().text).toBe("Second message");
  });

  it("contains a throwing host callback and still produces the outcome", () => {
    const onAssistantText = vi.fn(() => {
      throw new Error("host bug");
    });
    const onToolUse = vi.fn(() => {
      throw new Error("host bug");
    });
    // Async rejection must be contained too — Node turns an unhandled
    // rejection into a process crash just like a synchronous throw.
    const onUsage = vi.fn((async () => {
      throw new Error("host bug");
    }) as () => void);
    const t = feed({ onAssistantText, onToolUse, onUsage }, [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls" } },
            { type: "text", text: "done" },
          ],
          usage: { input_tokens: 10 },
        },
      },
    ]);
    expect(onToolUse).toHaveBeenCalledTimes(1);
    expect(onAssistantText).toHaveBeenCalledWith("done");
    expect(onUsage).toHaveBeenCalledTimes(1);
    const outcome = t.finish();
    expect(outcome.text).toBe("done");
    expect(outcome.usage).toMatchObject({ inputTokens: 10 });
  });
});

describe("createClaudeTurnTranslator error results", () => {
  it("reports an error result's messages rather than earlier assistant text", () => {
    const t = feed({}, [
      { type: "assistant", message: { content: [{ type: "text", text: "Working on it" }] } },
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["boom", "bang"],
        session_id: "s",
      },
    ]);
    expect(t.finish()).toMatchObject({
      isError: true,
      errors: ["boom", "bang"],
      text: "boom\nbang",
      sessionId: "s",
    });
  });

  it("treats a success-subtype result flagged is_error as a failure", () => {
    const t = feed({}, [
      { type: "result", subtype: "success", is_error: true, result: "API Error: x", session_id: "s" },
    ]);
    expect(t.finish()).toMatchObject({ isError: true, errors: [], text: "API Error: x" });
  });

  it("reports a successful result as no error", () => {
    const t = feed({}, [{ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s" }]);
    expect(t.finish()).toMatchObject({ isError: false, errors: [], text: "done" });
  });
});
