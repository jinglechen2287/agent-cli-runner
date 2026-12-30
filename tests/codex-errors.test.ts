import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodexTurnError,
  createCodexAppServerClient,
  createCodexAppServerSession,
  forkCodexThread,
  runCodex,
} from "../src/index.js";
import { fakeCodex, type FakeCodexOptions } from "./helpers/fake-codex.js";

afterEach(() => vi.useRealTimers());

const REFUSAL = { code: -32600, message: "invalid request" };

/** An app-server that refuses one method. */
const refusing = (method: string, error: { code: number; message: string; data?: unknown } = REFUSAL) =>
  fakeCodex({
    onRequest(message, codex) {
      if (message.method !== method) return false;
      codex.fail(message.id, error);
      return true;
    },
  });

const run = (options: FakeCodexOptions) => runCodex({ prompt: "x", cwd: "/tmp", spawnFn: fakeCodex(options).spawnFn });

describe("Codex requests that fail", () => {
  it.each([
    ["initialize", {}],
    ["thread/start", {}],
    ["thread/resume", { resumeSessionId: "thread-9" }],
    ["thread/fork", { forkSessionId: "thread-9" }],
    ["config/read", { forkSessionId: "thread-9", isolated: true }],
    ["turn/start", {}],
  ])("rejects a run with CodexTurnError when %s is refused", async (method, options) => {
    const { spawnFn } = refusing(method);
    const error = await runCodex({ prompt: "x", cwd: "/tmp", spawnFn, ...options }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CodexTurnError);
    expect(error).toMatchObject({
      message: "invalid request",
      code: -32600,
      kind: "provider_error",
      cause: { name: "JsonRpcError", code: -32600 },
    });
  });

  it.each(["initialize", "thread/start"])(
    "rejects opening a session with CodexTurnError when %s is refused",
    async (method) => {
      const { spawnFn, child } = refusing(method);
      await expect(createCodexAppServerSession({ cwd: "/tmp", spawnFn })).rejects.toMatchObject({
        name: "CodexTurnError",
        code: -32600,
      });
      expect(child.kill).toHaveBeenCalled();
    },
  );

  it("rejects a session's compaction with CodexTurnError when it is refused", async () => {
    const { spawnFn } = refusing("thread/compact/start");
    const session = await createCodexAppServerSession({ cwd: "/tmp", spawnFn });
    await expect(session.compact({})).rejects.toMatchObject({ name: "CodexTurnError", code: -32600 });
    await session.close();
  });

  it("rejects a lasting fork with CodexTurnError when it is refused", async () => {
    const { spawnFn } = refusing("thread/fork");
    await expect(forkCodexThread("x", { cwd: "/tmp", spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
      code: -32600,
    });
  });

  it("rejects with CodexTurnError when app-server dies mid-turn", async () => {
    const error = await run({ onTurn: (codex) => codex.exit(9) }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CodexTurnError);
    expect(error).toMatchObject({
      message: expect.stringContaining("exited with code 9"),
      kind: "provider_error",
      code: "process_exited",
      exitCode: 9,
      cause: expect.any(Error),
    });
  });

  it("still says which CLI or folder is missing", async () => {
    const missing = () =>
      fakeCodex({
        onRequest(_message, { child }) {
          child.emit("error", Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }));
          return true;
        },
      }).spawnFn;
    await expect(runCodex({ prompt: "x", cwd: process.cwd(), spawnFn: missing() })).rejects.toMatchObject({
      name: "MissingCliError",
    });
    await expect(createCodexAppServerSession({ cwd: "/no/such/folder", spawnFn: missing() })).rejects.toMatchObject({
      name: "MissingFolderError",
    });
  });
});

