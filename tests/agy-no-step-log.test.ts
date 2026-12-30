import { describe, expect, it, vi } from "vitest";
import { createAgySession, runAgy } from "../src/index.js";
import { home, NOT_FOUND, PROJECT } from "./helpers/agy-session.js";
import { answer, fakeAgy, type FakeAgyOptions } from "./helpers/fake-agy.js";

// As on Node before 22.5.
vi.mock("node:sqlite", () => {
  throw new Error("No such built-in module: node:sqlite");
});

const QUOTA_WARNING =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.";

const optionsFor = (script: FakeAgyOptions) => ({
  cwd: PROJECT,
  env: { HOME: home() },
  spawnFn: fakeAgy(script).spawnFn,
});

/** One run of an agy that answers with `text` and says that it ended well. */
const run = (text: string) => runAgy({ ...optionsFor({ onPrompt: answer(text) }), prompt: "go" });

describe("agy on a runtime that can't read its step log", () => {
  it.each([
    ["is all it says", QUOTA_WARNING],
    ["comes after some prose", `I changed two files.\n\n${QUOTA_WARNING}\n`],
  ])("fails a run on a quota warning that %s", async (_where, text) => {
    const failure: unknown = await run(text).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "AgyTurnError", kind: "usage_limit", retryable: true });
    expect(Date.parse((failure as { resetAt: string }).resetAt)).toBeGreaterThan(Date.now());
  });

  it("fails a run on an API error at the end of its text", async () => {
    await expect(run(`I changed two files.\n⚠ ${NOT_FOUND}`)).rejects.toMatchObject({
      kind: "provider_error",
      code: "NOT_FOUND",
    });
  });

  it.each([
    ["speaks of a quota", "Individual quota reached. Resets in 2h46m19s."],
    ["goes on after a warning it quotes", `The log says:\n${QUOTA_WARNING}\nWait for the reset, then try again.`],
    ["quotes a warning within a line", `The log ends with "${QUOTA_WARNING}"`],
    ["quotes a warning as a quote", `The log ends with:\n> ${QUOTA_WARNING}`],
    [
      "ends on a warning of its own",
      "Done.\n⚠ The tests need a RESOURCE_EXHAUSTED (code 429): quota reached. fixture.",
    ],
  ])("answers with a reply that %s", async (_what, text) => {
    await expect(run(text)).resolves.toMatchObject({ text, exitCode: 0 });
  });

  it("goes by agy's word that a compaction completed, though its summary quotes a warning", async () => {
    const session = await createAgySession(
      optionsFor({
        onPrompt(message, fake) {
          fake.say(`The user hit this:\n${QUOTA_WARNING}`);
          fake.update({ sessionUpdate: "compaction_update", status: "completed" });
          fake.respond(message.id, { stopReason: "end_turn" });
        },
      }),
    );
    const compactions: unknown[] = [];
    await session.compact({ onCompaction: (info) => compactions.push(info) });
    expect(compactions).toHaveLength(1);
    await session.close();
  });

  it("tells onDiagnostic once for each session", async () => {
    const notes: string[] = [];
    const session = await createAgySession({
      ...optionsFor({ onPrompt: answer("ok") }),
      onDiagnostic: (note) => notes.push(note),
    });
    await session.runTurn({ prompt: "one" });
    await session.runTurn({ prompt: "two" });
    expect(notes.filter((note) => note.includes("node:sqlite"))).toHaveLength(1);
    expect(session.outcomeSource).toBe("stop-reason");
    await session.close();
  });
});
