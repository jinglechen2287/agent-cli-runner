import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgyChildReader, listAgyChildIds, type AgyChildReader } from "../src/agy/subagents/children.js";
import type { AgyChildState } from "../src/agy/subagents/launches.js";
import { createRecordFolder, type RecordFolder, type TakeRecord } from "../src/agy/records.js";
import { createAgySubagents, type AgySubagents } from "../src/agy/subagents/subagents.js";
import type { BackgroundAgentInfo } from "../src/index.js";
import {
  writeCancelNotice,
  writeFollowUpMessage,
  writeIdleNotice,
  writeLaunchMessage,
  writeReport,
  writeSubagent,
} from "./helpers/agy-brain.js";
import { advance, fakeClock } from "./helpers/clock.js";
import { filesDuring } from "./helpers/file-work.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

const roots: string[] = [];
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "agy-brain-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** `count` files of a conversation's that say nothing of any subagent, newer than all it has. */
function writeNoise(root: string, conversation: string, folder: "messages" | "subagents", count: number): void {
  const dir = join(root, "brain", conversation, ".system_generated", folder);
  mkdirSync(dir, { recursive: true });
  const later = new Date(Date.now() + 60_000);
  for (let index = 0; index < count; index += 1) {
    const file = join(dir, `noise-${index}.json`);
    writeFileSync(file, JSON.stringify({ sender: "someone-else", content: "noise" }));
    utimesSync(file, later, later);
  }
}

/** A reader of `parent-1`'s subagents. */
const readerOf = (root: string): AgyChildReader => createAgyChildReader(root, () => "parent-1");
/** What one more read by `reader` finds of `launches`. */
const readWith = async (reader: AgyChildReader, launches: string[]): Promise<Map<string, AgyChildState>> =>
  (await reader.read(() => launches)) ?? new Map();

/** What the first read of a session finds of `launches`. */
const readAgyChildren = (root: string, parent: string, launches: string[]): Promise<Map<string, AgyChildState>> =>
  readWith(
    createAgyChildReader(root, () => parent),
    launches,
  );

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

/** How many bytes are in use once all that nothing refers to is gone. */
function heapInUse(): number {
  collectGarbage();
  return getHeapStatistics().used_heap_size;
}

/** What `work` answers, and the most bytes it kept in use at any time. */
async function heldDuring<T>(work: () => Promise<T>): Promise<{ result: T; held: number }> {
  const before = heapInUse();
  let held = 0;
  let working = true;
  const done = work().finally(() => {
    working = false;
  });
  while (working) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    held = Math.max(held, heapInUse() - before);
  }
  return { result: await done, held };
}

describe("a folder of records", () => {
  const NEWEST = 256;

  /** A folder with the files `0.json` to `<count - 1>.json`, each written a second after the one before it. */
  function folderOf(count: number) {
    const dir = makeRoot();
    const write = (index: number, second = index): void => {
      const file = join(dir, `${index}.json`);
      writeFileSync(file, JSON.stringify({ index }));
      utimesSync(file, 1_000_000 + second, 1_000_000 + second);
    };
    for (let index = 0; index < count; index += 1) write(index);
    const folder = createRecordFolder(async () => dir);
    /** The records that `read` hands on, latest first. */
    const handedOn = async (
      read: (take: (name: string, record: Record<string, unknown>) => void) => Promise<unknown>,
    ): Promise<unknown[]> => {
      const taken: unknown[] = [];
      await read((_name, { index }) => taken.push(index));
      return taken;
    };
    return {
      write,
      remove: (index: number) => rmSync(join(dir, `${index}.json`)),
      newest: () => handedOn((take) => folder.readNewest(take)),
      older: (limit: number, since?: number) => handedOn((take) => folder.readOlder(limit, take, since)),
    };
  }
  const down = (from: number, count: number): number[] => Array.from({ length: count }, (_, index) => from - index);

  it("hands on each record once, the newest first and then the older ones a part at a time", async () => {
    const { newest, older } = folderOf(NEWEST + 10);
    expect(await newest()).toEqual(down(NEWEST + 9, NEWEST));
    expect(await older(4)).toEqual([9, 8, 7, 6]);
    expect(await newest()).toEqual([]);
    expect(await older(4, 1_000_004_000)).toEqual([5, 4]);
    expect(await older(100)).toEqual([3, 2, 1, 0]);
    expect(await older(100)).toEqual([]);
  }, 20_000);

  it("goes on in order as files come and go", async () => {
    const { write, remove, newest, older } = folderOf(NEWEST + 10);
    await newest();
    expect(await older(2)).toEqual([9, 8]);
    // Two of the newest go, so that two older ones, which have been read, take their place.
    remove(100);
    remove(101);
    expect(await newest()).toEqual([]);
    // Two more go, and this time the older ones have not been read.
    remove(102);
    remove(103);
    expect(await newest()).toEqual([7, 6]);
    remove(4);
    write(1_000);
    // One that comes with an old date.
    write(1_001, 2.5);
    expect(await newest()).toEqual([1_000]);
    expect(await older(100)).toEqual([5, 3, 1_001, 2, 1, 0]);
  });

  describe("with large records", () => {
    const RECORDS = 120;
    const SIZE = 500_000;

    /** A folder of `RECORDS` large records, older than `buried` small ones, which have been read. */
    async function largeFolder(buried: number) {
      const dir = makeRoot();
      const names = Array.from({ length: RECORDS }, (_, index) => `large-${index}.json`);
      names.forEach((name, index) => {
        writeFileSync(join(dir, name), JSON.stringify({ index, padding: "x".repeat(SIZE) }));
        utimesSync(join(dir, name), 1_000_000 + index, 1_000_000 + index);
      });
      for (let index = 0; index < buried; index += 1) writeFileSync(join(dir, `small-${index}.json`), "{}");
      const folder = createRecordFolder(async () => dir);
      if (buried > 0) await folder.readNewest(() => {});
      return { folder, names };
    }

    it.each<[string, number, (folder: RecordFolder, names: string[], take: TakeRecord) => Promise<unknown>]>([
      ["the newest", 0, (folder, _names, take) => folder.readNewest(take)],
      ["older ones", NEWEST, (folder, _names, take) => folder.readOlder(RECORDS, take)],
      ["named ones", NEWEST, (folder, names, take) => folder.readNamed([...names].reverse(), take)],
    ])("holds only a few of %s at a time, and hands them on in order", async (_which, buried, read) => {
      const { folder, names } = await largeFolder(buried);
      const taken: unknown[] = [];
      const { held } = await heldDuring(() => read(folder, names, (_name, { index }) => taken.push(index)));
      expect(taken).toEqual(down(RECORDS - 1, RECORDS));
      expect(held).toBeLessThan((RECORDS * SIZE) / 2);
    });
  });
});

