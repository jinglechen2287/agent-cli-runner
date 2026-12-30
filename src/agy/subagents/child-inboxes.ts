/**
 * Which launch of an agy session started which subagent, and which launches are
 * followed. Only the message in a subagent's own inbox tells, so the inboxes are
 * looked through for it: what is new at once, and what is older a part at a time.
 */
import { mapBounded } from "../../concurrency.js";
import { childIdOf, isLaunch, sendingCall, sentAt } from "./launches.js";
import { generatedDir } from "../paths.js";
import { createRecordFolder, folderMark, type RecordFolder } from "../records.js";

/** How many subagents are looked at together. */
export const CHILDREN_AT_ONCE = 4;
/** How many files older than a folder's newest one read looks through for a
 * report, and as many again for launches that are not known yet. */
export const OLDER_PER_READ = 256;

/** Which subagent a launch started. */
export interface ChildName {
  childId: string;
  /** Its record's file, among the parent's subagents. */
  file: string;
}

/** What the messages in a subagent's inbox have said. */
export interface KnownChild {
  name: ChildName;
  inbox: RecordFolder;
  launches: Map<string, number | undefined>;
  followUps: Set<number>;
}

/** The session whose subagents are read. */
export interface Parent {
  root: string;
  id: () => string;
}

/** The inboxes of a session's subagents, the launches found in them, and which
 * launches are followed, which changes here alone. Of a subagent with no launch
 * that is followed it keeps only what finds it again: a session can launch any
 * number. */
export interface ChildInboxes {
  /** Follow `launches` from now on. */
  follow(launches: readonly string[]): void;
  /** Follow a launch no more. Answers its subagent if that has no other launch that is followed. */
  unfollow(launch: string): string | undefined;
  /** Look for the subagents of `wanted` at all that is new, and at a part of all that is older. */
  search(wanted: readonly string[]): Promise<void>;
  /** Whether older files are left to look through for a followed launch whose subagent has not been found. */
  isSearching(launch: string): boolean;
  /** The subagent that `launch` started, once its message has been found. */
  childOf(launch: string): ChildName | undefined;
  /** What is known of a subagent with a launch that is followed. */
  followedChild(childId: string): KnownChild | undefined;
  /** Read what is new among the newest messages of a subagent. `readable` is false when its inbox can't be read. */
  read(name: ChildName): Promise<{ known: KnownChild; readable: boolean }>;
}

/** One pass through a session's older records of subagents, over as many reads as it takes. */
interface SearchRound {
  /** The launches it looks for from its beginning. */
  launches: string[];
  files: string[];
  /** Where in `files` it goes on. */
  next: number;
}

