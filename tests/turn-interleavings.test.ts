/**
 * What every provider promises of a turn that is stopped, wherever that is.
 * One scripted turn is run again and again, stopped a step later each time,
 * until it gets through: so every gap between two awaits is tried, not just
 * those someone thought of. Which steps there are is up to the code.
 */
import { isDeepStrictEqual } from "node:util";
import { promiseHooks } from "node:v8";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PROVIDER_CAPABILITIES,
  ProviderTurnError,
  SessionStateError,
  SteerOutcomeUnknownError,
  SteerRejectedError,
  type AgentCallbacks,
  type AgentProvider,
  type AgentSession,
  type AgentTurnOptions,
  type RunResult,
} from "../src/index.js";
import { tick } from "./helpers/fake-acp.js";
import {
  answeringCallbacks,
  answerOf,
  loggedCallbacks,
  promptOf,
  scriptedClis,
  type HostQuestion,
  type LogEntry,
  type Milestone,
  type Script,
  type ScriptedCli,
} from "./helpers/scripted-cli.js";

const providers = Object.keys(scriptedClis) as AgentProvider[];

/** Far more than a turn takes, and less than any grace period, so that one running out shows. */
const LIMIT_MS = 2_000;
/** More steps than any turn has. */
const MOST_STEPS = 5_000;

const unhandled: unknown[] = [];
const noteUnhandled = (reason: unknown): void => void unhandled.push(reason);
beforeAll(() => void process.on("unhandledRejection", noteUnhandled));
afterAll(() => void process.off("unhandledRejection", noteUnhandled));

// --- when a turn is stopped ---------------------------------------------------

/** Calls `stop` after so many steps, at once for none. Answers how to call it off. */
type Pace = (steps: number, stop: () => void) => () => void;

const paces: Record<string, Pace> = {
  /** A step is a promise continuation that starts. The stop comes before whatever that one sets off. */
  "microtask hop": (steps, stop) => {
    if (steps === 0) {
      stop();
      return () => {};
    }
    let left = steps;
    const off = promiseHooks.onBefore(() => {
      left -= 1;
      if (left > 0) return;
      off();
      queueMicrotask(stop);
    }) as () => void;
    return off;
  },
  "event loop turn": (steps, stop) => {
    let off = false;
    const turn = (left: number): void => {
      if (off) return;
      if (left === 0) stop();
      else setImmediate(() => turn(left - 1));
    };
    turn(steps);
    return () => {
      off = true;
    };
  },
};

/** What a stop acts on. */
interface Target {
  cli: ScriptedCli;
  session: AgentSession;
  controller: AbortController;
}

interface Stop {
  does(target: Target): void;
  /** Whether a turn may fail with this once it was stopped. */
  reason(error: unknown, provider: AgentProvider): boolean;
  /** The turn is over as soon as the stop returns. */
  atOnce?: true;
  /** The session goes on, or not, as {@link AFTER_ABORT} says. Any other stop closes it. */
  turnOnly?: true;
  /** Nobody asked for it, and the runner hears of it a moment later: what it writes until then is lost. */
  unasked?: true;
}

const isTurnError = (error: unknown, provider: AgentProvider, codes: string[]): boolean =>
  error instanceof ProviderTurnError && error.provider === provider && codes.includes(String(error.code));

const stops: Record<string, Stop> = {
  "aborting the signal": {
    does: ({ controller }) => controller.abort(),
    reason: (error) => error instanceof Error && error.name === "AbortError",
    turnOnly: true,
  },
  "closing the session": {
    does: ({ session }) => void session.close(),
    reason: (error, provider) => isTurnError(error, provider, ["session_closed"]),
    atOnce: true,
  },
  "the process exiting": {
    does: ({ cli }) => cli.exit(),
    // Hermes's gateway may go on with a turn it has been sent.
    reason: (error, provider) =>
      isTurnError(error, provider, ["process_exited", ...(provider === "hermes" ? ["turn_outcome_unknown"] : [])]),
    unasked: true,
  },
};

// --- whether the session takes another turn afterwards ------------------------

type Fate =
  /** It takes the next turn. */
  | "open"
  | "closed"
  /** It takes no other turn, and is the host's to close. */
  | "spent";