describe("a first read of a session's subagents", () => {
  it("matches children to their launches and reads their reports", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "fast-1");
    writeLaunchMessage(root, "parent-1", "fast-1", "call_fast");
    writeSubagent(root, "parent-1", "slow-1");
    writeLaunchMessage(root, "parent-1", "slow-1", "call_slow");
    writeReport(root, "parent-1", "fast-1", "m1", "first", "2026-11-20T22:04:22.957Z");
    writeReport(root, "parent-1", "fast-1", "m2", "fast-done", "2026-11-20T22:04:30.000Z");

    const children = await readAgyChildren(root, "parent-1", ["call_fast", "call_slow"]);
    expect(children.get("call_fast")).toEqual({
      childId: "fast-1",
      state: "reported",
      summary: "fast-done",
      reportedAt: Date.parse("2026-11-20T22:04:30.000Z"),
    });
    expect(children.get("call_slow")).toEqual({ childId: "slow-1", state: "running" });
  });

  it("reports a killed child", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1", { state: "SUBAGENT_STATE_KILLED" });
    writeLaunchMessage(root, "parent-1", "c1", "call_1");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")?.state).toBe("killed");
  });

  it("ignores children launched by calls it was not asked about", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_other");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).size).toBe(0);
  });

  it("reads nothing for an id that could leave the data root, or through a link", async () => {
    const root = makeRoot();
    expect((await readAgyChildren(root, "../parent", ["call_1"])).size).toBe(0);
    const outside = makeRoot();
    writeSubagent(outside, "parent-1", "c1");
    writeLaunchMessage(outside, "parent-1", "c1", "call_1");
    expect((await readAgyChildren(outside, "parent-1", ["call_1"])).size).toBe(1);
    // The same records, reached through a link to their brain folder.
    symlinkSync(join(outside, "brain"), join(root, "brain"), "junction");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).size).toBe(0);
  });

  it("finds a new report in an inbox past the file cap", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1");
    const inbox = join(root, "brain", "parent-1", ".system_generated", "messages");
    mkdirSync(inbox, { recursive: true });
    const old = new Date("2026-01-01T00:00:00Z");
    for (let index = 0; index < 300; index += 1) {
      const file = join(inbox, `a${String(index).padStart(3, "0")}.json`);
      writeFileSync(file, JSON.stringify({ sender: "someone-else", content: "noise" }));
      utimesSync(file, old, old);
    }
    writeReport(root, "parent-1", "c1", "zz-report", "done", "2026-11-20T22:00:00.000Z");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")).toMatchObject({
      state: "reported",
      summary: "done",
    });
  });

  it("counts only the reports a child sent after the launch asked about", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeReport(root, "parent-1", "c1", "m1", "first", "2026-11-20T22:01:00.000Z");
    writeLaunchMessage(root, "parent-1", "c1", "call_2", "2026-11-20T22:02:00.000Z");
    let children = await readAgyChildren(root, "parent-1", ["call_2"]);
    expect(children.get("call_2")).toMatchObject({ state: "running" });
    writeReport(root, "parent-1", "c1", "m2", "second", "2026-11-20T22:03:00.000Z");
    children = await readAgyChildren(root, "parent-1", ["call_1", "call_2"]);
    expect(children.get("call_2")).toMatchObject({ state: "reported", summary: "second" });
  });

  it("counts agy's notice that a child went idle as its report", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeSubagent(root, "parent-1", "c2");
    writeLaunchMessage(root, "parent-1", "c2", "call_2", "2026-11-20T22:00:00.000Z");
    writeIdleNotice(
      root,
      "parent-1",
      "c1",
      "n1",
      "Ancient giants stand,\nCrowned in snow.",
      "2026-11-20T22:01:00.000Z",
    );
    const children = await readAgyChildren(root, "parent-1", ["call_1", "call_2"]);
    expect(children.get("call_1")).toMatchObject({
      state: "reported",
      summary: "Ancient giants stand,\nCrowned in snow.",
    });
    expect(children.get("call_2")).toMatchObject({ state: "running" });

    // The child's own report wins over a later notice.
    writeReport(root, "parent-1", "c2", "m2", "the real report", "2026-11-20T22:02:00.000Z");
    writeIdleNotice(root, "parent-1", "c2", "n2", "Bye.", "2026-11-20T22:03:00.000Z");
    expect((await readAgyChildren(root, "parent-1", ["call_2"])).get("call_2")).toMatchObject({
      state: "reported",
      summary: "the real report",
    });
  });

  it("skips malformed and oversized records", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1");
    const dir = join(root, "brain", "parent-1", ".system_generated", "subagents");
    writeFileSync(join(dir, "broken.json"), "{not json");
    writeLaunchMessage(root, "parent-1", "big", "call_big");
    writeLaunchMessage(root, "parent-1", "huge", "call_huge");
    writeFileSync(join(dir, "big.json"), JSON.stringify({ conversationId: "big", pad: "x".repeat(900_000) }));
    writeFileSync(join(dir, "huge.json"), JSON.stringify({ conversationId: "huge", pad: "x".repeat(1_100_000) }));
    const children = await readAgyChildren(root, "parent-1", ["call_1", "call_big", "call_huge"]);
    expect([...children.keys()].sort()).toEqual(["call_1", "call_big"]);
  });

  it("counts a child's report after a parent send_message follow-up", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-12-22T00:00:57.000Z");
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2026-12-22T00:03:05.000Z");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")).toMatchObject({ state: "running" });

    writeReport(root, "parent-1", "c1", "m1", "full review", "2026-12-22T00:08:06.000Z");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")).toEqual({
      childId: "c1",
      state: "reported",
      summary: "full review",
      reportedAt: Date.parse("2026-12-22T00:08:06.000Z"),
      latestFollowUpAt: Date.parse("2026-12-22T00:03:05.000Z"),
    });
  });

  it("reopens a launch after send_message until the child answers the follow-up", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-12-22T00:00:57.000Z");
    writeReport(root, "parent-1", "c1", "m1", "need file list", "2026-12-22T00:01:18.000Z");
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2026-12-22T00:03:05.000Z");

    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")).toMatchObject({ state: "running" });

    writeReport(root, "parent-1", "c1", "m2", "final review", "2026-12-22T00:07:23.000Z");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")).toMatchObject({
      state: "reported",
      summary: "final review",
      reportedAt: Date.parse("2026-12-22T00:07:23.000Z"),
    });
  });

  it("accepts an idle notice after send_message as the follow-up answer", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-12-22T00:00:57.000Z");
    writeReport(root, "parent-1", "c1", "m1", "need file list", "2026-12-22T00:01:18.000Z");
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2026-12-22T00:03:05.000Z");
    writeIdleNotice(root, "parent-1", "c1", "n1", "All checked.", "2026-12-22T00:04:00.000Z");

    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")).toMatchObject({
      state: "reported",
      summary: "All checked.",
      reportedAt: Date.parse("2026-12-22T00:04:00.000Z"),
    });
  });

  it("still reports a killed child after a send_message follow-up", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1", { state: "SUBAGENT_STATE_KILLED" });
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-12-22T00:00:57.000Z");
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2026-12-22T00:03:05.000Z");

    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")?.state).toBe("killed");
  });

  it("treats agy's explicit user-cancel notice as killed and reopens on a later send_message", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-12-22T00:00:57.000Z");
    writeCancelNotice(root, "parent-1", "c1", "cancel-1", "2026-12-22T00:01:10.000Z");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")).toEqual({
      childId: "c1",
      state: "killed",
      reportedAt: Date.parse("2026-12-22T00:01:10.000Z"),
    });

    // A later follow-up wakes the canceled child back up.
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2026-12-22T00:02:00.000Z");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")?.state).toBe("running");

    // Canceling the follow-up ends it again even if an early report existed before send_message.
    writeReport(root, "parent-1", "c1", "m1", "early", "2026-12-22T00:01:05.000Z");
    writeCancelNotice(root, "parent-1", "c1", "cancel-2", "2026-12-22T00:02:30.000Z");
    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")).toMatchObject({
      state: "killed",
      reportedAt: Date.parse("2026-12-22T00:02:30.000Z"),
    });
  });

  it("keeps follow-ups scoped to their own launch when a child is launched more than once", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeReport(root, "parent-1", "c1", "m0", "blocked", "2026-11-20T22:00:30.000Z");
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2026-11-20T22:01:00.000Z");
    writeReport(root, "parent-1", "c1", "m1", "first-final", "2026-11-20T22:01:30.000Z");
    writeLaunchMessage(root, "parent-1", "c1", "call_2", "2026-11-20T22:02:00.000Z");
    writeReport(root, "parent-1", "c1", "m2", "second-final", "2026-11-20T22:03:00.000Z");

    const children = await readAgyChildren(root, "parent-1", ["call_1", "call_2"]);
    expect(children.get("call_1")).toMatchObject({ state: "reported", summary: "first-final" });
    expect(children.get("call_2")).toMatchObject({ state: "reported", summary: "second-final" });
  });

  it("ignores a send_message with no valid timestamp instead of dropping launch.at", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeReport(root, "parent-1", "c1", "old", "before-launch", "2026-11-20T21:59:00.000Z");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    const inbox = join(root, "brain", "c1", ".system_generated", "messages");
    writeFileSync(
      join(inbox, "followup-no-ts.json"),
      JSON.stringify({
        id: "followup-no-ts",
        recipient: "c1",
        sender: "parent-1",
        content: "ping",
        sourceMetadata: {
          tool: { conversationId: "parent-1", stepIndex: 5, toolCall: { id: "call_msg", name: "send_message" } },
        },
      }),
    );

    expect((await readAgyChildren(root, "parent-1", ["call_1"])).get("call_1")?.state).toBe("running");
  });
});

