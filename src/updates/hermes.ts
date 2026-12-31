/** Hermes Agent's update check and apply. */
import {
  parseHermesInstall,
  parseHermesUpdateCheck,
  type HermesInstall,
  type HermesUpdateCheck,
} from "./hermes-install.js";
import { compareVersions, parseVersion } from "../semver.js";
import { nothingToInstall, refusal, status, unknownStatus } from "./results.js";
import { unfinished, unreadStatus, type ProviderUpdater, type UpdateCli, type UpdateTools } from "./shared.js";
import type { ProviderUpdateApplyResult, ProviderUpdateReason, ProviderUpdateStatus } from "./types.js";

/** How Hermes updates take: its own updater for git installs; Docker, Nix
 * and Termux installs belong to those managers. */
const HERMES_MANAGED_UPDATE: Readonly<Record<string, string>> = {
  docker: "docker pull nousresearch/hermes-agent:latest",
  apt: "apt upgrade hermes-agent",
  termux: "pkg upgrade hermes-agent",
  nix: "your Nix configuration",
  nixos: "your NixOS configuration",
  "home-manager": "your Home Manager configuration",
};

/** `hermes update --check`'s exit code for an install its package manager updates. */
const HERMES_MANAGED_EXIT = 2;

/** `hermes update --check` asks GitHub more than once, which can take 15 seconds to answer.
 * Hermes itself waits for up to a minute, longer than a host should be kept. */
const HERMES_CHECK_TIMEOUT_MS = 30_000;

/** What Hermes says of its install and its update. */
type Finding =
  /** `apply` answers `refused`, and a check gives `reason`. */
  | { refused: ProviderUpdateApplyResult; reason: Exclude<ProviderUpdateReason, "cli_not_found" | null> }
  /** Hermes decided what `hermes update` would do. `refused` when that is to go back. */
  | {
      refused: ProviderUpdateApplyResult | null;
      reason: null;
      decided: Exclude<HermesUpdateCheck, { state: "unknown" }>;
      output: string;
    };

export function createHermesUpdater(cli: UpdateCli, tools: UpdateTools): ProviderUpdater {
  const { executable, env } = cli;

  /** Hermes's version, from `hermes acp --version`'s bare number. */
  const probeVersion = () => tools.probeVersion(cli, ["acp", "--version"]);

  const probeUpdateCheck = () => tools.probe(executable, ["update", "--check"], env, HERMES_CHECK_TIMEOUT_MS);

  /** Asks Hermes about its install, then about its update, as far as it takes
   * to know whether its updater may run. A check and an apply both go by this. */
  async function find(): Promise<Finding> {
    const probe = await tools.probe(executable, ["--version"], env);
    if (probe.exitCode === null) return { reason: "check_failed", refused: unfinished("hermes", probe) };
    const install: HermesInstall = probe.ok ? parseHermesInstall(probe.output) : { kind: "unknown" };
    // An install method that can't be read is a failed check, not a known
    // install this service won't update.
    if (install.kind === "unknown") {
      return {
        reason: "check_failed",
        refused: refusal(
          "hermes",
          "install_method_unknown",
          "Could not tell how Hermes was installed, so its updater was not run.",
          probe.output,
        ),
      };
    }
    if (install.kind === "managed") {
      const how = HERMES_MANAGED_UPDATE[install.method] ?? "its package manager";
      return {
        reason: "unsupported_installation",
        refused: refusal(
          "hermes",
          "unsupported_installation",
          `Hermes was installed with ${install.method}; update it with ${how}.`,
          probe.output,
        ),
      };
    }
    // Hermes's own verdict decides whether its updater runs: one that can't
    // be read could hide a move back to an older release.
    const answer = await probeUpdateCheck();
    if (answer.exitCode === null) return { reason: "check_failed", refused: unfinished("hermes", answer) };
    if (answer.exitCode === HERMES_MANAGED_EXIT) {
      return {
        reason: "unsupported_installation",
        refused: refusal(
          "hermes",
          "unsupported_installation",
          "Hermes says this install is updated by its package manager, not `hermes update`.",
          answer.output,
        ),
      };
    }
    const { output } = answer;
    const decided = answer.ok ? parseHermesUpdateCheck(output) : { state: "unknown" as const };
    if (decided.state === "unknown") {
      return {
        reason: answer.ok ? "version_unavailable" : "check_failed",
        refused: refusal("hermes", null, "Could not read Hermes's update check, so its updater was not run.", output),
      };
    }
    const refused =
      decided.state === "ahead"
        ? refusal(
            "hermes",
            "unsupported_installation",
            `This Hermes checkout is newer than the ${decided.latest ? `v${decided.latest} ` : ""}release its channel selects, and \`hermes update\` would move it back, so it was not run.`,
            output,
          )
        : null;
    return { reason: null, refused, decided, output };
  }

  /** Hermes decides its own update target (its channel, or a hold for the
   * gateway runtime), so its `update --check` answer is the one reported. */
  async function check(checkedAt: string): Promise<ProviderUpdateStatus> {
    const [installed, found] = await Promise.all([probeVersion(), find()]);
    const checked = { provider: "hermes", checkedAt, canApply: found.refused === null } as const;
    if (!installed.ok) return unreadStatus(checked, installed);
    const { version } = installed;
    if (found.reason !== null) return unknownStatus(checked, found.reason, version);
    const { decided } = found;
    // A checkout past its channel's release has nothing to update to.
    const state = decided.state === "ahead" ? "current" : decided.state;
    return status(checked, {
      state,
      installedVersion: version.version,
      latestVersion: decided.latest ?? (state === "current" ? version.version : null),
      channel: decided.channel === "stable" ? "stable" : null,
      reason: null,
    });
  }

  /** `hermes update --yes` for a git install: Hermes moves to the target its
   * own check names and restarts its gateway, which ends running Hermes turns.
   * The version is read again afterwards, since it can exit 0 without moving. */
  async function apply(): Promise<ProviderUpdateApplyResult> {
    const found = await find();
    if (found.reason !== null) return found.refused;
    if (found.refused) return found.refused;
    const { decided, output } = found;
    // Nothing to install: running the updater would only restart the gateway.
    if (decided.state === "current") return nothingToInstall("hermes", output);
    return confirmed(await tools.runInstaller("hermes", executable, ["update", "--yes"], env), decided.latest);
  }

  /** A finished update's result, failed unless Hermes now reports `target` or later. */
  async function confirmed(
    upgraded: ProviderUpdateApplyResult,
    target: string | undefined,
  ): Promise<ProviderUpdateApplyResult> {
    const expected = target ? parseVersion(target) : null;
    if (expected) {
      return tools.confirmUpdate("Hermes", upgraded, probeVersion, (installed) =>
        compareVersions(installed, expected) >= 0 ? null : expected.version,
      );
    }
    if (!upgraded.ok) return upgraded;
    // A branch channel names no version: Hermes's own check must now say
    // there is nothing left to take.
    const again = await probeUpdateCheck();
    const { state } = again.ok ? parseHermesUpdateCheck(again.output) : { state: "unknown" };
    if (state === "current") return upgraded;
    if (state === "unknown")
      return {
        ...upgraded,
        ok: false,
        error: "Could not read Hermes's update check after `hermes update`, so whether it updated isn't known.",
      };
    return { ...upgraded, ok: false, error: "Hermes's update check still reports an update after `hermes update`." };
  }

  return { check, apply };
}