/** What the session is once the turn has settled. Of the rules whose milestone
 * has been passed when the stop comes, the last one holds. */
interface Rule {
  after?: Milestone | "sent";
  fate: Fate;
  because: string;
}

const AFTER_ABORT: Record<AgentProvider, Rule[]> = {
  claude: [
    { fate: "closed", because: "a process kept alive would give the stopped request to the model again" },
    { after: "counting", fate: "open", because: "the compaction is done, and nothing of it needs stopping" },
  ],
  codex: [
    { fate: "open", because: "nothing was sent" },
    { after: "sent", fate: "closed", because: "a turn may run that Codex has not named, so it can't be interrupted" },
    { after: "named", fate: "open", because: "Codex confirms that the turn stopped" },
  ],
  agy: [{ fate: "open", because: "agy answers the cancelled prompt" }],
  opencode: [
    { fate: "open", because: "OpenCode answers the cancelled prompt" },
    { after: "left running", fate: "closed", because: "the shell command's end would start a reply in the next turn" },
  ],
  hermes: [{ fate: "open", because: "Hermes answers the cancelled prompt" }],
  grok: [{ fate: "spent", because: "a Grok session takes one turn" }],
};

/** The turn ended well, stopped or not. */
const afterSuccess = (provider: AgentProvider, { script }: Scenario): Fate =>
  !PROVIDER_CAPABILITIES[provider].multiTurn ? "spent" : script?.leavesRunning ? "closed" : "open";

/** What an abort may come to that lands behind the last entry of `log`. More
 * than one thing when the runner has yet to read what the CLI has written. */
function afterAbort(provider: AgentProvider, log: readonly LogEntry[]): Set<Fate> {
  const passed = (after: Rule["after"], read: boolean): boolean =>
    log.some(
      (entry) =>
        after === undefined ||
        (after === "sent"
          ? entry.kind === "sent" && entry.prompt === "first"
          : entry.kind === "milestone" && entry.what === after && (!read || entry.read)),
    );
  const rules = AFTER_ABORT[provider];
  return new Set([true, false].flatMap((read) => rules.filter(({ after }) => passed(after, read)).at(-1)?.fate ?? []));
}

// --- what a turn does --------------------------------------------------------

interface Scenario {
  what: string;
  providers: AgentProvider[];
  script?: Script;
  /** The turn is a compaction. */
  compacts?: true;
  /** The host steers it as it hears of the first tool call, before any stop. */
  steers?: true;
  /** A second handle on the conversation keeps asking for a turn, from before this one starts. */
  shared?: true;
  /** Each callback asks for the next turn. */
  eager?: true;
}

const can = (capability: "compaction" | "steering"): AgentProvider[] =>
  providers.filter((provider) => PROVIDER_CAPABILITIES[provider][capability]);

const scenarios: Scenario[] = [
  { what: "a turn", providers },
  { what: "a turn that asks the host something", providers, script: { asks: 1 } },
  { what: "a turn that asks the host two things at once", providers, script: { asks: 2 } },
  { what: "a steered turn", providers: can("steering"), steers: true },
  { what: "a compaction", providers: can("compaction"), compacts: true },
  {
    what: "a turn that leaves something running",
    providers: providers.filter((provider) => scriptedClis[provider]().canLeaveRunning),
    script: { leavesRunning: true },
    eager: true,
  },
  { what: "a turn whose every callback asks for the next one", providers, eager: true },
  {
    what: "a turn on a conversation another handle wants",
    providers: providers.filter((provider) => scriptedClis[provider]().sibling),
    shared: true,
  },
];

// --- what holds however it was stopped ----------------------------------------

/** What may still be written for a turn that is over, settings and the replies
 * to its questions aside: a stop, and closing. */
const AFTERWARDS = new Set(["interrupt", "turn/interrupt", "session/cancel", "session/close", "session/delete"]);

type Settled<T = RunResult> = { result: T } | { error: unknown } | "never";

const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
  within(
    promise.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    ),
  );

function within<T>(promise: Promise<T>): Promise<T | "never"> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("never"), LIMIT_MS);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

