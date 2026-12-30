/** Grok Build's update check. Its updates are left to its own installer. */
import { parseVersion } from "../semver.js";
import { comparedStatus, refusal } from "./results.js";
import { unreadStatus, type ProviderUpdater, type UpdateCli, type UpdateTools } from "./shared.js";

const GROK_LATEST_URL = "https://x.ai/cli/unified/latest";

export function createGrokUpdater(cli: UpdateCli, tools: UpdateTools): ProviderUpdater {
  return {
    async check(checkedAt) {
      const checked = { provider: "grok", checkedAt, canApply: false } as const;
      const { installed, latest } = await tools.versions(cli, (signal) =>
        tools.latestFrom(GROK_LATEST_URL, parseVersion, { signal }),
      );
      return installed.ok ? comparedStatus(checked, installed.version, await latest) : unreadStatus(checked, installed);
    },
    apply: () =>
      tools.unlessMissing(cli, refusal("grok", "unsupported_installation", "Update Grok through its installer.")),
  };
}
