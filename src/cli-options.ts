/** Which CLI a service that covers every provider runs, and in what environment. */
import { invalidOptions } from "./errors.js";
import type { AgentProvider } from "./providers.js";

/** One CLI, as a service runs it. */
export interface CliOptions {
  /** The binary. Defaults to the CLI's name on PATH, also when this is blank. */
  path?: string;
  /** The environment it runs in, such as another account's `CODEX_HOME`. Defaults to the service's. */
  env?: NodeJS.ProcessEnv;
}

/** The options of earlier versions that named their CLI, such as `codexPath`. */
const FLAT_OPTION = /^(claude|codex|agy|opencode|hermes|grok)(Path|Env|Model|Profile|AppDataDir|GeminiDir)$/;

/** Refuse a config that says how to run a CLI outside `clis`: left out, the
 * service would run another binary, or run it as another account. */
export function refuseFlatOptions(config: object): void {
  for (const [name, value] of Object.entries(config)) {
    const [, provider, setting = ""] = FLAT_OPTION.exec(name) ?? [];
    if (provider === undefined || value === undefined) continue;
    const option = setting.charAt(0).toLowerCase() + setting.slice(1);
    throw invalidOptions(
      provider as AgentProvider,
      `\`${name}\` is now \`clis.${provider}.${option}\``,
      "option_renamed",
    );
  }
}

/** A CLI as a host configured it. */
export interface ConfiguredCli {
  executable: string;
  /** Undefined when the host gave none for this CLI. */
  env: NodeJS.ProcessEnv | undefined;
}

/** How to run a CLI, by its own name on PATH unless the host says otherwise. */
export function cliLaunch(provider: AgentProvider, { path, env }: CliOptions = {}): ConfiguredCli {
  return { executable: path?.trim() ? path : provider, env };
}
