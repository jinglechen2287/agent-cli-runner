import { agyManifestUrl, parseAgyManifest, resolveAgyInstall, type AgyInstall } from "./agy-release.js";
import { resolveClaudeInstall, type ClaudeChannel, type ClaudeInstall } from "./claude-install.js";
import {
  CODEX_GITHUB_LATEST_URL,
  CODEX_NPM_LATEST_URL,
  parseCodexReleaseTag,
  resolveCodexInstall,
  type CodexInstall,
} from "./codex-install.js";
import { createBrewQueue, homebrewCaskApiUrl, homebrewFormulaApiUrl } from "./homebrew.js";
import { errorMessage, isRecord } from "./internal.js";
import {
  latestOpencode2,
  OPENCODE_NPM_URL,
  resolveOpencodeInstall,
  type OpencodeInstall,
} from "./opencode-install.js";
import { childEnv, execCli, isMissingExecutable } from "./process.js";
import type { AgentProvider } from "./providers.js";
import {
  parseHermesInstall,
  parseHermesUpdateCheck,
  parseHermesVersion,
  type HermesInstall,
} from "./hermes-install.js";

const CHECK_TIMEOUT_MS = 5_000;
// Doctor checks the whole installation, including network and database health.
const CODEX_DOCTOR_TIMEOUT_MS = 30_000;
/** Installers download and unpack a whole release, so they need far longer than
 * the read-only checks — but still a ceiling, so a wedged installer cannot pin
 * a host's update state to "running" forever. */
const APPLY_TIMEOUT_MS = 10 * 60 * 1_000;
const CLAUDE_RELEASE_BASE_URL = "https://downloads.claude.ai/claude-code-releases";
const CLAUDE_NPM_BASE_URL = "https://registry.npmjs.org/@anthropic-ai/claude-code";
const AGY_MANIFEST_TIMEOUT_MS = 10_000;

export type ProviderUpdateProvider = AgentProvider;

export type ProviderUpdateState =
  | "current"
  | "update_available"
  | "not_installed"
  | "unknown";

export type ProviderUpdateReason =
  | "cli_not_found"
  | "unsupported_installation"
  | "version_unavailable"
  | "check_failed"
  | null;

export interface ProviderUpdateStatus {
  provider: ProviderUpdateProvider;
  state: ProviderUpdateState;
  installedVersion: string | null;
  latestVersion: string | null;
  channel: "stable" | "latest" | null;
  checkedAt: string;
  reason: ProviderUpdateReason;
}

/** Why an update never reached the installer, or died before reporting.
 * `null` only means "no category applies" — it does not imply the installer
 * ran, since an unclassified spawn failure lands here too. Use
 * `exitCode !== null` to tell whether the installer actually decided. */
export type ProviderUpdateApplyReason =
  | "cli_not_found"
  | "unsupported_installation"
  /** The install method could not be read, so it was not safe to assume the
   * updater owns this binary — distinct from knowing it does not. */
  | "install_method_unknown"
  | "timed_out"
  | null;

export interface ProviderUpdateApplyResult {
  provider: ProviderUpdateProvider;
  ok: boolean;
  /** null when no process produced one — a refusal, a spawn failure, or a kill. */
  exitCode: number | null;
  /** Combined stdout + stderr, untrimmed; the caller decides how much to keep. */
  output: string;
  /** Set for refusals and spawn/timeout failures; null for a plain nonzero exit,
   * where `output` already carries the installer's own explanation. */
  error: string | null;
  reason: ProviderUpdateApplyReason;
}

export interface ProviderUpdateService {
  check(provider: ProviderUpdateProvider): Promise<ProviderUpdateStatus>;
  checkAll(): Promise<ProviderUpdateStatus[]>;
  /** Run the provider's own updater. Never throws: every failure mode comes
   * back as a result so a host can render it. */
  apply(provider: ProviderUpdateProvider): Promise<ProviderUpdateApplyResult>;
}

export interface ProviderUpdateServiceConfig {
  claudePath?: string;
  codexPath?: string;
  agyPath?: string;
  opencodePath?: string;
  hermesPath?: string;
  grokPath?: string;
  grokEnv?: NodeJS.ProcessEnv;
  env?: NodeJS.ProcessEnv;
}

export interface ProviderUpdateCommandOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface ProviderUpdateCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProviderUpdateFetchOptions {
  timeoutMs: number;
}

export interface ProviderUpdateServiceDeps {
  runCommand?: (
    executable: string,
    args: readonly string[],
    options: ProviderUpdateCommandOptions,
  ) => Promise<ProviderUpdateCommandResult>;
  fetchText?: (url: string, options: ProviderUpdateFetchOptions) => Promise<string>;
  /** Resolve a URL's redirect target without downloading its body (used for GitHub latest-release tags). */
  fetchRedirect?: (url: string, options: ProviderUpdateFetchOptions) => Promise<string | null>;
  now?: () => Date;
  /** How the Claude Code at this path was installed. `doctorOutput` is null
   * when `claude doctor` has not run yet or could not be run. A check may call
   * this twice (once with null before doctor, then with doctor's output);
   * return `unknown` for null unless the path alone settles the install. */
  resolveClaudeInstall?: (
    executable: string,
    env: NodeJS.ProcessEnv,
    doctorOutput: string | null,
  ) => Promise<ClaudeInstall>;
  /** How the Codex at this path was installed (Homebrew cask, standalone installer, npm/bun/pnpm global, or other). */
  resolveCodexInstall?: (executable: string, env: NodeJS.ProcessEnv) => Promise<CodexInstall>;
  /** How the agy at this path was installed. */
  resolveAgyInstall?: (executable: string, env: NodeJS.ProcessEnv) => Promise<AgyInstall>;
  /** How the OpenCode at this path was installed. */
  resolveOpencodeInstall?: (executable: string, env: NodeJS.ProcessEnv) => Promise<OpencodeInstall>;
}

