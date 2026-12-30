/** What becomes of a CLI that writes on and on without ending its line. */
import { describe, expect, it, vi } from "vitest";
import { createCodexAppServerSession, runCodex } from "../src/index.js";
import { startJsonRpcProcess } from "../src/jsonrpc-process.js";
import { fakeSpawn, makeFakeChild, type FakeChild } from "./helpers/fake-child.js";
import { fakeCodex } from "./helpers/fake-codex.js";

const MAX_CHARS = 10_000;

vi.mock("../src/text-stream.js", async (original) => {
  const { createLineSplitter, ...others } = await original<typeof import("../src/text-stream.js")>();
  return {
    ...others,
    createLineSplitter: (...[onLine, options]: Parameters<typeof createLineSplitter>) =>
      createLineSplitter(onLine, { ...options, maxChars: MAX_CHARS }),
  };
});

const writeOn = (child: FakeChild): void => {
  for (let chunk = 0; chunk < 11; chunk += 1) child.stdout.write("x".repeat(1_000));
};

describe("a line that never ends", () => {
  it("breaks a JSON-RPC conversation, and stops the process", async () => {
    const child = makeFakeChild({ exitOnKill: true });
    const { client, whenExited } = startJsonRpcProcess({
      cli: "agy",
      label: "agy acp",
      command: "agy",
      args: [],
      cwd: "/tmp",
      env: {},
      spawnFn: fakeSpawn(child),
    });
    const closed = vi.fn();
    client.onClose(closed);
    // A prompt has no timer: nothing else would ever end it.
    const prompt = client.request("session/prompt", {}, null).catch((error: unknown) => error);
    writeOn(child);
    const failure = await prompt;
    await whenExited;
    expect(failure).toBeInstanceOf(Error);
    expect(closed.mock.calls).toEqual([[failure]]);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("fails a Codex turn, and closes its session", async () => {
    const codex = fakeCodex({ onTurn: ({ child }) => writeOn(child) });
    const session = await createCodexAppServerSession({ cwd: "/tmp/project", spawnFn: codex.spawnFn });
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({ name: "CodexTurnError" });
    expect(session.closed).toBe(true);
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("fails an isolated Codex run, and stops the process", async () => {
    const child = makeFakeChild({ exitOnKill: true });
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child) });
    writeOn(child);
    await expect(run).rejects.toMatchObject({ name: "CodexTurnError", cause: expect.any(Error) });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });
});