const rest = async (): Promise<void> => {
  for (let turns = 0; turns < 3; turns += 1) await tick();
};

async function until(there: () => boolean): Promise<void> {
  for (let turns = 0; !there(); turns += 1) {
    if (turns === 100) throw new Error("what the test waited for never came");
    await tick();
  }
}

const say = (value: unknown): string =>
  value instanceof Error
    ? `${value.name} (${String((value as { code?: unknown }).code)}): ${value.message}`
    : JSON.stringify(value);
const sayOutcome = (outcome: Settled<unknown>): string =>
  say(outcome === "never" || "result" in outcome ? outcome : outcome.error);

const sameSettings = (one: Record<string, string>, other: Record<string, string>): boolean =>
  isDeepStrictEqual(one, other);

const lineOf = (entry: LogEntry): string => {
  const who = entry.second ? "[the other handle] " : "";
  switch (entry.kind) {
    case "launched":
      return `${who}the CLI started`;
    case "sent":
      return `${who}sent ${entry.what}${entry.prompt ? ` of the ${entry.prompt} turn` : ""}${entry.setting ? ` ${entry.setting.join("=")}` : ""}${entry.reply ? ` (${entry.reply.decision} by ${entry.reply.chose ?? "no choice"}, to ${entry.reply.to})` : ""}`;
    case "replied":
      return `${who}the CLI answered ${entry.to}`;
    case "took":
      return `${who}the CLI took up the ${entry.prompt} turn`;
    case "asked":
      return `${who}the CLI asked ${entry.question}`;
    case "told":
      return `${who}told ${entry.what} of the ${entry.turn} turn ${entry.words}`;
    case "allowed":
      return `${who}the host said yes to ${entry.question}`;
    case "answered":
      return `${who}the CLI answered the ${entry.prompt} turn`;
    case "idle":
      return `${who}the CLI is done`;
    case "keeps":
      return `${who}the CLI has ${JSON.stringify(entry.settings)}`;
    case "milestone":
      return `${who}the CLI is at "${entry.what}"${entry.read ? ", and the runner knows" : ""}`;
    case "gone":
      return `${who}the CLI is gone`;
    case "test":
      return `--- ${entry.what}`;
    default:
      return entry satisfies never;
  }
};

interface Trial {
  /** The turn or the open got through before the stop. */
  untouched: boolean;
  /** Each promise that was broken. */
  broken: string[];
  log: LogEntry[];
}

/** Settles all that is left of a CLI: its sessions close, and nothing of them stays. */
async function putAway(cli: ScriptedCli, sessions: AgentSession[], broken: string[]): Promise<void> {
  for (const session of sessions) {
    if ((await within(session.close().then(() => "closed", say))) !== "closed") broken.push("close() did not resolve");
  }
  await rest();
  if (cli.running()) broken.push("the CLI still runs");
  if (cli.held()) broken.push("the conversation is still held, so a delete is refused");
  for (const reason of unhandled.splice(0)) broken.push(`an unhandled rejection: ${say(reason)}`);
}

/** When a turn is stopped: so many steps after it was started, or from inside a callback, the first being 0. */
type When = { pace: Pace; steps: number } | { callback: number };

const isRefusal = (outcome: Settled<unknown>, code: "busy" | "closed"): boolean =>
  outcome !== "never" &&
  "error" in outcome &&
  outcome.error instanceof SessionStateError &&
  outcome.error.code === code;
/** Turns asked for after the first one. Each has a name of its own, so that a mix-up of any two shows. */
const nextTurn = (index: number): string => `next${index}`;
const isNextTurn = (turn: string): boolean => /^next\d+$/.test(turn);
/** A provider's registry has a busy error of its own. */
const isBusy = (error: unknown): boolean =>
  (error as { code?: unknown } | undefined)?.code === "busy" ||
  (error as { code?: unknown } | undefined)?.code === "session_busy";

/** What a log shows of a session that took up a prompt while it had another, or told one turn of another.
 * A steer is part of the turn it was sent into. */
