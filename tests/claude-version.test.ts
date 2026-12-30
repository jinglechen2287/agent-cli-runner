import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { CLAUDE_MIN_VERSION } from "../src/claude/version.js";
import { createClaudeSession, runClaude } from "../src/index.js";

/** A CLI that exits as it starts, and does `version` when asked for that. */
async function exitingCli(version: string): Promise<{ cwd: string; executablePath: string }> {
  const cwd = await mkdtemp(join(tmpdir(), "claude-version-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const executablePath = join(cwd, "claude");
  await writeFile(
    executablePath,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then ${version}; exit; fi\necho "unknown option" >&2\nexit 1\n`,
  );
  await chmod(executablePath, 0o755);
  return { cwd, executablePath };
}

describe.skipIf(process.platform === "win32")("a Claude Code that exits before it says anything", () => {
  it("is named as too old when its version is", async () => {
    await expect(
      runClaude({ prompt: "go", ...(await exitingCli("echo '2.1.300 (Claude Code)'")) }),
    ).rejects.toMatchObject({
      name: "ProviderTurnError",
      provider: "claude",
      kind: "unsupported",
      code: "unsupported_version",
      exitCode: 1,
      message: expect.stringContaining("2.1.300"),
    });
  });

  it.each([
    ["is one that is supported", `echo '${CLAUDE_MIN_VERSION} (Claude Code)'`],
    ["does not say its version", "echo no"],
    ["fails at that too", "exit 1"],
  ])("just exited when it %s", async (_name, version) => {
    await expect(runClaude({ prompt: "go", ...(await exitingCli(version)) })).rejects.toMatchObject({
      code: "process_exited",
      exitCode: 1,
      message: expect.stringContaining("unknown option"),
    });
  });

  it("does not keep a session from closing while it is asked for its version", async () => {
    const cli = await exitingCli(`echo asked > "$0.asked"; exec sleep 20`);
    const session = await createClaudeSession(cli);
    const outcome = expect(session.runTurn({ prompt: "go" })).rejects.toMatchObject({ code: "session_closed" });
    await expect
      .poll(() =>
        access(`${cli.executablePath}.asked`).then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
    const closing = Date.now();
    await session.close();
    await outcome;
    expect(Date.now() - closing).toBeLessThan(2_000);
  });
});
