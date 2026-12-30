import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyAgyTurnOutcome, hasAgyWarningBanner, type AgyLastStep } from "../src/agy/outcome.js";
import { loadNodeSqliteStepReader, nodeSqliteStepReader } from "../src/agy/step-reader.js";
import { AgyTurnError, ProviderTurnError } from "../src/errors.js";

const NOW = new Date("2026-11-20T12:00:00.000Z");
const errorStep = (text: string, reachedModel = false, index?: number): AgyLastStep => ({
  ...(index !== undefined ? { index } : {}),
  type: 17,
  payload: new TextEncoder().encode(text),
  reachedModel,
});

/** Exact JSON structure written into `step_payload` by agy 1.5.22 (from session dc7ce7ee step 1385). */
const AGY_1_5_QUOTA_PAYLOAD = [
  "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.",
  "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.",
  "HTTP 429 Too Many Requests",
  `{
  "error": {
    "code": 429,
    "details": [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        "domain": "cloudcode-pa.googleapis.com",
        "metadata": {
          "model": "gemini-4-neon-high",
          "quotaResetDelay": "2h46m19.137369119s",
          "quotaResetTimeStamp": "2026-12-02T22:29:39Z",
          "uiMessage": "true"
        },
        "reason": "QUOTA_EXHAUSTED"
      },
      {
        "@type": "type.googleapis.com/google.rpc.RetryInfo",
        "retryDelay": "9979.137369119s"
      }
    ],
    "message": "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.",
    "status": "RESOURCE_EXHAUSTED"
  }
}`,
].join("\n");

/** The failure alone, without where it was read from. */
const classifyAgyOutcome = (...args: Parameters<typeof classifyAgyTurnOutcome>) =>
  classifyAgyTurnOutcome(...args)?.error;

describe("classifyAgyTurnOutcome", () => {
  it("passes a clean end_turn", () => {
    expect(classifyAgyOutcome("end_turn", undefined, NOW)).toBeUndefined();
    expect(classifyAgyOutcome("end_turn", { type: 15, payload: null, reachedModel: true }, NOW)).toBeUndefined();
  });

  it("reads a rate limit with its reset delay", () => {
    const error = classifyAgyOutcome(
      "end_turn",
      errorStep("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted. retryDelay:30s ]"),
      NOW,
    );
    expect(error).toBeInstanceOf(AgyTurnError);
    expect(error).toBeInstanceOf(ProviderTurnError);
    expect(error).toMatchObject({
      provider: "agy",
      kind: "usage_limit",
      retryable: true,
      code: "RESOURCE_EXHAUSTED",
      resetAt: "2026-11-20T12:00:30.000Z",
    });
  });

  it("reads a quota that names its reset time", () => {
    const error = classifyAgyOutcome(
      "end_turn",
      errorStep(
        "Error 429, Message: quota, Status: RESOURCE_EXHAUSTED reason:QUOTA_EXHAUSTED quotaResetTimeStamp:2026-11-21T00:00:00Z ]",
      ),
      NOW,
    );
    expect(error).toMatchObject({ kind: "usage_limit", retryable: true, resetAt: "2026-11-21T00:00:00Z" });
  });

  it("treats a refusal stop reason as a usage limit even without a step", () => {
    expect(classifyAgyOutcome("refusal", undefined, NOW)).toMatchObject({
      kind: "usage_limit",
      retryable: true,
      code: "QUOTA_EXHAUSTED",
      stopReason: "refusal",
    });
  });

  it("marks an invalid thinking signature as broken", () => {
    const error = classifyAgyOutcome(
      "end_turn",
      errorStep("messages.3.content.0: Invalid `signature` in `thinking` block"),
      NOW,
    );
    expect(error).toMatchObject({ kind: "provider_error", broken: true, retryable: false });
  });

  it("makes a 404 after the model answered retryable, and one before it not", () => {
    const text = "NOT_FOUND (code 404): Requested entity was not found.";
    expect(classifyAgyOutcome("end_turn", errorStep(text, true), NOW)).toMatchObject({
      kind: "provider_error",
      retryable: true,
      code: "NOT_FOUND",
      broken: false,
    });
    expect(classifyAgyOutcome("end_turn", errorStep(text, false), NOW)).toMatchObject({
      kind: "provider_error",
      retryable: false,
    });
  });

  it("fails any other error step", () => {
    expect(classifyAgyOutcome("end_turn", errorStep("panic: something odd"), NOW)).toMatchObject({
      kind: "provider_error",
      retryable: false,
    });
  });

  it("parses agy 1.5 JSON quota payloads with exact resetAt and preserves the message", () => {
    const error = classifyAgyOutcome("end_turn", errorStep(AGY_1_5_QUOTA_PAYLOAD, true, 1385), NOW);
    expect(error).toMatchObject({
      kind: "usage_limit",
      code: "RESOURCE_EXHAUSTED",
      retryable: true,
      resetAt: "2026-12-02T22:29:39Z",
      message:
        "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.",
    });
  });

  it("parses JSON delays, escaped JSON quotes, and Resets in durations", () => {
    const withDelay = classifyAgyOutcome(
      "end_turn",
      errorStep(`RESOURCE_EXHAUSTED (code 429): quota\n{"quotaResetDelay": "2h30m", "reason": "QUOTA_EXHAUSTED"}`),
      NOW,
    );
    expect(withDelay).toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-11-20T14:30:00.000Z",
    });

    const withEscaped = classifyAgyOutcome(
      "end_turn",
      errorStep(
        `RESOURCE_EXHAUSTED (code 429): quota {\\"quotaResetTimeStamp\\": \\"2026-12-02T22:29:39Z\\", \\"reason\\": \\"QUOTA_EXHAUSTED\\"}`,
      ),
      NOW,
    );
    expect(withEscaped).toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-12-02T22:29:39Z",
    });

    const withRetryDelay = classifyAgyOutcome(
      "end_turn",
      errorStep(`RESOURCE_EXHAUSTED (code 429): Slow down\n{"retryDelay": "45.5s"}`),
      NOW,
    );
    expect(withRetryDelay).toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-11-20T12:00:45.500Z",
    });

    const withResetsIn = classifyAgyOutcome(
      "end_turn",
      errorStep("RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 4h54m51s."),
      NOW,
    );
    expect(withResetsIn).toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-11-20T16:54:51.000Z",
    });

    const oversizedDuration = classifyAgyOutcome(
      "end_turn",
      errorStep("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 9999999999h."),
      NOW,
    );
    expect(oversizedDuration).toMatchObject({ kind: "usage_limit" });
    expect(oversizedDuration?.resetAt).toBeUndefined();
  });
});

