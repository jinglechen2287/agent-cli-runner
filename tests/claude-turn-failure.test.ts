import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderTurnError } from "../src/index.js";
import { assistant, makeFakeQuery, result, startSession } from "./helpers/fake-claude.js";

afterEach(() => vi.useRealTimers());

const RESETS_AT = "2030-01-01T00:00:00.000Z";
const seconds = (iso: string) => Date.parse(iso) / 1_000;

const failed = (text: string, extra: Record<string, unknown> = {}) => result(text, { is_error: true, ...extra });
/** What Claude Code says in the model's place when the API refuses. */
const apiError = (error: string, text = "It failed.") => ({
  type: "assistant",
  parent_tool_use_id: null,
  error,
  message: { model: "<synthetic>", content: [{ type: "text", text }] },
});
const rateLimit = (status: string, resetsAt: number) => ({
  type: "rate_limit_event",
  rate_limit_info: { status, resetsAt },
});

/** What `turn` rejects with. */
async function failureOf(turn: Promise<unknown>): Promise<ProviderTurnError> {
  const error = await turn.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ProviderTurnError)) throw new Error(`not a ProviderTurnError: ${String(error)}`);
  return error;
}

/** What a turn that reads `messages` fails with. */
async function failureAfter(...messages: unknown[]) {
  const fake = makeFakeQuery();
  const session = await startSession(fake);
  const turn = session.runTurn({ prompt: "go" });
  for (const message of messages) fake.emit(message);
  return { failure: await failureOf(turn), fake, session };
}

