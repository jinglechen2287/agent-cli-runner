import { describe, expect, it, vi } from "vitest";
import { feed } from "./helpers/fake-claude.js";

describe("createClaudeTurnTranslator usage", () => {
  it("emits normalized usage per assistant message, summing input and cache lanes", () => {
    const onUsage = vi.fn();
    feed({ onUsage }, [
      {
        type: "assistant",
        message: {
          model: "claude-opus-4-8",
          content: [{ type: "text", text: "hi" }],
          usage: {
            input_tokens: 2,
            cache_read_input_tokens: 15099,
            cache_creation_input_tokens: 6490,
            output_tokens: 6,
          },
        },
      },
    ]);
    expect(onUsage).toHaveBeenCalledWith({
      contextTokens: 2 + 15099 + 6490,
      inputTokens: 2,
      cachedInputTokens: 15099,
      outputTokens: 6,
      model: "claude-opus-4-8",
      contextWindow: 1_000_000,
    });
  });

  it("gives a bare natively-1M model its 1M window while the turn runs", () => {
    const onUsage = vi.fn();
    feed({ onUsage }, [
      { type: "system", subtype: "init", session_id: "sess-1", model: "claude-opus-5-5" },
      {
        type: "assistant",
        message: {
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "hi" }],
          usage: { input_tokens: 2, cache_read_input_tokens: 221_000, output_tokens: 6 },
        },
      },
    ]);
    expect(onUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ contextTokens: 221_002, model: "claude-opus-5-5", contextWindow: 1_000_000 }),
    );
  });

  it("re-attaches the init line's variant marker to live per-message usage", () => {
    const onUsage = vi.fn();
    // Claude Code names the qualified model once, on the init line, and strips
    // the marker on every assistant message. Guessing the window from the
    // stripped id reads a 1M session as 200k for the whole turn.
    feed({ onUsage }, [
      { type: "system", subtype: "init", session_id: "sess-1", model: "claude-opus-4-8[1m]" },
      {
        type: "assistant",
        message: {
          model: "claude-opus-4-8",
          content: [{ type: "text", text: "hi" }],
          usage: { input_tokens: 2, cache_read_input_tokens: 15099, output_tokens: 6 },
        },
      },
    ]);
    expect(onUsage).toHaveBeenCalledWith({
      contextTokens: 2 + 15099,
      inputTokens: 2,
      cachedInputTokens: 15099,
      outputTokens: 6,
      model: "claude-opus-4-8[1m]",
      contextWindow: 1_000_000,
    });
  });

  it("keeps a different model's own id rather than the session model's marker", () => {
    const onUsage = vi.fn();
    feed({ onUsage }, [
      { type: "system", subtype: "init", session_id: "sess-1", model: "claude-opus-4-8[1m]" },
      // A turn that switched models: the marker belongs to the session model,
      // not to whatever else answered.
      {
        type: "assistant",
        message: {
          model: "claude-haiku-4-5-20251001",
          content: [{ type: "text", text: "hi" }],
          usage: { input_tokens: 2, output_tokens: 6 },
        },
      },
    ]);
    expect(onUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: "claude-haiku-4-5-20251001", contextWindow: 200_000 }),
    );
  });

  it("ignores a subagent's usage — it occupies its own context, not the turn's", () => {
    const onUsage = vi.fn();
    const t = feed({ onUsage }, [
      {
        type: "assistant",
        message: {
          model: "claude-opus-4-8[1m]",
          content: [{ type: "text", text: "parent" }],
          usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 6 },
        },
      },
      {
        type: "assistant",
        parent_tool_use_id: "toolu_1",
        message: {
          model: "claude-haiku-4-5-20251001",
          content: [{ type: "text", text: "subagent" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      {
        type: "result",
        result: "done",
        session_id: "s1",
        usage: { input_tokens: 11, cache_read_input_tokens: 90, output_tokens: 7 },
        modelUsage: {
          "claude-haiku-4-5-20251001": { contextWindow: 200_000 },
          "claude-opus-4-8[1m]": { contextWindow: 1_000_000 },
        },
      },
    ]);
    expect(onUsage).toHaveBeenCalledWith({
      contextTokens: 100,
      inputTokens: 10,
      cachedInputTokens: 90,
      outputTokens: 6,
      model: "claude-opus-4-8[1m]",
      contextWindow: 1_000_000,
    });
    // The subagent answered last, but it must not become the model the result
    // event attributes the turn's occupancy to.
    expect(t.finish().usage).toMatchObject({
      contextTokens: 100,
      model: "claude-opus-4-8[1m]",
      contextWindow: 1_000_000,
    });
  });

  it("corrects the window from the result event's authoritative modelUsage and returns it", () => {
    const onUsage = vi.fn();
    // A turn that also billed a small sub-agent model (Haiku): the primary
    // model is the one that produced the final assistant message.
    const t = feed({ onUsage }, [
      {
        type: "assistant",
        message: {
          model: "claude-opus-4-8",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 2, cache_read_input_tokens: 15099, output_tokens: 6 },
        },
      },
      {
        type: "result",
        result: "done",
        session_id: "s1",
        usage: {
          input_tokens: 2,
          cache_read_input_tokens: 15099,
          cache_creation_input_tokens: 6490,
          output_tokens: 6,
        },
        modelUsage: {
          "claude-haiku-4-5-20251001": { contextWindow: 200_000 },
          "claude-opus-4-8[1m]": { contextWindow: 1_000_000 },
        },
      },
    ]);
    const finalUsage = {
      contextTokens: 2 + 15099,
      inputTokens: 2,
      cachedInputTokens: 15099,
      outputTokens: 6,
      model: "claude-opus-4-8[1m]",
      contextWindow: 1_000_000,
    };
    expect(onUsage).toHaveBeenLastCalledWith(finalUsage);
    expect(t.finish().usage).toEqual(finalUsage);
  });

  it("keeps the last per-message occupancy at result instead of the turn's cumulative totals", () => {
    // A two-request turn. The result event's usage sums both requests, so it
    // does NOT describe context occupancy — the last message's usage does.
    const t = feed({}, [
      {
        type: "assistant",
        message: {
          model: "claude-opus-4-8",
          content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }],
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 4780,
            cache_read_input_tokens: 17418,
            output_tokens: 90,
          },
        },
      },
      {
        type: "assistant",
        message: {
          model: "claude-opus-4-8",
          content: [{ type: "text", text: "done" }],
          usage: {
            input_tokens: 8,
            cache_creation_input_tokens: 280,
            cache_read_input_tokens: 22198,
            output_tokens: 195,
          },
        },
      },
      {
        type: "result",
        result: "done",
        usage: {
          input_tokens: 18,
          cache_creation_input_tokens: 5060,
          cache_read_input_tokens: 39616,
          output_tokens: 285,
        },
        modelUsage: { "claude-opus-4-8[1m]": { contextWindow: 1_000_000 } },
      },
    ]);
    expect(t.finish().usage).toEqual({
      contextTokens: 8 + 280 + 22198,
      inputTokens: 8,
      cachedInputTokens: 22198,
      outputTokens: 195,
      model: "claude-opus-4-8[1m]",
      contextWindow: 1_000_000,
    });
  });

  it("ignores a malformed modelUsage contextWindow and falls back to the model's table window", () => {
    const t = feed({}, [
      {
        type: "assistant",
        message: {
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "hi" }],
          usage: { input_tokens: 5, output_tokens: 3 },
        },
      },
      {
        type: "result",
        result: "hi",
        usage: { input_tokens: 5, output_tokens: 3 },
        modelUsage: { "claude-opus-4-6": { contextWindow: "huge" } },
      },
    ]);
    expect(t.finish().usage).toMatchObject({ model: "claude-opus-4-6", contextWindow: 200_000 });
  });

  it("skips a modelUsage entry that is not an object", () => {
    const t = feed({}, [{ type: "result", result: "hi", modelUsage: { "claude-opus-4-6": null } }]);
    expect(t.finish().text).toBe("hi");
  });

  it("attributes result usage to the responding model even when its message carried no usage", () => {
    // A tool-only assistant message: it names the responding model but omits
    // usage. Its model must still win over the larger-window model at result.
    const t = feed({}, [
      {
        type: "assistant",
        message: {
          model: "claude-haiku-4-5-20251001",
          content: [{ type: "tool_use", id: "t", name: "Read", input: { file_path: "a.ts" } }],
        },
      },
      {
        type: "result",
        result: "done",
        usage: { input_tokens: 5, output_tokens: 3 },
        modelUsage: {
          "claude-haiku-4-5-20251001": { contextWindow: 200_000 },
          "claude-opus-4-8[1m]": { contextWindow: 1_000_000 },
        },
      },
    ]);
    expect(t.finish().usage).toMatchObject({
      model: "claude-haiku-4-5-20251001",
      contextWindow: 200_000,
    });
  });

  it("attributes a reply-less result to the session's model, not a tied helper model", () => {
    // Claude Code makes small Haiku calls of its own, listed first in
    // modelUsage with the same window: with no reply to name the model, the
    // init line's model must win the tie.
    const onUsage = vi.fn();
    const t = feed({ onUsage }, [
      { type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5[1m]" },
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [],
        usage: { input_tokens: 12, output_tokens: 0 },
        modelUsage: {
          "claude-haiku-5-5": { contextWindow: 1_000_000 },
          "claude-opus-5-5[1m]": { contextWindow: 1_000_000 },
        },
      },
    ]);
    expect(onUsage).toHaveBeenCalledTimes(1);
    expect(t.finish().usage).toMatchObject({ model: "claude-opus-5-5[1m]", contextWindow: 1_000_000 });
  });

  it.each([
    {
      name: "the parent model's window is reported beside Haiku's",
      sessionModel: "claude-sonnet-5-5",
      assistantModel: "claude-sonnet-5-5",
      modelUsage: { "claude-haiku-5-5": { contextWindow: 200_000 }, "claude-sonnet-5-5": { contextWindow: 200_000 } },
      expectedModel: "claude-sonnet-5-5",
      expectedWindow: 200_000,
    },
    {
      name: "only helper usage is reported",
      sessionModel: "claude-opus-5-5[1m]",
      assistantModel: "claude-opus-5-5",
      modelUsage: { "claude-haiku-5-5": { contextWindow: 200_000 } },
      expectedModel: "claude-opus-5-5[1m]",
      expectedWindow: 1_000_000,
    },
    {
      name: "the parent model has a qualified ID only in the totals",
      sessionModel: "claude-opus-5-5",
      assistantModel: "claude-opus-5-5",
      modelUsage: {
        "claude-haiku-5-5": { contextWindow: 200_000 },
        "claude-opus-5-5[1m]": { contextWindow: 1_000_000 },
      },
      expectedModel: "claude-opus-5-5[1m]",
      expectedWindow: 1_000_000,
    },
    {
      name: "Haiku is the parent model",
      sessionModel: "claude-opus-5-5[1m]",
      assistantModel: "claude-haiku-5-5",
      modelUsage: {
        "claude-opus-5-5[1m]": { contextWindow: 1_000_000 },
        "claude-haiku-5-5": { contextWindow: 200_000 },
      },
      expectedModel: "claude-haiku-5-5",
      expectedWindow: 200_000,
    },
  ])(
    "keeps real assistant usage after a synthetic limit notice when $name",
    ({ sessionModel, assistantModel, modelUsage, expectedModel, expectedWindow }) => {
      const notice = "You've hit your weekly limit";
      const onAssistantText = vi.fn();
      const onUsage = vi.fn();
      const t = feed({ onAssistantText, onUsage }, [
        { type: "system", subtype: "init", model: sessionModel },
        {
          type: "assistant",
          message: {
            model: assistantModel,
            content: [{ type: "tool_use", id: "t", name: "Read", input: { file_path: "a.ts" } }],
            usage: { input_tokens: 4, cache_read_input_tokens: 142_520, output_tokens: 265 },
          },
        },
        {
          type: "assistant",
          error: "rate_limit",
          message: {
            model: "<synthetic>",
            content: [{ type: "text", text: notice }],
            usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
          },
        },
        { type: "result", subtype: "success", is_error: true, result: notice, modelUsage },
      ]);
      const expectedUsage = {
        model: expectedModel,
        contextWindow: expectedWindow,
        contextTokens: 142_524,
        inputTokens: 4,
        cachedInputTokens: 142_520,
        outputTokens: 265,
      };
      expect(t.finish()).toMatchObject({
        isError: true,
        text: expect.stringContaining("weekly limit"),
        usage: expectedUsage,
      });
      expect(onAssistantText).toHaveBeenCalledWith(expect.stringContaining("weekly limit"));
      expect(onUsage.mock.calls.map(([usage]) => usage.contextTokens)).toEqual([142_524, 142_524]);
      expect(onUsage).toHaveBeenLastCalledWith(expectedUsage);
    },
  );

  it("does not attribute helper-only totals to a parent rejected before it could reply", () => {
    const onUsage = vi.fn();
    const t = feed({ onUsage }, [
      { type: "system", subtype: "init", model: "claude-sonnet-5-5" },
      {
        type: "assistant",
        error: "rate_limit",
        message: {
          model: "<synthetic>",
          content: [{ type: "text", text: "You've hit your weekly limit" }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: true,
        usage: { input_tokens: 12, output_tokens: 3 },
        modelUsage: { "claude-haiku-5-5": { contextWindow: 200_000 } },
      },
    ]);
    expect(t.finish()).toMatchObject({ isError: true, text: expect.stringContaining("weekly limit") });
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("prefers the exact session model over a same-base variant listed first", () => {
    const t = feed({}, [
      { type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5[1m]" },
      {
        type: "result",
        result: "",
        usage: { input_tokens: 12, output_tokens: 0 },
        modelUsage: {
          "claude-opus-5-5": { contextWindow: 200_000 },
          "claude-opus-5-5[1m]": { contextWindow: 1_000_000 },
        },
      },
    ]);
    expect(t.finish().usage).toMatchObject({ model: "claude-opus-5-5[1m]", contextWindow: 1_000_000 });
  });

  it("reports no usage for a reply-less result that counted no tokens", () => {
    // A turn stopped before any output: its zeroed usage would otherwise
    // overwrite the thread's real context occupancy with nothing.
    const onUsage = vi.fn();
    const t = feed({ onUsage }, [
      { type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5[1m]" },
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: [],
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
        modelUsage: {
          "claude-haiku-5-5": { contextWindow: 1_000_000 },
          "claude-opus-5-5[1m]": { contextWindow: 1_000_000 },
        },
      },
    ]);
    expect(onUsage).not.toHaveBeenCalled();
    expect(t.finish().usage).toBeUndefined();
  });

  it("omits usage from the outcome when the CLI reports no token counts", () => {
    const t = feed({}, [{ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }]);
    expect(t.finish().usage).toBeUndefined();
  });
});
