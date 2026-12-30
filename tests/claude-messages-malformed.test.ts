import { describe, expect, it, vi } from "vitest";
import { feed } from "./helpers/fake-claude.js";

describe("createClaudeTurnTranslator malformed messages", () => {
  it("keeps the good blocks of an assistant message", () => {
    const onAssistantText = vi.fn();
    const onToolUse = vi.fn();
    feed({ onAssistantText, onToolUse }, [
      {
        type: "assistant",
        message: {
          content: [
            null,
            "loose text",
            { type: "text", text: 5 },
            { type: "text", text: "kept" },
            { type: "tool_use", id: "t0", name: null, input: {} },
            { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } },
          ],
        },
      },
    ]);
    expect(onAssistantText.mock.calls).toEqual([["kept"]]);
    expect(onToolUse.mock.calls).toEqual([
      [{ callId: "t1", name: "Read", summary: "a.ts", input: { file_path: "a.ts" } }],
    ]);
  });

  it.each([[["a.ts"]], ["a.ts"], [7], [null]])("reports a tool call without its input when that is %j", (input) => {
    const onToolUse = vi.fn();
    feed({ onToolUse }, [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: "Read", input }] },
      },
    ]);
    expect(onToolUse.mock.calls).toEqual([[{ callId: "t1", name: "Read" }]]);
  });

  it("keeps the good results of a user message", () => {
    const onToolResult = vi.fn();
    feed({ onToolResult }, [
      {
        type: "user",
        message: {
          content: [
            null,
            { type: "tool_result", tool_use_id: 5, content: "lost" },
            { type: "tool_result", tool_use_id: "t1", content: "kept", is_error: "no" },
          ],
        },
      },
    ]);
    expect(onToolResult.mock.calls).toEqual([[{ callId: "t1", content: "kept" }]]);
  });

  it("keeps a message's usage when its content is malformed", () => {
    const onUsage = vi.fn();
    feed({ onUsage }, [
      { type: "assistant", message: { content: {}, usage: { input_tokens: 10, output_tokens: "3" } } },
    ]);
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: 10, outputTokens: 0 }));
  });

  it("reads past fields of the wrong type in every kind of message", () => {
    const junk = [null, 7, "x", [null], {}];
    const lines = junk.flatMap((value) => [
      { type: "assistant", message: value },
      { type: "user", message: value },
      { type: "stream_event", event: value },
      { type: "stream_event", event: { type: "content_block_start", content_block: value } },
      { type: "stream_event", event: { type: "content_block_delta", delta: value } },
      { type: "system", subtype: value },
      { type: "system", subtype: "init", model: value, session_id: value },
      { type: "system", subtype: "compact_boundary", compact_metadata: value },
      { type: "system", subtype: "task_started", task_id: "a", task_type: "local_agent", description: value },
      { type: "system", subtype: "task_progress", task_id: "a", usage: value },
      { type: "system", subtype: "task_updated", task_id: "a", patch: value },
      { type: "system", subtype: "task_notification", task_id: "a", status: value },
    ]);
    const t = feed({}, [
      ...lines,
      { type: "system", subtype: "task_notification", task_id: "a", status: "completed" },
      ...junk.map((value) => ({
        type: "result",
        subtype: "success",
        result: "done",
        errors: value,
        origin: value,
        usage: value,
        modelUsage: value,
        user_message_uuid: value,
        user_message_uuids: value,
      })),
    ]);
    expect(t.done).toBe(true);
    expect(t.finish()).toMatchObject({ text: "done", isError: false });
  });
});
