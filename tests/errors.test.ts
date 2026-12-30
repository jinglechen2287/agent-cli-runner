import { describe, expect, it } from "vitest";
import {
  AgyAuthError,
  AgyTurnError,
  CodexTurnError,
  GrokTurnError,
  HermesTurnError,
  OpencodeTurnError,
  ProviderTurnError,
} from "../src/index.js";

describe("ProviderTurnError", () => {
  it("is the base of every provider's turn error", () => {
    const codex = new CodexTurnError("Codex error: boom");
    expect(codex).toBeInstanceOf(ProviderTurnError);
    expect(codex).toBeInstanceOf(CodexTurnError);
    expect(codex.name).toBe("CodexTurnError");
    expect(codex.message).toBe("Codex error: boom");
    expect(codex).toMatchObject({ provider: "codex", kind: "provider_error", retryable: false });
    expect(new CodexTurnError("codex exec ended", { exitCode: 3 }).exitCode).toBe(3);
  });

  it("carries the same fields for agy usage limits and Codex failures", () => {
    const failures: unknown[] = [
      new AgyTurnError("quota", {
        kind: "usage_limit",
        retryable: true,
        resetAt: "2026-11-21T00:00:00Z",
        code: "RESOURCE_EXHAUSTED",
      }),
      new CodexTurnError("Codex error: boom"),
    ];
    const read = failures.map((error) => {
      if (!(error instanceof ProviderTurnError)) throw new Error("not a ProviderTurnError");
      return { provider: error.provider, kind: error.kind, retryable: error.retryable, resetAt: error.resetAt };
    });
    expect(read).toEqual([
      { provider: "agy", kind: "usage_limit", retryable: true, resetAt: "2026-11-21T00:00:00Z" },
      { provider: "codex", kind: "provider_error", retryable: false, resetAt: undefined },
    ]);
  });

  it("gives agy errors their extra fields", () => {
    const turn = new AgyTurnError("stopped", { stopReason: "max_tokens", broken: true, text: "partial" });
    expect(turn).toMatchObject({
      provider: "agy",
      name: "AgyTurnError",
      stopReason: "max_tokens",
      broken: true,
      text: "partial",
    });
    const auth = new AgyAuthError("sign in", { code: -32000, url: "https://accounts.example" });
    expect(auth).toBeInstanceOf(ProviderTurnError);
    expect(auth).toMatchObject({
      provider: "agy",
      kind: "auth_required",
      code: -32000,
      url: "https://accounts.example",
    });
  });
});

describe("an agy error for a broken conversation", () => {
  it("is never worth sending again", () => {
    const limit = new AgyTurnError("failed", { kind: "usage_limit" });
    // A new kind brings its own, unless that is given too.
    expect(new CodexTurnError("lost").with({ kind: "usage_limit" })).toMatchObject({ retryable: true });
    expect(new CodexTurnError("lost").with({ kind: "usage_limit", retryable: false })).toMatchObject({
      retryable: false,
    });
    expect(limit.retryable).toBe(true);
    expect(limit.with({ broken: true })).toMatchObject({ broken: true, retryable: false });
  });
});

describe("a copy of a ProviderTurnError with changes", () => {
  const cause = new Error("upstream");
  const given = {
    kind: "usage_limit",
    code: "QUOTA",
    retryable: false,
    resetAt: "2026-11-21T00:00:00Z",
    exitCode: 3,
    stopReason: "refusal",
    cause,
  } as const;

  it.each([
    { error: new ProviderTurnError("claude", "failed", given), own: {} },
    { error: new CodexTurnError("failed", given), own: {} },
    { error: new AgyTurnError("failed", { ...given, broken: true }), own: { broken: true } },
    { error: new OpencodeTurnError("failed", given), own: {} },
    { error: new GrokTurnError("failed", given), own: {} },
    { error: new HermesTurnError("failed", { ...given, sessionId: "local-1" }), own: { sessionId: "local-1" } },
  ])("keeps the class and every field of a $error.name", ({ error, own }) => {
    const copy = error.with({ text: "partial" });
    expect(copy).not.toBe(error);
    expect(copy).toBeInstanceOf(error.constructor);
    expect(copy).toMatchObject({
      ...given,
      ...own,
      name: error.name,
      provider: error.provider,
      message: "failed",
      text: "partial",
    });
    expect(copy.cause).toBe(cause);
  });

  it("keeps what an AgyAuthError has of its own", () => {
    const copy = new AgyAuthError("sign in", { code: -32000, url: "https://accounts.example", data: { a: 1 } }).with({
      text: "partial",
    });
    expect(copy).toBeInstanceOf(AgyAuthError);
    expect(copy).toBeInstanceOf(AgyTurnError);
    expect(copy).toMatchObject({
      kind: "auth_required",
      code: -32000,
      url: "https://accounts.example",
      data: { a: 1 },
      text: "partial",
    });
  });

  it("takes a new message and fields, and names the original as the cause when it had none", () => {
    const error = new HermesTurnError("exited", { code: "process_exited", sessionId: "local-1" });
    const copy = error.with({ message: "lost", code: "turn_outcome_unknown" });
    expect(copy).toMatchObject({ message: "lost", code: "turn_outcome_unknown", sessionId: "local-1" });
    expect(copy.cause).toBe(error);
    expect(error).toMatchObject({ message: "exited", code: "process_exited" });
  });
});

describe("HermesTurnError", () => {
  it("is a ProviderTurnError for hermes that keeps the session, stop reason and text", () => {
    const error = new HermesTurnError("lost", {
      code: "turn_outcome_unknown",
      sessionId: "local-1",
      text: "partial",
      stopReason: "cancelled",
    });
    expect(error).toBeInstanceOf(ProviderTurnError);
    expect(error.name).toBe("HermesTurnError");
    expect(error).toMatchObject({
      provider: "hermes",
      kind: "provider_error",
      retryable: false,
      code: "turn_outcome_unknown",
      sessionId: "local-1",
      text: "partial",
      stopReason: "cancelled",
    });
  });
});
