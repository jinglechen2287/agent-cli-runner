import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, vi } from "vitest";
import type { AgyLastStep } from "../../src/agy/outcome.js";
import type { AgyStepReader } from "../../src/agy/step-reader.js";
import {
  createAgySession,
  type AgySession,
  type AgyTurnOptions,
  type CreateAgySessionOptions,
  type RunResult,
} from "../../src/index.js";
import { writeLaunchMessage, writeSubagent } from "./agy-brain.js";
import { advance, rest, watch, type Watched } from "./clock.js";
import type { FakeToolCall } from "./fake-acp.js";
import { fakeAgy, SESSION, type FakeAgy, type FakeAgyOptions } from "./fake-agy.js";

/** The folder sessions open in. */
export const PROJECT = resolve("/tmp/project");

const homes: string[] = [];
const sessions: AgySession[] = [];

/** A home folder for agy's files, gone after the test. */
export function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-home-"));
  homes.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Where agy keeps its data in a home folder. */
export const dataRoot = (dir: string): string => join(dir, ".gemini", "antigravity-cli");

/** Open a session, which closes after the test if the test left it open. */
export async function open(agy: FakeAgy, options: Partial<CreateAgySessionOptions> = {}): Promise<AgySession> {
  const session = await createAgySession({
    cwd: PROJECT,
    spawnFn: agy.spawnFn,
    env: { HOME: home() },
    stepReader: null,
    replyQuietMs: 30,
    ...options,
  });
  sessions.push(session);
  return session;
}

export const methods = (agy: FakeAgy) => agy.requests.map((message) => message.method).filter(Boolean);

export interface PromptedAgy {
  agy: FakeAgy;
  session: AgySession;
  turn: Watched<RunResult>;
  /** What the session told onDiagnostic. */
  notes: string[];
  /** agy's data folder. */
  root: string;
}

/** Start another turn, and wait until agy has its prompt. */
export async function prompt(session: AgySession, options: Partial<AgyTurnOptions> = {}): Promise<Watched<RunResult>> {
  const turn = watch(session.runTurn({ prompt: "go", ...options }));
  await rest();
  return turn;
}

/** A session with a turn's prompt before agy, for the test to play agy from there. */
export async function prompted({
  turn,
  script,
  ...options
}: Partial<CreateAgySessionOptions> & {
  turn?: Partial<AgyTurnOptions>;
  script?: FakeAgyOptions;
} = {}): Promise<PromptedAgy> {
  const agy = fakeAgy(script);
  const dir = home();
  if (options.stepReader) makeConversationDb(dir);
  const notes: string[] = [];
  const session = await open(agy, { env: { HOME: dir }, onDiagnostic: (note) => notes.push(note), ...options });
  return { agy, session, turn: await prompt(session, turn), notes, root: dataRoot(dir) };
}

// --- agy's step log ---------------------------------------------------------

/** An empty step log, for a session whose reader is faked. */
export function makeConversationDb(dir: string): void {
  mkdirSync(join(dataRoot(dir), "conversations"), { recursive: true });
  writeFileSync(join(dataRoot(dir), "conversations", `${SESSION}.db`), "");
}

export const NOT_FOUND = "NOT_FOUND (code 404): Requested entity was not found.";
export const QUOTA =
  'RESOURCE_EXHAUSTED (code 429): Individual quota reached. {"quotaResetTimeStamp": "2026-12-02T22:29:39Z", "reason": "QUOTA_EXHAUSTED"}';

/** A step that got as far as the model. */
const step = (index: number, type: number, text?: string): AgyLastStep => ({
  index,
  type,
  payload: text === undefined ? null : new TextEncoder().encode(text),
  reachedModel: true,
});
export const replyStep = (index: number) => step(index, 15);
export const toolStep = (index: number) => step(index, 132);
export const systemStep = (index: number) => step(index, 101);
export const errorStep = (index: number, text: string) => step(index, 17, text);

/** A step log whose newest step was `from` as the prompt went out. Each read
 * finds the next of `steps`, or whatever a function of them answers. */
export function steps(
  from: number,
  ...found: Array<AgyLastStep | undefined | (() => AgyLastStep | undefined)>
): AgyStepReader {
  let read = 0;
  return {
    lastIndex: () => from,
    lastStepAfter() {
      const next = found[Math.min(read, found.length - 1)];
      read += 1;
      return typeof next === "function" ? next() : next;
    },
  };
}

// --- tool calls -------------------------------------------------------------

export const command = (id: string, line = "npm test"): FakeToolCall => ({
  toolCallId: id,
  name: "run_command",
  kind: "execute",
  title: line,
  rawInput: { CommandLine: line, IsDaemon: false },
});
export const daemon = (id: string): FakeToolCall => ({
  ...command(id, "npm run dev"),
  rawInput: { CommandLine: "npm run dev", IsDaemon: true },
});
export const readFile = (id: string): FakeToolCall => ({
  toolCallId: id,
  name: "read_file",
  kind: "read",
  title: "Read /x/a.ts",
  locations: [{ path: "/x/a.ts" }],
});
export const schedule = (id: string): FakeToolCall => ({
  toolCallId: id,
  name: "schedule",
  kind: "other",
  title: "Run schedule",
});
export const subagent = (id: string, role = "Worker"): FakeToolCall => ({
  toolCallId: id,
  name: "invoke_subagent",
  kind: "other",
  title: "Run invoke_subagent",
  rawInput: { Prompt: "work", Role: role, TypeName: "self" },
});

/** agy launches the subagent `child` through the tool call `id`, on record from the start. */
export function launch(
  agy: FakeAgy,
  root: string,
  id: string,
  child: string,
  options: { role?: string; at?: string; state?: string } = {},
): void {
  const { role = "Worker", at, state } = options;
  agy.startTool(subagent(id, role));
  agy.updateTool(subagent(id, role), "completed");
  writeSubagent(root, SESSION, child, { role, ...(state ? { state } : {}) });
  writeLaunchMessage(root, SESSION, child, id, at);
}

// --- letting go of commands -------------------------------------------------

/** How often the session asked agy to stop its prompt. */
export const cancels = (agy: FakeAgy): number => agy.method("session/cancel").length;

/** The session lets go of the prompt `ms` from now, no earlier, for the option it says it does. */
export async function expectRelease(
  { agy, notes }: PromptedAgy,
  ms: number,
  option: "commandHoldMs" | "abandonedCommandHoldMs",
): Promise<void> {
  const before = cancels(agy);
  await advance(ms - 1);
  expect(cancels(agy)).toBe(before);
  await advance(1);
  expect(cancels(agy)).toBe(before + 1);
  expect(notes.at(-1)).toContain(`after ${option}`);
}

/** The turn, whose prompt has answered, ends `ms` from now and no earlier. */
export async function expectEnd({ turn }: Pick<PromptedAgy, "turn">, ms: number): Promise<void> {
  await advance(ms - 1);
  expect(turn.settled).toBe(false);
  await advance(1);
  expect(turn.settled).toBe(true);
}
