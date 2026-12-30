/** One run on an agy session (a turn, a compaction, a continuation), how far it has come, and what the session knows between runs. */
import { flushText } from "../acp/output.js";
import { createAcpRun, type AcpRun, type AcpRunKind } from "../acp/run.js";
import type { AcpState } from "../acp/session.js";
import { SteerRejectedError } from "../errors.js";
import { isRecord } from "../internal.js";
import type { Deferred } from "../timing.js";
import type { TokenUsage } from "../usage.js";
import { isCancelError, stripTrailingAgyWarningBanner } from "./outcome.js";
import { endRound, type AgyRunTools } from "./tools.js";

/** What the parts of an agy session share beside what every ACP session has. */
export interface AgyOwnState {
  /** A subagent was launched, in a turn or between them. */
  launchedSubagent: boolean;
  /** Questions with the host, whose answers may take any time. */
  pendingPermissions: number;
}

export const newAgyState = (): AgyOwnState => ({ launchedSubagent: false, pendingPermissions: 0 });

export type AgySessionState = AcpState<Run, AgyOwnState>;

/** `target` is still the run under way, whatever was waited for meanwhile. */
export const isCurrent = (state: AgySessionState, target: Run): boolean => state.run === target && !target.over;

/** Answers whether the run is still under way with nothing sent or heard since now. */
export function unchangedSince(state: AgySessionState, run: Run): () => boolean {
  const { activity } = run.at;
  return () => isCurrent(state, run) && run.at.activity === activity;
}

/** Where a run stands. */
export type RunPhase =
  /** Its prompt has not gone out yet. */
  | "preparing"
  /** agy has yet to answer a prompt of the run's. */
  | "prompting"
  /** Every prompt is answered, and agy's step log is being read for how the
   * last one ended. The run takes no steer any more. */
  | "checking"
  /** The prompt ended well: what agy sends now are replies of its own.
   * A continuation, which has no prompt, is here throughout. */
  | "answered"
  /** Waiting on background work that outlives the prompt. */
  | "holding";

/** Where a run can go from each phase. It can end in any of them. */
const NEXT_PHASES: Readonly<Record<RunPhase, readonly RunPhase[]>> = {
  preparing: ["prompting"],
  /** A steer is another prompt. */
  prompting: ["prompting", "checking"],
  /** A prompt that failed in passing is sent again. */
  checking: ["prompting", "answered"],
  answered: ["holding"],
  holding: [],
};

/** Every prompt of the run is over, however agy goes on from here. */
export const hasAnswered = (run: Run): boolean => run.at.phase !== "preparing" && run.at.phase !== "prompting";

/** What is known of the prompt under way, replaced whole when it is sent again. */
export interface PromptState {
  /** agy's latest answer to a prompt of the run's, which a steer has too. */
  answer?: PromptAnswer;
  /** Latest assistant text flushed during the prompt. */
  said: string;
  /** agy has sent output since its last usage update. */
  replyOpen: boolean;
  /** agy has sent non-whitespace assistant text since the prompt, or its
   * latest thought or tool launch. */
  freshReply: boolean;
  /** agy has sent output of its own since every prompt answered. */
  repliedSinceAnswer: boolean;
  /** Set once the runner cancelled the prompt only to get it to answer, with
   * nothing but background commands left to wait for (`commandHoldMs`). */
  release?: {
    /** The commands open at that point. */
    tools: ReadonlySet<string>;
    /** agy answered the prompt as cancelled, or as ended all the same. */
    acknowledged: boolean;
  };
}

const newPrompt = (): PromptState => ({ said: "", replyOpen: false, freshReply: false, repliedSinceAnswer: false });

/** agy's answer to a prompt, as it came. */
export type PromptAnswer = { response: Record<string, unknown> } | { error: Error };

/** How far a run has come. Its {@link RunProgress} alone writes it. */
export interface RunState {
  phase: RunPhase;
  prompt: Readonly<PromptState>;
  /** Counts prompts and output, so a check that waited can tell whether anything happened meanwhile. */
  activity: number;
  /** The newest step in agy's log before the prompt, when it could be read. */
  stepIndex?: number;
  /** This turn has retried a transient post-model 404, which it does once. */
  retried: boolean;
  /** Latest assistant prose that wasn't an error banner, which a retried prompt goes on from. */
  lastCleanMessage: string;
  /** How much the model has written. */
  outputChars: number;
  /** Steers agy has neither taken nor refused, oldest first. */
  steers: ReadonlyArray<Deferred<void>>;
}

/** What is said of a prompt as it goes out. */
export interface PromptStart {
  /** It is a steer, on which this settles when agy takes or refuses it. */
  steer?: Deferred<void>;
  /** The newest step in agy's log before it, when that could be read. */
  after?: number | undefined;
  /** It goes on from a prompt that failed in passing, as if that had never gone out. */
  retry?: boolean;
}

/** What moves a run on. prompts.ts takes it through its prompts, conductor.ts
 * decides what comes after them, and updates.ts says what the model writes. */
