/** What every provider's updater runs on: read-only probes, installers and release lookups. */
import { execCli } from "../exec-cli.js";
import { withoutUndefined } from "../internal.js";
import { isMissingExecutable } from "../process.js";
import { compareVersions, parseVersion, type ParsedSemver } from "../semver.js";
import { startDeadline } from "../timing.js";
import { createBrewQueue } from "./homebrew.js";
import type { AskedManager } from "./npm-global.js";
import { failureFromError, status, type Checked, type CommandStep } from "./results.js";
import type {
  ProviderUpdateApplyResult,
  ProviderUpdateCommandResult,
  ProviderUpdateFetchOptions,
  ProviderUpdateProvider,
  ProviderUpdateServiceDeps,
  ProviderUpdateStatus,
} from "./types.js";

const CHECK_TIMEOUT_MS = 5_000;
/** Installers download and unpack a whole release, so they need far longer than
 * the read-only checks — but still a ceiling, so a wedged installer cannot pin
 * a host's update state to "running" forever. */
const APPLY_TIMEOUT_MS = 10 * 60 * 1_000;

/** One provider's check and apply. */
export interface ProviderUpdater {
  check(checkedAt: string): Promise<ProviderUpdateStatus>;
  apply(): Promise<ProviderUpdateApplyResult>;
}

/** The CLI an updater works on, and the environment its commands run in. */
export interface UpdateCli {
  executable: string;
  env: NodeJS.ProcessEnv;
}

/** What a read-only command answered. Only `ok` output may be believed: a
 * failed command's proves nothing, whatever it prints. `exitCode` is null when
 * the command never started or was killed, and `step` is then what was run. */
export type Probe =
  | { ok: true; exitCode: 0; stdout: string; output: string }
  | { ok: false; exitCode: number; stdout: string; output: string }
  | { ok: false; exitCode: null; error: unknown; step: CommandStep };

/** The installed version, or why there is none and the probe that shows it. */
type VersionProbe =
  | { ok: true; version: ParsedSemver }
  | { ok: false; reason: "cli_not_found" | "check_failed" | "version_unavailable"; probe: Probe };

/** How long a lookup may take, and what gives up on it. */
type LookupOptions = Partial<ProviderUpdateFetchOptions>;

export type UpdateTools = ReturnType<typeof createUpdateTools>;

