/** OpenCode's update check and apply. */
import { homebrewFormulaApiUrl, type HomebrewFormula } from "./homebrew.js";
import { isRecord, withoutUndefined } from "../internal.js";
import { OPENCODE_MAJOR } from "../opencode/config.js";
import { latestOpencode2, OPENCODE_NPM_URL, type OpencodeInstall } from "./opencode-install.js";
import { compareVersions, parseVersion, type ParsedSemver } from "../semver.js";
import { comparedStatus, nothingToInstall, refusal, unknownStatus } from "./results.js";
import { parseJsonRecord } from "./json.js";
import {
  resolved,
  unfinished,
  unreadStatus,
  type ProviderUpdater,
  type UpdateCli,
  type UpdateTools,
} from "./shared.js";
import type { ProviderUpdateApplyResult, ProviderUpdateServiceDeps, ProviderUpdateStatus } from "./types.js";

/** `brew info` reads local metadata, but brew is slow to start. */
const BREW_INFO_TIMEOUT_MS = 30_000;

/** The stable version of a Homebrew formula document (`versions.stable`). */
function formulaVersion(formula: unknown): ParsedSemver | null {
  if (!isRecord(formula) || !isRecord(formula.versions)) return null;
  const { stable } = formula.versions;
  return typeof stable === "string" ? parseVersion(stable) : null;
}

/** The stable version `brew info --json=v2` reports for the first formula. */
function localFormulaVersion(text: string): ParsedSemver | null {
  const formulae = parseJsonRecord(text)?.formulae;
  return Array.isArray(formulae) ? formulaVersion(formulae[0]) : null;
}

export function createOpencodeUpdater(
  cli: UpdateCli,
  tools: UpdateTools,
  resolveInstall: NonNullable<ProviderUpdateServiceDeps["resolveOpencodeInstall"]>,
): ProviderUpdater {
  const { executable, env } = cli;

  const readInstall = () => resolved<OpencodeInstall>(() => resolveInstall(executable, env), { kind: "unknown" });

  /** What an install would be upgraded to: the formula's version for Homebrew,
   * whichever major that is on, else the newest 2.x in the npm registry. */
  async function latest(install: OpencodeInstall, signal?: AbortSignal): Promise<ParsedSemver | null> {
    if (install.kind === "unknown") return null;
    const options = withoutUndefined({ signal });
    if (install.kind === "homebrew") {
      return tools.latestFrom(
        homebrewFormulaApiUrl(install.formula),
        (text) => formulaVersion(parseJsonRecord(text)),
        options,
      );
    }
    return tools.latestFrom(
      OPENCODE_NPM_URL,
      (text) => {
        const version = latestOpencode2(text);
        return version ? parseVersion(version) : null;
        // Names every release without its package.json, which adds up to megabytes.
      },
      { ...options, accept: "application/vnd.npm.install-v1+json" },
    );
  }

  /** Only OpenCode 2.x from an install this service knows how to upgrade. */
  async function check(checkedAt: string): Promise<ProviderUpdateStatus> {
    const install = await readInstall();
    const { installed, latest: looking, giveUp } = await tools.versions(cli, (signal) => latest(install, signal));
    const checked = (canApply: boolean) => ({ provider: "opencode", checkedAt, canApply }) as const;
    // apply needs the version too, to know that this is a 2.x and not to move it back.
    if (!installed.ok) return unreadStatus(checked(false), installed);
    if (installed.version.major !== OPENCODE_MAJOR || install.kind === "unknown") {
      giveUp();
      return unknownStatus(checked(false), "unsupported_installation", installed.version);
    }
    const newest = await looking;
    const inMajor = newest?.major === OPENCODE_MAJOR;
    // For Homebrew, apply goes by brew's own metadata: it doesn't need the API's answer.
    const canApply = inMajor || (newest === null && install.kind === "homebrew");
    return comparedStatus(checked(canApply), installed.version, inMajor ? newest : null);
  }

  /** OpenCode's own upgrader, pinned to the newest 2.x release and told the
   * install's method, so it can't move to another major or the wrong copy.
   * Homebrew installs go through the brew that owns them. The version is read
   * again afterwards, since an upgrader can exit 0 without upgrading. */
  async function apply(): Promise<ProviderUpdateApplyResult> {
    const before = await tools.probeVersion(cli);
    if (!before.ok) {
      return before.probe.exitCode === null
        ? unfinished("opencode", before.probe)
        : refusal(
            "opencode",
            null,
            "Could not read the installed OpenCode version, so its updater was not run.",
            before.probe.output,
          );
    }
    const installed = before.version;
    if (installed.major !== OPENCODE_MAJOR) {
      return refusal(
        "opencode",
        "unsupported_installation",
        `This is OpenCode ${installed.version}; this library updates OpenCode 2.x. Install it with \`npm install -g @opencode/cli\`.`,
      );
    }
    const install = await readInstall();
    if (install.kind === "unknown") {
      return refusal(
        "opencode",
        "install_method_unknown",
        "Could not tell how OpenCode was installed, so its updater was not run.",
      );
    }
    if (install.kind === "homebrew") return tools.brewQueue(() => applyHomebrew(install, installed));
    const target = await latest(install);
    if (!target) return refusal("opencode", null, "Could not read the newest OpenCode 2.x release.");
    // OpenCode's upgrader takes an older version too: never move back.
    if (compareVersions(installed, target) >= 0) {
      return nothingToInstall("opencode", `OpenCode ${installed.version} is already at or past ${target.version}.`);
    }
    return confirmed(
      await tools.runInstaller("opencode", executable, ["upgrade", target.version, "--method", install.kind], env),
      target,
    );
  }

  /** Upgrade the formula, refused unless brew's own metadata is on 2.x. brew
   * upgrades to the version in that metadata, which can differ from the
   * formula API: read that, and keep brew from refreshing it. Runs in the brew
   * queue as one task, since another provider's upgrade refreshes it too. */
  async function applyHomebrew(
    { brew, formula }: HomebrewFormula,
    installed: ParsedSemver,
  ): Promise<ProviderUpdateApplyResult> {
    const brewEnv = { ...env, HOMEBREW_NO_AUTO_UPDATE: "1" };
    const info = await tools.probe(brew, ["info", "--json=v2", formula], brewEnv, BREW_INFO_TIMEOUT_MS);
    if (!info.ok) {
      return info.exitCode === null
        ? unfinished("opencode", info)
        : refusal(
            "opencode",
            null,
            "Could not read which OpenCode brew would install, so it was not run.",
            info.output,
          );
    }
    const target = localFormulaVersion(info.stdout);
    if (target?.major !== OPENCODE_MAJOR) {
      return refusal(
        "opencode",
        "unsupported_installation",
        `brew would install OpenCode ${target?.version ?? "of an unknown version"}; this library updates OpenCode 2.x only.`,
      );
    }
    if (compareVersions(installed, target) >= 0) {
      return nothingToInstall(
        "opencode",
        `OpenCode ${installed.version} is already at or past ${target.version}, the newest version this Homebrew knows. \`brew update\` looks for newer ones.`,
      );
    }
    return confirmed(await tools.runInstaller("opencode", brew, ["upgrade", formula], brewEnv), target);
  }

  /** An upgrade's result, failed unless OpenCode now reports the very version asked for. */
  const confirmed = (upgraded: ProviderUpdateApplyResult, target: ParsedSemver): Promise<ProviderUpdateApplyResult> =>
    tools.confirmUpdate(
      "OpenCode",
      upgraded,
      () => tools.probeVersion(cli),
      (installed) => (compareVersions(installed, target) === 0 ? null : target.version),
    );

  return { check, apply };
}
