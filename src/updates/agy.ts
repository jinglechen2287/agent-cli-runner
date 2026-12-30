/** Antigravity's update check and apply. */
import { agyManifestUrl, parseAgyManifest, type AgyInstall } from "./agy-install.js";
import { homebrewCaskApiUrl } from "./homebrew.js";
import { parseVersion, type ParsedSemver } from "../semver.js";
import { comparedStatus, refusal, unknownStatus } from "./results.js";
import { jsonVersion } from "./json.js";
import { resolved, unreadStatus, type ProviderUpdater, type UpdateCli, type UpdateTools } from "./shared.js";
import type { ProviderUpdateApplyResult, ProviderUpdateServiceDeps, ProviderUpdateStatus } from "./types.js";

const AGY_MANIFEST_TIMEOUT_MS = 10_000;

export function createAgyUpdater(
  cli: UpdateCli,
  tools: UpdateTools,
  resolveInstall: NonNullable<ProviderUpdateServiceDeps["resolveAgyInstall"]>,
  platform: NodeJS.Platform,
): ProviderUpdater {
  const { executable, env } = cli;

  const readInstall = () => resolved<AgyInstall>(() => resolveInstall(executable, env), { kind: "unknown" });

  async function latest(install: AgyInstall, signal: AbortSignal): Promise<ParsedSemver | null> {
    if (install.kind === "homebrew") {
      return tools.latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion, { signal });
    }
    const url = agyManifestUrl(platform);
    if (!url) return null;
    return tools.latestFrom(
      url,
      (text) => {
        const version = parseAgyManifest(text);
        return version ? parseVersion(version) : null;
      },
      { signal, timeoutMs: AGY_MANIFEST_TIMEOUT_MS },
    );
  }

  /** agy publishes one release line through its auto-updater manifest. A
   * Homebrew cask can lag that manifest, so a Homebrew install reads the cask's
   * own version instead, and is offered only what brew can install. */
  async function check(checkedAt: string): Promise<ProviderUpdateStatus> {
    const install = await readInstall();
    const checked = { provider: "agy", checkedAt, canApply: install.kind !== "unknown" } as const;
    // apply refuses an install it can't vouch for, so offering it an update
    // would only fail. Windows installs can't be placed at all, so they keep
    // the manifest comparison for their status.
    const unsupported = install.kind === "unknown" && platform !== "win32";
    const read = await tools.versions(cli, async (signal) => (unsupported ? null : latest(install, signal)));
    if (!read.installed.ok) return unreadStatus(checked, read.installed);
    const { version } = read.installed;
    return unsupported
      ? unknownStatus(checked, "unsupported_installation", version)
      : comparedStatus(checked, version, await read.latest);
  }

  async function apply(): Promise<ProviderUpdateApplyResult> {
    const install = await readInstall();
    switch (install.kind) {
      case "homebrew":
        return confirmed(() => tools.upgradeCask("agy", install, env));
      case "native":
        return confirmed(() => tools.runInstaller("agy", executable, ["update"], env));
      case "unknown":
        return tools.unlessMissing(
          cli,
          refusal("agy", "install_method_unknown", "Could not tell how agy was installed, so its updater was not run."),
        );
    }
  }

  const confirmed = (update: () => Promise<ProviderUpdateApplyResult>) =>
    tools.updateToNewest("agy", "Antigravity", cli, update, check);

  return { check, apply };
}