/** How Hermes updates take: its own updater for git installs; Docker, Nix
 * and Termux installs belong to those managers. */
const HERMES_MANAGED_UPDATE: Readonly<Record<string, string>> = {
  docker: "docker pull nousresearch/hermes-agent:latest",
  apt: "pkg upgrade hermes-agent",
  nix: "your Nix configuration",
  nixos: "your NixOS configuration",
  "home-manager": "your Home Manager configuration",
};

export type { CodexInstall } from "./codex-install.js";

async function defaultFetchRedirect(
  url: string,
  options: ProviderUpdateFetchOptions,
): Promise<string | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(url, {
      method: "HEAD",
      redirect: "manual",
      signal: controller.signal,
    });
    return response.headers.get("location");
  } finally {
    clearTimeout(timeout);
  }
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  version: string;
}

async function defaultFetchText(
  url: string,
  options: ProviderUpdateFetchOptions,
): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "text/plain" },
    });
    if (!response.ok) {
      throw new Error(`Provider update check returned HTTP ${response.status}`);
    }
    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

function parseVersion(value: string): ParsedSemver | null {
  const match = value.match(
    /(?:^|[^\d])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=$|[^0-9A-Za-z.+-])/,
  );
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = match[4]?.split(".") ?? [];
  return {
    major,
    minor,
    patch,
    prerelease,
    version: `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join(".")}` : ""}`,
  };
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;
    const leftIsNumber = /^\d+$/.test(leftPart);
    const rightIsNumber = /^\d+$/.test(rightPart);
    if (leftIsNumber && rightIsNumber) {
      const normalizedLeft = leftPart.replace(/^0+(?=\d)/, "");
      const normalizedRight = rightPart.replace(/^0+(?=\d)/, "");
      // "01" and "1" differ as raw strings but are the same number; keep
      // comparing later identifiers instead of inventing an ordering.
      if (normalizedLeft === normalizedRight) continue;
      if (normalizedLeft.length !== normalizedRight.length) {
        return normalizedLeft.length < normalizedRight.length ? -1 : 1;
      }
      return normalizedLeft < normalizedRight ? -1 : 1;
    }
    if (leftIsNumber) return -1;
    if (rightIsNumber) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

function compareVersions(left: ParsedSemver, right: ParsedSemver): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

function formatTimeout(timeoutMs: number): string {
  if (timeoutMs % 60_000 === 0) {
    const minutes = timeoutMs / 60_000;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = timeoutMs / 1_000;
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** `execFile` reports a timeout by killing the child, which leaves `code`
 * undefined and `killed` true — so it rejects rather than resolving with an
 * exit status. Some platforms surface ETIMEDOUT instead. Exceeding `maxBuffer`
 * also kills the child, so that case has to be excluded explicitly or a chatty
 * installer gets reported as having run out of time. */
function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as Error & { killed?: unknown; code?: unknown };
  if (candidate.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return false;
  return candidate.killed === true || candidate.code === "ETIMEDOUT";
}

/** Whatever a child printed before it was killed. A hung installer's last
 * lines are the most useful thing it produced — "downloading… 47%" explains a
 * ten-minute timeout that the timeout message alone cannot — so `apply`
 * recovers them instead of reporting an empty log. */
function partialOutput(error: unknown): string {
  if (!(error instanceof Error)) return "";
  const { stdout, stderr } = error as Error & { stdout?: unknown; stderr?: unknown };
  return [stdout, stderr]
    .filter((stream): stream is string => typeof stream === "string" && stream !== "")
    .join("\n");
}

/** stdout, then stderr on a line of its own when there is any. */
function combinedOutput(stdout: string, stderr: string): string {
  return stderr ? `${stdout}\n${stderr}` : stdout;
}

/** A probe's outcome as data, for a probe whose failure matters only later. */
async function settle<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await promise };
  } catch {
    return { ok: false };
  }
}

/** A status, with what is not known left null. */
function status(
  provider: ProviderUpdateProvider,
  checkedAt: string,
  fields: Pick<ProviderUpdateStatus, "state" | "reason">
    & Partial<Pick<ProviderUpdateStatus, "installedVersion" | "latestVersion" | "channel">>,
): ProviderUpdateStatus {
  return {
    provider,
    state: fields.state,
    installedVersion: fields.installedVersion ?? null,
    latestVersion: fields.latestVersion ?? null,
    channel: fields.channel ?? null,
    checkedAt,
    reason: fields.reason,
  };
}

function unknownStatus(
  provider: ProviderUpdateProvider,
  checkedAt: string,
  reason: Exclude<ProviderUpdateReason, "cli_not_found" | null>,
  installedVersion: string | null = null,
): ProviderUpdateStatus {
  return status(provider, checkedAt, { state: "unknown", reason, installedVersion });
}

function statusFromVersions(input: {
  provider: ProviderUpdateProvider;
  installed: ParsedSemver;
  latest: ParsedSemver;
  channel: "stable" | "latest" | null;
  checkedAt: string;
}): ProviderUpdateStatus {
  return status(input.provider, input.checkedAt, {
    state: compareVersions(input.installed, input.latest) < 0
      ? "update_available"
      : "current",
    installedVersion: input.installed.version,
    latestVersion: input.latest.version,
    channel: input.channel,
    reason: null,
  });
}

/** What `codex doctor --json` says about updates: the latest version, and the
 * command `codex update` would run, which older builds don't report. */
function parseCodexDoctor(output: string): { latest: ParsedSemver | null; updateAction: string | null } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return { latest: null, updateAction: null };
  }
  if (!isRecord(parsed) || !isRecord(parsed.checks)) return { latest: null, updateAction: null };
  const updateCheck = parsed.checks["updates.status"];
  if (!isRecord(updateCheck) || !isRecord(updateCheck.details)) return { latest: null, updateAction: null };
  const latest = updateCheck.details["latest version"];
  const updateAction = updateCheck.details["update action"];
  return {
    latest: typeof latest === "string" ? parseVersion(latest) : null,
    updateAction: typeof updateAction === "string" ? updateAction : null,
  };
}

/** The `version` field of a JSON document, as the npm registry and Homebrew's cask API both answer. */
function jsonVersion(text: string): ParsedSemver | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return isRecord(parsed) && typeof parsed.version === "string" ? parseVersion(parsed.version) : null;
}

/** The stable version of a Homebrew formula document (`versions.stable`). */
function formulaVersion(text: string): ParsedSemver | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.versions)) return null;
  const stable = parsed.versions.stable;
  return typeof stable === "string" ? parseVersion(stable) : null;
}

/** The stable version `brew info --json=v2` reports for the first formula. */
function localFormulaVersion(text: string): ParsedSemver | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const formula = isRecord(parsed) && Array.isArray(parsed.formulae) ? parsed.formulae[0] : undefined;
  return isRecord(formula) ? formulaVersion(JSON.stringify(formula)) : null;
}

/** `brew info` reads local metadata, but brew is slow to start. */
const BREW_INFO_TIMEOUT_MS = 30_000;

/** The OpenCode major version this library drives. */
const OPENCODE_MAJOR = 2;

/** What Codex's doctor reports when it can't tell how it was installed, so `codex update` has nothing to run. */
const CODEX_UNKNOWN_UPDATE_ACTION = "manual or unknown";

export function createProviderUpdateService(
  config: ProviderUpdateServiceConfig = {},
  deps: ProviderUpdateServiceDeps = {},
): ProviderUpdateService {
  const runCommand = deps.runCommand ?? execCli;
  const fetchText = deps.fetchText ?? defaultFetchText;
  const fetchRedirect = deps.fetchRedirect ?? defaultFetchRedirect;
  const now = deps.now ?? (() => new Date());
  const baseEnv = config.env ?? process.env;
  const claudeInstall = deps.resolveClaudeInstall ?? resolveClaudeInstall;
  const codexInstall = deps.resolveCodexInstall ?? resolveCodexInstall;
  const agyInstall = deps.resolveAgyInstall ?? resolveAgyInstall;
  const opencodeInstall = deps.resolveOpencodeInstall ?? resolveOpencodeInstall;
  const brewQueue = createBrewQueue();

  /** A resolver's answer, or `fallback` when it throws or rejects. */
  async function resolved<T>(resolve: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await resolve();
    } catch {
      return fallback;
    }
  }

  /** A latest version from a URL, or null when the fetch or the parse fails. */
  async function latestFrom(
    url: string,
    parse: (text: string) => ParsedSemver | null,
    timeoutMs = CHECK_TIMEOUT_MS,
  ): Promise<ParsedSemver | null> {
    try {
      return parse(await fetchText(url, { timeoutMs }));
    } catch {
      return null;
    }
  }

  function latestClaude(
    install: Extract<ClaudeInstall, { kind: "native" | "npm" | "homebrew" }>,
    channel: ClaudeChannel,
  ): Promise<ParsedSemver | null> {
    switch (install.kind) {
      case "native":
        return latestFrom(`${CLAUDE_RELEASE_BASE_URL}/${channel}`, parseVersion);
      case "npm":
        return latestFrom(`${CLAUDE_NPM_BASE_URL}/${channel}`, jsonVersion);
      case "homebrew":
        return latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion);
    }
  }

  async function installedVersion(
    provider: ProviderUpdateProvider,
    executable: string,
    env: NodeJS.ProcessEnv,
    checkedAt: string,
  ): Promise<ParsedSemver | ProviderUpdateStatus> {
    let command: ProviderUpdateCommandResult;
    try {
      command = await runCommand(executable, ["--version"], {
        env,
        timeoutMs: CHECK_TIMEOUT_MS,
      });
    } catch (error) {
      if (isMissingExecutable(error)) {
        return status(provider, checkedAt, { state: "not_installed", reason: "cli_not_found" });
      }
      return unknownStatus(provider, checkedAt, "check_failed");
    }
    if (command.exitCode !== 0) return unknownStatus(provider, checkedAt, "check_failed");
    return parseVersion(combinedOutput(command.stdout, command.stderr))
      ?? unknownStatus(provider, checkedAt, "version_unavailable");
  }

  async function latestCodex(
    install: Exclude<CodexInstall, { kind: "other" }>,
  ): Promise<ParsedSemver | null> {
    switch (install.kind) {
      case "homebrew":
        return latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion);
      case "standalone":
        try {
          const location = await fetchRedirect(CODEX_GITHUB_LATEST_URL, { timeoutMs: CHECK_TIMEOUT_MS });
          const tag = location ? parseCodexReleaseTag(location) : null;
          return tag ? parseVersion(tag) : null;
        } catch {
          return null;
        }
      case "npm":
      case "bun":
      case "pnpm":
        return latestFrom(CODEX_NPM_LATEST_URL, jsonVersion);
    }
  }

  function compared(
    provider: ProviderUpdateProvider,
    installed: ParsedSemver,
    latest: ParsedSemver | null,
    channel: "stable" | "latest" | null,
    checkedAt: string,
  ): ProviderUpdateStatus {
    if (!latest) {
      return {
        ...unknownStatus(provider, checkedAt, "version_unavailable", installed.version),
        channel,
      };
    }
    return statusFromVersions({ provider, installed, latest, channel, checkedAt });
  }

  async function checkClaude(checkedAt: string): Promise<ProviderUpdateStatus> {
    const executable = executableFor("claude");
    const env = childEnv("claude", baseEnv);
    const fast = await resolved<ClaudeInstall>(() => claudeInstall(executable, env, null), { kind: "unknown" });
    if (fast.kind === "other") {
      const installed = await installedVersion("claude", executable, env, checkedAt);
      if ("state" in installed) return installed;
      return unknownStatus("claude", checkedAt, "unsupported_installation", installed.version);
    }
    if (fast.kind === "homebrew") {
      const installedPromise = installedVersion("claude", executable, env, checkedAt);
      const latestPromise = latestClaude(fast, fast.channel);
      const installed = await installedPromise;
      if ("state" in installed) return installed;
      return compared("claude", installed, await latestPromise, fast.channel, checkedAt);
    }
    // Independent spawns, so run them concurrently — serializing two CLI cold
    // starts roughly doubles every check's latency. The doctor result is only
    // consulted once --version confirms the CLI is installed. When the binary
    // sits in Claude's native versions folder, speculatively fetch the default
    // `latest` channel alongside doctor and await it only if doctor confirms.
    const speculativeLatest = fast.kind === "unknown" && fast.likelyNative === true;
    const prefetchedLatestPromise = speculativeLatest
      ? latestFrom(`${CLAUDE_RELEASE_BASE_URL}/latest`, parseVersion)
      : null;
    const [installed, doctorResult] = await Promise.all([
      installedVersion("claude", executable, env, checkedAt),
      settle(runCommand(executable, ["doctor"], { env, timeoutMs: CHECK_TIMEOUT_MS })),
    ]);
    if ("state" in installed) return installed;
    const doctorOutput = doctorResult.ok
      ? combinedOutput(doctorResult.value.stdout, doctorResult.value.stderr)
      : null;
    const install = await resolved<ClaudeInstall>(() => claudeInstall(executable, env, doctorOutput), { kind: "unknown" });
    if (install.kind === "unknown") {
      return unknownStatus("claude", checkedAt, "check_failed", installed.version);
    }
    // Another manager owns it; comparing it with any channel would offer an
    // update this service can't run.
    if (install.kind === "other") {
      return unknownStatus("claude", checkedAt, "unsupported_installation", installed.version);
    }
    const { channel } = install;
    if (!channel) {
      return unknownStatus("claude", checkedAt, "version_unavailable", installed.version);
    }
    const latest = install.kind === "native" && channel === "latest" && prefetchedLatestPromise
      ? await prefetchedLatestPromise
      : await latestClaude(install, channel);
    return compared("claude", installed, latest, channel, checkedAt);
  }

  async function checkCodex(checkedAt: string): Promise<ProviderUpdateStatus> {
    const executable = executableFor("codex");
    const env = childEnv("codex", baseEnv);
    const install = await resolved<CodexInstall>(() => codexInstall(executable, env), { kind: "other" });
    if (install.kind !== "other") {
      const installedPromise = installedVersion("codex", executable, env, checkedAt);
      const latestPromise = latestCodex(install);
      const installed = await installedPromise;
      if ("state" in installed) return installed;
      return compared("codex", installed, await latestPromise, null, checkedAt);
    }
    const [installed, doctorResult] = await Promise.all([
      installedVersion("codex", executable, env, checkedAt),
      settle(runCommand(executable, ["doctor", "--json"], { env, timeoutMs: CODEX_DOCTOR_TIMEOUT_MS })),
    ]);
    if ("state" in installed) return installed;
    if (!doctorResult.ok) {
      return unknownStatus("codex", checkedAt, "check_failed", installed.version);
    }
    const { latest, updateAction } = parseCodexDoctor(doctorResult.value.stdout);
    // `codex update` has nothing to run for an install Codex can't place.
    if (updateAction === CODEX_UNKNOWN_UPDATE_ACTION) {
      return unknownStatus("codex", checkedAt, "unsupported_installation", installed.version);
    }
    return compared("codex", installed, latest, null, checkedAt);
  }

  async function latestAgy(install: AgyInstall): Promise<ParsedSemver | null> {
    if (install.kind === "homebrew") {
      return latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion);
    }
    const url = agyManifestUrl();
    if (!url) return null;
    return latestFrom(url, (text) => {
      const version = parseAgyManifest(text);
      return version ? parseVersion(version) : null;
    }, AGY_MANIFEST_TIMEOUT_MS);
  }

  /** agy publishes one release line through its auto-updater manifest. A
   * Homebrew cask can lag that manifest, so a Homebrew install reads the cask's
   * own version instead, and is offered only what brew can install. */
  async function checkAgy(checkedAt: string): Promise<ProviderUpdateStatus> {
    const executable = executableFor("agy");
    const env = childEnv("agy", baseEnv);
    const install = await resolved<AgyInstall>(() => agyInstall(executable, env), { kind: "unknown" });
    // apply refuses an install it can't vouch for, so offering it an update would only fail. Windows installs can't be placed at all, so they keep the manifest comparison for their status.
    const unsupported = install.kind === "unknown" && process.platform !== "win32";
    const installedPromise = installedVersion("agy", executable, env, checkedAt);
    const latestPromise = unsupported ? null : latestAgy(install);
    const installed = await installedPromise;
    if ("state" in installed) return installed;
    if (unsupported) {
      return unknownStatus("agy", checkedAt, "unsupported_installation", installed.version);
    }
    return compared("agy", installed, await latestPromise!, null, checkedAt);
  }

  /** The newest OpenCode 2.x an install can take: the formula's version for
   * Homebrew, while it is still on major 2, else the npm registry's. */
  async function latestOpencode(install: Exclude<OpencodeInstall, { kind: "unknown" }>): Promise<ParsedSemver | null> {
    if (install.kind === "homebrew") {
      const latest = await latestFrom(homebrewFormulaApiUrl(install.formula), formulaVersion);
      return latest?.major === OPENCODE_MAJOR ? latest : null;
    }
    return latestFrom(OPENCODE_NPM_URL, (text) => {
      const version = latestOpencode2(text);
      return version ? parseVersion(version) : null;
    });
  }

  /** Only OpenCode 2.x from an install this service knows how to upgrade. */
  async function checkOpencode(checkedAt: string): Promise<ProviderUpdateStatus> {
    const executable = executableFor("opencode");
    const env = childEnv("opencode", baseEnv);
    const install = await resolved<OpencodeInstall>(() => opencodeInstall(executable, env), { kind: "unknown" });
    const installedPromise = installedVersion("opencode", executable, env, checkedAt);
    const latestPromise = install.kind === "unknown" ? null : latestOpencode(install);
    const installed = await installedPromise;
    if ("state" in installed) return installed;
    if (installed.major !== OPENCODE_MAJOR || install.kind === "unknown") {
      return unknownStatus("opencode", checkedAt, "unsupported_installation", installed.version);
    }
    return compared("opencode", installed, await latestPromise!, null, checkedAt);
  }

  /** Hermes's version, from `hermes acp --version`'s bare number. */
  async function hermesVersion(executable: string, env: NodeJS.ProcessEnv, checkedAt: string): Promise<ParsedSemver | ProviderUpdateStatus> {
    let command: ProviderUpdateCommandResult;
    try {
      command = await runCommand(executable, ["acp", "--version"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch (error) {
      if (isMissingExecutable(error)) return status("hermes", checkedAt, { state: "not_installed", reason: "cli_not_found" });
      return unknownStatus("hermes", checkedAt, "check_failed");
    }
    // A failed command's output proves nothing, whatever version it prints.
    if (command.exitCode !== 0) return unknownStatus("hermes", checkedAt, "check_failed");
    const version = parseHermesVersion(combinedOutput(command.stdout, command.stderr));
    return (version && parseVersion(version)) || unknownStatus("hermes", checkedAt, "version_unavailable");
  }

  async function hermesInstall(executable: string, env: NodeJS.ProcessEnv): Promise<HermesInstall> {
    try {
      const command = await runCommand(executable, ["--version"], { env, timeoutMs: CHECK_TIMEOUT_MS });
      if (command.exitCode !== 0) return { kind: "unknown" };
      return parseHermesInstall(combinedOutput(command.stdout, command.stderr));
    } catch {
      return { kind: "unknown" };
    }
  }

  /** Hermes decides its own update target (its channel, or a hold for the
   * gateway runtime), so its `update --check` answer is the one reported. */
  async function checkHermes(checkedAt: string): Promise<ProviderUpdateStatus> {
    const executable = executableFor("hermes");
    const env = childEnv("hermes", baseEnv);
    const installed = await hermesVersion(executable, env, checkedAt);
    if ("state" in installed) return installed;
    const install = await hermesInstall(executable, env);
    // An install method that can't be read is a failed check, not a known
    // install this service won't update.
    if (install.kind === "unknown") return unknownStatus("hermes", checkedAt, "check_failed", installed.version);
    if (install.kind !== "git") return unknownStatus("hermes", checkedAt, "unsupported_installation", installed.version);
    let command: ProviderUpdateCommandResult;
    try {
      command = await runCommand(executable, ["update", "--check"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch {
      return unknownStatus("hermes", checkedAt, "check_failed", installed.version);
    }
    if (command.exitCode === 2) return unknownStatus("hermes", checkedAt, "unsupported_installation", installed.version);
    if (command.exitCode !== 0) return unknownStatus("hermes", checkedAt, "check_failed", installed.version);
    const decided = parseHermesUpdateCheck(combinedOutput(command.stdout, command.stderr));
    if (decided.state === "unknown") return unknownStatus("hermes", checkedAt, "version_unavailable", installed.version);
    // A checkout past its channel's release has nothing to update to.
    const state = decided.state === "ahead" ? "current" : decided.state;
    return status("hermes", checkedAt, {
      state,
      installedVersion: installed.version,
      latestVersion: decided.latest ?? (state === "current" ? installed.version : null),
      channel: decided.channel === "stable" ? "stable" : null,
      reason: null,
    });
  }

  const check = async (provider: ProviderUpdateProvider): Promise<ProviderUpdateStatus> => {
    const checkedAt = now().toISOString();
    switch (provider) {
      case "claude":
        return checkClaude(checkedAt);
      case "codex":
        return checkCodex(checkedAt);
      case "agy":
        return checkAgy(checkedAt);
      case "opencode":
        return checkOpencode(checkedAt);
      case "grok": {
        const installed = await installedVersion(provider, executableFor(provider), childEnv(provider, config.grokEnv ?? baseEnv), checkedAt);
        if ("state" in installed) return installed;
        const latest = await latestFrom("https://x.ai/cli/unified/latest", parseVersion);
        return compared(provider, installed, latest, "stable", checkedAt);
      }
      case "hermes":
        return checkHermes(checkedAt);
    }
  };

  function executableFor(provider: ProviderUpdateProvider): string {
    switch (provider) {
      case "claude":
        return config.claudePath ?? "claude";
      case "codex":
        return config.codexPath ?? "codex";
      case "agy":
        return config.agyPath ?? "agy";
      case "opencode":
        return config.opencodePath ?? "opencode";
      case "hermes":
        return config.hermesPath ?? "hermes";
      case "grok":
        return config.grokPath ?? "grok";
    }
  }

  function refusal(
    provider: ProviderUpdateProvider,
    reason: Exclude<ProviderUpdateApplyReason, null>,
    error: string,
    output = "",
  ): ProviderUpdateApplyResult {
    return { provider, ok: false, exitCode: null, output, error, reason };
  }

  function failureFromError(
    provider: ProviderUpdateProvider,
    executable: string,
    /** The step that failed, so a timeout reports the deadline it actually
     * blew — the doctor probe and the installer run on very different clocks. */
    step: { args: string; timeoutMs: number },
    error: unknown,
  ): ProviderUpdateApplyResult {
    // A killed child has no exit status, so this is the only place its output
    // survives. Losing it here is what leaves a ten-minute timeout with nothing
    // to show but the deadline it blew.
    const output = partialOutput(error);
    if (isMissingExecutable(error)) {
      return refusal(provider, "cli_not_found", `${executable} was not found.`, output);
    }
    if (isTimeoutError(error)) {
      return refusal(
        provider,
        "timed_out",
        `${executable} ${step.args} timed out after ${formatTimeout(step.timeoutMs)}.`,
        output,
      );
    }
    return {
      provider,
      ok: false,
      exitCode: null,
      output,
      error: errorMessage(error),
      reason: null,
    };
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
      command = await runCommand(executable, args, { env, timeoutMs: APPLY_TIMEOUT_MS });
    } catch (error) {
      return failureFromError(
        provider,
        executable,
        { args: args.join(" "), timeoutMs: APPLY_TIMEOUT_MS },
        error,
      );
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

  /** Upgrade a cask with its own prefix's brew, one brew run at a time. */
  const upgradeCask = (
    provider: ProviderUpdateProvider,
    install: { cask: string; brew: string },
    env: NodeJS.ProcessEnv,
  ) => brewQueue(() => runInstaller(provider, install.brew, ["upgrade", "--cask", install.cask], env));

  /** Native and npm installs go to `claude update`, which runs npm itself for
   * npm. A cask Claude publishes is upgraded with brew, since `claude update`
   * only prints advice for one. Anything else belongs to a manager this
   * service doesn't drive, and is refused before anything runs. */
  async function applyClaude(executable: string, env: NodeJS.ProcessEnv): Promise<ProviderUpdateApplyResult> {
    let doctorOutput: string | null = null;
    let doctorError: { error: unknown } | null = null;
    try {
      const doctor = await runCommand(executable, ["doctor"], { env, timeoutMs: CHECK_TIMEOUT_MS });
      doctorOutput = combinedOutput(doctor.stdout, doctor.stderr);
    } catch (error) {
      doctorError = { error };
    }
    const install = await resolved<ClaudeInstall>(() => claudeInstall(executable, env, doctorOutput), { kind: "unknown" });
    // The transcript is kept on every refusal: when the parse fails, the
    // output that failed to parse is the one artifact that explains why.
    const output = doctorOutput ?? "";
    switch (install.kind) {
      case "unknown":
        if (doctorError) {
          return failureFromError(
            "claude",
            executable,
            { args: "doctor", timeoutMs: CHECK_TIMEOUT_MS },
            doctorError.error,
          );
        }
        // Not a fact about the install: claiming a package manager when
        // doctor was simply unreadable would send the user off to one that
        // may not own this binary at all.
        return refusal(
          "claude",
          "install_method_unknown",
          "Could not read how Claude Code was installed, so the updater was not run.",
          output,
        );
      case "other":
        return refusal(
          "claude",
          "unsupported_installation",
          install.manager === "development"
            ? "This is a development build of Claude Code, which can't be updated."
            : `Claude Code was installed with ${install.manager}; update it with that package manager.`,
          output,
        );
      case "homebrew":
        return upgradeCask("claude", install, env);
      case "native":
      case "npm":
        return runInstaller("claude", executable, ["update"], env);
    }
  }

  async function applyAgy(executable: string, env: NodeJS.ProcessEnv): Promise<ProviderUpdateApplyResult> {
    const install = await resolved<AgyInstall>(() => agyInstall(executable, env), { kind: "unknown" });
    switch (install.kind) {
      case "homebrew":
        return upgradeCask("agy", install, env);
      case "native":
        return runInstaller("agy", executable, ["update"], env);
      case "unknown":
        return refusal(
          "agy",
          "install_method_unknown",
          "Could not tell how agy was installed, so its updater was not run.",
        );
    }
  }

  /** OpenCode's own upgrader, pinned to the newest 2.x release and told the
   * install's method, so it can't move to another major or the wrong copy.
   * Homebrew installs go through the brew that owns them, refused unless
   * brew's own metadata is on 2.x, and run without refreshing it. The version
   * is read again afterwards, since an upgrader can exit 0 without upgrading. */
  async function applyOpencode(executable: string, env: NodeJS.ProcessEnv): Promise<ProviderUpdateApplyResult> {
    let command: ProviderUpdateCommandResult;
    try {
      command = await runCommand(executable, ["--version"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch (error) {
      return failureFromError("opencode", executable, { args: "--version", timeoutMs: CHECK_TIMEOUT_MS }, error);
    }
    const installed = parseVersion(combinedOutput(command.stdout, command.stderr));
    if (!installed || installed.major !== OPENCODE_MAJOR) {
      return refusal(
        "opencode",
        "unsupported_installation",
        `This is OpenCode ${installed?.version ?? "of an unknown version"}; this library updates OpenCode 2.x. Install it with \`npm install -g @opencode/cli\`.`,
      );
    }
    const install = await resolved<OpencodeInstall>(() => opencodeInstall(executable, env), { kind: "unknown" });
    if (install.kind === "unknown") {
      return refusal("opencode", "install_method_unknown", "Could not tell how OpenCode was installed, so its updater was not run.");
    }
    let upgraded: ProviderUpdateApplyResult;
    let expected: ParsedSemver;
    if (install.kind === "homebrew") {
      // brew upgrades to the version in its own metadata, which can differ
      // from the formula API: read that, and keep brew from refreshing it.
      let local: ParsedSemver | null = null;
      try {
        const info = await runCommand(install.brew, ["info", "--json=v2", install.formula], { env, timeoutMs: BREW_INFO_TIMEOUT_MS });
        local = localFormulaVersion(info.stdout);
      } catch (error) {
        return failureFromError("opencode", install.brew, { args: "info", timeoutMs: BREW_INFO_TIMEOUT_MS }, error);
      }
      if (!local || local.major !== OPENCODE_MAJOR) {
        return refusal(
          "opencode",
          "unsupported_installation",
          `brew would install OpenCode ${local?.version ?? "of an unknown version"}; this library updates OpenCode 2.x only.`,
        );
      }
      expected = local;
      const brewEnv = { ...env, HOMEBREW_NO_AUTO_UPDATE: "1" };
      upgraded = await brewQueue(() => runInstaller("opencode", install.brew, ["upgrade", install.formula], brewEnv));
    } else {
      const target = await latestOpencode(install);
      if (!target) {
        return { provider: "opencode", ok: false, exitCode: null, output: "", error: "Could not read the newest OpenCode 2.x release.", reason: null };
      }
      // OpenCode's upgrader takes an older version too: never move back.
      if (compareVersions(installed, target) >= 0) {
        return {
          provider: "opencode",
          ok: true,
          exitCode: null,
          output: `OpenCode ${installed.version} is already at or past ${target.version}.`,
          error: null,
          reason: null,
        };
      }
      expected = target;
      upgraded = await runInstaller("opencode", executable, ["upgrade", target.version, "--method", install.kind], env);
    }
    if (!upgraded.ok) return upgraded;
    const after = await installedVersion("opencode", executable, env, now().toISOString());
    if ("state" in after || compareVersions(after, expected) !== 0) {
      const seen = "state" in after ? "no version" : after.version;
      return { ...upgraded, ok: false, error: `OpenCode still reports ${seen} after upgrading to ${expected.version}.` };
    }
    return upgraded;
  }

  /** `hermes update --yes` for a git install: Hermes moves to the target its
   * own check names and restarts its gateway, which ends running Hermes turns.
   * The version is read again afterwards, since it can exit 0 without moving. */
  async function applyHermes(executable: string, env: NodeJS.ProcessEnv): Promise<ProviderUpdateApplyResult> {
    let probe: ProviderUpdateCommandResult;
    try {
      probe = await runCommand(executable, ["--version"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch (error) {
      return failureFromError("hermes", executable, { args: "--version", timeoutMs: CHECK_TIMEOUT_MS }, error);
    }
    const install: HermesInstall = probe.exitCode === 0 ? parseHermesInstall(combinedOutput(probe.stdout, probe.stderr)) : { kind: "unknown" };
    if (install.kind === "unknown") {
      return refusal("hermes", "install_method_unknown", "Could not tell how Hermes was installed, so its updater was not run.");
    }
    if (install.kind === "managed") {
      const how = HERMES_MANAGED_UPDATE[install.method] ?? "its package manager";
      return refusal("hermes", "unsupported_installation", `Hermes was installed with ${install.method}; update it with ${how}.`);
    }
    // Hermes's own verdict decides whether its updater runs: one that can't
    // be read could hide a move back to an older release.
    let decided: ProviderUpdateCommandResult;
    try {
      decided = await runCommand(executable, ["update", "--check"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch (error) {
      return failureFromError("hermes", executable, { args: "update --check", timeoutMs: CHECK_TIMEOUT_MS }, error);
    }
    const checkOutput = combinedOutput(decided.stdout, decided.stderr);
    if (decided.exitCode === 2) {
      return refusal("hermes", "unsupported_installation", "Hermes says this install is updated by its package manager, not `hermes update`.", checkOutput);
    }
    const parsed = decided.exitCode === 0 ? parseHermesUpdateCheck(checkOutput) : { state: "unknown" as const };
    if (parsed.state === "unknown") {
      return {
        provider: "hermes",
        ok: false,
        exitCode: decided.exitCode,
        output: checkOutput,
        error: "Could not read Hermes's update check, so its updater was not run.",
        reason: null,
      };
    }
    if (parsed.state === "ahead") {
      return refusal(
        "hermes",
        "unsupported_installation",
        `This Hermes checkout is newer than the ${parsed.latest ? `v${parsed.latest} ` : ""}release its channel selects, and \`hermes update\` would move it back, so it was not run.`,
        checkOutput,
      );
    }
    // Nothing to install: running the updater would only restart the gateway.
    if (parsed.state === "current") {
      return { provider: "hermes", ok: true, exitCode: null, output: checkOutput, error: null, reason: null };
    }
    const target = parsed.latest;
    const upgraded = await runInstaller("hermes", executable, ["update", "--yes"], env);
    if (!upgraded.ok) return upgraded;
    if (!target) {
      // A branch channel names no version: Hermes's own check must now say
      // there is nothing left to take.
      try {
        const again = await runCommand(executable, ["update", "--check"], { env, timeoutMs: CHECK_TIMEOUT_MS });
        if (again.exitCode === 0 && parseHermesUpdateCheck(combinedOutput(again.stdout, again.stderr)).state === "current") return upgraded;
      } catch {
        // Falls through to the failure below.
      }
      return { ...upgraded, ok: false, error: "Hermes's update check still reports an update after `hermes update`." };
    }
    const after = await hermesVersion(executable, env, now().toISOString());
    const expected = parseVersion(target);
    if ("state" in after || !expected || compareVersions(after, expected) < 0) {
      const seen = "state" in after ? "no version" : after.version;
      return { ...upgraded, ok: false, error: `Hermes still reports ${seen} after updating to ${target}.` };
    }
    return upgraded;
  }

  /** `codex update` runs whatever its own install needs: npm, bun, pnpm or
   * the standalone installer. A cask is upgraded with the brew that owns it
   * instead, so a different brew earlier on PATH can't upgrade its own copy
   * and report success, and the brew queue holds until brew itself exits. */
  async function applyCodex(executable: string, env: NodeJS.ProcessEnv): Promise<ProviderUpdateApplyResult> {
    const install = await resolved<CodexInstall>(() => codexInstall(executable, env), { kind: "other" });
    return install.kind === "homebrew"
      ? upgradeCask("codex", install, env)
      : runInstaller("codex", executable, ["update"], env);
  }

  const apply = async (
    provider: ProviderUpdateProvider,
  ): Promise<ProviderUpdateApplyResult> => {
    const executable = executableFor(provider);
    const env = childEnv(provider, baseEnv);
    switch (provider) {
      case "claude":
        return applyClaude(executable, env);
      case "codex":
        return applyCodex(executable, env);
      case "agy":
        return applyAgy(executable, env);
      case "opencode":
        return applyOpencode(executable, env);
      case "hermes":
        return applyHermes(executable, env);
      case "grok":
        return refusal(provider, "unsupported_installation", "Update Grok through its installer.");
    }
  };

  return {
    check,
    checkAll: () => Promise.all([
      check("claude"),
      check("codex"),
      check("agy"),
      check("opencode"),
      check("hermes"),
      check("grok"),
    ]),
    apply,
  };
}
