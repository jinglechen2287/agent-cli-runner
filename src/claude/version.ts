/** Telling a Claude Code that is too old from one that failed. */
import { childEnv } from "../child-env.js";
import { ProviderTurnError } from "../errors.js";
import { execCli } from "../exec-cli.js";
import { withoutUndefined } from "../internal.js";
import { parseVersion, versionAtLeast } from "../semver.js";

/** The oldest Claude Code this library runs. One before it can't take its
 * settings over stdin, and exits as it starts. */
export const CLAUDE_MIN_VERSION = "2.1.327";

/** How long Claude Code may take to say its version. The turn that it failed waits for that. */
const VERSION_TIMEOUT_MS = 3_000;

export interface ClaudeCli {
  executablePath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Why a CLI exited that had yet to say anything: that it is too old, when it
 * is, else `exit` as it stands. Never rejects. */
export async function claudeStartFailure(
  exit: Error,
  { executablePath, cwd, env }: ClaudeCli,
  signal: AbortSignal,
): Promise<Error> {
  // Without an exit code of its own it was killed, or never ran.
  if (!(exit instanceof ProviderTurnError) || !exit.exitCode) return exit;
  try {
    const { stdout } = await execCli(executablePath, ["--version"], {
      cwd,
      env: childEnv("claude", env),
      timeoutMs: VERSION_TIMEOUT_MS,
      signal,
    });
    const version = parseVersion(stdout)?.version;
    if (!version || versionAtLeast(version, CLAUDE_MIN_VERSION)) return exit;
    return new ProviderTurnError(
      "claude",
      `Claude Code ${version} is not supported: this library needs Claude Code ${CLAUDE_MIN_VERSION} or newer (run \`claude update\`)`,
      {
        kind: "unsupported",
        code: "unsupported_version",
        ...withoutUndefined({ exitCode: exit.exitCode }),
        cause: exit,
      },
    );
  } catch {
    return exit;
  }
}
