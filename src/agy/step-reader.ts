/** Reading agy's step log, the SQLite database it keeps for each session. */
import { pathToFileURL } from "node:url";
import { AGY_PLANNER_RESPONSE_STEP_TYPE, type AgyLastStep } from "./outcome.js";

/** The harness error text leads the payload; a Go stack trace follows it. */
const MAX_ERROR_PAYLOAD_BYTES = 16_384;

/** Reads agy's per-session step log, `conversations/<sid>.db`. It may answer at
 * once or with a promise. One that throws or rejects couldn't read the log. */
export interface AgyStepReader {
  /** The newest step index, or undefined when the log can't be read. */
  lastIndex(dbPath: string): number | undefined | Promise<number | undefined>;
  /** The newest step after `index`, or undefined when there is none. */
  lastStepAfter(dbPath: string, index: number): AgyLastStep | undefined | Promise<AgyLastStep | undefined>;
}

/** What a read of the log came to. */
export type StepRead<Found> = { kind: "found"; found: Found } | { kind: "none" } | { kind: "failed"; error: unknown };

/** An {@link AgyStepReader} that says apart whether a step is missing or the log couldn't be read. */
export interface StepLogReader {
  /** The newest step index: -1 in a log without steps. */
  lastIndex(dbPath: string): StepRead<number> | Promise<StepRead<number>>;
  lastStepAfter(dbPath: string, index: number): StepRead<AgyLastStep> | Promise<StepRead<AgyLastStep>>;
}

/** A reader of the host's. */
export function hostStepReader(reader: AgyStepReader): StepLogReader {
  const answer = async <Found>(
    read: () => Found | undefined | Promise<Found | undefined>,
  ): Promise<StepRead<Found>> => {
    try {
      const found = await read();
      return found === undefined ? { kind: "none" } : { kind: "found", found };
    } catch (error) {
      return { kind: "failed", error };
    }
  };
  return {
    lastIndex: (dbPath) => answer(() => reader.lastIndex(dbPath)),
    lastStepAfter: (dbPath, index) => answer(() => reader.lastStepAfter(dbPath, index)),
  };
}

interface SqliteStatement {
  get(...parameters: unknown[]): Record<string, unknown> | undefined;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteDatabase;
}

let sqliteModule: Promise<SqliteModule | undefined> | undefined;

/** `node:sqlite`, loaded once: available on Node 22.5+ and Bun. */
function loadSqlite(): Promise<SqliteModule | undefined> {
  sqliteModule ??= import("node:sqlite").then(
    (module) => module as unknown as SqliteModule,
    () => undefined,
  );
  return sqliteModule;
}

/** The default step reader, on `node:sqlite`, or undefined on a runtime
 * without it. */
export async function loadNodeSqliteStepReader(): Promise<NodeSqliteStepReader | undefined> {
  const sqlite = await loadSqlite();
  return sqlite && nodeSqliteStepReader(sqlite);
}

/** Open agy's step log to read. agy closes it between writes, and SQLite then
 * deletes its -wal and -shm files. An older SQLite (the system 3.43 Bun uses
 * on macOS) can't open such a WAL database read-only, since that needs the
 * -shm it may not create. Opened read-write, it makes them as agy does, and
 * takes SQLite's locks, so it sees a write agy starts meanwhile; the reader
 * still only reads. `mode=rw` opens only a log that exists, never makes one. */
function openStepLog(sqlite: SqliteModule, file: string): SqliteDatabase {
  try {
    return readyStepLog(new sqlite.DatabaseSync(file, { readOnly: true }));
  } catch {
    const uri = pathToFileURL(file);
    uri.searchParams.set("mode", "rw");
    return readyStepLog(new sqlite.DatabaseSync(uri.href, { readOnly: false }));
  }
}

/** A log opened for reading, which throws here if it can't be read: some
 * SQLite builds open lazily and fail only on the first statement. */
function readyStepLog(database: SqliteDatabase): SqliteDatabase {
  try {
    // Fail immediately on an exclusive lock instead of blocking the event loop;
    // callers retry asynchronously with abortable backoff.
    database.exec("PRAGMA busy_timeout = 0");
    database.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

/** A {@link StepLogReader} that answers at once. */
export interface NodeSqliteStepReader {
  lastIndex(dbPath: string): StepRead<number>;
  lastStepAfter(dbPath: string, index: number): StepRead<AgyLastStep>;
}

/** The step reader on a `node:sqlite` module. */
export function nodeSqliteStepReader(sqlite: SqliteModule): NodeSqliteStepReader {
  const withSteps = <Found>(file: string, read: (database: SqliteDatabase) => Found | undefined): StepRead<Found> => {
    let database: SqliteDatabase | undefined;
    try {
      database = openStepLog(sqlite, file);
      const hasSteps =
        database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== undefined;
      const found = hasSteps ? read(database) : undefined;
      return found === undefined ? { kind: "none" } : { kind: "found", found };
    } catch (error) {
      return { kind: "failed", error };
    } finally {
      database?.close();
    }
  };
  return {
    lastIndex: (file) =>
      withSteps(file, (database) => {
        const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
        return typeof index === "number" ? index : -1;
      }),
    lastStepAfter: (file, index) =>
      withSteps(file, (database) => {
        const row = database
          .prepare(
            `SELECT idx AS idx, step_type AS type, substr(step_payload, 1, ?) AS payload
           FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
          )
          .get(MAX_ERROR_PAYLOAD_BYTES, index);
        if (typeof row?.type !== "number") return undefined;
        const reachedModel =
          typeof row.idx === "number"
            ? database
                .prepare("SELECT 1 FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? LIMIT 1")
                .get(index, row.idx, AGY_PLANNER_RESPONSE_STEP_TYPE) !== undefined
            : database
                .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
                .get(index, AGY_PLANNER_RESPONSE_STEP_TYPE) !== undefined;
        return {
          ...(typeof row.idx === "number" ? { index: row.idx } : {}),
          type: row.type,
          payload: row.payload instanceof Uint8Array ? row.payload : null,
          reachedModel,
        };
      }),
  };
}
