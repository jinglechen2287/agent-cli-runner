/** Claude Code's update check and apply. */
import { withoutUndefined } from "../internal.js";
import { parseVersion, type ParsedSemver } from "../semver.js";
import type { ClaudeChannel, ClaudeInstall } from "./claude-install.js";
import { homebrewCaskApiUrl } from "./homebrew.js";
import { jsonVersion } from "./json.js";
import { comparedStatus, refusal, unknownStatus } from "./results.js";
import {
  resolved,
  unfinished,
  unreadStatus,
  type Probe,
  type ProviderUpdater,
  type UpdateCli,
  type UpdateTools,
} from "./shared.js";
import type { ProviderUpdateApplyResult, ProviderUpdateServiceDeps, ProviderUpdateStatus } from "./types.js";

const CLAUDE_RELEASE_BASE_URL = "https://downloads.claude.ai/claude-code-releases";
const CLAUDE_NPM_BASE_URL = "https://registry.npmjs.org/@anthropic-ai/claude-code";

/** An install this service can update. */
type OwnInstall = Extract<ClaudeInstall, { kind: "native" | "npm" | "homebrew" }>;

const isOwn = (install: ClaudeInstall): install is OwnInstall => install.kind !== "other" && install.kind !== "unknown";

/** How Claude was installed, as far as it takes to know whether its updater may
 * run. A check and an apply both go by this. */
interface Finding {
  /** The install it most likely is, by its path, with the channel it follows. */
  likely: (OwnInstall & { channel: ClaudeChannel }) | null;
  /** Never rejects. `doctor` is null when it wasn't asked. */
  settled: Promise<{ install: ClaudeInstall; doctor: Probe | null }>;
}

export function createClaudeUpdater(
  cli: UpdateCli,
  tools: UpdateTools,
  resolveInstall: NonNullable<ProviderUpdateServiceDeps["resolveClaudeInstall"]>,
): ProviderUpdater {
  const { executable, env } = cli;

  const probeDoctor = () => tools.probe(executable, ["doctor"], env);

  /** How Claude was installed, by its path and by doctor's report once there
   * is one. Doctor exits 0 even when its own diagnostics fail, so a nonzero
   * exit means doctor itself broke and its report is not used. */
  const installFrom = (doctor: Probe | null) =>
    resolved<ClaudeInstall>(() => resolveInstall(executable, env, doctor?.ok ? doctor.output : null), {
      kind: "unknown",
    });

  function latest(install: OwnInstall, channel: ClaudeChannel, signal?: AbortSignal): Promise<ParsedSemver | null> {
    const options = withoutUndefined({ signal });
    switch (install.kind) {
      case "native":
        return tools.latestFrom(`${CLAUDE_RELEASE_BASE_URL}/${channel}`, parseVersion, options);
      case "npm":
        return tools.latestFrom(`${CLAUDE_NPM_BASE_URL}/${channel}`, jsonVersion, options);
      case "homebrew":
        return tools.latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion, options);
    }
  }

  /** How Claude was installed. Where its path settles that, doctor has
   * nothing to add and is not run. Answers once the path has been looked at,
   * with doctor still under way, so that a check can use that time. */
  async function find(): Promise<Finding> {
    const byPath = await installFrom(null);
    if (byPath.kind === "homebrew")
      return { likely: byPath, settled: Promise.resolve({ install: byPath, doctor: null }) };
    if (byPath.kind === "other") return { likely: null, settled: Promise.resolve({ install: byPath, doctor: null }) };
    return {
      likely: byPath.kind === "unknown" && byPath.likelyNative ? { kind: "native", channel: "latest" } : null,
      settled: probeDoctor().then(async (doctor) => ({ install: await installFrom(doctor), doctor })),
    };
  }

  async function check(checkedAt: string): Promise<ProviderUpdateStatus> {
    const { likely, settled } = await find();
    // Beside doctor, since two cold starts in a row would double the time of
    // every check. The latest version is looked up already where the install
    // is as good as known.
    const [{ installed, latest: prefetched, giveUp }, { install }] = await Promise.all([
      tools.versions(cli, async (signal) => (likely ? latest(likely, likely.channel, signal) : null)),
      settled,
    ]);
    const confirmed = likely !== null && install.kind === likely.kind && install.channel === likely.channel;
    if (!confirmed) giveUp();
    const checked = { provider: "claude", checkedAt, canApply: isOwn(install) } as const;
    if (!installed.ok) return unreadStatus(checked, installed);
    if (install.kind === "unknown") return unknownStatus(checked, "check_failed", installed.version);
    // Another manager owns it; comparing it with any channel would offer an
    // update this service can't run.
    if (install.kind === "other") return unknownStatus(checked, "unsupported_installation", installed.version);
    const { channel } = install;
    if (!channel) return unknownStatus(checked, "version_unavailable", installed.version);
    const newest = confirmed ? await prefetched : await latest(install, channel);
    return comparedStatus(checked, installed.version, newest, channel);
  }

  /** Native and npm installs go to `claude update`, which runs npm itself for
   * npm. A cask Claude publishes is upgraded with brew, since `claude update`
   * only prints advice for one. Anything else belongs to a manager this
   * service doesn't drive, and is refused before anything runs. */
  async function apply(): Promise<ProviderUpdateApplyResult> {
    const { install, doctor } = await (await find()).settled;
    // The transcript is kept on every refusal: when the parse fails, the
    // output that failed to parse is the one artifact that explains why.
    const output = doctor && doctor.exitCode !== null ? doctor.output : "";
    if (install.kind !== "unknown") return update(install, output);
    if (doctor?.exitCode === null) return unfinished("claude", doctor);
    // Not a fact about the install: claiming a package manager when
    // doctor was simply unreadable would send the user off to one that
    // may not own this binary at all.
    return refusal(
      "claude",
      "install_method_unknown",
      "Could not read how Claude Code was installed, so the updater was not run.",
      output,
    );
  }

  /** Runs what updates an install that is known. `output` is doctor's. */
  async function update(
    install: Exclude<ClaudeInstall, { kind: "unknown" }>,
    output: string,
  ): Promise<ProviderUpdateApplyResult> {
    switch (install.kind) {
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
        return confirmed(() => tools.upgradeCask("claude", install, env));
      case "native":
      case "npm":
        return confirmed(() => tools.runInstaller("claude", executable, ["update"], env));
    }
  }

  const confirmed = (update: () => Promise<ProviderUpdateApplyResult>) =>
    tools.updateToNewest("claude", "Claude Code", cli, update, check);

  return { check, apply };
}