describe("one read after another", () => {
  it("still knows a child whose launch and follow-up are past the inbox cap", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    const read = async () => (await readWith(reader, ["call_1"])).get("call_1");
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-12-22T00:00:57.000Z");
    writeReport(root, "parent-1", "c1", "m1", "need file list", "2026-12-22T00:01:18.000Z");
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2026-12-22T00:03:05.000Z");
    expect(await read()).toMatchObject({ state: "running" });

    writeNoise(root, "c1", "messages", 300);
    // The report was an answer to the launch, not to the follow-up.
    expect(await read()).toMatchObject({ childId: "c1", state: "running" });
    writeReport(root, "parent-1", "c1", "m2", "final review", "2026-12-22T00:07:23.000Z");
    expect(await read()).toMatchObject({ state: "reported", summary: "final review" });
  });

  it("still knows a child whose record is past the cap, and sees it killed", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    const read = async () => (await readWith(reader, ["call_1"])).get("call_1");
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1");
    expect(await read()).toMatchObject({ state: "running" });
    writeNoise(root, "parent-1", "subagents", 300);
    expect(await read()).toMatchObject({ state: "running" });
    writeSubagent(root, "parent-1", "c1", { state: "SUBAGENT_STATE_KILLED" });
    expect(await read()).toMatchObject({ state: "killed" });
  });

  it.each(["its record", "its inbox"])(
    "leaves out a running child once %s is gone, but not one that reported",
    async (gone) => {
      const root = makeRoot();
      const reader = readerOf(root);
      const read = async () => (await readWith(reader, ["call_1"])).get("call_1");
      writeSubagent(root, "parent-1", "c1");
      writeLaunchMessage(root, "parent-1", "c1", "call_1");
      expect(await read()).toMatchObject({ state: "running" });
      rmSync(
        gone === "its record"
          ? join(root, "brain", "parent-1", ".system_generated", "subagents", "c1.json")
          : join(root, "brain", "c1"),
        { recursive: true },
      );
      expect(await read()).toBeUndefined();
      writeReport(root, "parent-1", "c1", "m1", "done", "2026-12-22T00:07:23.000Z");
      expect(await read()).toMatchObject({ state: "reported", summary: "done" });
    },
  );

  it("reads only its own child's inbox once each launch has its child, a bounded number of files at a time", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    for (let index = 0; index < 40; index += 1) {
      writeSubagent(root, "parent-1", `c${index}`);
      writeLaunchMessage(root, "parent-1", `c${index}`, `call_${index}`);
    }
    writeNoise(root, "c7", "messages", 200);
    await readWith(reader, ["call_7"]);

    const { operations, most } = await filesDuring(async () => {
      expect((await readWith(reader, ["call_7"])).get("call_7")).toMatchObject({ childId: "c7" });
    });
    const listed = operations.filter(({ name }) => name === "readdir").map(({ path }) => path);
    expect(listed).toEqual([join(root, "brain", "c7", ".system_generated", "messages")]);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(64);
  });
});

