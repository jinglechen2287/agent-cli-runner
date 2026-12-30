/**
 * Whether an agy run is over, and what it waits for until then. agy marks no end to much of what it does: it
 * answers a prompt while commands and subagents go on, replies again by itself
 * when they finish, and keeps a prompt open behind commands alone. Every place
 * that could end a run, or start or stop one of its waits, asks here, with
 * everything that might still hold it.
 */
import type { AcpRunKind } from "../acp/run.js";
import type { AgySessionState, PromptState, Run, RunPhase } from "./run.js";
import type { AgySubagents } from "./subagents/subagents.js";
import type { AgyTools } from "./tools.js";
import type { AgyWaits } from "./waits.js";

/** What has just happened that may have ended the run. */
export type AgyOccasion =
  /** agy's log shows that its last prompt ended well. */
  | "answered"
  /** A reply agy sent by itself has gone quiet. */
  | "reply-quiet"
  /** A subagent it was held for was cancelled, given up on, or reported
   * without agy saying a word about it. */
  | "agent-gone"
  /** Commands alone have held it for as long as they may, as far as is known here. */
  | "overdue"
  /** The files of its subagents were read again, to see whether that is still so of an open prompt. */
  | "files-read-again"
  /** After that agy's log was read too, and the prompt's reply is whole there. */
  | "reply-logged"
  /** The same, and it isn't. */
  | "reply-unlogged"
  /** The run is held from now on. */
  | "held"
  /** An update that is output or a measure of the context has been taken in. */
  | "heard"
  /** The same, or a prompt has answered while another is out: what the open prompt waits on may have changed. */
  | "waited-on"
  /** agy never answered the cancel that was to let go of a prompt. */
  | "unanswered"
  /** The host has answered a question. */
  | "host-answered"
  /** agy has sent nothing for as long as the session allows. */
  | "inactivity-timeout";

/** How far the model's latest reply has come, to a prompt or by itself. */
export type AgyReply =
  /** It has no words since the model was prompted, thought or used a tool, and nothing is being sent. */
  | "none"
  /** agy has sent output of the model's since it last measured the context, which it does as a reply closes. */
  | "open"
  /** agy has closed it, and the model's last words are a whole reply. */
  | "whole";

/** Words alone make no whole reply: agy may still be sending more. */
export const replyOf = ({ replyOpen, freshReply }: Pick<PromptState, "replyOpen" | "freshReply">): AgyReply => {
  if (replyOpen) return "open";
  return freshReply ? "whole" : "none";
};

/** What is still under way. */
export interface AgyStanding {
  readonly kind: AcpRunKind;
  readonly phase: RunPhase;
  /** Subagents of the run's still run. */
  readonly agents: boolean;
  /** So do some of the session's, whichever run launched them. */
  readonly anyAgents: boolean;
  /** Some of the run's subagents have yet to be seen to their end. */
  readonly trackedAgents: boolean;
  /** Commands or scheduled wakes that outlive the prompt are open. */
  readonly background: boolean;
  /** Calls the run waits for are open: all but daemons. */
  readonly tools: boolean;
  /** The host has yet to answer a question. */
  readonly asking: boolean;
  /** agy is sending a reply of its own, as far as quiet tells. */
  readonly replying: boolean;
  /** It has sent one since every prompt answered. */
  readonly replied: boolean;
  /** The host has stopped it, and agy has the grace period to end its prompt. */
  readonly stopping: boolean;
  /** Its prompt was let go of, commands and all. */
  readonly released: boolean;
  /** Prompts agy has yet to answer. */
  readonly outstanding: number;
  readonly reply: AgyReply;
  /** Calls are open that keep a reply of agy's own from being over. */
  readonly replyTools: boolean;
  /** Commands are all it has open, and a cancel would lose nothing else. */
  readonly onlyCommands: boolean;
  /** It is being counted how long commands hold the run. */
  readonly counting: boolean;
}

