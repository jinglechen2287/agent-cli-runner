/** What a provider update check or apply reports, and what a host may supply to run one. */
import type { AgyInstall } from "./agy-install.js";
import type { ClaudeInstall } from "./claude-install.js";
import type { CodexInstall } from "./codex-install.js";
import type { OpencodeInstall } from "./opencode-install.js";
import type { CliOptions } from "../cli-options.js";
import type { AgentProvider } from "../providers.js";

export type ProviderUpdateProvider = AgentProvider;

export type ProviderUpdateState = "current" | "update_available" | "not_installed" | "unknown";

export type ProviderUpdateReason =
  "cli_not_found" | "unsupported_installation" | "version_unavailable" | "check_failed" | null;

export interface ProviderUpdateStatus {
  provider: ProviderUpdateProvider;
  state: ProviderUpdateState;
  /** Whether `apply` would do anything for this install: run its updater, or
   * find that there is nothing to install. When false, it would refuse. Offer
   * an update when this is true and `state` is `update_available`. */
  canApply: boolean;
  installedVersion: string | null;
  latestVersion: string | null;
  /** The release channel the install follows, or null when the CLI names none. */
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
  /** Set for refusals and spawn/timeout failures, and for an installer that
   * exited 0 but left an older version in place; null for a plain nonzero exit,
   * where `output` already carries the installer's own explanation. */
  error: string | null;
  reason: ProviderUpdateApplyReason;
}

export interface ProviderUpdateService {
  check(provider: ProviderUpdateProvider): Promise<ProviderUpdateStatus>;
  checkAll(): Promise<ProviderUpdateStatus[]>;
  /** Run the provider's own updater. Never throws: every failure mode comes
   * back as a result so a host can render it. While one runs, asking again
   * answers with that one's result. */
  apply(provider: ProviderUpdateProvider): Promise<ProviderUpdateApplyResult>;
}

export interface ProviderUpdateServiceConfig {
  /** How each CLI is run. */
  clis?: Partial<Record<ProviderUpdateProvider, CliOptions>>;
  /** The environment for the commands of every CLI that has none of its own. Defaults to this process's. */
  env?: NodeJS.ProcessEnv;
}

export interface ProviderUpdateCommandOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** The command is an installer: however much it prints, it has to run to its
   * end. Of a long output the end is enough. */
  keepsEnd?: boolean;
}

export interface ProviderUpdateCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProviderUpdateFetchOptions {
  timeoutMs: number;
  /** Fires once the answer is of no use any more. */
  signal?: AbortSignal;
  /** The media type to ask `fetchText`'s server for, where one is much smaller than what it answers with otherwise. */
  accept?: string;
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
  /** The platform that installs are looked up on, that agy's release manifest
   * is for, and whose rules the commands' environment follows. Defaults to
   * this process's. */
  platform?: NodeJS.Platform;
  /** How the Claude Code at this path was installed. `doctorOutput` is null
   * when `claude doctor` has not run yet, could not be run, or failed. A check
   * and an update may each call this twice (once with null before doctor, then
   * with doctor's output); return `unknown` for null unless the path alone
   * settles the install. */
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