describe("a reader of subagents that have ended", () => {
  const LAUNCHES = 60;
  const inboxOf = (root: string, conversation: string) =>
    join(root, "brain", conversation, ".system_generated", "messages");

  /** `LAUNCHES` subagents one after another, each with a report of `length`, and each forgotten once it is in. */
  async function manyEnded(length = 10_000) {
    const root = makeRoot();
    const reader = readerOf(root);
    const read = async (id: string) => (await readWith(reader, [id])).get(id);
    for (let index = 0; index < LAUNCHES; index += 1) {
      writeSubagent(root, "parent-1", `c${index}`);
      writeLaunchMessage(root, "parent-1", `c${index}`, `call_${index}`, "2026-11-20T22:00:00.000Z");
      writeReport(root, "parent-1", `c${index}`, `m${index}`, "x".repeat(length), "2026-11-20T22:01:00.000Z");
      expect(await read(`call_${index}`)).toMatchObject({ childId: `c${index}`, state: "reported" });
      reader.forget(`call_${index}`);
    }
    return { root, reader, read };
  }

  it("holds little more than their names", async () => {
    const LENGTH = 200_000;
    const before = heapInUse();
    const { reader } = await manyEnded(LENGTH);
    expect(heapInUse() - before).toBeLessThan((LAUNCHES * LENGTH) / 10);
    expect(reader.isSearching("call_0")).toBe(false);
  });

  it("finds the child of a new launch without reading their inboxes again", async () => {
    const { root, read } = await manyEnded();
    writeSubagent(root, "parent-1", "late");
    writeLaunchMessage(root, "parent-1", "late", "call_late", "2026-11-20T23:00:00.000Z");
    const { operations } = await filesDuring(async () => {
      expect(await read("call_late")).toMatchObject({ childId: "late", state: "running" });
    });
    const inboxes = operations.filter(
      ({ name, path }) => name === "readFile" && !path.startsWith(join(root, "brain", "parent-1")),
    );
    expect(inboxes.map(({ path }) => path)).toEqual([join(inboxOf(root, "late"), "launch-late-call_late.json")]);
  });

  it("finds one that is launched again, and what it reported before if asked", async () => {
    const { root, read } = await manyEnded();
    writeLaunchMessage(root, "parent-1", "c7", "call_again", "2026-11-20T23:00:00.000Z");
    expect(await read("call_again")).toMatchObject({ childId: "c7", state: "running" });
    writeReport(root, "parent-1", "c7", "m-again", "once more", "2026-11-20T23:01:00.000Z");
    expect(await read("call_again")).toMatchObject({ state: "reported", summary: "once more" });
    expect(await read("call_7")).toMatchObject({ childId: "c7", state: "reported", summary: "x".repeat(10_000) });
  });

  it("finds a launch that agy was still writing when its inbox was last looked through", async () => {
    const { root, read } = await manyEnded();
    const file = join(inboxOf(root, "c7"), "launch-c7-call_again.json");
    writeFileSync(file, '{"sender":"parent-1",');
    expect(await read("call_again")).toBeUndefined();
    writeLaunchMessage(root, "parent-1", "c7", "call_again", "2026-11-20T23:00:00.000Z");
    expect(await read("call_again")).toMatchObject({ childId: "c7", state: "running" });
    // It is followed: newer messages push its own out of the newest, and it is known all the same.
    writeNoise(root, "c7", "messages", 300);
    expect(await read("call_again")).toMatchObject({ childId: "c7", state: "running" });
  });

  it.each([1, 300])("finds one that is launched again just as one of its %i messages goes", async (messages) => {
    const { root, read } = await manyEnded();
    writeNoise(root, "c7", "messages", messages - 1);
    // Looked through, and let go of.
    expect(await read("call_none")).toBeUndefined();
    rmSync(join(inboxOf(root, "c7"), "launch-c7-call_7.json"));
    writeLaunchMessage(root, "parent-1", "c7", "call_again", "2026-11-20T23:00:00.000Z");
    expect(await read("call_again")).toMatchObject({ childId: "c7", state: "running" });
  });

  it("lets a read finish before it forgets what that read is about", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeReport(root, "parent-1", "c1", "m1", "done", "2026-11-20T22:01:00.000Z");
    const reading = readWith(reader, ["call_1"]);
    reader.forget("call_1");
    expect((await reading).get("call_1")).toMatchObject({ state: "reported", summary: "done" });
  });

  it("goes on with a child while another launch of it is followed", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    const read = async () => (await readWith(reader, ["call_1", "call_2"])).get("call_2");
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeLaunchMessage(root, "parent-1", "c1", "call_2", "2026-11-20T22:02:00.000Z");
    expect(await read()).toMatchObject({ state: "running" });
    reader.forget("call_1");
    // Its launch is past the cap by now, so only the reader still knows it.
    writeNoise(root, "c1", "messages", 300);
    expect((await readWith(reader, ["call_2"])).get("call_2")).toMatchObject({ childId: "c1", state: "running" });
  });
});