/** The tools one service's updaters share, brew queue included. */
export function createUpdateTools(
  deps: Pick<ProviderUpdateServiceDeps, "runCommand" | "fetchText" | "fetchRedirect">,
  now: () => Date,
) {
  const runCommand = deps.runCommand ?? execCli;
  const fetchText = deps.fetchText ?? defaultFetchText;
  const fetchRedirect = deps.fetchRedirect ?? defaultFetchRedirect;
  /** Runs brew work one at a time. Steps that must see the same Homebrew
   * metadata belong in one task. A task must not queue another: it would wait
   * for itself. */
  const brewQueue = createBrewQueue();

  async function probe(
    executable: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    timeoutMs = CHECK_TIMEOUT_MS,
  ): Promise<Probe> {
    try {
      const { stdout, stderr, exitCode } = await runCommand(executable, args, { env, timeoutMs });
      const output = combinedOutput(stdout, stderr);
      return exitCode === 0 ? { ok: true, exitCode, stdout, output } : { ok: false, exitCode, stdout, output };
    } catch (error) {
      return { ok: false, exitCode: null, error, step: { executable, args, timeoutMs } };
    }
  }

  /** The version a CLI says it is, from `--version` unless `args` names another command. */
  async function probeVersion(
    { executable, env }: UpdateCli,
    args: readonly string[] = ["--version"],
  ): Promise<VersionProbe> {
    const answer = await probe(executable, args, env);
    if (!answer.ok) {
      const missing = answer.exitCode === null && isMissingExecutable(answer.error);
      return { ok: false, reason: missing ? "cli_not_found" : "check_failed", probe: answer };
    }
    const version = parseVersion(answer.output);
    return version ? { ok: true, version } : { ok: false, reason: "version_unavailable", probe: answer };
  }

  /** Where the package manager on `env`'s PATH says its global packages are,
   * or null when it can't be asked. */
  async function globalFolder(manager: AskedManager, env: NodeJS.ProcessEnv): Promise<string | null> {
    const answer = await probe(manager, manager === "yarn" ? ["global", "dir"] : ["root", "-g"], env);
    return answer.ok ? answer.stdout.trim() || null : null;
  }

  /** `refused`, unless the CLI isn't there to be refused an update. */
  async function unlessMissing(cli: UpdateCli, refused: ProviderUpdateApplyResult): Promise<ProviderUpdateApplyResult> {
    const version = await probeVersion(cli);
    return (version.ok ? undefined : notInstalled(refused.provider, version.probe)) ?? refused;
  }

  /** Run one installer step with the long apply timeout, reporting a failure
   * under the command that actually ran. */
  async function runInstaller(
    provider: ProviderUpdateProvider,
    executable: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ): Promise<ProviderUpdateApplyResult> {
    let command: ProviderUpdateCommandResult;
    try {
      command = await runCommand(executable, args, { env, timeoutMs: APPLY_TIMEOUT_MS, keepsEnd: true });
    } catch (error) {
      return failureFromError(provider, { executable, args, timeoutMs: APPLY_TIMEOUT_MS }, error);
    }
    return {
      provider,
      ok: command.exitCode === 0,
      exitCode: command.exitCode,
      output: combinedOutput(command.stdout, command.stderr),
      error: null,
      reason: null,
    };
  }

  /** Upgrade a cask with its own prefix's brew. */
  const upgradeCask = (
    provider: ProviderUpdateProvider,
    install: { cask: string; brew: string },
    env: NodeJS.ProcessEnv,
  ) => brewQueue(() => runInstaller(provider, install.brew, ["upgrade", "--cask", install.cask], env));

  /** The installed version and the latest one, read side by side. Looking up the
   * latest is given up when there turns out to be no installed one to compare, or
   * once the caller calls `giveUp`. */
  async function versions(
    cli: UpdateCli,
    latest: (signal: AbortSignal) => Promise<ParsedSemver | null>,
  ): Promise<{ installed: VersionProbe; latest: Promise<ParsedSemver | null>; giveUp: () => void }> {
    const pointless = new AbortController();
    const looking = latest(pointless.signal);
    const installed = await probeVersion(cli);
    if (!installed.ok) pointless.abort();
    return { installed, latest: looking, giveUp: () => pointless.abort() };
  }

  /** A latest version from a URL, or null when the fetch or the parse fails. */
  async function latestFrom(
    url: string,
    parse: (text: string) => ParsedSemver | null,
    { signal, accept, timeoutMs = CHECK_TIMEOUT_MS }: LookupOptions = {},
  ): Promise<ParsedSemver | null> {
    try {
      return parse(await fetchText(url, { timeoutMs, ...withoutUndefined({ signal, accept }) }));
    } catch {
      return null;
    }
  }

  /** A latest version from where a URL redirects, or null when that can't be read. */
  async function latestFromRedirect(
    url: string,
    parse: (location: string) => ParsedSemver | null,
    { signal, timeoutMs = CHECK_TIMEOUT_MS }: LookupOptions = {},
  ): Promise<ParsedSemver | null> {
    try {
      const location = await fetchRedirect(url, { timeoutMs, ...withoutUndefined({ signal }) });
      return location ? parse(location) : null;
    } catch {
      return null;
    }
  }

  /** A finished update's result, failed when the CLI isn't where the update was
   * to take it: an updater can exit 0 without updating. `lacking` names the
   * version the CLI should have by now and doesn't, or null. */
  async function confirmUpdate(
    name: string,
    updated: ProviderUpdateApplyResult,
    readVersion: () => Promise<VersionProbe>,
    lacking: (installed: ParsedSemver) => string | null | Promise<string | null>,
  ): Promise<ProviderUpdateApplyResult> {
    if (!updated.ok) return updated;
    const after = await readVersion();
    if (!after.ok) return { ...updated, ok: false, error: `${name} reports no version after its update.` };
    const expected = await lacking(after.version);
    if (expected === null) return updated;
    return {
      ...updated,
      ok: false,
      error: `${name} still reports ${after.version.version} after updating to ${expected}.`,
    };
  }

  /** Run an updater that picks its own target, and confirm it did something:
   * the version moved, or `check` finds nothing newer. The check reads the
   * version once more, which finds one taken up only as the CLI was started. */
  async function updateToNewest(
    provider: ProviderUpdateProvider,
    name: string,
    cli: UpdateCli,
    update: () => Promise<ProviderUpdateApplyResult>,
    check: ProviderUpdater["check"],
  ): Promise<ProviderUpdateApplyResult> {
    const before = await probeVersion(cli);
    const gone = before.ok ? undefined : notInstalled(provider, before.probe);
    if (gone) return gone;
    return confirmUpdate(
      name,
      await update(),
      () => probeVersion(cli),
      async (installed) => {
        if (before.ok && compareVersions(before.version, installed) !== 0) return null;
        const { state, latestVersion } = await check(now().toISOString());
        return state === "update_available" ? latestVersion : null;
      },
    );
  }

  return {
    probe,
    probeVersion,
    versions,
    unlessMissing,
    globalFolder,
    runInstaller,
    brewQueue,
    upgradeCask,
    latestFrom,
    latestFromRedirect,
    confirmUpdate,
    updateToNewest,
  };
}

