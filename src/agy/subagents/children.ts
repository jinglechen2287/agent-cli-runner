/**
 * agy reports a subagent launch as an ordinary tool call and never says when
 * the subagent finishes. It does record both on disk, under its brain/ tree:
 * the subagent's record, the launch message in the subagent's inbox, and the
 * subagent's reports in the parent's inbox, or agy's notice there that the
 * subagent went idle. This is the layout of agy 1.5, as T3 Code reads it
 * (github.com/pingdotgg/t3code).
 */
import { mapBounded } from "../../concurrency.js";
import {
  CHILDREN_AT_ONCE,
  createChildInboxes,
  OLDER_PER_READ,
  type ChildInboxes,
  type KnownChild,
  type Parent,
} from "./child-inboxes.js";
import {
  childEvent,
  childIdOf,
  isLaunch,
  launchStates,
  type AgyChildState,
  type ChildEvent,
  type LaunchState,
} from "./launches.js";
import { generatedDir, isAgyId } from "../paths.js";
import { createRecordFolder, findRecord, pickFromRecords, someRecord } from "../records.js";

/** The conversations agy's records name as `sessionId`'s subagents. Only a
 * `launched` one also has the launch in its own inbox, so a stale or copied
 * record alone never passes another session's conversation off as a child.
 * Fails soft: anything unreadable names no child. */
export async function listAgyChildIds(
  root: string,
  sessionId: string,
): Promise<{ launched: string[]; unconfirmed: string[] }> {
  const children = { launched: [] as string[], unconfirmed: [] as string[] };
  if (!isAgyId(sessionId)) return children;
  // Every one, not the newest few: a child left out would keep its files after its parent's are gone.
  const named = [...new Set(await pickFromRecords(await generatedDir(root, sessionId, "subagents"), childIdOf))];
  const confirmed = await mapBounded(named, CHILDREN_AT_ONCE, async (id) =>
    someRecord(await generatedDir(root, id, "messages"), (message) => isLaunch(message, sessionId)),
  );
  named.forEach((id, index) => children[confirmed[index] ? "launched" : "unconfirmed"].push(id));
  return children;
}

/** A subagent as one read found it. */
interface ScannedChild {
  known: KnownChild;
  killed: boolean;
  /** Both its record and its inbox could be read. */
  readable: boolean;
}

/** What the parent's inbox says of its subagents. */
interface ChildReports {
  /** Read what is new: the newest messages, and a part of the older ones for
   * each launch of `wanted` that seems to go on, back to when the launch or its
   * latest follow-up was sent. Answers where each launch of each subagent
   * stands. */
  read(
    scanned: readonly ScannedChild[],
    wanted: ReadonlySet<string>,
  ): Promise<Map<ScannedChild, Map<string, LaunchState>>>;
  /** Let go of what a subagent has said. */
  letGo(childId: string): void;
}

function createChildReports({ root, id: parentId }: Parent, inboxes: ChildInboxes): ChildReports {
  const inbox = createRecordFolder(() => generatedDir(root, parentId(), "messages"));
  /** What each subagent has said, by file. Kept once read, since newer messages
   * push a report out of the newest ones. Undefined for a message of a subagent
   * that isn't followed, to be read again if it is. */
  const heard = new Map<string, Map<string, ChildEvent | undefined>>();

  /** Answers the subagent that a message is from or about. */
  const take = (file: string, message: Record<string, unknown>): string | undefined => {
    const said = childEvent(message);
    if (!said) return undefined;
    const events = heard.get(said.childId) ?? new Map<string, ChildEvent | undefined>();
    heard.set(said.childId, events.set(file, inboxes.followedChild(said.childId) ? said.event : undefined));
    return said.childId;
  };

  const statesOf = ({ known, killed }: ScannedChild): Map<string, LaunchState> =>
    launchStates(
      { ...known, killed },
      [...(heard.get(known.name.childId)?.values() ?? [])].filter((event) => event !== undefined),
    );

  return {
    async read(scanned, wanted) {
      const unheard: string[] = [];
      for (const { known } of scanned) {
        const events = heard.get(known.name.childId);
        for (const [file, event] of events ?? []) {
          if (event) continue;
          unheard.push(file);
          events?.delete(file);
        }
      }
      if (unheard.length > 0) inbox.readAgain(unheard);
      await inbox.readNewest(take);
      const states = new Map(scanned.map((child) => [child, statesOf(child)]));
      const since = [...states].flatMap(([child, launches]) =>
        [...launches]
          .filter(([launch, { state }]) => wanted.has(launch) && state === "running")
          .map(([launch, { latestFollowUpAt }]) => latestFollowUpAt ?? child.known.launches.get(launch) ?? 0),
      );
      if (since.length === 0) return states;
      /** The subagents of which an older message says more. */
      const changed = new Set<string>();
      await inbox.readOlder(
        OLDER_PER_READ,
        (file, message) => {
          const childId = take(file, message);
          if (childId !== undefined) changed.add(childId);
        },
        Math.min(...since),
      );
      for (const child of scanned) if (changed.has(child.known.name.childId)) states.set(child, statesOf(child));
      return states;
    },
    letGo(childId) {
      const events = heard.get(childId);
      for (const file of events?.keys() ?? []) events?.set(file, undefined);
    },
  };
}