function mixUps(log: readonly LogEntry[]): string[] {
  const broken: string[] = [];
  let open: string | undefined;
  for (const entry of log) {
    if (entry.second) continue;
    if (entry.kind === "idle" || entry.kind === "gone") open = undefined;
    if (entry.kind === "sent" && entry.prompt && entry.prompt !== "steered") {
      if (open) broken.push(`${lineOf(entry)}, while the ${open} turn was being worked on`);
      open = entry.prompt;
    }
    if (entry.kind === "told") {
      const own = entry.turn === "first" ? ["first", "steered"] : [entry.turn];
      for (const [, named] of entry.words.matchAll(/The (\w+) thing is done/g)) {
        if (!own.includes(named!)) broken.push(lineOf(entry));
      }
    }
  }
  return broken;
}

/** Reads a trial's log for what may never happen, whatever became of the turn. */
function readLog(
  log: LogEntry[],
  {
    stop,
    stoppedAt,
    over,
    firstTurnFrom,
  }: { stop: Stop; stoppedAt: number | undefined; over: number; firstTurnFrom: number },
): string[] {
  const broken = mixUps(log);
  const asked = !stop.unasked && stoppedAt !== undefined ? stoppedAt : Infinity;
  let now: Record<string, string> = {};
  let original: Record<string, string> = {};
  /** A prompt of the first handle's is out, and the CLI is not done with it. */
  let working = false;
  let gone = false;
  log.forEach((entry, at) => {
    if (at === firstTurnFrom) original = now;
    if (entry.second) {
      if (entry.kind === "sent" && entry.prompt === "other" && !gone) {
        if (working) broken.push("the other handle's prompt went out while this one's was being worked on");
        if (!sameSettings(now, original))
          broken.push(`the other handle's turn ran with this one's settings: ${JSON.stringify(now)}`);
      }
      return;
    }
    switch (entry.kind) {
      case "keeps":
        now = entry.settings;
        return;
      case "gone":
        gone = true;
        return;
      case "idle":
        working = false;
        return;
      case "sent":
        if (entry.prompt) working = true;
        if (entry.prompt && !isNextTurn(entry.prompt) && at >= asked)
          broken.push(`${lineOf(entry)}, after the turn was stopped`);
        if (entry.reply?.decision === "unreadable")
          broken.push(`the CLI can't read the answer to ${entry.reply.to}: ${entry.reply.chose}`);
        if (entry.reply?.decision === "allowed") {
          const { to } = entry.reply;
          const saidYes = log.findIndex((earlier) => earlier.kind === "allowed" && earlier.question === to);
          if (saidYes < 0 || saidYes > at)
            broken.push(`the CLI was told yes to ${to}, to which the host had not said yes`);
          else if (at >= asked && saidYes >= asked)
            broken.push(`the CLI was told yes to ${to}, to which the host said so after the turn was stopped`);
        }
        if (entry.prompt && isNextTurn(entry.prompt) && !sameSettings(now, original))
          broken.push(`the next turn ran with ${JSON.stringify(now)}`);
        if (at < over || (entry.prompt && isNextTurn(entry.prompt)) || entry.reply) return;
        if (!entry.setting) {
          if (!AFTERWARDS.has(entry.what)) broken.push(`${lineOf(entry)}, after the turn had settled`);
          return;
        }
        if (original[entry.setting[0]] !== entry.setting[1])
          broken.push(`${lineOf(entry)}, after the turn had settled, which is not what it was before`);
        if (now[entry.setting[0]] === entry.setting[1])
          broken.push(`${lineOf(entry)}, after the turn had settled, which it was already`);
        return;
      case "told":
        if (entry.turn === "first" && at >= (stop.atOnce ? Math.min(asked, over) : over))
          broken.push(`${lineOf(entry)}, after the turn was over`);
        if (entry.turn !== "first" && entry.words.includes("first")) broken.push(`another turn ${lineOf(entry)}`);
        return;
      default:
    }
  });
  if (!stop.unasked && !sameSettings(now, original)) broken.push(`the turn's settings stayed: ${JSON.stringify(now)}`);
  return broken;
}

