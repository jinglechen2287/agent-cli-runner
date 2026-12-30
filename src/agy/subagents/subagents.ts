/**
 * The subagents an agy session launched, and where each stands. agy says
 * nothing over ACP when one finishes: its files under brain/ do, so they are
 * read when it matters, and on a timer while someone is watching.
 */
import { acpToolInput, type AcpToolCall } from "../../acp/items.js";
import { optionalString, withoutUndefined } from "../../internal.js";
import { createClock, type Clock } from "../../timing.js";
import type { AgentCallbacks, BackgroundAgentInfo } from "../../types.js";
import {
  failedAgent,
  interruptedAgent,
  isLost,
  launchedAgent,
  lostAgent,
  observeAgent,
  type AgentState,
  type Observed,
  type Sighting,
} from "./agent-state.js";
import { createAgyChildReader } from "./children.js";

/** How often a running prompt reads agy's files for its subagents' reports.
 * agy sends nothing when a subagent finishes, and one can finish while the
 * prompt that launched it is still running. */
const PROMPT_AGENT_CHECK_MS = 5_000;

/** The run that launched a subagent, told about it when no other run is open. */
interface AgyAgentOwner {
  callbacks: AgentCallbacks;
}

interface AgentEntry {
  state: AgentState;
  /** The run that launched it, while that goes on. One that outlives its run is
   * the session's from then on, until it ends. */
  owner: AgyAgentOwner | undefined;
}

export interface AgySubagents {
  /** Whether a subagent runs, of `owner`'s when given. */
  running(owner?: AgyAgentOwner): boolean;
  /** Whether `owner` has subagents whose state can still change. */
  tracked(owner: AgyAgentOwner): boolean;
  /** Take note of a launch, unless it is known already. */
  launched(owner: AgyAgentOwner, id: string, call: AcpToolCall): void;
  /** A launch failed, so no subagent will ever report back. */
  launchFailed(id: string): void;
  /** Bring every subagent up to date with agy's files. */
  refresh(): Promise<void>;
  /** Look after a held run's subagents: settle killed ones, which may not wake
   * the parent, and ones agy never replied about, reopen ones woken by
   * `send_message`, and give up on ones agy's files don't show for long. One
   * that has just reported is left for agy's own reply, which it must not cut off.
   * Answers what changed, or undefined when nothing did or `outdated` says that it counts no more. */
  checkHeld(owner: AgyAgentOwner, outdated: () => boolean): Promise<"lost" | "ended" | undefined>;
  /** Show ends as they come while a prompt runs and someone listens. */
  watchPrompt(): void;
  stopWatching(): void;
  /** Mark every running subagent as cut short. */
  interrupt(): void;
  /** `owner` is over: drop its ended subagents, so a late update cannot start them again. */
  forget(owner: AgyAgentOwner): void;
}

interface AgySubagentsOptions {
  root: string;
  sessionId: () => string;
  closed: () => boolean;
  /** The open run, which hears about every subagent. */
  current: () => AgyAgentOwner | undefined;
  /** The open run while its prompt is under way. */
  prompting: () => AgyAgentOwner | undefined;
}

