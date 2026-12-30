import { describe, expect, it } from "vitest";
import { rest } from "./helpers/clock.js";
import { filesDuring, filesUnderWay, watchFiles } from "./helpers/file-work.js";

describe("resting while files are read", () => {
  it("waits for a slow read, and for the one that read leads to", async () => {
    const done: string[] = [];
    const files = watchFiles({
      readFile: (path: string) =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            done.push(path);
            resolve();
          }, 20),
        ),
    });
    void files.readFile("one").then(() => files.readFile("two"));
    await rest();
    expect(done).toEqual(["one", "two"]);
  });

  it("gives up on one that never ends, and says which", async () => {
    let end!: () => void;
    const files = watchFiles({
      readFile: (_path: string) =>
        new Promise<void>((resolve) => {
          end = resolve;
        }),
    });
    const reading = files.readFile("/slow/disk.json");
    await expect(rest(30)).rejects.toThrow("readFile /slow/disk.json");
    end();
    await reading;
    expect(filesUnderWay()).toEqual([]);
  });

  it("counts what was started, and how much of it at once", async () => {
    const files = watchFiles({ lstat: async (path: string) => path });
    const { operations, most } = await filesDuring(async () => {
      await Promise.all([files.lstat("a"), files.lstat("b")]);
      await files.lstat("c");
    });
    expect(operations.map(({ path }) => path)).toEqual(["a", "b", "c"]);
    expect(most).toBe(2);
  });
});
