/** Checks each provider's CLI for updates, and runs its updater. What a check
 * and an apply do for one provider is in its module under `updates/`. */
import { resolveAgyInstall } from "./updates/agy-install.js";
import { resolveClaudeInstall } from "./updates/claude-install.js";
import { resolveCodexInstall } from "./updates/codex-install.js";
import { resolveOpencodeInstall } from "./updates/opencode-install.js";
import { childEnv } from "./child-env.js";
import { cliLaunch, refuseFlatOptions } from "./cli-options.js";
import { createAgyUpdater } from "./updates/agy.js";
import { createClaudeUpdater } from "./updates/claude.js";
import { createCodexUpdater } from "./updates/codex.js";
import { createGrokUpdater } from "./updates/grok.js";
import { createHermesUpdater } from "./updates/hermes.js";
import { createOpencodeUpdater } from "./updates/opencode.js";
import { createUpdateTools, type ProviderUpdater, type UpdateCli } from "./updates/shared.js";
import type {
  ProviderUpdateApplyResult,
  ProviderUpdateProvider,
  ProviderUpdateService,
  ProviderUpdateServiceConfig,
  ProviderUpdateServiceDeps,
  ProviderUpdateStatus,
} from "./updates/types.js";

export type {
  ProviderUpdateApplyReason,
  ProviderUpdateApplyResult,
  ProviderUpdateCommandOptions,
  ProviderUpdateCommandResult,
  ProviderUpdateFetchOptions,
  ProviderUpdateProvider,
  ProviderUpdateReason,
  ProviderUpdateService,
  ProviderUpdateServiceConfig,
  ProviderUpdateServiceDeps,
  ProviderUpdateState,
  ProviderUpdateStatus,
} from "./updates/types.js";

/** How each CLI's install is told: the host's way, or this library's. */
interface InstallResolvers {
  claude: NonNullable<ProviderUpdateServiceDeps["resolveClaudeInstall"]>;
  codex: NonNullable<ProviderUpdateServiceDeps["resolveCodexInstall"]>;
  agy: NonNullable<ProviderUpdateServiceDeps["resolveAgyInstall"]>;
  opencode: NonNullable<ProviderUpdateServiceDeps["resolveOpencodeInstall"]>;
}

export function createProviderUpdateService(
  config: ProviderUpdateServiceConfig = {},
  deps: ProviderUpdateServiceDeps = {},
): ProviderUpdateService {
  refuseFlatOptions(config);
  const now = deps.now ?? (() => new Date());
  const baseEnv = config.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const tools = createUpdateTools(deps, now);
  const installs: InstallResolvers = {
    claude:
      deps.resolveClaudeInstall ??
      ((executable, env, doctorOutput) => resolveClaudeInstall(executable, env, doctorOutput, { platform })),
    codex:
      deps.resolveCodexInstall ??
      ((executable, env) =>
        resolveCodexInstall(executable, env, {
          platform,
          globalFolder: (manager) => tools.globalFolder(manager, env),
        })),
    agy: deps.resolveAgyInstall ?? ((executable, env) => resolveAgyInstall(executable, env, { platform })),
    opencode:
      deps.resolveOpencodeInstall ??
      ((executable, env) =>
        resolveOpencodeInstall(executable, env, {
          platform,
          globalFolder: (manager) => tools.globalFolder(manager, env),
        })),
  };

  /** A provider's CLI, as the host configured it. */
  const cli = (provider: ProviderUpdateProvider): UpdateCli => {
    const { executable, env = baseEnv } = cliLaunch(provider, config.clis?.[provider]);
    return { executable, env: childEnv(provider, env, platform) };
  };

  /** Built for each call, so a CLI gets the environment as it is then.
   * `checkAll` reports in this order. */
  const updaters: Record<ProviderUpdateProvider, () => ProviderUpdater> = {
    claude: () => createClaudeUpdater(cli("claude"), tools, installs.claude),
    codex: () => createCodexUpdater(cli("codex"), tools, installs.codex),
    agy: () => createAgyUpdater(cli("agy"), tools, installs.agy, platform),
    opencode: () => createOpencodeUpdater(cli("opencode"), tools, installs.opencode),
    hermes: () => createHermesUpdater(cli("hermes"), tools),
    grok: () => createGrokUpdater(cli("grok"), tools),
  };

  const check = async (provider: ProviderUpdateProvider): Promise<ProviderUpdateStatus> =>
    updaters[provider]().check(now().toISOString());

  /** The updates under way. A second click must not start a second installer. */
  const applying = new Map<ProviderUpdateProvider, Promise<ProviderUpdateApplyResult>>();
  const apply = (provider: ProviderUpdateProvider): Promise<ProviderUpdateApplyResult> => {
    const running = applying.get(provider);
    if (running) return running;
    const update = (async () => updaters[provider]().apply())().finally(() => applying.delete(provider));
    applying.set(provider, update);
    return update;
  };

  return {
    check,
    checkAll: () => Promise.all((Object.keys(updaters) as ProviderUpdateProvider[]).map(check)),
    apply,
  };
}