export function createChildInboxes({ root, id: parentId }: Parent): ChildInboxes {
  const followed = new Set<string>();
  const byLaunch = new Map<string, ChildName>();
  /** The subagents with a launch that is followed, by conversation id, and those
   * whose inbox has older messages: it would take long to go through again. */
  const children = new Map<string, KnownChild>();
  /** Those of them with older messages nobody has read yet. */
  const unfinished = new Set<KnownChild>();
  /** What stood for the files of a subagent's inbox when all its newest messages had been read. While that is so, it has not been launched again. */
  const settled = new Map<string, string>();

  /** The parent's records of its subagents. */
  const records = createRecordFolder(() => generatedDir(root, parentId(), "subagents"));
  /** The subagent each of them is of, by file. */
  const recorded = new Map<string, string>();
  let round: SearchRound | undefined;
  /** The launches a whole round has looked for. */
  const searched = new Set<string>();

  const isFollowed = ({ launches }: KnownChild): boolean => [...launches.keys()].some((launch) => followed.has(launch));
  const inboxOf = (childId: string): Promise<string | undefined> => generatedDir(root, childId, "messages");

  const takeMessage = ({ name, launches, followUps }: KnownChild, message: Record<string, unknown>): void => {
    const toolCall = message.sender === parentId() ? sendingCall(message) : undefined;
    if (!toolCall) return;
    const at = sentAt(message);
    if (followed.has(toolCall.id) || isLaunch(message, parentId())) {
      launches.set(toolCall.id, at);
      byLaunch.set(toolCall.id, name);
    } else if (toolCall.name === "send_message" && at !== undefined) followUps.add(at);
  };

  /** Let go of what was read of a subagent, unless a launch of it is followed. */
  const letGo = (childId: string): void => {
    const known = children.get(childId);
    if (known && !isFollowed(known) && !known.inbox.hasOlder()) children.delete(childId);
  };

  const readNewest = async (name: ChildName): Promise<{ known: KnownChild; opened: number; readable: boolean }> => {
    const { childId } = name;
    const known = children.get(childId) ?? {
      name,
      inbox: createRecordFolder(() => inboxOf(childId)),
      launches: new Map(),
      followUps: new Set(),
    };
    children.set(childId, known);
    const newest = await known.inbox.readNewest((_file, message) => takeMessage(known, message));
    if (known.inbox.hasUnreadOlder()) unfinished.add(known);
    else unfinished.delete(known);
    // One agy is still writing may be a launch.
    if (newest?.whole) settled.set(childId, newest.mark);
    else settled.delete(childId);
    letGo(childId);
    return { known, opened: newest?.opened ?? 0, readable: newest !== undefined };
  };

  const followedChild = (childId: string): KnownChild | undefined => {
    const known = children.get(childId);
    return known && isFollowed(known) ? known : undefined;
  };

  /** Read what is new among a subagent's newest messages, if one has come or gone
   * since they were last read. Answers how many files that took, at least one. */
  const readIfNew = async (name: ChildName): Promise<number> => {
    const mark = settled.get(name.childId);
    if (mark !== undefined && (await folderMark(await inboxOf(name.childId))) === mark) return 1;
    return Math.max((await readNewest(name)).opened, 1);
  };

  /** Read up to `limit` of the older messages nobody has read yet. Answers how many that were. */
  const readOlder = async (limit: number): Promise<number> => {
    let count = 0;
    for (const known of unfinished) {
      if (count >= limit) break;
      count += await known.inbox.readOlder(limit - count, (_file, message) => takeMessage(known, message));
      if (!known.inbox.hasUnreadOlder()) unfinished.delete(known);
    }
    return count;
  };

  // --- looking for a launch's subagent --------------------------------------

  /** The launches that are followed and whose subagent has not been found. */
  const unfound = (): string[] => [...followed].filter((launch) => !byLaunch.has(launch));

  const isUnknown = (launch: string): boolean => !byLaunch.has(launch);
  const takeRecord = (file: string, record: Record<string, unknown>): void => {
    const childId = childIdOf(record);
    if (childId !== undefined) recorded.set(file, childId);
  };

  /** Read what is new in the inboxes of the subagents that the records in `files` are of. Answers how many files that took. */
  const readInboxes = async (files: readonly string[]): Promise<number> => {
    const names = new Map<string, ChildName>();
    for (const file of files) {
      const childId = recorded.get(file);
      if (childId !== undefined && !names.has(childId)) names.set(childId, { childId, file });
    }
    const counts = await mapBounded([...names.values()], CHILDREN_AT_ONCE, readIfNew);
    return counts.reduce((sum, count) => sum + count, 0);
  };

  /** Look at the newest records, and the newest messages of each subagent they name. */
  const searchNewest = async (): Promise<void> => {
    const newest = await records.readNewest(takeRecord);
    await readInboxes(newest?.names ?? []);
  };

  /** Go on with the rest: older messages of the subagents looked at so far, then
   * the older records and their subagents. It leaves off after `OLDER_PER_READ`
   * files, or once `goesOn` answers false, and the next read goes on there. */
  const searchOlder = async (goesOn: () => boolean): Promise<void> => {
    let budget = OLDER_PER_READ - (await readOlder(OLDER_PER_READ));
    // An old subagent can be launched again at any time, so one round follows another.
    if (!round?.launches.some(isUnknown)) round = { launches: unfound(), files: records.olderNames(), next: 0 };
    const { launches, files } = round;
    while (budget > 0 && round.next < files.length && goesOn()) {
      const part = files.slice(round.next, round.next + CHILDREN_AT_ONCE);
      round.next += part.length;
      const unread = part.filter((file) => !recorded.has(file));
      await records.readNamed(unread, takeRecord);
      budget -= unread.length + (await readInboxes(part));
    }
    if (round.next < files.length || unfinished.size > 0) return;
    for (const launch of launches) searched.add(launch);
    round = undefined;
  };

  return {
    follow(launches) {
      for (const launch of launches) followed.add(launch);
    },
    unfollow(launch) {
      followed.delete(launch);
      searched.delete(launch);
      const childId = byLaunch.get(launch)?.childId;
      if (childId === undefined) return undefined;
      letGo(childId);
      return followedChild(childId) ? undefined : childId;
    },
    async search(wanted) {
      const goesOn = (): boolean => wanted.some(isUnknown);
      if (goesOn()) await searchNewest();
      if (goesOn()) await searchOlder(goesOn);
    },
    isSearching: (launch) => followed.has(launch) && isUnknown(launch) && !searched.has(launch),
    childOf: (launch) => byLaunch.get(launch),
    followedChild,
    read: readNewest,
  };
}
