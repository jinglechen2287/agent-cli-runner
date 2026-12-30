import { describe, expect, it, vi } from "vitest";
import { SteerRejectedError, type ClaudeContextUsage } from "../src/index.js";
import { assistant, init, makeFakeQuery, result, startSession } from "./helpers/fake-claude.js";

describe("ClaudeSession.compact", () => {
  const boundary = {
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "manual", pre_tokens: 18_078, post_tokens: 4_180 },
  };

  it("sends Claude Code's own /compact and reports what is left afterwards", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const onCompaction = vi.fn();
    const onUsage = vi.fn();
    const turn = session.compact({ onCompaction, onUsage });
    await fake.waitForPrompt(1);
    expect(fake.prompts).toEqual(["/compact"]);
    fake.emit(init());
    fake.emit(boundary);
    fake.emit(result("", { user_message_uuid: fake.uuids[0] }));
    const outcome = await turn;
    expect(outcome).toMatchObject({ text: "", exitCode: 0 });
    expect(onCompaction).toHaveBeenCalledWith({ trigger: "manual", preTokens: 18_078, postTokens: 4_180 });
    expect(fake.getContextUsage).toHaveBeenCalledWith({ detail: "full" });
    const measured = {
      contextTokens: 20_429,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      model: "claude-opus-5-5",
      contextWindow: 1_000_000,
    };
    expect(onUsage).toHaveBeenLastCalledWith(measured);
    expect(outcome.usage).toEqual(measured);
    expect(session.closed).toBe(false);
  });

  it.each([
    ["the CLI's own figure before any turn has reported one", undefined, 1_000_000],
    ["what an earlier turn reported over the CLI's figure", 500_000, 500_000],
  ])("reports as the window %s", async (_name, seen, contextWindow) => {
    const model = "claude-sonnet-4-5";
    const fake = makeFakeQuery();
    fake.getContextUsage.mockResolvedValue({ totalTokens: 20_000, maxTokens: 1_000_000, model });
    const session = await startSession(fake);
    if (seen !== undefined) {
      const turn = session.runTurn({ prompt: "one" });
      fake.emit({ ...init(), model });
      fake.emit(result("ok", { modelUsage: { [model]: { contextWindow: seen } } }));
      await turn;
    }
    const compaction = session.compact();
    fake.emit({ ...init(), model });
    fake.emit(boundary);
    fake.emit(result(""));
    await expect(compaction).resolves.toMatchObject({ usage: { model, contextTokens: 20_000, contextWindow } });
  });

  it("passes focus instructions after the command", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.compact({ instructions: "  keep the API decisions  " });
    await fake.waitForPrompt(1);
    expect(fake.prompts).toEqual(["/compact keep the API decisions"]);
    fake.emit(boundary);
    fake.emit(result(""));
    await expect(turn).resolves.toMatchObject({ exitCode: 0 });
  });

  it("settles without a size when the CLI cannot measure one", async () => {
    const fake = makeFakeQuery();
    fake.getContextUsage.mockRejectedValue(new Error("unsupported"));
    const session = await startSession(fake);
    const onUsage = vi.fn();
    const turn = session.compact({ onUsage });
    await fake.waitForPrompt(1);
    fake.emit(boundary);
    fake.emit(result(""));
    const outcome = await turn;
    expect(outcome.exitCode).toBe(0);
    expect(outcome.usage).toBeUndefined();
    expect(onUsage).not.toHaveBeenCalled();
  });

  it("does not measure a compaction that failed", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.compact({});
    await fake.waitForPrompt(1);
    fake.emit({
      ...result(""),
      is_error: true,
      subtype: "error_during_execution",
      errors: ["Not enough messages to compact."],
    });
    await expect(turn).rejects.toMatchObject({ provider: "claude", message: "Not enough messages to compact." });
    expect(fake.getContextUsage).not.toHaveBeenCalled();
  });

  /** A compaction whose result is in while the CLI is still counting. */
  async function measuring(signal?: AbortSignal) {
    const fake = makeFakeQuery();
    let count!: (value: ClaudeContextUsage) => void;
    fake.getContextUsage.mockImplementation(
      () =>
        new Promise((resolve) => {
          count = resolve;
        }),
    );
    const session = await startSession(fake);
    const turn = session.compact(signal ? { signal } : {});
    const outcome = turn.then(
      (result) => ({ result }),
      (error: Error) => ({ error }),
    );
    await fake.waitForPrompt(1);
    fake.emit(boundary);
    fake.emit(result(""));
    await vi.waitFor(() => expect(fake.getContextUsage).toHaveBeenCalled());
    return { fake, session, outcome, count: (total: number) => count({ totalTokens: total }) };
  }

  it("stays the active turn while it measures what is left", async () => {
    const { session, outcome, count } = await measuring();
    await expect(session.runTurn({ prompt: "next" })).rejects.toThrow(/active turn/);
    count(20_000);
    await expect(outcome).resolves.toMatchObject({ result: { exitCode: 0, usage: { contextTokens: 20_000 } } });
    expect(session.closed).toBe(false);
  });

  it("stops while it measures, keeping the session", async () => {
    const controller = new AbortController();
    const { fake, session, outcome, count } = await measuring(controller.signal);
    controller.abort();
    await expect(outcome).resolves.toMatchObject({ error: { name: "AbortError" } });
    count(20_000);
    expect(session.closed).toBe(false);
    const next = session.runTurn({ prompt: "next" });
    await fake.waitForPrompt(2);
    fake.emit(assistant("still here"));
    fake.emit(result("still here"));
    await expect(next).resolves.toMatchObject({ text: "still here", exitCode: 0 });
  });

  it("ends with the session if it closes while measuring", async () => {
    const { session, outcome } = await measuring();
    await session.close();
    await expect(outcome).resolves.toMatchObject({ error: expect.any(Error) });
  });

  it("cannot be steered", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.compact();
    await fake.waitForPrompt(1);
    await expect(session.steer({ prompt: "and also" })).rejects.toBeInstanceOf(SteerRejectedError);
    fake.emit(boundary);
    fake.emit(result(""));
    await turn;
  });

  const compactingStatus = { type: "system", subtype: "status", status: "compacting" };

  it("reports the compaction it asked for as manual", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const onCompactionStart = vi.fn();
    const turn = session.compact({ onCompactionStart });
    await fake.waitForPrompt(1);
    fake.emit(compactingStatus);
    fake.emit(boundary);
    fake.emit(result(""));
    await turn;
    expect(onCompactionStart).toHaveBeenCalledWith({ trigger: "manual" });
  });

  it.each([
    ["with its reason", { compact_result: "failed", compact_error: "Prompt is too long" }, "Prompt is too long"],
    ["without one, when the CLI called it off", {}, expect.stringContaining("without compacting")],
  ])("answers a compaction that failed as a failed turn, %s", async (_, outcome, reason) => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const onCompactionFailed = vi.fn();
    const turn = session.compact({ onCompactionFailed });
    await fake.waitForPrompt(1);
    fake.emit(compactingStatus);
    fake.emit({ ...compactingStatus, status: null, ...outcome });
    fake.emit(result(""));
    await expect(turn).rejects.toMatchObject({
      message: reason,
      kind: "provider_error",
      retryable: false,
      code: "compaction_failed",
    });
    expect(onCompactionFailed).toHaveBeenCalledOnce();
    expect(fake.getContextUsage).not.toHaveBeenCalled();
  });

  it("answers a compaction that worked at the second attempt as a success", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.compact();
    await fake.waitForPrompt(1);
    fake.emit(compactingStatus);
    fake.emit({ ...compactingStatus, status: null, compact_result: "failed", compact_error: "Try again" });
    fake.emit(compactingStatus);
    fake.emit(boundary);
    fake.emit(result(""));
    await expect(turn).resolves.toMatchObject({ exitCode: 0 });
  });

  it("lets a turn go on whose automatic compaction failed", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "go on" });
    await fake.waitForPrompt(1);
    fake.emit(compactingStatus);
    fake.emit({ ...compactingStatus, status: null, compact_result: "failed", compact_error: "Nope" });
    fake.emit(result("done"));
    await expect(turn).resolves.toMatchObject({ exitCode: 0, text: "done" });
  });

  it("reports a compaction the CLI starts mid-turn as automatic", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const onCompactionStart = vi.fn();
    const turn = session.runTurn({ prompt: "go on", onCompactionStart });
    await fake.waitForPrompt(1);
    fake.emit(compactingStatus);
    fake.emit({ ...boundary, compact_metadata: { trigger: "auto" } });
    fake.emit(result("done"));
    await expect(turn).resolves.toMatchObject({ text: "done", exitCode: 0 });
    expect(onCompactionStart).toHaveBeenCalledWith({ trigger: "auto" });
  });
});