export function createAgySubagents(options: AgySubagentsOptions): AgySubagents {
  const entries = new Map<string, AgentEntry>();
  const files = createAgyChildReader(options.root, options.sessionId);
  /** Ids of subagents that ended in a finished run, whose entries are dropped. */
  const ended = new Set<string>();
  /** Each watch of a prompt has its own, so one that is still reading as the next begins starts nothing. */
  let watch: Clock | undefined;

  const select = (test: (status: BackgroundAgentInfo["status"]) => boolean, owner?: AgyAgentOwner): AgentEntry[] =>
    [...entries.values()].filter((entry) => test(entry.state.info.status) && (!owner || entry.owner === owner));
  const running = (owner?: AgyAgentOwner): AgentEntry[] => select((status) => status === "running", owner);
  /** Everything except failed launches, which nothing can change any more. */
  const tracked = (owner?: AgyAgentOwner): AgentEntry[] => select((status) => status !== "failed", owner);

  const take = (entry: AgentEntry, { state, told }: Observed): void => {
    entry.state = state;
    if (!told) return;
    const listener = options.current() ?? entry.owner;
    listener?.callbacks.onBackgroundAgentUpdate?.({ ...told });
  };

  const drop = (entry: AgentEntry): void => {
    const { id } = entry.state.info;
    entries.delete(id);
    ended.add(id);
    files.forget(id);
  };

  /** Whether nothing has dropped it since, nor said that its launch failed. */
  const isKept = (entry: AgentEntry): boolean =>
    entries.get(entry.state.info.id) === entry && entry.state.info.status !== "failed";

  /** Read agy's files on `wanted`, and take in what they show. False when it no
   * longer counts, as `outdated` says. */
  const read = async (
    wanted: AgentEntry[],
    sighting: Sighting,
    outdated: () => boolean = () => false,
  ): Promise<boolean> => {
    if (wanted.length === 0) return false;
    const counts = (): boolean => options.sessionId() !== "" && !options.closed() && !outdated();
    const children = await files.read(() =>
      counts() ? wanted.filter(isKept).map(({ state }) => state.info.id) : undefined,
    );
    if (!children || !counts()) return false;
    const now = Date.now();
    // Again, since one can be dropped while its files are read.
    for (const entry of wanted.filter(isKept))
      take(entry, observeAgent(entry.state, children.get(entry.state.info.id), sighting, now));
    return true;
  };

  /** Give up on an entry agy's files show nothing of, once all of them have
   * been looked through for it. Answers whether it was. */
  const giveUp = (entry: AgentEntry): boolean => {
    const now = Date.now();
    if (!isLost(entry.state, now) || files.isSearching(entry.state.info.id)) return false;
    take(entry, lostAgent(entry.state, now));
    return true;
  };

  const watchPrompt = (): void => {
    const owner = options.prompting();
    if (watch || options.closed() || !owner?.callbacks.onBackgroundAgentUpdate || running().length === 0) return;
    const clock = createClock(() => {
      read(running(), "preview", () => options.prompting() !== owner)
        .catch(() => {})
        .finally(() => {
          if (watch !== clock) return;
          watch = undefined;
          watchPrompt();
        });
    });
    clock.start(PROMPT_AGENT_CHECK_MS);
    watch = clock;
  };

  return {
    running: (owner) => running(owner).length > 0,
    tracked: (owner) => tracked(owner).length > 0,
    launched(owner, id, call) {
      if (entries.has(id) || ended.has(id)) return;
      const values = acpToolInput(call) ?? {};
      const now = Date.now();
      const info: BackgroundAgentInfo = {
        id,
        provider: "agy",
        parentToolCallId: id,
        ...withoutUndefined({ description: optionalString(values.Role), agentType: optionalString(values.TypeName) }),
        status: "running",
        startedAt: now,
        updatedAt: now,
      };
      const entry: AgentEntry = { owner, state: launchedAgent(info) };
      entries.set(id, entry);
      take(entry, { state: entry.state, told: info });
      watchPrompt();
    },
    launchFailed(id) {
      const entry = entries.get(id);
      if (entry?.state.info.status === "running") take(entry, failedAgent(entry.state, Date.now()));
    },
    async refresh() {
      if (!(await read(tracked(), "settled"))) return;
      for (const entry of tracked()) {
        if (entry.owner) continue;
        // A run looks after its own while it is held. No run does after that.
        giveUp(entry);
        if (entry.state.info.status !== "running") drop(entry);
      }
    },
    async checkHeld(owner, outdated) {
      const before = running(owner);
      if (!(await read(tracked(owner), "held", outdated))) return undefined;
      const ended = before.some((entry) => entry.state.info.status !== "running");
      const lost = tracked(owner).filter(giveUp).length > 0;
      return lost ? "lost" : ended ? "ended" : undefined;
    },
    watchPrompt,
    stopWatching() {
      watch?.stop();
      watch = undefined;
    },
    interrupt() {
      const now = Date.now();
      for (const entry of running()) take(entry, interruptedAgent(entry.state, now));
    },
    forget(owner) {
      for (const entry of select(() => true, owner)) {
        if (entry.state.info.status === "running") entry.owner = undefined;
        else drop(entry);
      }
    },
  };
}