describe("what a Codex failure is about", () => {
  it.each([
    ["usageLimitExceeded", { kind: "usage_limit", retryable: true, code: "usageLimitExceeded" }],
    ["rateLimitExceeded", { kind: "usage_limit", retryable: true }],
    ["organizationSpendLimitExceeded", { kind: "usage_limit", retryable: true }],
    ["unauthorized", { kind: "auth_required", retryable: false, code: "unauthorized" }],
    [
      { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
      { kind: "usage_limit", code: "responseTooManyFailedAttempts" },
    ],
    [{ httpConnectionFailed: { httpStatusCode: 401 } }, { kind: "auth_required", code: "httpConnectionFailed" }],
    [{ httpConnectionFailed: { httpStatusCode: null } }, { kind: "provider_error" }],
    [{ httpConnectionFailed: { httpStatusCode: 502 } }, { kind: "provider_error", retryable: true }],
    [{ responseStreamDisconnected: { httpStatusCode: null } }, { kind: "provider_error", retryable: true }],
    ["serverOverloaded", { kind: "provider_error", retryable: true }],
    ["contextWindowExceeded", { kind: "provider_error", retryable: false }],
    ["sessionBudgetExceeded", { kind: "usage_limit", retryable: false }],
    ["badRequest", { kind: "invalid_request", retryable: false, code: "badRequest" }],
  ])("reads it from codexErrorInfo %j", async (codexErrorInfo, expected) => {
    const error = { message: "It failed.", codexErrorInfo, additionalDetails: null };
    const failed = { name: "CodexTurnError", ...expected };
    await expect(run({ onTurn: (codex) => codex.failTurn(error) })).rejects.toMatchObject(failed);
    await expect(run({ onTurn: (codex) => codex.endTurn(codex.turnId, "failed", error) })).rejects.toMatchObject(
      failed,
    );
    await expect(
      run({
        onRequest(message, codex) {
          if (message.method !== "turn/start") return false;
          codex.ackTurn(message.id, "turn-1", "failed", error);
          return true;
        },
      }),
    ).rejects.toMatchObject(failed);
  });

  it("reads it from the message when Codex says no more", async () => {
    await expect(
      run({ onTurn: (codex) => codex.failTurn({ message: "You've hit your usage limit." }) }),
    ).rejects.toMatchObject({ kind: "usage_limit", retryable: true });
    await expect(
      run({ onTurn: (codex) => codex.failTurn({ message: "Please log in again.", codexErrorInfo: "other" }) }),
    ).rejects.toMatchObject({ kind: "auth_required" });
  });

  it("takes a bad request over a limit for what its message says", async () => {
    await expect(
      run({
        onTurn: (codex) =>
          codex.failTurn({ message: "Billing hard limit has been reached", codexErrorInfo: "badRequest" }),
      }),
    ).rejects.toMatchObject({ kind: "usage_limit", code: "badRequest" });
  });

  it.each([
    [-32601, "unsupported"],
    [-32602, "invalid_request"],
  ])("reads a refusal with JSON-RPC code %i as %s", async (code, kind) => {
    const refused = refusing("turn/start", { code, message: "rate_limit is not a parameter" });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: refused.spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
      kind,
      code,
      retryable: false,
    });
  });

  it("reads a refused request the same way", async () => {
    const limited = refusing("turn/start", {
      code: -32603,
      message: "It failed.",
      data: { message: "It failed.", codexErrorInfo: "usageLimitExceeded" },
    });
    await expect(runCodex({ prompt: "x", cwd: "/tmp", spawnFn: limited.spawnFn })).rejects.toMatchObject({
      kind: "usage_limit",
      code: -32603,
    });
  });
});

describe("a Codex session asked for what it can't do", () => {
  it("says it is busy or closed", async () => {
    const { spawnFn } = fakeCodex();
    const session = await createCodexAppServerSession({ cwd: "/tmp", spawnFn });
    const first = session.runTurn({ prompt: "one" });
    await expect(session.runTurn({ prompt: "two" })).rejects.toMatchObject({
      name: "SessionStateError",
      code: "busy",
      message: expect.stringContaining("already has an active turn"),
    });
    void session.close();
    await expect(first).rejects.toMatchObject({ name: "CodexTurnError" });
    await expect(session.compact({})).rejects.toMatchObject({
      name: "SessionStateError",
      code: "closed",
      message: expect.stringContaining("session is closed"),
    });
  });
});

describe("startCodexAppServer", () => {
  it("spawns nothing for a signal that has already fired", async () => {
    const { spawnFn } = fakeCodex();
    await expect(
      createCodexAppServerClient({ cwd: "/tmp", spawnFn, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(spawnFn).not.toHaveBeenCalled();
  });
});
