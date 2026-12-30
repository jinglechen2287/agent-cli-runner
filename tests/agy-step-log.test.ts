import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadAgyStepLog } from "../src/agy/step-log.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A step log for session `s1` in a data folder of its own, whose reader finds step 7 newest in any file. */
async function log() {
  const root = mkdtempSync(join(tmpdir(), "agy-step-log-"));
  folders.push(root);
  const reader = { lastIndex: () => 7, lastStepAfter: () => undefined };
  const steps = (await loadAgyStepLog({ root, reader, pollDelaysMs: [], diagnose: () => {} }))(() => "s1");
  return { root, lastIndex: () => steps.lastIndex(new AbortController().signal) };
}

describe("the newest step before a prompt", () => {
  it("is before the first when agy has kept no log yet", async () => {
    const { lastIndex } = await log();
    expect(await lastIndex()).toBe(-1);
  });

  it("is read from the session's log", async () => {
    const { root, lastIndex } = await log();
    mkdirSync(join(root, "conversations"));
    writeFileSync(join(root, "conversations", "s1.db"), "");
    expect(await lastIndex()).toBe(7);
  });

  it.skipIf(process.platform === "win32")("is not read through a folder that links elsewhere", async () => {
    const { root, lastIndex } = await log();
    const elsewhere = mkdtempSync(join(tmpdir(), "agy-elsewhere-"));
    folders.push(elsewhere);
    writeFileSync(join(elsewhere, "s1.db"), "");
    symlinkSync(elsewhere, join(root, "conversations"));
    expect(await lastIndex()).toBeUndefined();
  });
});