describe("an inbox with a long history", () => {
  const OLD = 1_000;
  /** `count` old messages of no subagent's in the parent's inbox. */
  function writeHistory(root: string, count: number): string {
    const inbox = join(root, "brain", "parent-1", ".system_generated", "messages");
    mkdirSync(inbox, { recursive: true });
    const old = new Date("2026-01-01T00:00:00Z");
    for (let index = 0; index < count; index += 1) {
      const file = join(inbox, `old-${index}.json`);
      writeFileSync(file, JSON.stringify({ sender: "someone-else", content: "noise" }));
      utimesSync(file, old, old);
    }
    return inbox;
  }

  it("costs each further scan what the newest messages do, however long it is", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    const read = async () => (await readWith(reader, ["call_1"])).get("call_1");
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeHistory(root, OLD);
    const first = await filesDuring(async () => expect(await read()).toMatchObject({ state: "running" }));
    expect(first.operations.length).toBeGreaterThan(OLD);

    const again = await filesDuring(async () => expect(await read()).toMatchObject({ state: "running" }));
    expect(again.operations.length).toBeLessThan(400);
    expect(again.operations.filter(({ name }) => name === "readFile").length).toBeLessThan(5);

    writeReport(root, "parent-1", "c1", "m1", "done", "2026-11-20T22:01:00.000Z");
    const after = await filesDuring(async () =>
      expect(await read()).toMatchObject({ state: "reported", summary: "done" }),
    );
    expect(after.operations.length).toBeLessThan(400);
  }, 20_000);

  it("reads a message again that was only half written, or has changed since", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    const read = async () => (await readWith(reader, ["call_1"])).get("call_1");
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    const inbox = writeHistory(root, 0);
    writeFileSync(join(inbox, "m1.json"), '{"sender":"c1","content":');
    expect(await read()).toMatchObject({ state: "running" });
    writeReport(root, "parent-1", "c1", "m1", "done", "2026-11-20T22:01:00.000Z");
    expect(await read()).toMatchObject({ state: "reported", summary: "done" });
    writeReport(root, "parent-1", "c1", "m1", "done after all", "2026-11-20T22:01:00.000Z");
    expect(await read()).toMatchObject({ state: "reported", summary: "done after all" });
  });

  /** A subagent that reported long before the newest `noise` messages came, and what one read after another finds of it. */
  function buriedReport(noise: number) {
    const root = makeRoot();
    const reader = readerOf(root);
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2020-01-01T10:00:00.000Z");
    writeReport(root, "parent-1", "c1", "m1", "done", "2020-01-01T10:01:00.000Z");
    writeNoise(root, "parent-1", "messages", noise);
    const read = async () => (await readWith(reader, ["call_1"])).get("call_1");
    return { root, read };
  }

  it("looks further back for a report at each read, a bounded number of messages at a time", async () => {
    const { read } = buriedReport(1_000);
    const states: Array<string | undefined> = [];
    for (let count = 0; count < 6; count += 1) {
      const { operations } = await filesDuring(async () => states.push((await read())?.state));
      expect(operations.filter(({ name }) => name === "readFile").length).toBeLessThan(520);
    }
    expect(states[0]).toBe("running");
    expect(states.at(-1)).toBe("reported");
    const { operations } = await filesDuring(read);
    expect(operations.filter(({ name }) => name === "readFile").length).toBeLessThan(5);
  });

  it("looks at each older message once for a subagent that goes on", async () => {
    const { root, read } = buriedReport(600);
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2020-01-01T10:02:00.000Z");
    for (let count = 0; count < 4; count += 1) expect(await read()).toMatchObject({ state: "running" });
    const { operations } = await filesDuring(read);
    expect(operations.filter(({ name }) => name === "readFile").length).toBeLessThan(5);
    writeReport(root, "parent-1", "c1", "m2", "done again", "2020-01-01T10:03:00.000Z");
    // Buried before it was ever seen, as the first was.
    const file = join(root, "brain", "parent-1", ".system_generated", "messages", "m2.json");
    const now = new Date();
    utimesSync(file, now, now);
    expect(await read()).toMatchObject({ state: "reported", summary: "done again" });
  });

  it("keeps a report it has seen, until the subagent is given more to do", async () => {
    const { root, read } = buriedReport(0);
    expect(await read()).toMatchObject({ state: "reported", summary: "done" });
    writeNoise(root, "parent-1", "messages", 300);
    const { operations } = await filesDuring(async () =>
      expect(await read()).toMatchObject({ state: "reported", summary: "done" }),
    );
    expect(operations.filter(({ path }) => path.endsWith("m1.json")).map(({ name }) => name)).toEqual(["lstat"]);
    writeFollowUpMessage(root, "parent-1", "c1", "call_msg", "2020-01-01T10:02:00.000Z");
    expect(await read()).toMatchObject({ state: "running" });
  });

  it("stops looking through a child's inbox at the first launch, when its files are to go", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    for (let index = 0; index < 500; index += 1) writeLaunchMessage(root, "parent-1", "c1", `call_${index}`);
    const { operations } = await filesDuring(async () => {
      expect(await listAgyChildIds(root, "parent-1")).toEqual({ launched: ["c1"], unconfirmed: [] });
    });
    expect(operations.length).toBeLessThan(100);
  });
});

