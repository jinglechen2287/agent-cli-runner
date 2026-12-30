/** Commands that print more than is kept of their output. */
import { describe, expect, it } from "vitest";
import { execCli } from "../src/exec-cli.js";
import { createProviderUpdateService, type ProviderUpdateServiceDeps } from "../src/index.js";

/** Prints 1.2 million characters, and "done" at its end. */
const CHATTY = 'process.stdout.write("x".repeat(1_200_000), () => process.stdout.write("done", () => process.exit(0)))';
const options = { env: { ...process.env }, timeoutMs: 20_000 };

describe("a command that prints too much", () => {
  it("is stopped", async () => {
    await expect(execCli(process.execPath, ["-e", CHATTY], options)).rejects.toMatchObject({
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
  });

  it("runs to its end when that is what counts, and leaves the end of what it printed", async () => {
    const { stdout, exitCode } = await execCli(process.execPath, ["-e", CHATTY], { ...options, keepsEnd: true });
    expect(exitCode).toBe(0);
    expect(stdout).toHaveLength(1_000_000);
    expect(stdout.endsWith("done")).toBe(true);
  });

  it("isn't stopped when it is an updater", async () => {
    let updated = false;
    const runCommand: ProviderUpdateServiceDeps["runCommand"] = async (_executable, args, given) => {
      if (args[0] !== "update")
        return { stdout: updated ? "codex-cli 0.200.0" : "codex-cli 0.100.0", stderr: "", exitCode: 0 };
      const result = await execCli(process.execPath, ["-e", CHATTY], given);
      updated = true;
      return result;
    };
    const service = createProviderUpdateService(
      {},
      { runCommand, resolveCodexInstall: async () => ({ kind: "other" }) },
    );
    await expect(service.apply("codex")).resolves.toMatchObject({ ok: true });
  });
});