/** Run the turn and `stop` it at `when`, then see what became of it. */
async function tryTurn(provider: AgentProvider, scenario: Scenario, stop: Stop, when: When): Promise<Trial> {
  const cli = scriptedClis[provider](scenario.script);
  const { log } = cli;
  const broken: string[] = [];
  const session = await cli.open();
  const otherCli = scenario.shared ? cli.sibling?.() : undefined;
  const other = await otherCli?.open();
  const controller = new AbortController();
  const mark = (what: string): number => log.push({ kind: "test", what });
  const firstTurnFrom = mark("the first turn starts") - 1;
  const has = (kind: LogEntry["kind"], prompt?: string): boolean =>
    log.some(
      (entry) =>
        entry.kind === kind &&
        !entry.second &&
        (prompt === undefined || ("prompt" in entry && entry.prompt === prompt)),
    );

  let stoppedAt: number | undefined;
  let answeredFirst = false;
  let expectedFates = new Set<Fate>();
  let settledAt: number | undefined;
  const act = (): void => {
    if (settledAt !== undefined || stoppedAt !== undefined) return;
    answeredFirst = has("answered");
    expectedFates = stop.turnOnly ? afterAbort(provider, log) : new Set(["closed"]);
    // Until it returns, what the stop itself sets off counts as before it.
    stoppedAt = mark("stopped");
    stop.does({ cli, session, controller });
    stoppedAt = mark("the stop returned");
  };

  const questions: HostQuestion[] = [];
  let steer: Promise<Settled<void>> | undefined;
  /** Every turn asked for after the first, by its place in the list. */
  const next: Array<Promise<Settled>> = [];
  const startNext = (): void => {
    const name = nextTurn(next.length);
    next.push(settle(session.runTurn({ prompt: promptOf(name), ...loggedCallbacks(log, name) })));
  };
  let heard = 0;
  const callbacks: AgentCallbacks = {
    ...loggedCallbacks(log, "first", (what) => {
      if (scenario.steers && what === "onToolUse") steer ??= settle(session.steer!({ prompt: promptOf("steered") }));
      if (scenario.eager) startNext();
      if ("callback" in when && heard === when.callback) act();
      heard += 1;
    }),
    ...answeringCallbacks(log, "first", questions),
  };
  const running = scenario.compacts
    ? session.compact!({ signal: controller.signal, ...callbacks })
    : session.runTurn({ prompt: promptOf("first"), signal: controller.signal, ...cli.settings, ...callbacks });
  let unansweredAtEnd = 0;
  const turn = settle(running).then((outcome) => {
    settledAt = mark(`the first turn settled: ${sayOutcome(outcome)}`);
    unansweredAtEnd = questions.filter(({ signal, answered }) => !answered && !signal.aborted).length;
    return outcome;
  });
  const knocking =
    other &&
    settle(
      (async () => {
        for (;;) {
          try {
            return await other.runTurn({ prompt: promptOf("other"), ...loggedCallbacks(log, "other") });
          } catch (error) {
            if (!isBusy(error)) throw error;
            await tick();
          }
        }
      })(),
    );
  const off = "pace" in when ? when.pace(when.steps, act) : () => {};
  const outcome = await turn;
  off();

  const steered = has("took", "steered");
  const expected = scenario.compacts ? "" : answerOf(steered ? "steered" : "first");
  if (outcome === "never") broken.push("the turn never settled");
  else if ("result" in outcome) {
    if (outcome.result.text !== expected || outcome.result.exitCode !== 0)
      broken.push(`the turn answered ${say(outcome.result)}`);
    if (stoppedAt !== undefined && !answeredFirst)
      broken.push("the turn ended well, though it was stopped before the CLI answered");
  } else if (stoppedAt === undefined) broken.push(`the turn failed, though nothing stopped it: ${say(outcome.error)}`);
  else if (!stop.reason(outcome.error, provider))
    broken.push(`the turn did not fail with the stop's own reason: ${say(outcome.error)}`);
  if (unansweredAtEnd > 0) broken.push("the host was not told that its question no longer matters");

  if (scenario.steers && steer) {
    const taken = await steer;
    if (taken === "never") broken.push("the steer never settled");
    else if ("error" in taken) {
      const { error } = taken;
      if (stoppedAt === undefined) broken.push(`the steer failed, though nothing stopped the turn: ${say(error)}`);
      if (error instanceof SteerRejectedError ? steered : !(error instanceof SteerOutcomeUnknownError)) {
        broken.push(`the steer ${steered ? "was taken" : "was not taken"}, and failed with ${say(error)}`);
      }
    }
  }
  if (stoppedAt === undefined && questions.filter(({ answered }) => answered).length !== (scenario.script?.asks ?? 0))
    broken.push("the host did not answer every question");
  if (stoppedAt === undefined && scenario.steers && !steered) broken.push("the steer was never taken");

  if (knocking) {
    const got = await knocking;
    if (got === "never" || "error" in got || got.result.text !== answerOf("other"))
      broken.push(`the other handle's turn came to ${sayOutcome(got)}`);
  }

  // Unless one of the turns asked for on the way was not told to wait, the next one is asked for now.
  const early = next.length;
  if ((await Promise.all(next)).every((asked) => isRefusal(asked, "busy"))) {
    mark("the next turn starts");
    startNext();
  }
  if (outcome !== "never" && "result" in outcome && (stoppedAt === undefined || stop.turnOnly))
    expectedFates = new Set([afterSuccess(provider, scenario)]);
  for (const [index, came] of (await Promise.all(next)).entries()) {
    const asked = `the ${nextTurn(index)} turn`;
    // The turn it was asked for from still ran.
    if (index < early && isRefusal(came, "busy")) continue;
    if (isRefusal(came, "closed")) {
      await rest();
      if (!expectedFates.has(session.closed ? "closed" : "spent"))
        broken.push(`${asked} was refused, and the session is ${session.closed ? "closed" : "not closed"}`);
    } else if (came !== "never" && "result" in came && came.result.text === answerOf(nextTurn(index))) {
      if (!expectedFates.has("open")) broken.push(`the session took ${asked}`);
    } else if (!(
      index < early &&
      came !== "never" &&
      "error" in came &&
      !stop.turnOnly &&
      stop.reason(came.error, provider)
    )) {
      // One that was under way when the session went may fail as the first would have.
      broken.push(`${asked} came to ${sayOutcome(came)}`);
    }
  }
  await putAway(cli, other ? [session, other] : [session], broken);
  if (otherCli?.running()) broken.push("the other handle's CLI still runs");

  broken.push(...readLog(log, { stop, stoppedAt, over: settledAt ?? log.length, firstTurnFrom }));
  return { untouched: stoppedAt === undefined, broken, log };
}
/** What the CLI does before a session is handed out: it starts, and answers so many requests. */
const openingSteps = (log: readonly LogEntry[]): number =>
  log.filter(({ kind }) => kind === "launched" || kind === "replied").length;