describe("why a Claude turn failed", () => {
  it.each([
    ["rate_limit", { kind: "usage_limit", retryable: true }],
    ["billing_error", { kind: "usage_limit", retryable: true }],
    ["authentication_failed", { kind: "auth_required", retryable: false }],
    ["model_not_found", { kind: "invalid_request", retryable: false }],
    ["overloaded", { kind: "provider_error", retryable: true }],
    ["server_error", { kind: "provider_error", retryable: true }],
    ["max_output_tokens", { kind: "provider_error", retryable: false }],
  ])("reads it from the API error %s", async (code, expected) => {
    const { failure } = await failureAfter(apiError(code), failed("It failed."));
    expect(failure).toMatchObject({ provider: "claude", message: "It failed.", code, ...expected });
  });

  it.each([
    [429, { kind: "usage_limit", retryable: true }],
    [401, { kind: "auth_required", retryable: false }],
    [400, { kind: "invalid_request", retryable: false }],
    [529, { kind: "provider_error", retryable: true }],
  ])("reads it from the HTTP status %i", async (status, expected) => {
    const { failure } = await failureAfter(failed("It failed.", { api_error_status: status }));
    expect(failure).toMatchObject({ code: status, ...expected });
  });

  it("gives the subtype and the messages of an error result", async () => {
    const { failure } = await failureAfter({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      errors: ["Reached the limit.", "Stopped."],
    });
    expect(failure).toMatchObject({
      message: "Reached the limit.\nStopped.",
      kind: "provider_error",
      retryable: false,
      code: "error_max_turns",
    });
  });

  it("reads it from the message when Claude Code says no more", async () => {
    const { failure } = await failureAfter(failed("Please log in again."));
    expect(failure).toMatchObject({ kind: "auth_required", retryable: false });
  });

  it("reads the messages of a result whose subtype names no reason", async () => {
    const { failure } = await failureAfter({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Not logged in"],
    });
    expect(failure).toMatchObject({ kind: "auth_required", code: "error_during_execution" });
  });

  it.each([
    ["the model's own words", { subtype: "error_during_execution", errors: [] }],
    [
      "the messages of a result whose subtype names the reason",
      { subtype: "error_max_turns", errors: ["Stopped at: Rate limit exceeded"] },
    ],
  ])("does not read it from %s", async (_name, ending) => {
    const { failure } = await failureAfter(
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "The API answered: Rate limit exceeded" }] },
      },
      { type: "result", is_error: true, ...ending },
    );
    expect(failure).toMatchObject({ kind: "provider_error", retryable: false, code: ending.subtype });
  });

  it("does not read it from the answer before the result that failed", async () => {
    const fake = makeFakeQuery();
    const session = await startSession(fake);
    const turn = session.runTurn({ prompt: "go" });
    await fake.waitForPrompt(1);
    fake.emit({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent" });
    fake.emit(result("The API answered: Rate limit exceeded", { user_message_uuid: fake.uuids[0] }));
    fake.emit({ type: "system", subtype: "task_notification", task_id: "agent-1", status: "completed" });
    fake.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [] });
    expect(await failureOf(turn)).toMatchObject({ kind: "provider_error" });
  });

  it("says when the usage limit resets, in a later turn too", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2029-12-31T00:00:00.000Z") });
    const { failure, fake, session } = await failureAfter(
      rateLimit("rejected", seconds(RESETS_AT)),
      apiError("rate_limit"),
      failed("It failed."),
    );
    expect(failure).toMatchObject({ kind: "usage_limit", resetAt: RESETS_AT });
    const again = session.runTurn({ prompt: "again" });
    await fake.waitForPrompt(2);
    fake.emit(apiError("rate_limit"));
    fake.emit(failed("It failed."));
    expect(await failureOf(again)).toMatchObject({ resetAt: RESETS_AT });
  });

  it.each([
    [
      "was lifted",
      [rateLimit("rejected", seconds(RESETS_AT)), rateLimit("allowed", seconds(RESETS_AT))],
      "2029-12-31T00:00:00.000Z",
    ],
    ["has reset", [rateLimit("rejected", seconds(RESETS_AT))], "2030-01-02T00:00:00.000Z"],
  ])("gives no reset time of a limit that %s", async (_name, events, now) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(now) });
    const { failure } = await failureAfter(...events, apiError("rate_limit"), failed("It failed."));
    expect(failure).toMatchObject({ kind: "usage_limit", retryable: true, code: "rate_limit" });
    expect(failure.resetAt).toBeUndefined();
  });

  it("takes the last error alone, when the model went on after an earlier one", async () => {
    const { failure } = await failureAfter(
      apiError("rate_limit"),
      { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Going on." }] } },
      { type: "result", subtype: "error_max_turns", is_error: true, errors: ["Stopped."] },
    );
    expect(failure).toMatchObject({ kind: "provider_error", code: "error_max_turns" });
  });

  it("keeps what the model last said apart from the reason", async () => {
    const { failure } = await failureAfter(assistant("Halfway there."), apiError("overloaded"), failed("It failed."));
    expect(failure).toMatchObject({ message: "It failed.", text: "Halfway there." });
  });

  it("does not pass the API error off as something the model said", async () => {
    const { failure } = await failureAfter(apiError("overloaded"), failed("It failed."));
    expect(failure.text).toBeUndefined();
  });

  it("does not give the model's words as the reason when Claude Code gives none", async () => {
    const ending = { type: "result", subtype: "error_max_turns", is_error: true, errors: [] };
    const { failure } = await failureAfter(assistant("Halfway there."), ending);
    expect(failure.message).toContain("error_max_turns");
    expect(failure).toMatchObject({ text: "Halfway there.", code: "error_max_turns" });
  });

  it("leaves the session open for the next turn", async () => {
    const { fake, session } = await failureAfter(apiError("overloaded"), failed("It failed."));
    expect(session.closed).toBe(false);
    const next = session.runTurn({ prompt: "again" });
    await fake.waitForPrompt(2);
    fake.emit(result("done"));
    await expect(next).resolves.toMatchObject({ text: "done" });
  });

  it("closes the session when the failed turn left a task running", async () => {
    const { session } = await failureAfter(
      { type: "system", subtype: "task_started", task_id: "shell-1", task_type: "local_bash" },
      failed("It failed."),
    );
    expect(session.closed).toBe(true);
  });
});