describe("the ids of a session's subagents", () => {
  it("are all that is kept of records of any size", async () => {
    const RECORDS = 100;
    const SIZE = 500_000;
    const root = makeRoot();
    for (let index = 0; index < RECORDS; index += 1) {
      writeSubagent(root, "parent-1", `c${index}`, { role: "x".repeat(SIZE) });
      writeLaunchMessage(root, "parent-1", `c${index}`, "call_1");
    }
    const { result, held } = await heldDuring(() => listAgyChildIds(root, "parent-1"));
    expect(result.launched).toHaveLength(RECORDS);
    // Room for the few that are read at once, as text and as a record.
    expect(held).toBeLessThan((RECORDS * SIZE) / 2);
  });
});

describe("a launch that is not known yet", () => {
  const STEP = 256;
  const readsOf = (operations: Array<{ name: string; path: string }>) =>
    operations.filter(({ name }) => name === "readFile").map(({ path }) => path);

  /** Reads `call_1` again and again until it is found, and answers the files each read opened. */
  async function readUntilFound(
    root: string,
    reader = readerOf(root),
  ): Promise<{ child: AgyChildState; reads: string[][] }> {
    const reads: string[][] = [];
    for (let count = 0; count < 12; count += 1) {
      let child: AgyChildState | undefined;
      const { operations } = await filesDuring(async () => {
        child = (await readWith(reader, ["call_1"])).get("call_1");
      });
      reads.push(readsOf(operations));
      if (child) return { child, reads };
    }
    throw new Error("the launch was never found");
  }

  /** `count` subagents of parent-1's, launched long ago, whose records are `at` old or new. */
  function writeSiblings(root: string, count: number, at: Date): void {
    for (let index = 0; index < count; index += 1) {
      writeSubagent(root, "parent-1", `s${index}`);
      writeLaunchMessage(root, "parent-1", `s${index}`, `call_s${index}`, "2026-01-01T00:00:00.000Z");
      utimesSync(join(root, "brain", "parent-1", ".system_generated", "subagents", `s${index}.json`), at, at);
    }
  }

  const soon = () => new Date(Date.now() + 60_000);

  it.each([STEP, 1_000])(
    "is found under %i newer messages in the subagent's inbox, each read once and a part of them at a time",
    async (newer) => {
      const root = makeRoot();
      writeSubagent(root, "parent-1", "c1");
      writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
      writeNoise(root, "c1", "messages", newer);
      const { child, reads } = await readUntilFound(root);
      expect(child).toEqual({ childId: "c1", state: "running" });
      for (const files of reads) expect(files.length).toBeLessThan(2 * STEP + 5);
      const messages = reads.flat().filter((path) => path.includes("noise-"));
      expect(new Set(messages).size).toBe(messages.length);
    },
  );

  it("goes on looking where it was as more messages come", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeNoise(root, "c1", "messages", 1_000);
    for (let count = 0; count < 5; count += 1) {
      const { operations } = await filesDuring(() => readWith(reader, ["call_1"]));
      expect(operations.length).toBeLessThan(count === 0 ? 2_000 : 1_200);
      writeFollowUpMessage(root, "someone-else", "c1", `more-${count}`, "2026-11-20T22:00:00.000Z");
    }
    const found = await readWith(reader, ["call_1"]);
    expect(found.get("call_1")).toMatchObject({ childId: "c1", state: "running" });
  });

  it("is found when newer records have buried the subagent's own, a part of them at a time", async () => {
    const root = makeRoot();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeSiblings(root, 700, soon());
    const { child, reads } = await readUntilFound(root);
    expect(child).toEqual({ childId: "c1", state: "running" });
    // A record and a launch message of each of the newest, and as many files again of older ones.
    for (const files of reads) expect(files.length).toBeLessThan(3 * STEP + 10);
    const siblings = reads.flat().filter((path) => /s\d+\.json$/.test(path));
    expect(new Set(siblings).size).toBe(siblings.length);
  }, 20_000);

  it("is found when an old subagent, already looked at, is launched again", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    writeSiblings(root, 400, new Date("2026-01-01T00:00:00Z"));
    writeSubagent(root, "parent-1", "c0");
    writeLaunchMessage(root, "parent-1", "c0", "call_0", "2026-11-20T22:00:00.000Z");
    const read = async (id: string) => (await readWith(reader, [id])).get(id);
    for (let count = 0; count < 4; count += 1) expect(await read("call_1")).toBeUndefined();
    // Nothing is left that hasn't been read, so looking again costs a bounded number of listings.
    const again = await filesDuring(() => read("call_1"));
    expect(readsOf(again.operations)).toEqual([]);
    for (const old of ["s0", "s399"]) {
      writeLaunchMessage(root, "parent-1", old, `call_again_${old}`, "2026-11-20T23:00:00.000Z");
      let found: AgyChildState | undefined;
      for (let count = 0; count < 3 && !found; count += 1) found = await read(`call_again_${old}`);
      expect(found).toMatchObject({ childId: old, state: "running" });
    }
  }, 20_000);

  it("costs no more for a session with more old subagents, once they have been looked at", async () => {
    const costOf = async (old: number): Promise<number> => {
      const root = makeRoot();
      const reader = readerOf(root);
      writeSiblings(root, old, new Date("2026-01-01T00:00:00Z"));
      const read = () => readWith(reader, ["call_1"]);
      while (true) {
        await read();
        if (!reader.isSearching("call_1")) break;
      }
      return (await filesDuring(read)).operations.length;
    };
    expect(await costOf(1_100)).toBeLessThanOrEqual(await costOf(600));
  }, 30_000);
});