/** Reads what became of a session's subagents, for a session read again and
 * again: each read goes on from what the ones before it found. */
export interface AgyChildReader {
  /** The subagents launched through the tool calls that `launches` answers,
   * keyed by tool call id. Each is followed from then on, until `forget`. One
   * whose files can't be read is left out, unless its report can. Reads take
   * their turn in the order they were asked for, and `launches` is called as this
   * one's comes. If it answers undefined, nothing is read, and the read answers undefined too. */
  read(launches: () => readonly string[] | undefined): Promise<Map<string, AgyChildState> | undefined>;
  /** Nothing more is to be known of a launch: its subagent has ended. Takes its turn after the reads before it. */
  forget(launch: string): void;
  /** Whether older files are left to look through for a launch whose subagent is not known yet. */
  isSearching(launch: string): boolean;
}

export function createAgyChildReader(root: string, sessionId: () => string): AgyChildReader {
  const parent: Parent = { root, id: sessionId };
  const inboxes = createChildInboxes(parent);
  const reports = createChildReports(parent, inboxes);
  /** The last piece of work asked for, which never fails. The next one waits for it. */
  let lastWork: Promise<unknown> = Promise.resolve();

  const inTurn = <T>(work: () => T | Promise<T>): Promise<T> => {
    const done = lastWork.then(work);
    lastWork = done.catch(() => {});
    return done;
  };

  /** Look up the subagents of `wanted`. */
  const scan = async (wanted: readonly string[]): Promise<ScannedChild[]> => {
    await inboxes.search(wanted);
    const names = new Map(
      wanted.flatMap((launch) => inboxes.childOf(launch) ?? []).map((name) => [name.childId, name]),
    );
    if (names.size === 0) return [];
    const records = await generatedDir(root, sessionId(), "subagents");
    return mapBounded([...names.values()], CHILDREN_AT_ONCE, async (name) => {
      const { known, readable } = await inboxes.read(name);
      const found = records === undefined ? undefined : await findRecord(records, name.file);
      const record = found && childIdOf(found) === name.childId ? found : undefined;
      return { known, killed: record?.state === "SUBAGENT_STATE_KILLED", readable: record !== undefined && readable };
    });
  };

  const read = async (launches: readonly string[]): Promise<Map<string, AgyChildState>> => {
    const children = new Map<string, AgyChildState>();
    if (!isAgyId(sessionId()) || launches.length === 0) return children;
    inboxes.follow(launches);
    const scanned = await scan(launches);
    if (scanned.length === 0) return children;
    const wanted = new Set(launches);
    for (const [child, states] of await reports.read(scanned, wanted)) {
      for (const [launch, stands] of states) {
        // With files that can't be read, nothing can tell any more that it goes on.
        if (!wanted.has(launch) || (stands.state === "running" && !child.readable)) continue;
        children.set(launch, { childId: child.known.name.childId, ...stands });
      }
    }
    return children;
  };

  return {
    read: (launches) =>
      inTurn(() => {
        const wanted = launches();
        return wanted && read(wanted);
      }),
    forget(launch) {
      void inTurn(() => {
        const childId = inboxes.unfollow(launch);
        if (childId !== undefined) reports.letGo(childId);
      });
    },
    isSearching: inboxes.isSearching,
  };
}
