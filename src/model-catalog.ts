/**
 * Live model discovery for every provider, shared by hosts that let users
 * pick a model/effort: Codex models come from the app-server's `model/list`
 * API (with per-model reasoning efforts and service tiers); Claude aliases
 * and effort levels are parsed from the installed CLI's `--help`, with
 * static fallbacks when discovery is unavailable; agy, OpenCode, Hermes and
 * Grok models and their thinking levels come from a throwaway ACP session.
 * Each provider's part is in its module under `models/`.
 *
 * Policy stays with the host: `config.defaultEffort` names the effort a host
 * sends when a thread has none saved (advertised as each model's
 * `defaultEffort` so UIs match the runs). Hosts that omit it get the
 * provider-reported default, or null — meaning "omit the option and let the
 * CLI/config decide".
 */
import { refuseFlatOptions } from "./cli-options.js";
import { listAgyModels } from "./agy/models.js";
import { AbortError } from "./errors.js";
import { listGrokModels } from "./grok/models.js";
import { listHermesModels } from "./hermes/models.js";
import { withoutUndefined } from "./internal.js";
import { agyCatalog, grokCatalog, hermesCatalog, opencodeCatalog } from "./models/acp.js";
import { claudeCatalog, readClaudeCliCapabilities } from "./models/claude.js";
import { codexCatalog, listCodexModels } from "./models/codex.js";
import { validateSelection } from "./models/selection.js";
import { configuredClis, type CatalogContents, type CatalogSource } from "./models/shared.js";
import type {
  ModelCatalogConfig,
  ModelCatalogDeps,
  ModelCatalogProvider,
  ModelCatalogService,
  ReadCli,
} from "./models/types.js";
import { listOpencodeModels } from "./opencode/models.js";
import { settledWithin } from "./timing.js";

export type { AgyModelDescriptor } from "./agy/models.js";
export type { GrokModelDescriptor } from "./grok/models.js";
export type { HermesModelDescriptor } from "./hermes/models.js";
export type { OpencodeModelDescriptor } from "./opencode/models.js";
export { parseClaudeCliHelp } from "./models/claude.js";
export { collectCodexModels } from "./models/codex.js";
export type {
  ClaudeCliCapabilities,
  CodexModelDescriptor,
  GetCatalogOptions,
  ModelCatalog,
  ModelCatalogCli,
  ModelCatalogClis,
  ModelCatalogConfig,
  ModelCatalogDeps,
  ModelCatalogProvider,
  ModelCatalogService,
  ModelEffortOption,
  ModelOption,
  ModelSelection,
  ModelSelectionInput,
  ModelServiceTierOption,
} from "./models/types.js";

/** What a host's own reader answers, unless `signal` fires first. It may not
 * listen to the signal, so it is not waited for. This library's readers are:
 * they settle once the CLI is gone and what they made is cleaned up. */
async function hostsAnswer<T>(signal: AbortSignal | undefined, reading: Promise<T>): Promise<T> {
  await settledWithin(reading, undefined, signal);
  if (signal?.aborted) throw new AbortError();
  return reading;
}

/** Reads a CLI until `signal` fires. */
const readUntil =
  <T>(signal: AbortSignal | undefined, own: ReadCli<T>, hosts?: ReadCli<T>): ReadCli<T> =>
  (path, cwd, env) =>
    hosts ? hostsAnswer(signal, hosts(path, cwd, env, signal)) : own(path, cwd, env, signal);

/** Lists the models of a throwaway session until `signal` fires. */
const listUntil =
  <Listing extends { signal?: AbortSignal }, T>(
    signal: AbortSignal | undefined,
    own: (listing: Listing) => Promise<T>,
    hosts?: (listing: Listing) => Promise<T>,
  ) =>
  (listing: Listing): Promise<T> => {
    const stoppable = { ...listing, ...withoutUndefined({ signal }) };
    return hosts ? hostsAnswer(signal, hosts(stoppable)) : own(stoppable);
  };

export function createModelCatalogService(
  config: ModelCatalogConfig = {},
  deps: ModelCatalogDeps = {},
): ModelCatalogService {
  refuseFlatOptions(config);
  const now = deps.now ?? (() => new Date());
  const { configuredModelDescription: configuredDescription = "Configured model" } = config;
  const defaultEffort = config.defaultEffort?.trim() || undefined;

  const catalogs: Record<
    ModelCatalogProvider,
    (from: CatalogSource, signal: AbortSignal | undefined) => Promise<CatalogContents>
  > = {
    claude: (from, signal) =>
      claudeCatalog(from, readUntil(signal, readClaudeCliCapabilities, deps.getClaudeCapabilities)),
    codex: (from, signal) => codexCatalog(from, readUntil(signal, listCodexModels, deps.listCodexModels)),
    agy: (from, signal) =>
      agyCatalog(
        from,
        listUntil(signal, (listing) => listAgyModels(listing), deps.listAgyModels),
      ),
    opencode: (from, signal) =>
      opencodeCatalog(
        from,
        listUntil(signal, (listing) => listOpencodeModels(listing), deps.listOpencodeModels),
      ),
    hermes: (from, signal) =>
      hermesCatalog(
        from,
        listUntil(signal, (listing) => listHermesModels(listing), deps.listHermesModels),
      ),
    grok: (from, signal) =>
      grokCatalog(
        from,
        listUntil(signal, (listing) => listGrokModels(listing), deps.listGrokModels),
      ),
  };

  return {
    async getCatalog(provider, cwd, { signal } = {}) {
      if (signal?.aborted) throw new AbortError();
      const reading = catalogs[provider](
        { clis: configuredClis(config), configuredDescription, defaultEffort, cwd },
        signal,
      );
      await settledWithin(reading, undefined);
      // Checked however it ended: a stopped listing looks like a failed one,
      // which a fallback may have stood in for.
      if (signal?.aborted) throw new AbortError();
      const contents = await reading;
      return { provider, fetchedAt: now().toISOString(), ...contents };
    },
    validateSelection,
  };
}