describe("the parent's inbox, with many subagents at once", () => {
  it("is kept once, not once for each of them", async () => {
    const RUNNING = 40;
    const MESSAGES = 2_000;
    const root = makeRoot();
    const reader = readerOf(root);
    const ids = Array.from({ length: RUNNING }, (_, index) => `call_${index}`);
    ids.forEach((id, index) => {
      writeSubagent(root, "parent-1", `c${index}`);
      writeLaunchMessage(root, "parent-1", `c${index}`, id, "2026-11-20T22:00:00.000Z");
    });
    writeNoise(root, "parent-1", "messages", MESSAGES);
    const before = heapInUse();
    expect((await readWith(reader, ids)).size).toBe(RUNNING);
    // Even one small object for each message of each subagent would come to more.
    expect(heapInUse() - before).toBeLessThan(RUNNING * MESSAGES * 50);
    expect(reader.isSearching("call_0")).toBe(false);
  });

  it("still gives a subagent found late what it reported before", async () => {
    const root = makeRoot();
    const reader = readerOf(root);
    const read = () => readWith(reader, ["call_1", "call_2"]);
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-11-20T22:00:00.000Z");
    writeReport(root, "parent-1", "c2", "m2", "done early", "2026-11-20T22:01:00.000Z");
    expect([...(await read()).keys()]).toEqual(["call_1"]);
    writeSubagent(root, "parent-1", "c2");
    writeLaunchMessage(root, "parent-1", "c2", "call_2", "2026-11-20T22:00:00.000Z");
    expect((await read()).get("call_2")).toMatchObject({ state: "reported", summary: "done early" });
  });
});

