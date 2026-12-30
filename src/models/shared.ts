/** What the providers' catalogs are built from. */
import { cliLaunch, type ConfiguredCli } from "../cli-options.js";
import type { ModelCatalog, ModelCatalogCli, ModelCatalogConfig, ModelEffortOption } from "./types.js";

/** Each CLI as the host configured it, with undefined for what it left out.
 * `model` is the host's own, unless it is blank. */
export interface ConfiguredClis {
  claude: ConfiguredCli;
  codex: ConfiguredCli & { model: string | undefined };
  agy: ConfiguredCli & { model: string | undefined; appDataDir: string | undefined; geminiDir: string | undefined };
  opencode: ConfiguredCli & { model: string | undefined };
  hermes: ConfiguredCli & { model: string | undefined; profile: string | undefined };
  grok: ConfiguredCli & { model: string | undefined };
}

/** What the host configured for each CLI. */
export function configuredClis({
  clis: { claude, codex, agy, opencode, hermes, grok } = {},
}: ModelCatalogConfig): ConfiguredClis {
  const model = (cli: ModelCatalogCli | undefined): string | undefined => cli?.model?.trim() || undefined;
  return {
    claude: cliLaunch("claude", claude),
    codex: { ...cliLaunch("codex", codex), model: model(codex) },
    agy: {
      ...cliLaunch("agy", agy),
      model: model(agy),
      appDataDir: agy?.appDataDir || undefined,
      geminiDir: agy?.geminiDir || undefined,
    },
    opencode: { ...cliLaunch("opencode", opencode), model: model(opencode) },
    hermes: { ...cliLaunch("hermes", hermes), model: model(hermes), profile: hermes?.profile },
    grok: { ...cliLaunch("grok", grok), model: model(grok) },
  };
}

/** What one catalog is read with. */
export interface CatalogSource {
  clis: ConfiguredClis;
  /** What the host calls its own configured model. */
  configuredDescription: string;
  /** The host's default effort, unless it is blank. */
  defaultEffort: string | undefined;
  cwd: string;
}

/** A catalog without what the service adds to every one. */
export type CatalogContents = Omit<ModelCatalog, "provider" | "fetchedAt">;

/** A display label for an effort or a model alias: "xhigh" reads "Extra High",
 * anything else is capitalized. */
export function optionLabel(value: string): string {
  if (value === "xhigh") return "Extra High";
  return value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1);
}

export function effortOptions(efforts: readonly string[]): ModelEffortOption[] {
  return efforts.map((effort) => ({ id: effort, label: optionLabel(effort) }));
}

export function uniqueValues(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
