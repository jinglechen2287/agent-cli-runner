import { describe, expect, it } from "vitest";
import { OpencodeTurnError } from "../src/errors.js";
import { JsonRpcError } from "../src/jsonrpc-process.js";
import { opencodeRequestError } from "../src/opencode/client.js";

const rpc = (message: string, data?: Record<string, unknown>, code = -32603) =>
  new JsonRpcError(message, { code, data });

describe("opencodeRequestError", () => {
  it("reads the upstream status and retry time OpenCode puts in the error's data", () => {
    const now = Date.parse("2026-12-03T22:00:00.000Z");
    const error = opencodeRequestError(
      rpc("Internal error: Free usage limit reached.", {
        errorName: "provider.free-limit",
        status: 429,
        retryAfterMs: 60_000,
      }),
      "failed",
      now,
    );
    expect(error).toBeInstanceOf(OpencodeTurnError);
    expect(error).toMatchObject({
      kind: "usage_limit",
      retryable: true,
      resetAt: "2026-12-03T22:01:00.000Z",
      code: -32603,
    });
    expect(opencodeRequestError(rpc("Request failed", { status: 429 }), "failed")).toMatchObject({
      kind: "usage_limit",
    });
    expect(opencodeRequestError(rpc("Request failed", { status: 401 }), "failed")).toMatchObject({
      kind: "auth_required",
    });
  });

  it("reads OpenCode's own code for a used-up quota, whose error may carry no status", () => {
    const quota = rpc("Weekly limit reached", { service: "session", errorName: "provider.quota" }, -32003);
    expect(opencodeRequestError(quota, "failed")).toMatchObject({ kind: "usage_limit", retryable: true, code: -32003 });
  });

  it("leaves out a reset time no date can hold", () => {
    const error = opencodeRequestError(rpc("Quota used up", { status: 429, retryAfterMs: 1e16 }), "failed");
    expect(error).toMatchObject({ kind: "usage_limit", resetAt: undefined });
  });

  it("believes the upstream status over what the message seems to say", () => {
    expect(opencodeRequestError(rpc("quota details unavailable", { status: 401 }), "failed")).toMatchObject({
      kind: "auth_required",
      retryable: false,
    });
  });

  it("falls back to the message, then to a provider error", () => {
    expect(opencodeRequestError(rpc("429 Too Many Requests"), "failed")).toMatchObject({ kind: "usage_limit" });
    expect(opencodeRequestError(rpc("Run opencode auth login"), "failed")).toMatchObject({ kind: "auth_required" });
    expect(opencodeRequestError(rpc("boom"), "failed")).toMatchObject({ kind: "provider_error", code: -32603 });
    expect(opencodeRequestError(rpc("nope", undefined, -32601), "failed")).toMatchObject({ kind: "unsupported" });
  });
});
