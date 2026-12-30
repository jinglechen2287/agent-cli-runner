/** Codex's update check and apply. */
import {
  CODEX_GITHUB_LATEST_URL,
  CODEX_NPM_LATEST_URL,
  parseCodexReleaseTag,
  type CodexInstall,
} from "./codex-install.js";
import { homebrewCaskApiUrl } from "./homebrew.js";
import { isRecord } from "../internal.js";
import { parseVersion, type ParsedSemver } from "../semver.js";
import { jsonVersion, parseJsonRecord } from "./json.js";
import { comparedStatus, refusal, unknownStatus } from "./results.js";
import {
  notInstalled,
  resolved,
  unreadStatus,
  type Probe,
  type ProviderUpdater,
  type UpdateCli,
  type UpdateTools,
} from "./shared.js";
import type { ProviderUpdateApplyResult, ProviderUpdateServiceDeps, ProviderUpdateStatus } from "./types.js";

// Doctor checks the whole installation, including network and database health.
const CODEX_DOCTOR_TIMEOUT_MS = 30_000;

/** What Codex's doctor reports when it can't tell how it was installed, so `codex update` has nothing to run. */
const CODEX_UNKNOWN_UPDATE_ACTION = "manual or unknown";

/** What `codex doctor --json` says about updates: the latest version, and the
 * command `codex update` would run, which older builds don't report. */
function parseCodexDoctor(output: string): { latest: ParsedSemver | null; updateAction: string | null } {
  const checks = parseJsonRecord(output)?.checks;
  const updateCheck = isRecord(checks) ? checks["updates.status"] : undefined;
  if (!isRecord(updateCheck) || !isRecord(updateCheck.details)) return { latest: null, updateAction: null };
  const latest = updateCheck.details["latest version"];
  const updateAction = updateCheck.details["update action"];
  return {
    latest: typeof latest === "string" ? parseVersion(latest) : null,
    updateAction: typeof updateAction === "string" ? updateAction : null,
  };
}

export function createCodexUpdater(
  cli: UpdateCli,
  tools: UpdateTools,
  resolveInstall: NonNullable<ProviderUpdateServiceDeps["resolveCodexInstall"]>,
): ProviderUpdater {
  const { executable, env } = cli;

  const readInstall = () => resolved<CodexInstall>(() => resolveInstall(executable, env), { kind: "other" });

  function latest(
    install: Exclude<CodexInstall, { kind: "other" }>,
    signal: AbortSignal,
  ): Promise<ParsedSemver | null> {
    switch (install.kind) {
      case "homebrew":
        return tools.latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion, { signal });
      case "standalone":
        return tools.latestFromRedirect(
          CODEX_GITHUB_LATEST_URL,
          (location) => {
            const tag = parseCodexReleaseTag(location);
            return tag ? parseVersion(tag) : null;
          },
          { signal },
        );
      case "npm":
      case "bun":
      case "pnpm":
        return tools.latestFrom(CODEX_NPM_LATEST_URL, jsonVersion, { signal });
    }
  }

  const probeDoctor = () => tools.probe(executable, ["doctor", "--json"], env, CODEX_DOCTOR_TIMEOUT_MS);

  /** What Codex itself says of an install this library can't place, or null
   * when it couldn't be asked. Unrelated diagnostics make doctor exit nonzero,
   * so its JSON is read whatever the exit code, as long as it ran. */
  function readDoctor(doctor: Probe) {
    if (doctor.exitCode === null) return null;
    const { latest: newest, updateAction } = parseCodexDoctor(doctor.stdout);
    // `codex update` has nothing to run for an install Codex can't place.
    return { newest, placed: updateAction !== CODEX_UNKNOWN_UPDATE_ACTION, output: doctor.output };
  }

  async function check(checkedAt: string): Promise<ProviderUpdateStatus> {
    const install = await readInstall();
    if (install.kind !== "other") {
      const checked = { provider: "codex", checkedAt, canApply: true } as const;
      const { installed, latest: looking } = await tools.versions(cli, (signal) => latest(install, signal));
      if (!installed.ok) return unreadStatus(checked, installed);
      return comparedStatus(checked, installed.version, await looking);
    }
    const [installed, answer] = await Promise.all([tools.probeVersion(cli), probeDoctor()]);
    const doctor = readDoctor(answer);
    // With no word from doctor, `codex update` is left to find out for itself.
    const checked = { provider: "codex", checkedAt, canApply: doctor?.placed ?? true } as const;
    if (!installed.ok) return unreadStatus(checked, installed);
    if (!doctor) return unknownStatus(checked, "check_failed", installed.version);
    if (!doctor.placed) return unknownStatus(checked, "unsupported_installation", installed.version);
    return comparedStatus(checked, installed.version, doctor.newest);
  }

  /** `codex update` runs whatever its own install needs: npm, bun, pnpm or
   * the standalone installer. A cask is upgraded with the brew that owns it
   * instead, so a different brew earlier on PATH can't upgrade its own copy
   * and report success, and the brew queue holds until brew itself exits. */
  async function apply(): Promise<ProviderUpdateApplyResult> {
    const install = await readInstall();
    const answer = install.kind === "other" ? await probeDoctor() : null;
    const gone = answer && notInstalled("codex", answer);
    if (gone) return gone;
    const doctor = answer && readDoctor(answer);
    if (doctor?.placed === false) {
      return refusal(
        "codex",
        "unsupported_installation",
        "Codex can't tell how it was installed, so its updater was not run.",
        doctor.output,
      );
    }
    const update = () =>
      install.kind === "homebrew"
        ? tools.upgradeCask("codex", install, env)
        : tools.runInstaller("codex", executable, ["update"], env);
    return tools.updateToNewest("codex", "Codex", cli, update, check);
  }

  return { check, apply };
}