describe("the tracker of a session's subagents", () => {
  const CHECK_MS = 30_000;
  const LOST_MS = 120_000;
  beforeEach(fakeClock);

  interface Tracked {
    root: string;
    agents: AgySubagents;
    owner: { callbacks: object };
    updates: BackgroundAgentInfo[];
    /** What a held turn's check found, `ms` from now. */
    checkIn(ms: number): Promise<string | undefined>;
  }

  /** A held run with the subagent `c1`, which agy's files have shown to run. */
  async function seenRunning(): Promise<Tracked> {
    const root = makeRoot();
    const updates: BackgroundAgentInfo[] = [];
    const owner = { callbacks: { onBackgroundAgentUpdate: (info: BackgroundAgentInfo) => updates.push(info) } };
    const agents = createAgySubagents({
      root,
      sessionId: () => "parent-1",
      closed: () => false,
      current: () => owner,
      prompting: () => undefined,
    });
    agents.launched(owner, "call_1", { toolCallId: "call_1" });
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-12-22T00:00:57.000Z");
    await agents.refresh();
    return {
      root,
      agents,
      owner,
      updates,
      async checkIn(ms) {
        await advance(ms);
        return agents.checkHeld(owner, () => false);
      },
    };
  }

  it("sees the report of a subagent whose launch message is past the inbox cap", async () => {
    const { root, agents, owner, updates, checkIn } = await seenRunning();
    writeNoise(root, "c1", "messages", 300);
    expect(await checkIn(LOST_MS * 5)).toBeUndefined();
    expect(agents.running(owner)).toBe(true);
    writeReport(root, "parent-1", "c1", "m1", "done", "2026-12-22T00:10:00.000Z");
    await agents.refresh();
    expect(agents.running(owner)).toBe(false);
    expect(updates.at(-1)).toMatchObject({ status: "completed", summary: "done" });
  });

  it("ends a subagent whose report newer messages had buried before it was looked for", async () => {
    const root = makeRoot();
    const updates: BackgroundAgentInfo[] = [];
    const owner = { callbacks: { onBackgroundAgentUpdate: (info: BackgroundAgentInfo) => updates.push(info) } };
    const agents = createAgySubagents({
      root,
      sessionId: () => "parent-1",
      closed: () => false,
      current: () => owner,
      prompting: () => undefined,
    });
    agents.launched(owner, "call_1", { toolCallId: "call_1" });
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2020-01-01T10:00:00.000Z");
    writeReport(root, "parent-1", "c1", "m1", "done", "2020-01-01T10:01:00.000Z");
    writeNoise(root, "parent-1", "messages", 256);
    expect(await agents.checkHeld(owner, () => false)).toBeUndefined();
    await advance(LOST_MS);
    expect(await agents.checkHeld(owner, () => false)).toBe("ended");
    expect(updates.at(-1)).toMatchObject({ status: "completed", summary: "done" });
  });

  /** A held run whose launch `call_1` nobody has looked for yet. */
  function launchedOnly() {
    const root = makeRoot();
    const updates: BackgroundAgentInfo[] = [];
    const owner = { callbacks: { onBackgroundAgentUpdate: (info: BackgroundAgentInfo) => updates.push(info) } };
    const agents = createAgySubagents({
      root,
      sessionId: () => "parent-1",
      closed: () => false,
      current: () => owner,
      prompting: () => undefined,
    });
    agents.launched(owner, "call_1", { toolCallId: "call_1" });
    return { root, updates, owner, agents };
  }

  it("does not give up on a launch while older messages are left to look through", async () => {
    const { root, updates, owner, agents } = launchedOnly();
    writeSubagent(root, "parent-1", "c1");
    writeLaunchMessage(root, "parent-1", "c1", "call_1", "2026-12-22T00:00:57.000Z");
    writeNoise(root, "c1", "messages", 1_000);
    // Its prompt ran for long, and nobody looked meanwhile.
    await advance(LOST_MS * 5);
    for (let count = 0; count < 5; count += 1) {
      expect(await agents.checkHeld(owner, () => false)).toBeUndefined();
      await advance(CHECK_MS);
    }
    writeReport(root, "parent-1", "c1", "m1", "done", "2026-12-22T00:10:00.000Z");
    await agents.refresh();
    expect(updates.at(-1)).toMatchObject({ status: "completed", summary: "done" });
  });

  it("gives up on a launch that agy left no record of, once all older messages have been looked through", async () => {
    const { root, updates, owner, agents } = launchedOnly();
    writeSubagent(root, "parent-1", "c1");
    writeNoise(root, "c1", "messages", 1_000);
    await advance(LOST_MS);
    const found: Array<string | undefined> = [];
    for (let count = 0; count < 6 && !found.includes("lost"); count += 1) {
      found.push(await agents.checkHeld(owner, () => false));
      await advance(CHECK_MS);
    }
    expect(found.at(-1)).toBe("lost");
    expect(updates.at(-1)?.status).toBe("failed");
  });

  it("takes in reads that overlap in the order they were asked for", async () => {
    const { root, agents, owner, updates } = await seenRunning();
    writeReport(root, "parent-1", "c1", "m1", "done", "2026-12-22T00:10:00.000Z");
    const [held] = await Promise.all([agents.checkHeld(owner, () => false), agents.refresh()]);
    expect(held).toBeUndefined();
    expect(updates.at(-1)).toMatchObject({ status: "completed", summary: "done" });
  });

  it("looks through the inbox of one that has ended no more, once its run is over", async () => {
    const { root, agents, owner } = await seenRunning();
    writeReport(root, "parent-1", "c1", "m1", "done", "2026-12-22T00:10:00.000Z");
    await agents.refresh();
    agents.forget(owner);
    agents.launched(owner, "call_2", { toolCallId: "call_2" });
    writeSubagent(root, "parent-1", "c2");
    writeLaunchMessage(root, "parent-1", "c2", "call_2", "2026-12-22T00:11:00.000Z");
    const { operations } = await filesDuring(() => agents.refresh());
    const looked = operations
      .map(({ path }) => path)
      .filter((path) => path.endsWith(".json") && !path.startsWith(join(root, "brain", "parent-1")));
    expect(new Set(looked)).toEqual(
      new Set([join(root, "brain", "c2", ".system_generated", "messages", "launch-c2-call_2.json")]),
    );
  });

  it("gives up on a subagent whose records have been gone for two minutes", async () => {
    const { root, agents, owner, updates, checkIn } = await seenRunning();
    // It has run for longer than that already.
    expect(await checkIn(LOST_MS * 2)).toBeUndefined();
    rmSync(join(root, "brain"), { recursive: true });
    expect(await checkIn(CHECK_MS)).toBeUndefined();
    expect(await checkIn(LOST_MS - 1)).toBeUndefined();
    expect(agents.running(owner)).toBe(true);
    expect(await checkIn(1)).toBe("lost");
    expect(agents.running(owner)).toBe(false);
    expect(updates.at(-1)?.status).toBe("failed");
  });

  it("starts the two minutes again once the records can be read", async () => {
    const { root, agents, owner, checkIn } = await seenRunning();
    const record = join(root, "brain", "parent-1", ".system_generated", "subagents", "c1.json");
    rmSync(record);
    expect(await checkIn(CHECK_MS)).toBeUndefined();
    writeSubagent(root, "parent-1", "c1");
    expect(await checkIn(LOST_MS)).toBeUndefined();
    rmSync(record);
    expect(await checkIn(CHECK_MS)).toBeUndefined();
    expect(agents.running(owner)).toBe(true);
  });
});
