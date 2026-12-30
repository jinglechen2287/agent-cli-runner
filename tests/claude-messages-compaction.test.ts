import { describe, expect, it, vi } from "vitest";
import { createClaudeTurnReader } from "../src/claude/messages.js";
import { createClaudeTurnTranslator, type AgentCallbacks } from "../src/index.js";
import { feed } from "./helpers/fake-claude.js";

/** As `feed`, of the translator a session uses. */
function read(callbacks: AgentCallbacks, messages: unknown[]) {
  const reader = createClaudeTurnReader(callbacks, {});
  for (const message of messages) reader.handle(message);
  return reader;
}

describe("Claude compaction", () => {
  const boundary = (metadata: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: metadata,
    ...extra,
  });
  const assistantWithUsage = (text: string, cacheRead: number) => ({
    type: "assistant",
    message: {
      model: "claude-opus-4-8",
      content: [{ type: "text", text }],
      usage: { input_tokens: 2, cache_read_input_tokens: cacheRead, output_tokens: 5 },
    },
  });

  it("reports a compact boundary through onCompaction", () => {
    const onCompaction = vi.fn();
    const t = read({ onCompaction }, [
      boundary({ trigger: "manual", pre_tokens: 18078, post_tokens: 4180, duration_ms: 3599 }),
      { type: "result", subtype: "success", result: "" },
    ]);
    expect(onCompaction).toHaveBeenCalledWith({
      trigger: "manual",
      preTokens: 18078,
      postTokens: 4180,
    });
    expect(t.compacted).toBe(true);
  });

  it("reports an automatic compaction, leaving out counts it lacks", () => {
    const onCompaction = vi.fn();
    feed({ onCompaction }, [boundary({ trigger: "auto" })]);
    expect(onCompaction).toHaveBeenCalledWith({ trigger: "auto" });
  });

  it("ignores a subagent's own compaction", () => {
    const onCompaction = vi.fn();
    const t = read({ onCompaction }, [boundary({ trigger: "auto", pre_tokens: 1 }, { parent_tool_use_id: "toolu_1" })]);
    expect(onCompaction).not.toHaveBeenCalled();
    expect(t.compacted).toBe(false);
  });

  it("does not carry the size from before a compaction past it", () => {
    const onUsage = vi.fn();
    const t = feed({ onUsage }, [
      assistantWithUsage("working", 150_000),
      boundary({ trigger: "auto", pre_tokens: 150_000, post_tokens: 9_000 }),
      {
        type: "result",
        subtype: "success",
        result: "",
        usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
      },
    ]);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(t.finish().usage).toBeUndefined();
  });

  it("takes the size a later message of the same turn reports", () => {
    const t = feed({}, [
      assistantWithUsage("working", 150_000),
      boundary({ trigger: "auto", pre_tokens: 150_000, post_tokens: 9_000 }),
      assistantWithUsage("carried on", 12_000),
      {
        type: "result",
        subtype: "success",
        result: "carried on",
        usage: { input_tokens: 4, cache_read_input_tokens: 162_000, output_tokens: 10 },
      },
    ]);
    expect(t.finish().usage?.contextTokens).toBe(12_002);
  });

  const compacting = (extra: Record<string, unknown> = {}) => ({
    type: "system",
    subtype: "status",
    status: "compacting",
    ...extra,
  });
  const compacted = (result: "success" | "failed", extra: Record<string, unknown> = {}) => ({
    type: "system",
    subtype: "status",
    status: null,
    compact_result: result,
    ...extra,
  });

  it("reports the start of a compaction before its boundary", () => {
    const calls: string[] = [];
    const onCompactionStart = vi.fn(() => calls.push("start"));
    const onCompaction = vi.fn(() => calls.push("done"));
    const onCompactionFailed = vi.fn();
    feed({ onCompactionStart, onCompaction, onCompactionFailed }, [
      compacting(),
      boundary({ trigger: "auto", pre_tokens: 150_000 }),
      compacted("success"),
    ]);
    expect(onCompactionStart).toHaveBeenCalledWith({ trigger: "auto" });
    expect(calls).toEqual(["start", "done"]);
    expect(onCompactionFailed).not.toHaveBeenCalled();
  });

  it("reports a failed compaction with the CLI's error", () => {
    const onCompactionStart = vi.fn();
    const onCompaction = vi.fn();
    const onCompactionFailed = vi.fn();
    const t = read({ onCompactionStart, onCompaction, onCompactionFailed }, [
      compacting(),
      compacted("failed", { compact_error: "Conversation too long" }),
    ]);
    expect(onCompactionStart).toHaveBeenCalledTimes(1);
    expect(onCompactionFailed).toHaveBeenCalledWith({ trigger: "auto", error: "Conversation too long" });
    expect(onCompaction).not.toHaveBeenCalled();
    expect(t.compacted).toBe(false);
  });

  it("ignores a subagent's compaction status", () => {
    const onCompactionStart = vi.fn();
    const onCompactionFailed = vi.fn();
    feed({ onCompactionStart, onCompactionFailed }, [
      compacting({ parent_tool_use_id: "toolu_1" }),
      compacted("failed", { parent_tool_use_id: "toolu_1", compact_error: "nope" }),
    ]);
    expect(onCompactionStart).not.toHaveBeenCalled();
    expect(onCompactionFailed).not.toHaveBeenCalled();
  });

  it("reports a compaction the CLI called off as ended without compacting", () => {
    const onCompactionFailed = vi.fn();
    feed({ onCompactionFailed }, [
      compacting(),
      { type: "system", subtype: "status", status: null },
      assistantWithUsage("carried on", 12_000),
    ]);
    expect(onCompactionFailed).toHaveBeenCalledWith({ trigger: "auto" });
  });

  it("reports a success in the order Claude Code writes it: the close, then the boundary", () => {
    const events: string[] = [];
    feed(
      {
        onCompactionStart: () => events.push("start"),
        onCompaction: () => events.push("done"),
        onCompactionFailed: () => events.push("failed"),
      },
      [compacting(), compacted("success"), boundary({ trigger: "auto" })],
    );
    expect(events).toEqual(["start", "done"]);
  });

  it("reports each of two compactions in one turn", () => {
    const onCompactionStart = vi.fn();
    const onCompaction = vi.fn();
    feed({ onCompactionStart, onCompaction }, [
      compacting(),
      boundary({ trigger: "auto" }),
      compacted("success"),
      assistantWithUsage("carried on", 12_000),
      compacting(),
      boundary({ trigger: "auto" }),
      compacted("success"),
    ]);
    expect(onCompactionStart).toHaveBeenCalledTimes(2);
    expect(onCompaction).toHaveBeenCalledTimes(2);
  });

  it("reports a second compaction's start even when no status line closed the first", () => {
    const onCompactionStart = vi.fn();
    feed({ onCompactionStart }, [
      compacting(),
      boundary({ trigger: "auto" }),
      compacting(),
      boundary({ trigger: "auto" }),
    ]);
    expect(onCompactionStart).toHaveBeenCalledTimes(2);
  });

  it("names a boundary that says no trigger as the turn does, as its start did", () => {
    const auto = vi.fn();
    feed({ onCompaction: auto }, [compacting(), boundary({})]);
    expect(auto).toHaveBeenCalledWith(expect.objectContaining({ trigger: "auto" }));
    const manual = vi.fn();
    const t = createClaudeTurnTranslator({ onCompaction: manual }, { compact: true });
    t.handle(compacting());
    t.handle(boundary({}));
    expect(manual).toHaveBeenCalledWith(expect.objectContaining({ trigger: "manual" }));
  });

  it("reports a compaction's start once however often the CLI repeats it", () => {
    const onCompactionStart = vi.fn();
    feed({ onCompactionStart }, [compacting(), compacting(), boundary({ trigger: "auto" })]);
    expect(onCompactionStart).toHaveBeenCalledTimes(1);
  });

  it("reports a host-requested compaction as manual", () => {
    const onCompactionStart = vi.fn();
    const onCompactionFailed = vi.fn();
    const t = createClaudeTurnTranslator({ onCompactionStart, onCompactionFailed }, { compact: true });
    t.handle(compacting());
    t.handle(compacted("failed"));
    expect(onCompactionStart).toHaveBeenCalledWith({ trigger: "manual" });
    expect(onCompactionFailed).toHaveBeenCalledWith({ trigger: "manual" });
  });
});