const openingStops = {
  "aborting the signal": {
    does: (_cli: ScriptedCli, controller: AbortController) => controller.abort(),
    reason: stops["aborting the signal"]!.reason,
  },
  "the process exiting": {
    does: (cli: ScriptedCli) => cli.exit(),
    reason: (error: unknown, provider: AgentProvider) => isTurnError(error, provider, ["process_exited"]),
  },
};

/** Stop an open by `pull`. Until the CLI's last step, `steps` of them, there is
 * no session to hand out. One handed out after that works, unless its process is gone. */
async function tryOpening(
  provider: AgentProvider,
  way: keyof typeof openingStops,
  steps: number,
  pull: (stop: () => void) => () => void,
): Promise<Trial> {
  const cli = scriptedClis[provider]();
  const { log } = cli;
  const stop = openingStops[way];
  const exits = way === "the process exiting";
  const broken: string[] = [];
  const controller = new AbortController();
  let done = false;
  let tried = false;
  /** How far the CLI was when it was stopped. */
  let stoppedAfter: number | undefined;
  const opening = settle(cli.open(controller.signal, true)).finally(() => {
    done = true;
  });
  const off = pull(() => {
    if (done) return;
    tried = true;
    // There is no process yet, or none any more.
    if (exits && !cli.running()) return;
    stoppedAfter = openingSteps(log);
    log.push({ kind: "test", what: "stopped" });
    stop.does(cli, controller);
  });
  const opened = await opening;
  off();
  log.push({
    kind: "test",
    what: `opening came to ${opened !== "never" && "result" in opened ? "a session" : sayOutcome(opened)}`,
  });
  const session = opened !== "never" && "result" in opened ? opened.result : undefined;
  if (opened === "never") broken.push("opening never settled");
  else if ("error" in opened) {
    if (stoppedAfter === undefined || !stop.reason(opened.error, provider))
      broken.push(`opening failed with ${say(opened.error)}`);
  } else {
    if (stoppedAfter !== undefined && stoppedAfter < steps)
      broken.push(
        `a session was handed out, though the CLI had taken ${stoppedAfter} of ${steps} steps when it was stopped`,
      );
    const next = await settle(opened.result.runTurn({ prompt: promptOf("next0"), ...loggedCallbacks(log, "next0") }));
    if (exits && stoppedAfter !== undefined) {
      if (next === "never" || "result" in next || !(isRefusal(next, "closed") || stop.reason(next.error, provider)))
        broken.push(`a turn after the exit came to ${sayOutcome(next)}`);
    } else if (next === "never" || "error" in next || next.result.text !== answerOf("next0"))
      broken.push(`the session's first turn came to ${sayOutcome(next)}`);
  }
  await putAway(cli, session ? [session] : [], broken);
  return { untouched: !tried, broken, log };
}

