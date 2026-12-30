/**
 * The clocks of an agy session. agy marks no end to a reply it sends by itself,
 * its subagents report through files, and it can keep a prompt open behind
 * commands alone, so all three are told by waiting. This module knows how long
 * each wait is, and says when one has passed. When to wait, and what it means
 * that a wait has passed, is decided in standing.ts.
 */
import { createClock } from "../timing.js";

/** The quiet wait while a reply is still open, so a reply that never closes
 * cannot hold forever. */
const OPEN_REPLY_QUIET_MS = 120_000;
/** How often a held turn checks for subagents agy left no record of. */
const AGENT_CHECK_MS = 30_000;

/** A wait on commands agy left running in the background: `commandHoldMs`, or
 * `abandonedCommandHoldMs` once the model has gone on without all of them.
 * Which one applies can change while the wait runs. */
export interface CommandHold {
  readonly waiting: boolean;
  /** Start the wait again, counting `elapsedMs` as already waited. Nothing
   * happens for a session that waits on commands without limit. */
  arm(elapsedMs?: number): void;
  /** Move a wait that is running to the limit that applies now. */
  adjust(): void;
  clear(): void;
}

export interface CommandHoldOptions {
  commandHoldMs: number | undefined;
  abandonedCommandHoldMs: number | undefined;
  /** The model has gone on without every command still open. */
  abandoned: () => boolean;
  expired: () => void;
}

export function createCommandHold(options: CommandHoldOptions): CommandHold {
  const { commandHoldMs, abandonedCommandHoldMs, abandoned, expired } = options;
  let wait: { timer: ReturnType<typeof setTimeout>; since: number; limitMs: number } | undefined;

  const currentLimit = (): number | undefined => {
    if (commandHoldMs === undefined || abandonedCommandHoldMs === undefined || !abandoned()) return commandHoldMs;
    return Math.min(abandonedCommandHoldMs, commandHoldMs);
  };

  const hold: CommandHold = {
    get waiting() {
      return wait !== undefined;
    },
    arm(elapsedMs = 0) {
      const limitMs = currentLimit();
      if (limitMs === undefined) return;
      hold.clear();
      const elapsed = Math.max(0, elapsedMs);
      const since = Date.now() - elapsed;
      const timer = setTimeout(
        () => {
          wait = undefined;
          const now = currentLimit();
          // The longer limit applies again: what has passed counts towards it.
          if (now !== undefined && now > limitMs) hold.arm(Date.now() - since);
          else expired();
        },
        Math.max(0, limitMs - elapsed),
      );
      timer.unref?.();
      wait = { timer, since, limitMs };
    },
    adjust() {
      const limitMs = currentLimit();
      if (!wait || limitMs === undefined || limitMs === wait.limitMs) return;
      // When a fresh command just finished and shrank the limit, start the shorter hold fresh so
      // agy still gets the full grace window to reply to it.
      hold.arm(limitMs < wait.limitMs ? 0 : Date.now() - wait.since);
    },
    clear() {
      clearTimeout(wait?.timer);
      wait = undefined;
    },
  };
  return hold;
}

/** What was waited for. */
export type AgyWait =
  /** agy sent nothing for as long as the session allows. */
  | "inactivity-timeout"
  /** agy has been quiet since a reply of its own. */
  | "reply-quiet"
  /** The subagents of a held run are due another look. */
  | "agents"
  /** Commands alone may have held the run for as long as they may. */
  | "commands"
  /** agy never answered the cancel that was to let go of a prompt. */
  | "cancel";

export interface AgyWaits {
  /** agy is sending a reply of its own, as far as quiet tells. */
  readonly replying: boolean;
  readonly watchingAgents: boolean;
  /** It is being counted how long commands hold the run. */
  readonly countingCommands: boolean;
  /** agy gave a sign of life: wait for the next. */
  awaitSign(): void;
  /** Wait for quiet. `open`: the reply is still being written, as far as is known. */
  awaitQuiet(open: boolean): void;
  watchAgents(): void;
  /** Count from now how long commands hold the run, unless that has no limit. */
  countCommands(): void;
  /** Commands have come and gone: another limit may apply to those left. */
  recountCommands(): void;
  forgetCommands(): void;
  /** The cancel that lets go of a prompt has gone out. */
  awaitCancel(): void;
  /** A prompt goes out: what was waited for on the last one's account is over. */
  promptSent(): void;
  /** End every wait, as the run they are for ends. */
  stop(): void;
}

/** How long a run waits. Without a limit it waits for as long as that takes. */
export interface AgyWaitLimits {
  replyQuietMs: number;
  inactivityTimeoutMs: number | undefined;
  commandHoldMs: number | undefined;
  abandonedCommandHoldMs: number | undefined;
  interruptGraceMs: number;
}

export interface AgyWaitsOptions {
  limits: AgyWaitLimits;
  /** The model has gone on without every command still open. */
  abandoned: () => boolean;
  passed: (wait: AgyWait) => void;
}

export function createAgyWaits({ limits, abandoned, passed }: AgyWaitsOptions): AgyWaits {
  const { replyQuietMs, inactivityTimeoutMs, commandHoldMs, abandonedCommandHoldMs, interruptGraceMs } = limits;
  const inactivity = createClock(() => passed("inactivity-timeout"));
  const reply = createClock(() => passed("reply-quiet"));
  const agents = createClock(() => passed("agents"));
  const cancel = createClock(() => passed("cancel"));
  const commands = createCommandHold({
    commandHoldMs,
    abandonedCommandHoldMs,
    abandoned,
    expired: () => passed("commands"),
  });

  return {
    get replying() {
      return reply.running;
    },
    get watchingAgents() {
      return agents.running;
    },
    get countingCommands() {
      return commands.waiting;
    },
    awaitSign() {
      if (inactivityTimeoutMs !== undefined) inactivity.start(inactivityTimeoutMs);
    },
    awaitQuiet: (open) => reply.start(open ? OPEN_REPLY_QUIET_MS : replyQuietMs),
    watchAgents: () => agents.start(AGENT_CHECK_MS),
    countCommands: () => commands.arm(),
    recountCommands: () => commands.adjust(),
    forgetCommands: () => commands.clear(),
    awaitCancel: () => cancel.start(interruptGraceMs),
    promptSent() {
      reply.stop();
      cancel.stop();
      commands.clear();
    },
    stop() {
      for (const clock of [inactivity, reply, agents, cancel]) clock.stop();
      commands.clear();
    },
  };
}