/** The status of a CLI whose version couldn't be read. */
export function unreadStatus(checked: Checked, { reason }: Extract<VersionProbe, { ok: false }>): ProviderUpdateStatus {
  return reason === "cli_not_found"
    ? status({ ...checked, canApply: false }, { state: "not_installed", reason })
    : status(checked, { state: "unknown", reason });
}

/** An apply's answer when a probe it can't do without never exited: the CLI
 * isn't there, or was stopped at its deadline. */
export function unfinished(
  provider: ProviderUpdateProvider,
  { step, error }: Extract<Probe, { exitCode: null }>,
): ProviderUpdateApplyResult {
  return failureFromError(provider, step, error);
}

/** An apply's answer when a probe shows that the CLI isn't there, or undefined
 * when it is. For an apply that can do without what the probe says. */
export function notInstalled(provider: ProviderUpdateProvider, probe: Probe): ProviderUpdateApplyResult | undefined {
  return probe.exitCode === null && isMissingExecutable(probe.error) ? unfinished(provider, probe) : undefined;
}

/** A resolver's answer, or `fallback` when it throws or rejects. */
export async function resolved<T>(resolve: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await resolve();
  } catch {
    return fallback;
  }
}

/** stdout, then stderr on a line of its own when there is any. */
function combinedOutput(stdout: string, stderr: string): string {
  return stderr ? `${stdout}\n${stderr}` : stdout;
}

/** Run `request` with a signal that aborts it after `timeoutMs`, or once `signal` fires. */
async function withDeadline<T>(
  { timeoutMs, signal }: ProviderUpdateFetchOptions,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = startDeadline(timeoutMs, signal);
  try {
    return await request(deadline.signal);
  } finally {
    deadline.dispose();
  }
}

function defaultFetchText(url: string, options: ProviderUpdateFetchOptions): Promise<string> {
  return withDeadline(options, async (signal) => {
    const response = await fetch(url, {
      signal,
      headers: { Accept: options.accept ?? "application/json, text/plain, */*;q=0.8" },
    });
    if (!response.ok) {
      throw new Error(`Provider update check returned HTTP ${response.status}`);
    }
    return await response.text();
  });
}

function defaultFetchRedirect(url: string, options: ProviderUpdateFetchOptions): Promise<string | null> {
  return withDeadline(options, async (signal) => {
    const response = await fetch(url, { method: "HEAD", redirect: "manual", signal });
    return response.headers.get("location");
  });
}