/** Try each step until one is too late, and say what broke: how, at which steps, and what led there first. */
async function walk(what: string, unit: string, attempt: (step: number) => Promise<Trial>): Promise<string> {
  const found = new Map<string, { steps: number[]; log: LogEntry[] }>();
  let step = 0;
  for (; step < MOST_STEPS; step += 1) {
    const { untouched, broken, log } = await attempt(step);
    for (const promise of new Set(broken)) {
      const known = found.get(promise) ?? { steps: [], log };
      known.steps.push(step);
      found.set(promise, known);
    }
    if (untouched) break;
  }
  if (step === MOST_STEPS) return `${what}: still not through after ${MOST_STEPS} steps`;
  // With no step to stop it at, nothing was tried.
  if (step === 0) return `${what}: got through before it could be stopped`;
  return [...found]
    .map(([promise, { steps, log }]) =>
      [
        `${what} at ${unit} ${steps.join(", ")} of ${step}: ${promise}`,
        ...log.map((entry) => `    ${lineOf(entry)}`),
      ].join("\n"),
    )
    .join("\n\n");
}

const turns = scenarios.flatMap((scenario) =>
  scenario.providers.map((provider) => ({ scenario, provider, what: scenario.what })),
);

describe.each(turns)("$what of $provider's, wherever it is stopped", ({ scenario, provider, what }) => {
  describe.each(Object.entries(paces))("by %s", (unit, pace) => {
    it.each(Object.entries(stops))("by %s", async (way, stop) => {
      expect(
        await walk(`${what} of ${provider}'s, stopped by ${way}`, unit, (step) =>
          tryTurn(provider, scenario, stop, { pace, steps: step }),
        ),
      ).toBe("");
    });
  });

  it.each(Object.entries(stops))("from inside each of its callbacks, by %s", async (way, stop) => {
    expect(
      await walk(`${what} of ${provider}'s, stopped from a callback by ${way}`, "callback", (step) =>
        tryTurn(provider, scenario, stop, { callback: step }),
      ),
    ).toBe("");
  });
});

describe.each(providers)("opening a %s session, wherever it is stopped", (provider) => {
  describe.each(Object.keys(openingStops) as Array<keyof typeof openingStops>)("by %s", (way) => {
    it.each(Object.entries(paces))("by %s", async (unit, pace) => {
      const cli = scriptedClis[provider]();
      const session = await cli.open(undefined, true);
      const steps = openingSteps(cli.log);
      await session.close();
      expect(
        await walk(`opening ${provider}, stopped by ${way}`, unit, (step) =>
          tryOpening(provider, way, steps, (act) => pace(step, act)),
        ),
      ).toBe("");
    });
  });
});

/** More microtasks than a turn that waited takes to start once the way is free. */
const HANDOVER_HOPS = 40;

/** One turn is asked for while the CLI speaks by itself, and another `hops`
 * microtasks after that has ended. The first has waited, or taken over, and has
 * the session: the other is told that it is busy. */