describe("classifyAgyTurnOutcome and warning fallback", () => {
  it("sets resumeWith continue only on post-model 404", () => {
    const post = classifyAgyTurnOutcome(
      "end_turn",
      errorStep("NOT_FOUND (code 404): Requested entity was not found.", true, 961),
      NOW,
    );
    expect(post).toMatchObject({
      resumeWith: "continue",
      source: "steps-db",
      error: { kind: "provider_error", code: "NOT_FOUND", retryable: true },
    });

    const pre = classifyAgyTurnOutcome(
      "end_turn",
      errorStep("NOT_FOUND (code 404): Requested entity was not found.", false, 961),
      NOW,
    );
    expect(pre?.resumeWith).toBeUndefined();
    expect(pre?.error).toMatchObject({ kind: "provider_error", code: "NOT_FOUND", retryable: false });
  });

  it("detects trailing warning banners and classifies quota and status errors only when fallback is passed", () => {
    const individual =
      "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.\n";
    const prefixed =
      "Drawing the frames now.\n⚠ Third-party quota reached. Please switch to Gemini models. Resets in 4h54m51s.\n";
    const notFound = "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n";
    const proseMention = "The log showed:\n⚠ Individual quota reached.\nLet me know if you want a fix.";

    expect(hasAgyWarningBanner(individual)).toBe(true);
    expect(hasAgyWarningBanner(prefixed)).toBe(true);
    expect(hasAgyWarningBanner(notFound)).toBe(true);
    expect(hasAgyWarningBanner(proseMention)).toBe(false);
    expect(hasAgyWarningBanner("⚠ Just a note about CSS padding.")).toBe(false);

    const individualOutcome = classifyAgyTurnOutcome("end_turn", undefined, NOW, individual);
    expect(individualOutcome?.resumeWith).toBeUndefined();
    expect(individualOutcome).toMatchObject({
      source: "warning-text",
      error: {
        kind: "usage_limit",
        code: "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: "2026-11-20T14:46:19.000Z",
      },
    });

    expect(classifyAgyTurnOutcome("end_turn", undefined, NOW, prefixed)).toMatchObject({
      source: "warning-text",
      error: {
        kind: "usage_limit",
        code: "QUOTA_EXHAUSTED",
        resetAt: "2026-11-20T16:54:51.000Z",
      },
    });

    const fallback404 = classifyAgyTurnOutcome("end_turn", undefined, NOW, notFound);
    expect(fallback404).toMatchObject({
      source: "warning-text",
      error: { kind: "provider_error", code: "NOT_FOUND" },
    });
    expect(fallback404?.resumeWith).toBeUndefined();

    // Unrecognized warning note, unanchored status mention, or non-trailing warning stays clean.
    expect(classifyAgyTurnOutcome("end_turn", undefined, NOW, "⚠ Just a note about CSS padding.")).toBeUndefined();
    expect(
      classifyAgyTurnOutcome("end_turn", undefined, NOW, "⚠ For example, NOT_FOUND (code 404): sample."),
    ).toBeUndefined();
    expect(classifyAgyTurnOutcome("end_turn", undefined, NOW, proseMention)).toBeUndefined();
    // Without passing warningFallback (for example on a confirmed step 15), nothing triggers.
    expect(classifyAgyTurnOutcome("end_turn", { type: 15, payload: null, reachedModel: true }, NOW)).toBeUndefined();
  });
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("loadNodeSqliteStepReader", async () => {
  const reader = await loadNodeSqliteStepReader();
  const sqlite = await import("node:sqlite").catch(() => undefined);
  it.skipIf(!reader || !sqlite)(
    "reads the newest step with its index, whether the model answered, and reports read errors",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "agy-steps-"));
      roots.push(root);
      const file = join(root, "s.db");
      const database = new sqlite!.DatabaseSync(file);
      database.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)");
      const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
      insert.run(0, 14, new Uint8Array([1]));
      insert.run(1, 15, new Uint8Array([2]));
      insert.run(2, 17, new TextEncoder().encode("boom"));
      database.close();

      expect(reader!.lastIndex(file)).toEqual({ kind: "found", found: 2 });
      const read = reader!.lastStepAfter(file, 0);
      const step = read.kind === "found" ? read.found : undefined;
      expect(step?.index).toBe(2);
      expect(step?.type).toBe(17);
      expect(step?.reachedModel).toBe(true);
      expect(new TextDecoder().decode(step!.payload!)).toBe("boom");
      expect(reader!.lastStepAfter(file, 2)).toEqual({ kind: "none" });
      expect(reader!.lastIndex(join(root, "missing.db")).kind).toBe("failed");

      const badFile = join(root, "corrupt.db");
      writeFileSync(badFile, "not a sqlite file");
      expect(reader!.lastIndex(badFile)).toMatchObject({ kind: "failed", error: expect.any(Error) });
      expect(reader!.lastStepAfter(badFile, 0)).toMatchObject({ kind: "failed", error: expect.any(Error) });
    },
  );

  // agy closes its log between writes, and SQLite then deletes the -wal and
  // -shm files. The system SQLite Bun uses on macOS (3.43) can't open such a
  // WAL database read-only, as Node's 3.54 can: it fails to create the -shm.
  it.skipIf(!sqlite)("reads a closed WAL log on a SQLite that can't open it read-only", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-steps-"));
    roots.push(root);
    const file = join(root, "s.db");
    const database = new sqlite!.DatabaseSync(file);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("CREATE TABLE steps (idx INTEGER, step_type INTEGER, step_payload BLOB)");
    database
      .prepare("INSERT INTO steps VALUES (?, ?, ?)")
      .run(7, 17, new TextEncoder().encode("RESOURCE_EXHAUSTED (code 429): quota"));
    database.close();
    expect(existsSync(`${file}-wal`)).toBe(false);

    // Bun opens lazily: the first statement is what fails.
    const unopenable = () => {
      throw new Error("unable to open database file");
    };
    const bunLike = {
      DatabaseSync: class {
        constructor(path: string, options: { readOnly: boolean }) {
          if (options.readOnly && !existsSync(`${path}-shm`)) {
            return { exec: unopenable, prepare: unopenable, close: () => {} };
          }
          return new sqlite!.DatabaseSync(path, options);
        }
      },
    };
    const reader = nodeSqliteStepReader(bunLike as never);
    expect(reader.lastIndex(file)).toEqual({ kind: "found", found: 7 });
    expect(reader.lastStepAfter(file, 0)).toMatchObject({ kind: "found", found: { type: 17 } });

    // A log agy has yet to make stays unmade.
    const missing = join(root, "missing.db");
    expect(reader.lastIndex(missing).kind).toBe("failed");
    expect(existsSync(missing)).toBe(false);
  });
});
