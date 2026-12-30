/** The catalogs of the ACP providers, from the models a throwaway session of each offers. */
import type { AcpModelDescriptor } from "../acp/config.js";
import { errorMessage, withoutUndefined } from "../internal.js";
import { effortOptions, optionLabel, type CatalogContents, type CatalogSource } from "./shared.js";
import type { ModelCatalog, ModelCatalogDeps, ModelOption } from "./types.js";

type Discover<Name extends keyof ModelCatalogDeps> = NonNullable<ModelCatalogDeps[Name]>;

interface AcpAgent {
  name: string;
  source: { acp: ModelCatalog["source"]; config: ModelCatalog["source"] };
  /** The host's own model for this agent. */
  configured: string | undefined;
  discover: () => Promise<AcpModelDescriptor[]>;
  /** An empty list is an error when the host configured no model. */
  requireModels?: boolean;
  /** The agent takes a model it did not list. */
  customModels?: boolean;
}

/** What a catalog entry says of a model's efforts and tiers. */
function modelSettings(
  model: AcpModelDescriptor | undefined,
  hostDefault: string | undefined,
): Pick<ModelOption, "efforts" | "effortsKnown" | "serviceTiers" | "defaultEffort"> {
  const efforts = model?.efforts ?? [];
  return {
    efforts: effortOptions(efforts),
    ...(model && model.effortsKnown !== false ? {} : { effortsKnown: false }),
    serviceTiers: (model?.serviceTiers ?? []).map((tier) => ({ id: tier, name: optionLabel(tier), description: "" })),
    // The host's default wins where the model offers it, so the UI matches
    // what a run without a saved effort sends; the agent's own default otherwise.
    defaultEffort: [hostDefault, model?.defaultEffort].find((effort) => effort && efforts.includes(effort)) ?? null,
  };
}

/** A "default" entry for the agent's own choice, then every model it lists.
 * When discovery fails or lists nothing, the host's configured model is the
 * only entry; without one, the error is thrown, and an empty list is an error
 * when `requireModels` says so. */
async function acpCatalog(
  { configuredDescription, defaultEffort }: CatalogSource,
  agent: AcpAgent,
): Promise<CatalogContents> {
  const { name, configured } = agent;
  const supportsCustomModel = agent.customModels === true;
  let discovered: AcpModelDescriptor[] = [];
  let discoveryError: string | undefined;
  try {
    discovered = await agent.discover();
  } catch (error) {
    if (!configured) throw error;
    discoveryError = errorMessage(error);
  }
  if (discovered.length === 0 && configured) {
    return {
      source: agent.source.config,
      ...withoutUndefined({ discoveryError }),
      supportsCustomModel,
      models: [
        {
          id: configured,
          label: configured,
          description: configuredDescription,
          efforts: effortOptions(defaultEffort ? [defaultEffort] : []),
          effortsKnown: false,
          serviceTiers: [],
          defaultEffort: defaultEffort ?? null,
          isDefault: true,
        },
      ],
    };
  }
  if (discovered.length === 0 && agent.requireModels) {
    throw new Error(`${name} offered no models: sign in to a provider, or set a configured model`);
  }
  // Only the model the agent reports as current speaks for "default".
  const current = discovered.find((model) => model.isCurrent);
  return {
    source: agent.source.acp,
    supportsCustomModel,
    models: [
      {
        id: "default",
        label: current ? `Default (${current.label})` : "Default",
        description: `Keep the model ${name} selects for this account`,
        ...modelSettings(current, defaultEffort),
        isDefault: true,
      },
      ...discovered.map((model) => ({
        id: model.id,
        label: model.label,
        ...modelSettings(model, defaultEffort),
        isDefault: false,
      })),
    ],
  };
}

export function agyCatalog(from: CatalogSource, discover: Discover<"listAgyModels">): Promise<CatalogContents> {
  const { cwd } = from;
  const { executable: executablePath, env, model, appDataDir, geminiDir } = from.clis.agy;
  return acpCatalog(from, {
    name: "agy",
    source: { acp: "agy-acp", config: "agy-config" },
    configured: model,
    discover: () =>
      discover({
        cwd,
        executablePath,
        ...withoutUndefined({ appDataDir, geminiDir, env }),
      }),
  });
}

export function opencodeCatalog(
  from: CatalogSource,
  discover: Discover<"listOpencodeModels">,
): Promise<CatalogContents> {
  const { cwd } = from;
  const { executable: executablePath, env, model } = from.clis.opencode;
  return acpCatalog(from, {
    name: "OpenCode",
    source: { acp: "opencode-acp", config: "opencode-config" },
    configured: model,
    discover: () => discover({ cwd, executablePath, ...withoutUndefined({ env }) }),
    requireModels: true,
  });
}

export function hermesCatalog(from: CatalogSource, discover: Discover<"listHermesModels">): Promise<CatalogContents> {
  const { cwd } = from;
  const { executable: executablePath, env, model, profile } = from.clis.hermes;
  return acpCatalog(from, {
    name: "Hermes",
    source: { acp: "hermes-acp", config: "hermes-config" },
    configured: model,
    discover: () =>
      discover({
        cwd,
        executablePath,
        ...withoutUndefined({ profile, env }),
      }),
    requireModels: true,
    // Hermes switches to any `provider:model` it can resolve.
    customModels: true,
  });
}

export function grokCatalog(from: CatalogSource, discover: Discover<"listGrokModels">): Promise<CatalogContents> {
  const { cwd } = from;
  const { executable: executablePath, env, model } = from.clis.grok;
  return acpCatalog(from, {
    name: "Grok Build",
    source: { acp: "grok-acp", config: "grok-config" },
    configured: model,
    discover: () => discover({ cwd, executablePath, ...withoutUndefined({ env }) }),
    requireModels: true,
  });
}
