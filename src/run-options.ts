/**
 * The one-shot `run*` functions' common parts: telling a turn's options from
 * its session's, and opening the session within the run's limits.
 */
import { runTimedOut } from "./errors.js";
import type { AgentProvider } from "./providers.js";
import { openWithin, timeLeft, type RunLimits } from "./run-limits.js";
import { refuseUnsupportedTurnOptions } from "./supported-options.js";
import type { AgentTurnOptions, CommonRunOptions, CommonTurnOptions, RunResult } from "./types.js";

export interface OneShotRun<S> {
  provider: AgentProvider;
  limits: RunLimits;
  open: (signal: AbortSignal) => Promise<S>;
  runTurn: (session: S, limits: RunLimits) => Promise<RunResult>;
}

/** Open a session, run one turn on it and close it. The timeout covers opening too. */
export async function runOneShot<S extends { close(): Promise<void> }>(run: OneShotRun<S>): Promise<RunResult> {
  const { opened: session, limits, gaveUp } = await openWithin(run.provider, run.limits, run.open);
  try {
    // Opening may have used all the time there was: no turn starts past it.
    if (gaveUp) throw gaveUp;
    if (timeLeft(limits) === 0) throw runTimedOut(run.provider, limits.timeoutMs);
    return await run.runTurn(session, limits);
  } finally {
    await session.close();
  }
}

/** Who takes each option of a turn's in a one-shot run:
 *
 * - `turn`: the turn alone.
 * - `session`: the session alone. A turn takes a model and an effort too, but a
 *   session made for one turn is opened with them.
 * - `both`: the turn, and the session too, whose CLI may ask as it opens, before
 *   there is a turn to answer. Only Hermes does. The other sessions pass over it.
 * - `run`: the run itself, for opening and the turn together.
 *
 * Any option that isn't here is the session's. A new option of a turn's fails to
 * compile until it is here. */
const TAKERS = {
  prompt: "turn",
  imagePaths: "turn",
  model: "session",
  effort: "session",
  signal: "run",
  timeoutMs: "run",
  onPermissionRequest: "both",
  onMcpElicitation: "both",
  onSessionId: "turn",
  onAssistantText: "turn",
  onAssistantTextDelta: "turn",
  onThinkingDelta: "turn",
  onThinkingStart: "turn",
  onThinkingEnd: "turn",
  onToolUse: "turn",
  onToolResult: "turn",
  onBackgroundAgentUpdate: "turn",
  onStderr: "turn",
  onUsage: "turn",
  onCompaction: "turn",
  onCompactionStart: "turn",
  onCompactionFailed: "turn",
  onMcpStatus: "turn",
} as const satisfies Record<keyof AgentTurnOptions, "turn" | "session" | "both" | "run">;

type Taker = (typeof TAKERS)[keyof typeof TAKERS];
type TakenBy<By extends Taker> = {
  [Name in keyof typeof TAKERS]: (typeof TAKERS)[Name] extends By ? Name : never;
}[keyof typeof TAKERS];
const takers: ReadonlyMap<string, Taker> = new Map(Object.entries(TAKERS));

/** What a turn of a provider takes that neither its session does nor `TAKERS`
 * places: `runOnOwnSession` would hand it to the session, where it is lost. */
type Unplaced<Session, Turn> = Exclude<keyof Turn, keyof Session | keyof typeof TAKERS>;

/** What a `run*` function takes: what its session and its turn do, in one
 * object. `never`, so that the function fails to compile, while one of its
 * turn's options has no place. */
export type OneShotOptions<Session extends { cwd: string }, Turn extends CommonTurnOptions> = [
  Unplaced<Session, Turn>,
] extends [never]
  ? CommonRunOptions &
      Omit<Session, keyof CommonRunOptions | "onContinuation"> &
      Pick<Turn, Extract<keyof Turn, TakenBy<"turn" | "both">>>
  : never;

/** What a one-shot run's session is opened with. */
export type OneShotSessionOptions<T extends CommonRunOptions> = Omit<T, TakenBy<"turn" | "run">> & {
  signal: AbortSignal;
};

/** A session as a one-shot run uses it. */
export interface OneShotSession {
  runTurn(options: AgentTurnOptions): Promise<RunResult>;
  close(): Promise<void>;
}

/** Run one turn on a session made for it. Each option goes where `TAKERS` says,
 * and one given as undefined nowhere. Lists are copied: the turn reads its own
 * only once the session is open, and the host may change them meanwhile. */
export async function runOnOwnSession<T extends CommonRunOptions & Pick<AgentTurnOptions, TakenBy<"turn" | "both">>>(
  provider: AgentProvider,
  options: T,
  open: (options: OneShotSessionOptions<T>) => Promise<OneShotSession>,
): Promise<RunResult> {
  const given = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]): [string, unknown] => [name, Array.isArray(value) ? [...value] : value]);
  const takenBy = (...by: Taker[]): object =>
    Object.fromEntries(given.filter(([name]) => by.includes(takers.get(name) ?? "session")));
  const turn = takenBy("turn", "both") as AgentTurnOptions;
  const session = takenBy("session", "both");
  return runOneShot({
    provider,
    limits: takenBy("run"),
    open(opening) {
      // Before the CLI is started, and after the limits, as admission.ts does it.
      refuseUnsupportedTurnOptions(provider, turn);
      return open({ ...session, signal: opening } as OneShotSessionOptions<T>);
    },
    runTurn: (opened, limits) => opened.runTurn({ ...turn, ...limits }),
  });
}
