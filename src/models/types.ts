/** The model catalog's shapes: what it lists, what a host may configure, and what a test may swap. */
import type { AgyModelDescriptor, ListAgyModelsOptions } from "../agy/models.js";
import type { CliOptions } from "../cli-options.js";
import type { GrokModelDescriptor, ListGrokModelsOptions } from "../grok/models.js";
import type { HermesModelDescriptor, ListHermesModelsOptions } from "../hermes/models.js";
import type { ListOpencodeModelsOptions, OpencodeModelDescriptor } from "../opencode/models.js";
import type { AgentProvider } from "../providers.js";

export type ModelCatalogProvider = AgentProvider;

export interface ModelEffortOption {
  id: string;
  label: string;
}

export interface ModelServiceTierOption {
  id: string;
  name: string;
  description: string;
}

export interface ModelOption {
  id: string;
  label: string;
  description?: string;
  /** Empty for a model with no effort setting, unless `effortsKnown` is false. */
  efforts: ModelEffortOption[];
  /** False when nobody said what efforts the model takes: `efforts` then holds
   * no more than a default, and `validateSelection` lets any through. */
  effortsKnown?: boolean;
  serviceTiers: ModelServiceTierOption[];
  defaultEffort: string | null;
  isDefault: boolean;
}

export interface ModelCatalog {
  provider: ModelCatalogProvider;
  source:
    | "codex-app-server"
    | "codex-config"
    | "claude-cli"
    | "claude-fallback"
    | "agy-acp"
    | "agy-config"
    | "grok-acp"
    | "grok-config"
    | "opencode-acp"
    | "opencode-config"
    | "hermes-acp"
    | "hermes-config";
  /** Why the CLI's own list could not be read, for a catalog that stands in for it. */
  discoveryError?: string;
  fetchedAt: string;
  supportsCustomModel: boolean;
  models: ModelOption[];
}

export interface ModelSelectionInput {
  model: string | null;
  effort?: string | null;
  serviceTier?: string | null;
}

export interface ModelSelection {
  model: string | null;
  effort: string | null;
  serviceTier: string | null;
}

export interface CodexModelDescriptor {
  model: string;
  displayName?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: Array<{ reasoningEffort: string }>;
  serviceTiers?: ModelServiceTierOption[];
}

export interface ClaudeCliCapabilities {
  aliases: string[];
  efforts: string[];
}

export interface GetCatalogOptions {
  /** Stops reading the list, and rejects with AbortError. */
  signal?: AbortSignal | undefined;
}

export interface ModelCatalogService {
  /** Read the provider's models. Each call reads them itself, so stopping one
   * leaves the others running. */
  getCatalog(provider: ModelCatalogProvider, cwd: string, options?: GetCatalogOptions): Promise<ModelCatalog>;
  validateSelection(catalog: ModelCatalog, input: ModelSelectionInput): ModelSelection;
}

/** A CLI whose models are listed. */
export interface ModelCatalogCli extends CliOptions {
  /** The host's own model. Codex always lists it, as the default. For the
   * others it stands in, as the only entry, when discovery fails or lists
   * nothing; without it a discovery error is thrown. */
  model?: string;
}

/** The CLIs, each with the options that decide what it lists. */
export interface ModelCatalogClis {
  claude?: CliOptions;
  codex?: ModelCatalogCli;
  /** `appDataDir` and `geminiDir` are agy's `--app-data-dir` and
   * `--gemini-dir`, so the catalog reads the same profile the host's sessions use. */
  agy?: ModelCatalogCli & { appDataDir?: string; geminiDir?: string };
  opencode?: ModelCatalogCli;
  /** `profile` is the Hermes profile to list, so the catalog matches the host's sessions. */
  hermes?: ModelCatalogCli & { profile?: string };
  grok?: ModelCatalogCli;
}

export interface ModelCatalogConfig {
  /** How each CLI is read. */
  clis?: ModelCatalogClis;
  /** The effort the host sends when a thread has none saved, advertised as
   * every model's `defaultEffort`. Omitted = the provider-reported default,
   * or null ("omit the option; the CLI/config decides"). */
  defaultEffort?: string;
  /** Description shown on the synthetic configured-model entry. */
  configuredModelDescription?: string;
}

/** Reads something from a CLI run in `cwd`, until `signal` fires. */
export type ReadCli<T> = (
  executablePath: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) => Promise<T>;

export interface ModelCatalogDeps {
  listCodexModels?: ReadCli<CodexModelDescriptor[]>;
  getClaudeCapabilities?: ReadCli<ClaudeCliCapabilities>;
  listAgyModels?: (listing: ListAgyModelsOptions) => Promise<AgyModelDescriptor[]>;
  listOpencodeModels?: (listing: ListOpencodeModelsOptions) => Promise<OpencodeModelDescriptor[]>;
  listHermesModels?: (listing: ListHermesModelsOptions) => Promise<HermesModelDescriptor[]>;
  listGrokModels?: (listing: ListGrokModelsOptions) => Promise<GrokModelDescriptor[]>;
  now?: () => Date;
}
