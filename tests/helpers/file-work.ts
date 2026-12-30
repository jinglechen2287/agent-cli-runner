/**
 * The file operations a suite's code has under way, which `clock.ts` waits for
 * before it moves the clock on. A suite whose code reads or writes files while
 * its test moves the clock has this at its top, or a slow disk would fall
 * behind the clock:
 *
 *   vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));
 *
 * It gives the modules of that suite watched operations, and touches nobody
 * else's. Imports nothing, since it is loaded while they are.
 */

interface FileOperation {
  name: string;
  /** The operation's first argument, mostly the file's path. */
  path: string;
}

const underWay = new Set<FileOperation>();
const listeners = new Set<(operation: FileOperation) => void>();

/** The file operations that have not settled yet. Node's own list of active
 * requests can't tell: one leaves it before its promise settles. */
export const filesUnderWay = (): FileOperation[] => [...underWay];

/** `files`, a stand-in for node:fs/promises, with each operation watched while it runs. */
export function watchFiles<Files extends object>(files: Files): Files & { default: Files } {
  const watch =
    (name: string, operation: (...args: unknown[]) => unknown) =>
    (...args: unknown[]): unknown => {
      const result = operation(...args);
      if (!(result instanceof Promise)) return result;
      const started: FileOperation = { name, path: String(args[0]) };
      underWay.add(started);
      for (const hear of listeners) hear(started);
      const done = (): void => {
        underWay.delete(started);
      };
      result.then(done, done);
      return result;
    };
  const watched = Object.fromEntries(
    Object.entries(files).map(([name, value]) => [
      name,
      typeof value === "function" ? watch(name, value as (...args: unknown[]) => unknown) : value,
    ]),
  ) as Files;
  return { ...watched, default: watched };
}

/** The file operations `work` starts, and how many were under way at once at most. */
export async function filesDuring(
  work: () => Promise<unknown>,
): Promise<{ operations: FileOperation[]; most: number }> {
  const operations: FileOperation[] = [];
  let most = 0;
  const hear = (operation: FileOperation): void => {
    operations.push(operation);
    most = Math.max(most, underWay.size);
  };
  listeners.add(hear);
  try {
    await work();
  } finally {
    listeners.delete(hear);
  }
  return { operations, most };
}
