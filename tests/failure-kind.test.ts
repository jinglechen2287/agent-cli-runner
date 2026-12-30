import { describe, expect, it } from "vitest";
import { failureKind, readFailure } from "../src/failure-kind.js";

it.each([
  "connect ECONNREFUSED 127.0.0.1:443",
  "read ECONNRESET",
  "connect ETIMEDOUT 10.0.0.1:443",
  "getaddrinfo ENOTFOUND api.example.com",
  "getaddrinfo EAI_AGAIN api.example.com",
  "TypeError: fetch failed",
  "socket hang up",
  "Connection error.",
])("takes a provider that can't be reached for a passing failure: %j", (message) => {
  expect(readFailure(message)).toEqual({ kind: undefined, retryable: true });
});

describe("failureKind", () => {
  it.each([
    "429 Too Many Requests",
    "Internal error: 429 Too Many Requests",
    "exceeded retry limit, last status: 429",
    "Request failed with status code 429",
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}',
    "Usage limit reached (429)",
    "Internal error: Free usage limit reached.",
    "You've hit your usage limit.",
    "Rate limit exceeded",
    "You have been rate-limited",
    "rate_limit_exceeded",
    "RateLimitError: slow down",
    "This request would exceed your account's rate limit. Please try again later.",
    "You exceeded your current quota, please check your plan and billing details.",
    "insufficient_quota",
    "Quota exceeded for quota metric 'Generate requests'",
    "Individual quota reached. Resets in 2h46m19s.",
    "Your daily quota has been exhausted",
    "You have exhausted your capacity on this model. Your quota will reset after 2h.",
    "Resource has been exhausted (e.g. check quota).",
    "Billing or credits exhausted: top up",
    "Billing hard limit has been reached",
    "billing_hard_limit_reached",
    "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    "Your account is not active, please check your billing details on our website.",
    "Insufficient balance. Manage your billing here: https://opencode.ai/billing",
  ])("reads a usage limit from %j", (message) => {
    expect(failureKind(message)).toBe("usage_limit");
  });

  it.each([
    "unexpected status 401 Unauthorized",
    "Model grok-9 is restricted: 403 from upstream",
    "HTTP/2 403 Forbidden",
    "Request failed: 403 access denied",
    "Upstream answered with 401",
    '{"error":{"code":401,"message":"nope"}}',
    "Please log in again.",
    "Codex token refresh failed: Could not validate your refresh token. Please try signing in again.",
    "Run opencode auth login",
    "Not logged in \u00b7 Please run /login",
    "Authentication required",
    "Invalid API key \u00b7 Please run /login",
    "invalid x-api-key",
    "Incorrect API key provided: sk-1234. You can find your API key at https://platform.openai.com/account/api-keys.",
    "API key not valid. Please pass a valid API key.",
    "OpenAI API key is missing. Pass it using the 'apiKey' parameter or the OPENAI_API_KEY environment variable.",
    "No API key found for provider anthropic",
  ])("reads a missing sign-in from %j", (message) => {
    expect(failureKind(message)).toBe("auth_required");
  });

  it.each([
    "ENOENT: no such file or directory, open '/repo/src/billing/invoice.ts'",
    "Could not parse src/quota.ts",
    "Cannot read C:\\repo\\rate-limited\\index.ts",
    "Module not found: app/unauthorized.tsx",
    "Unexpected token in invoice.ts:429:12",
    "Syntax error at line 401",
    "Timed out after 429 ms",
    "Failed to compile: 429 errors in 3 files",
    "Tool returned 403 rows",
    "Expected 12 results, got 401 items",
    "The billing module has no tests",
    "The file name has a forbidden character",
    "The quota table could not be migrated",
    "Tool docs_search failed: no page about the API key format",
    "Fetching https://example.com/billing/quota?limit=403 failed",
  ])("reads nothing from %j", (message) => {
    expect(failureKind(message)).toBeUndefined();
  });

  it("takes the HTTP status over the message", () => {
    expect(failureKind("quota exceeded", 401)).toBe("auth_required");
    expect(failureKind("nope", 429)).toBe("usage_limit");
    expect(failureKind("Access denied", 403)).toBe("auth_required");
  });
});

describe("readFailure", () => {
  it.each([
    "API Error: 529 Overloaded",
    'API Error: 500 {"type":"error","error":{"type":"api_error"}}',
    "unexpected status 503 Service Unavailable",
    "HTTP 408: try again",
    "The model is temporarily unavailable",
    "Connection reset by peer",
    "The upstream request timed out",
  ])("takes %j for one that may pass", (message) => {
    expect(readFailure(message)).toEqual({ kind: undefined, retryable: true });
  });

  it.each([
    "The prompt has 503 tokens too many",
    "Could not parse src/overloaded.ts:503",
    "Request failed with status code 404",
  ])("doesn't take %j for one", (message) => {
    expect(readFailure(message)).toEqual({ kind: undefined, retryable: false });
  });

  it("believes the HTTP status first, then the error's name, then the message", () => {
    expect(readFailure("503 Service Unavailable", { status: 404, name: "overloaded" }).retryable).toBe(false);
    expect(readFailure("It failed.", { name: "overloaded" }).retryable).toBe(true);
    // A JSON-RPC code is no HTTP status.
    expect(readFailure("503 Service Unavailable", { status: -32603 }).retryable).toBe(true);
  });

  it("goes by what the failure is about before anything else", () => {
    expect(readFailure("503: usage limit reached")).toEqual({ kind: "usage_limit", retryable: true });
    expect(readFailure("503: invalid API key")).toEqual({ kind: "auth_required", retryable: false });
    expect(readFailure("503 Service Unavailable", { kind: "invalid_request" })).toEqual({
      kind: "invalid_request",
      retryable: false,
    });
  });
});