export interface RunProgress {
  /** A prompt of the run's goes out. */
  promptSent(start?: PromptStart): void;
  /** agy answered a prompt, the run's own or a `steer`. */
  promptAnswered(steer: Deferred<void> | undefined, answer: { response: unknown } | { error: Error }): void;
  /** Go on to a phase that has no prompt out. */
  enter(phase: "checking" | "answered" | "holding"): void;
  /** The prompt is cancelled to let go of the commands it has open. */
  released(): void;
  /** agy sent `output`, or `measured` the context, which it does as a reply closes. */
  heard(what: { output: boolean; measured: boolean }): void;
  /** The model wrote `text`. Words in it may be its reply. */
  wrote(text: string): void;
  /** The model went on to something else: what it wrote before was no reply. */
  wentOn(): void;
  /** A whole message of the model's was reported. */
  said(message: string): void;
}

/** What a run knows of the size of its context. */
export interface RunContext {
  /** The run's own reading. */
  usage?: TokenUsage;
  /** The size before a /compact run. */
  before?: number;
  /** What agy said of the compaction this /compact run asked for, or the
   * run's end decided when agy said nothing. */
  compaction?: "completed" | "failed";
}

export interface Run extends AcpRun {
  readonly tools: AgyRunTools;
  readonly at: Readonly<RunState>;
  readonly progress: RunProgress;
  /** The size of its context. context.ts alone writes it. */
  readonly context: RunContext;
}

export function newRun(kind: AcpRunKind, callbacks: Run["callbacks"], tools: AgyRunTools): Run {
  const at: RunState = {
    phase: kind === "continuation" ? "answered" : "preparing",
    prompt: newPrompt(),
    activity: 0,
    retried: false,
    lastCleanMessage: "",
    outputChars: 0,
    steers: [],
  };
  const run: Run = createAcpRun(kind, callbacks, { tools, at, context: {}, progress: createProgress(at, () => run) });
  return run;
}

function createProgress(at: RunState, run: () => Run): RunProgress {
  const enter = (phase: RunPhase): void => {
    if (!NEXT_PHASES[at.phase].includes(phase)) throw new Error(`An agy run can't go from ${at.phase} to ${phase}`);
    at.phase = phase;
  };
  const change = (prompt: Partial<PromptState>): void => {
    at.prompt = { ...at.prompt, ...prompt };
  };

  return {
    enter,

    promptSent({ steer, after, retry = false } = {}) {
      enter("prompting");
      at.activity += 1;
      if (after !== undefined) at.stepIndex = after;
      if (retry) {
        const target = run();
        at.retried = true;
        at.prompt = newPrompt();
        target.buffer = "";
        target.lastMessage = at.lastCleanMessage;
      }
      if (steer) at.steers = [...at.steers, steer];
      change({ freshReply: false, replyOpen: true });
      endRound(run().tools);
    },

    promptAnswered(steer, answer) {
      // This prompt has its own answer, so no other prompt's answer settles its steer.
      at.steers = at.steers.filter((waiting) => waiting !== steer);
      const { release } = at.prompt;
      if ("error" in answer) {
        // A steer agy refused is the caller's to deal with, and says nothing of the
        // turn. One it took is the turn's prompt.
        if (steer && !steer.settled) {
          steer.reject(new SteerRejectedError(answer.error.message));
          return;
        }
        change({
          answer,
          ...(release && isCancelError(answer.error) ? { release: { ...release, acknowledged: true } } : {}),
        });
        return;
      }
      steer?.resolve();
      // agy ends the running prompt, itself a steer or not, when it takes the next one. The steers
      // behind that one wait for their own turn: agy may still refuse them.
      const [next, ...behind] = at.steers;
      next?.resolve();
      at.steers = behind;
      if (!isRecord(answer.response)) return;
      const { response } = answer;
      const acknowledged = response.stopReason === "cancelled" || response.stopReason === "end_turn";
      change({ answer: { response }, ...(release && acknowledged ? { release: { ...release, acknowledged } } : {}) });
    },

    released: () => change({ release: { tools: new Set(run().tools.open), acknowledged: false } }),

    heard({ output, measured }) {
      if (output) {
        at.activity += 1;
        change({ replyOpen: true, ...(hasAnswered(run()) ? { repliedSinceAnswer: true } : {}) });
      }
      if (measured) change({ replyOpen: false });
    },

    wrote(text) {
      at.outputChars += text.length;
      if (!text.trim()) return;
      change({ freshReply: true });
      endRound(run().tools);
    },

    wentOn: () => change({ freshReply: false }),

    said(message) {
      change({ said: message });
      const clean = stripTrailingAgyWarningBanner(message);
      if (clean.trim()) at.lastCleanMessage = clean;
    },
  };
}

/** Report the message that has arrived, and keep what a retried prompt goes on from. */
export function flush(run: Run): void {
  const message = flushText(run);
  if (message !== undefined) run.progress.said(message);
}