async function tryHandover(provider: AgentProvider, hops: number): Promise<Trial> {
  const cli = scriptedClis[provider]();
  const { log } = cli;
  const broken: string[] = [];
  let late: Promise<Settled> | undefined;
  const run = (name: string): Promise<Settled> =>
    settle(session.runTurn({ prompt: promptOf(name), ...loggedCallbacks(log, name) }));
  const session = await cli.byItself!.open(() => {
    log.push({ kind: "test", what: "what the CLI said by itself has ended" });
    late = (async () => {
      for (let hop = 0; hop < hops; hop += 1) await Promise.resolve();
      log.push({ kind: "test", what: "another turn is asked for" });
      return run(nextTurn(1));
    })();
  });
  cli.byItself!.speak();
  await until(() => log.some((entry) => entry.kind === "told" && entry.turn === "continuation"));
  const came = await run(nextTurn(0));
  if (came === "never" || "error" in came || came.result.text !== answerOf(nextTurn(0)))
    broken.push(`the turn that was there first came to ${sayOutcome(came)}`);
  if (!late) broken.push("what the CLI said by itself never ended");
  else {
    const refused = await late;
    if (!isRefusal(refused, "busy"))
      broken.push(`the turn asked for as the way was free came to ${sayOutcome(refused)}`);
  }
  await putAway(cli, [session], broken);
  broken.push(...mixUps(log));
  return { untouched: hops === HANDOVER_HOPS, broken, log };
}

describe.each(providers.filter((provider) => scriptedClis[provider]().byItself))(
  "a turn asked for while %s speaks by itself",
  (provider) => {
    it("keeps the session from a turn asked for as that ends", async () => {
      expect(
        await walk(`a turn after what ${provider} said by itself, and another`, "microtask", (hops) =>
          tryHandover(provider, hops),
        ),
      ).toBe("");
    });
  },
);

/** One turn is stopped at `when`, and the next is refused a setting, so that its
 * prompt never goes out. What the CLI then says by itself reaches the host, and
 * the turn after that runs. */
async function tryRefusal(provider: AgentProvider, pace: Pace, steps: number): Promise<Trial> {
  const cli = scriptedClis[provider]();
  const { log } = cli;
  const broken: string[] = [];
  const session = await cli.byItself!.open(() => {});
  const controller = new AbortController();
  let stopped = false;
  const run = (name: string, own: Partial<AgentTurnOptions> = {}): Promise<Settled> =>
    settle(session.runTurn({ prompt: promptOf(name), ...own, ...loggedCallbacks(log, name) }));
  const first = run("first", { signal: controller.signal });
  const off = pace(steps, () => {
    stopped = true;
    log.push({ kind: "test", what: "stopped" });
    controller.abort();
  });
  await first;
  off();

  cli.refuseSetting!();
  const refused = await run(nextTurn(0), cli.settings);
  if (refused === "never" || "result" in refused || refused.error instanceof SessionStateError)
    broken.push(`the turn that was refused its settings came to ${sayOutcome(refused)}`);
  // Past the time the CLI may still take to end what it was saying.
  await new Promise((resolve) => setTimeout(resolve, 5));
  log.push({ kind: "test", what: "the CLI speaks by itself" });
  cli.byItself!.speak();
  await until(() => log.some((entry) => entry.kind === "told" && entry.turn === "continuation")).catch(() =>
    broken.push("the host was not told what the CLI said by itself"),
  );
  const after = await run(nextTurn(1));
  if (after === "never" || "error" in after || after.result.text !== answerOf(nextTurn(1)))
    broken.push(`the turn after that came to ${sayOutcome(after)}`);
  await putAway(cli, [session], broken);
  broken.push(...mixUps(log));
  return { untouched: !stopped, broken, log };
}

describe.each(providers.filter((provider) => scriptedClis[provider]().byItself))(
  "a %s turn that is refused its settings, after one stopped anywhere",
  (provider) => {
    it.each(Object.entries(paces))("leaves the session as it was, by %s", async (unit, pace) => {
      expect(
        await walk(`a refused turn after one of ${provider}'s that was stopped`, unit, (step) =>
          tryRefusal(provider, pace, step),
        ),
      ).toBe("");
    });
  },
);
