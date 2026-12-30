/**
 * Reading the folders of small files agy keeps, never through a link, and no
 * more at once than is safe. Its records of subagents only grow, and are looked
 * at again and again while a turn waits, so each file is read once and whoever
 * reads it keeps what matters of it.
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { mapBounded } from "../concurrency.js";
import { isRecord } from "../internal.js";

const MAX_FILES = 256;
const MAX_FILE_BYTES = 1024 * 1024;
/** How many files of a folder are looked at together. */
const FILES_AT_ONCE = 16;

interface FoundFile {
  modified: number;
  size: number;
}

/** A file in `dir`, or undefined for a link and for one that has gone since it was listed. */
async function findFile(dir: string, name: string): Promise<FoundFile | undefined> {
  const info = await lstat(join(dir, name)).catch(() => undefined);
  return info?.isFile() ? { modified: info.mtimeMs, size: info.size } : undefined;
}

/** The JSON record in a file, or undefined for one too large, and for one agy
 * is still writing or never finished. */
async function readRecord(path: string, { size }: FoundFile): Promise<Record<string, unknown> | undefined> {
  if (size > MAX_FILE_BYTES) return undefined;
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The names of all files in `dir`, or undefined when it can't be read. */
const listFolder = async (dir: string | undefined): Promise<string[] | undefined> =>
  dir === undefined ? undefined : readdir(dir).catch(() => undefined);

/** Those of agy's records among the files `names`. */
const recordNames = (names: readonly string[]): string[] =>
  names.filter((name) => name.endsWith(".json") && name !== "read.json");

/** Stands for the files `names`: another one for any file that has come or gone, though their number is the same. */
const markOf = (names: readonly string[]): string => createHash("sha256").update(names.join("/")).digest("base64");

/** What stands for the files in `dir` as they are now. The same as in an earlier `NewestFiles`: none has come or gone since. */
export async function folderMark(dir: string | undefined): Promise<string | undefined> {
  const names = await listFolder(dir);
  return names && markOf(names);
}

/** The record in the file `name` of `dir`, if it can be read. */
export async function findRecord(dir: string, name: string): Promise<Record<string, unknown> | undefined> {
  const file = await findFile(dir, name);
  return file && readRecord(join(dir, name), file);
}

/** Reads the record of each file and hands it to `take`, in the files' order,
 * with undefined for one that can't be read. A part at a time: all of them at
 * once could fill the memory. */
async function takeInOrder<File>(
  files: readonly File[],
  read: (file: File) => Promise<Record<string, unknown> | undefined>,
  take: (file: File, record: Record<string, unknown> | undefined) => void,
): Promise<void> {
  for (let start = 0; start < files.length; start += FILES_AT_ONCE) {
    const part = files.slice(start, start + FILES_AT_ONCE);
    const records = await mapBounded(part, FILES_AT_ONCE, read);
    part.forEach((file, index) => take(file, records[index]));
  }
}

/** What `pick` takes from every record in `dir`, however many. Read afresh. No
 * record is kept past its own `pick`: all of them at once could fill the memory. */
export async function pickFromRecords<Picked>(
  dir: string | undefined,
  pick: (record: Record<string, unknown>) => Picked | undefined,
): Promise<Picked[]> {
  const picked = await mapBounded(recordNames((await listFolder(dir)) ?? []), FILES_AT_ONCE, async (name) => {
    const record = await findRecord(dir!, name);
    return record && pick(record);
  });
  return picked.filter((each) => each !== undefined);
}

/** Whether a record in `dir` passes `test`. Reads no further than the first that does. */
export async function someRecord(
  dir: string | undefined,
  test: (record: Record<string, unknown>) => boolean,
): Promise<boolean> {
  let found = false;
  await mapBounded(recordNames((await listFolder(dir)) ?? []), FILES_AT_ONCE, async (name) => {
    if (found) return;
    const record = await findRecord(dir!, name);
    if (record && test(record)) found = true;
  });
  return found;
}

/** More files than any tool server describes. */
const MAX_HASHED_FILES = 1_000;

/** How many bytes may still be read. Several folders can share one. */
export interface ReadBudget {
  left: number;
}

/** A hash of every file in `dir`, by name and content. Undefined unless all of
 * it can be read: nothing but files, none too large, not too many, and within
 * `budget`. One file at a time, so that only one is ever held. */
export async function hashFolder(dir: string, budget: ReadBudget): Promise<string | undefined> {
  const hash = createHash("sha256");
  try {
    const names = (await readdir(dir)).sort();
    if (names.length > MAX_HASHED_FILES) return undefined;
    for (const name of names) {
      const limit = Math.min(MAX_FILE_BYTES, budget.left);
      const file = await findFile(dir, name);
      if (!file || file.size > limit) return undefined;
      const content = await readFile(join(dir, name));
      // It may have grown since.
      if (content.length > limit) return undefined;
      budget.left -= content.length;
      // The length says where the content ends and the next name begins.
      hash.update(`${JSON.stringify(name)} ${content.length}\n`).update(content);
    }
  } catch {
    return undefined;
  }
  return hash.digest("hex");
}

/** A file of a folder that is read again and again. */
interface KnownFile extends FoundFile {
  name: string;
  /** Its record has been handed on, and isn't read again unless the file changes. */
  read: boolean;
}

/** Gets each record that is read, with the name of its file. */
export type TakeRecord = (name: string, record: Record<string, unknown>) => void;

export interface NewestFiles {
  /** The newest `MAX_FILES`, latest first. */
  names: string[];
  /** Stands for all files the folder has, as `folderMark` says. */
  mark: string;
  /** How many of the newest this read opened. */
  opened: number;
  /** None of the newest was unreadable, as one agy is still writing is. */
  whole: boolean;
}

/** A folder of records, read a part at a time. It takes one call at a time. */
export interface RecordFolder {
  /** Hand on the newest records that are new or have changed since the last
   * read. Another read looks only at the newest files and new ones, and at none
   * that was already older than those. Undefined when the folder can't be read. */
  readNewest(take: TakeRecord): Promise<NewestFiles | undefined>;
  /** Hand on up to `limit` of the older records that have never been read and
   * were written at `since` or later, latest first. One that can't be read isn't
   * tried again. Answers how many it looked at. */
  readOlder(limit: number, take: TakeRecord, since?: number): Promise<number>;
  /** Hand on the records in the files `names`, read before or not. */
  readNamed(names: readonly string[], take: TakeRecord): Promise<void>;
  /** Hand on the records in the files `names` once more when their turn comes. */
  readAgain(names: readonly string[]): void;
  /** The files older than the newest, latest first. */
  olderNames(): string[];
  hasOlder(): boolean;
  /** Whether `readOlder` has some left to read. */
  hasUnreadOlder(): boolean;
}

const latestFirst = (one: FoundFile, other: FoundFile): number => other.modified - one.modified;

/** `find` says where the folder is, or answers undefined when it can't be reached. Asked before each look at the newest. */
export function createRecordFolder(find: () => Promise<string | undefined>): RecordFolder {
  let dir: string | undefined;
  /** What stood for its files at the last look. */
  let mark: string | undefined;
  /** Latest first. */
  let newest: KnownFile[] = [];
  /** All others, latest last, which is where they come and go. An unchanged
   * folder leaves them alone: there can be any number. */
  let older: KnownFile[] = [];
  const olderByName = new Map<string, KnownFile>();
  /** Those of `older` that have never been read, in the same order. */
  let unread: KnownFile[] = [];
  /** Files that were listed, but could not be looked at. */
  let missed: string[] = [];

  /** Bring `older` and `unread` in line, after `olderByName` has lost files or some have become unread. */
  const sortOut = (): void => {
    older = older.filter((file) => olderByName.get(file.name) === file);
    unread = older.filter(({ read }) => !read);
  };

  /** The files to look at now that others are listed: all but the older ones, which are dropped if they have gone. */
  const takeListing = (names: readonly string[]): string[] => {
    const others = names.filter((name) => !olderByName.has(name));
    if (names.length - others.length < olderByName.size) {
      const listed = new Set(names);
      for (const name of olderByName.keys()) if (!listed.has(name)) olderByName.delete(name);
      sortOut();
    }
    return others;
  };

  /** Look at the files `names`. One that is as it was stays read. */
  const lookAt = async (names: readonly string[]): Promise<KnownFile[]> => {
    const before = new Map(newest.map((file) => [file.name, file]));
    const found = await mapBounded(names, FILES_AT_ONCE, async (name) => ({
      name,
      file: dir === undefined ? undefined : await findFile(dir, name),
    }));
    missed = found.flatMap(({ name, file }) => (file ? [] : [name]));
    return found.flatMap(({ name, file }) => {
      if (!file) return [];
      const last = before.get(name);
      return [last?.modified === file.modified && last.size === file.size ? last : { ...file, name, read: false }];
    });
  };

  /** Files, latest first, that are no longer among the newest. */
  const addOlder = (files: readonly KnownFile[]): void => {
    const earliest = files.at(-1);
    if (!earliest) return;
    const inOrder = (older.at(-1)?.modified ?? earliest.modified) <= earliest.modified;
    for (const file of [...files].reverse()) {
      older.push(file);
      olderByName.set(file.name, file);
      if (!file.read) unread.push(file);
    }
    if (inOrder) return;
    older.sort((one, other) => latestFirst(other, one));
    sortOut();
  };

  /** Part the newest from the older ones, now that all but the older have been looked at. */
  const arrange = (looked: KnownFile[]): void => {
    looked.sort(latestFirst);
    let kept = Math.min(looked.length, MAX_FILES);
    /** Older ones that are among the newest again, since newer ones have gone. */
    const back: KnownFile[] = [];
    for (let next = older.at(-1); next; next = older.at(-1)) {
      if (kept + back.length === MAX_FILES) {
        const last = looked[kept - 1];
        if (!last || last.modified >= next.modified) break;
        kept -= 1;
      }
      back.push(next);
      older.pop();
      olderByName.delete(next.name);
    }
    if (back.length > 0) sortOut();
    newest = [...looked.slice(0, kept), ...back].sort(latestFirst);
    addOlder(looked.slice(kept));
  };

  const readNamed = async (names: readonly string[], take: TakeRecord): Promise<void> => {
    if (dir === undefined) return;
    const folder = dir;
    await takeInOrder(
      names,
      (name) => findRecord(folder, name),
      (name, record) => {
        if (record) take(name, record);
      },
    );
  };

  return {
    async readNewest(take) {
      dir = await find();
      const names = await listFolder(dir);
      if (dir === undefined || !names) return undefined;
      const folder = dir;
      const now = markOf(names);
      arrange(
        await lookAt(now === mark ? [...newest.map(({ name }) => name), ...missed] : takeListing(recordNames(names))),
      );
      mark = now;
      const fresh = newest.filter(({ read }) => !read);
      await takeInOrder(
        fresh,
        (file) => readRecord(join(folder, file.name), file),
        (file, record) => {
          file.read = record !== undefined;
          if (record) take(file.name, record);
        },
      );
      return {
        names: newest.map(({ name }) => name),
        mark: now,
        opened: fresh.length,
        whole: missed.length === 0 && newest.every(({ read }) => read),
      };
    },
    async readOlder(limit, take, since = 0) {
      const names: string[] = [];
      for (let next = unread.at(-1); next && names.length < limit && next.modified >= since; next = unread.at(-1)) {
        unread.pop();
        next.read = true;
        names.push(next.name);
      }
      await readNamed(names, take);
      return names.length;
    },
    readNamed,
    readAgain(names) {
      const wanted = new Set(names);
      for (const file of newest) if (wanted.has(file.name)) file.read = false;
      for (const name of names) {
        const file = olderByName.get(name);
        if (file) file.read = false;
      }
      sortOut();
    },
    olderNames: () => older.map(({ name }) => name).reverse(),
    hasOlder: () => older.length > 0,
    hasUnreadOlder: () => unread.length > 0,
  };
}