/** How long to wait for quiet, after which a reply agy sends by itself counts as over. */
export type AgyQuiet =
  /** agy has closed the reply: a short time, in case it goes on. */
  | "await-quiet"
  /** The reply is still open, as far as is known: much longer, since agy may never close it. */
  | "await-rest"
  /** There is no such reply to wait for, or that wait runs already. */
  | "ignore";

/** Whether a prompt agy keeps open waits on background commands alone: it has
 * replied, and nothing else is under way that a cancel would cut short. agy
 * 1.5.25 holds `session/prompt` open behind backgrounded non-daemon commands
 * after streaming a final reply and `usage_update`. */
const releasable = (run: AgyStanding): boolean =>
  run.kind === "turn" &&
  run.phase === "prompting" &&
  run.outstanding === 1 &&
  !run.stopping &&
  !run.released &&
  run.reply === "whole" &&
  run.onlyCommands;

/** What keeps an open prompt from being let go of, now that its files were read. */
const releaseHindrance = (run: AgyStanding): "wait" | "ignore" | undefined => {
  if (!releasable(run)) return "ignore";
  return run.anyAgents || run.asking ? "wait" : undefined;
};

/** What an occasion can come to. */
export interface AgySteps {
  answered:
    /** End the run with what it has. */
    | "settle"
    /** Keep it open for the work that outlives its prompt, and count from now how long commands hold it. */
    | "hold";
  "reply-quiet":
    | "settle"
    /** Something else holds it, which says when it is over. */
    | "wait"
    /** As "wait", and nobody looks after its subagents yet: a continuation has no hold. */
    | "watch"
    /** The occasion has passed: the run is about something else now. */
    | "ignore";
  "agent-gone": AgySteps["reply-quiet"];
  overdue:
    | "settle"
    /** Read agy's files again before the open prompt is cancelled. */
    | "look"
    /** Ask again after the same time. */
    | "wait"
    | "ignore";
  "files-read-again":
    /** Read agy's log too: what seemed a whole reply may not be. */
    "read-log" | "wait" | "ignore";
  "reply-logged":
    /** Cancel the prompt, so that agy answers it. */
    "release" | "wait" | "ignore";
  "reply-unlogged": "wait" | "ignore";
  held: AgyQuiet;
  heard: AgyQuiet;
  /** What becomes of the count of how long commands hold the run. */
  "waited-on":
    /** Commands are all it waits on now: count from here. */
    | "start"
    /** Go on counting, to the limit that applies to the commands open now. */
    | "adjust"
    /** Something else is under way: the next count starts anew. */
    | "clear"
    /** Nothing is counted, and nothing is to be. */
    | "leave";
  unanswered:
    /** Go on as if agy had answered, and without it after that. */
    | "give-up"
    /** It did answer, or the prompt was sent again, or the host has stopped it. */
    | "ignore";
  "host-answered": AgyQuiet;
  "inactivity-timeout":
    | "wait"
    /** agy is stuck. */
    | "give-up";
}

const working = (run: AgyStanding): boolean => run.agents || run.background;

/** agy has answered, and what comes of that is being worked out here: agy has nothing to say meanwhile. */
const promptAnswered = (run: AgyStanding): boolean =>
  run.phase === "checking" || (run.phase === "answered" && run.kind !== "continuation");

/** A run held for work, or a continuation, ends once nothing is under way. */
const onceIdle = (run: AgyStanding): AgySteps["reply-quiet"] => {
  if (run.kind !== "continuation" && run.phase !== "holding") return "ignore";
  if (!(working(run) || run.asking || run.replying)) return "settle";
  return run.kind === "continuation" && run.trackedAgents ? "watch" : "wait";
};

const quiet = (open: boolean): AgyQuiet => (open ? "await-rest" : "await-quiet");
const isOpen = (run: AgyStanding): boolean => run.reply === "open";

