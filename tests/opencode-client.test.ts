import { describe, expect, it } from "vitest";
import { OpencodeTurnError } from "../src/errors.js";
import { opencodeRequestError } from "../src/opencode-client.js";

const rpc = (message: string, data?: Record<string, unknown>) =>
  Object.assign(new Error(message), { code: -32603, ...(data ? { data } : {}) });

describe("opencodeRequestError", () => {
  it("reads the upstream status and retry time OpenCode puts in the error's data", () => {
    const now = Date.parse("2026-12-03T22:00:00.000Z");
    const error = opencodeRequestError(
      rpc("Internal error: Free usage limit reached.", { errorName: "provider.free-limit", status: 429, retryAfterMs: 60_000 }),
      "failed",
      now,
    );
    expect(error).toBeInstanceOf(OpencodeTurnError);
    expect(error).toMatchObject({ kind: "usage_limit", retryable: true, resetAt: "2026-12-03T22:01:00.000Z", code: -32603 });
    expect(opencodeRequestError(rpc("Request failed", { status: 429 }), "failed")).toMatchObject({ kind: "usage_limit" });
    expect(opencodeRequestError(rpc("Request failed", { status: 401 }), "failed")).toMatchObject({ kind: "auth_required" });
  });

  it("reads OpenCode's own code for a used-up quota, whose error may carry no status", () => {
    const quota = Object.assign(new Error("Weekly limit reached"), { code: -32003, data: { service: "session", errorName: "provider.quota" } });
    expect(opencodeRequestError(quota, "failed")).toMatchObject({ kind: "usage_limit", retryable: true, code: -32003 });
  });

  it("falls back to the message, then to a provider error", () => {
    expect(opencodeRequestError(rpc("429 Too Many Requests"), "failed")).toMatchObject({ kind: "usage_limit" });
    expect(opencodeRequestError(rpc("Run opencode auth login"), "failed")).toMatchObject({ kind: "auth_required" });
    expect(opencodeRequestError(rpc("boom"), "failed")).toMatchObject({ kind: "provider_error", code: -32603 });
    expect(opencodeRequestError(Object.assign(new Error("nope"), { code: -32601 }), "failed")).toMatchObject({ kind: "unsupported" });
  });
});
