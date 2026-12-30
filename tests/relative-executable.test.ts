import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listAgyModels } from "../src/agy/models.js";
import { listGrokModels } from "../src/grok/models.js";
import { listHermesModels } from "../src/hermes/models.js";
import { createAgySession, createHermesSession, createOpencodeSession } from "../src/index.js";
import type { SpawnFn } from "../src/types.js";

const cwd = resolve("/tmp/project");

/** A spawn that records the command, then fails the start. */
function recorder() {
  const commands: string[] = [];
  const spawnFn: SpawnFn = (command) => {
    commands.push(command);
    throw new Error("not started");
  };
  return { commands, spawnFn };
}

// These start the CLI in a temp folder, where a path relative to the caller's folder leads nowhere.
describe("a relative executablePath", () => {
  it.each([
    [
      "an isolated agy session",
      (executablePath: string, spawnFn: SpawnFn) =>
        createAgySession({ cwd, executablePath, spawnFn, isolated: true, stepReader: null }),
    ],
    [
      "an isolated OpenCode session",
      (executablePath: string, spawnFn: SpawnFn) =>
        createOpencodeSession({ cwd, executablePath, spawnFn, isolated: true }),
    ],
    [
      "agy model discovery",
      (executablePath: string, spawnFn: SpawnFn) => listAgyModels({ cwd, executablePath, spawnFn }),
    ],
    [
      "an isolated Hermes session",
      (executablePath: string, spawnFn: SpawnFn) =>
        createHermesSession({ cwd, executablePath, spawnFn, isolated: true, profile: "bare" }),
    ],
    [
      "Hermes model discovery",
      (executablePath: string, spawnFn: SpawnFn) => listHermesModels({ cwd, executablePath, spawnFn }),
    ],
    [
      "Grok model discovery",
      (executablePath: string, spawnFn: SpawnFn) => listGrokModels({ cwd, executablePath, spawnFn }),
    ],
  ])("is found from the caller's folder by %s", async (_name, start) => {
    const relative = recorder();
    await expect(start("./bin/cli", relative.spawnFn)).rejects.toThrow("not started");
    expect(relative.commands).toEqual([resolve(cwd, "bin/cli")]);
    const bare = recorder();
    await expect(start("cli", bare.spawnFn)).rejects.toThrow("not started");
    expect(bare.commands).toEqual(["cli"]);
  });
});