const STEPS: { readonly [Occasion in AgyOccasion]: (run: AgyStanding) => AgySteps[Occasion] } = {
  answered: (run) => (working(run) && !run.released && run.kind !== "compact" ? "hold" : "settle"),
  "reply-quiet": onceIdle,
  "agent-gone": onceIdle,
  overdue(run) {
    if (run.phase !== "holding") return releasable(run) ? "look" : "ignore";
    // Without a command left, whatever else holds the run says when it is over.
    if (!run.background || run.agents || run.asking) return "wait";
    return run.replying && run.replied ? "wait" : "settle";
  },
  "files-read-again": (run) => releaseHindrance(run) ?? "read-log",
  "reply-logged": (run) => releaseHindrance(run) ?? "release",
  "reply-unlogged": (run) => releaseHindrance(run) ?? "wait",
  // agy may have begun a reply while its files were read for how the prompt ended.
  held: (run) => (run.replied && !run.replying ? quiet(isOpen(run)) : "ignore"),
  heard(run) {
    // The prompt's own reply ends as agy answers the prompt.
    if (run.phase === "preparing" || run.phase === "prompting") return "ignore";
    return quiet(isOpen(run) || run.replyTools);
  },
  "waited-on"(run) {
    // A held run is counted from when it was first held, whatever agy says meanwhile.
    if (run.phase === "holding") return run.counting ? "adjust" : "leave";
    if (!releasable(run)) return run.counting ? "clear" : "leave";
    return run.counting ? "adjust" : "start";
  },
  unanswered: (run) => (run.released && run.phase === "prompting" && !run.stopping ? "give-up" : "ignore"),
  "host-answered"(run) {
    const ownReplies = run.kind === "continuation" || run.phase === "holding";
    if (!ownReplies || run.asking || run.replying) return "ignore";
    // What was left open may be the prompt's own reply, which is over.
    return quiet((run.kind === "continuation" || run.replied) && isOpen(run));
  },
  "inactivity-timeout": (run) =>
    promptAnswered(run) || run.stopping || run.asking || run.tools || run.agents || run.replying ? "wait" : "give-up",
};

export const nextStep = <Occasion extends AgyOccasion>(occasion: Occasion, run: AgyStanding): AgySteps[Occasion] =>
  STEPS[occasion](run);

/** What an occasion comes to, as the run stands now. */
export type NextStep = <Occasion extends AgyOccasion>(occasion: Occasion, run: Run) => AgySteps[Occasion];

/** The parts of a session that know what is under way. */
export interface AgyEvidence {
  state: AgySessionState;
  tools: Pick<AgyTools, "outliving" | "waited" | "holdsReply" | "onlyCommands">;
  agents: Pick<AgySubagents, "running" | "tracked">;
  waits: Pick<AgyWaits, "replying" | "countingCommands">;
  /** Commands the model has gone on without have a limit of their own, so a reply can be over while they run. */
  limitsAbandoned: boolean;
}

/** Gathers what the parts know of a run, and decides by it. */
export function createNextStep({ state, tools, agents, waits, limitsAbandoned }: AgyEvidence): NextStep {
  /** Each part is looked up when a decision asks for it: some go through every tool or subagent. */
  const standing = (run: Run): AgyStanding => ({
    kind: run.kind,
    phase: run.at.phase,
    get agents() {
      return agents.running(run);
    },
    get anyAgents() {
      return agents.running();
    },
    get trackedAgents() {
      return agents.tracked(run);
    },
    get background() {
      return tools.outliving(run.tools);
    },
    get tools() {
      return tools.waited(run.tools);
    },
    asking: state.pendingPermissions > 0,
    replying: waits.replying,
    replied: run.at.prompt.repliedSinceAnswer,
    stopping: run.interruption !== undefined,
    released: run.at.prompt.release !== undefined,
    outstanding: run.outstanding,
    reply: replyOf(run.at.prompt),
    get replyTools() {
      return tools.holdsReply(run.tools, limitsAbandoned);
    },
    get onlyCommands() {
      return tools.onlyCommands(run.tools);
    },
    counting: waits.countingCommands,
  });
  return (occasion, run) => nextStep(occasion, standing(run));
}
