/** Codex's models, from the app-server's `model/list`. */
import { withCodexAppServer } from "../codex/client.js";
import { CodexTurnError } from "../errors.js";
import {
  errorMessage,
  isRecord,
  optionalBoolean,
  optionalRecord,
  optionalString,
  withoutUndefined,
} from "../internal.js";
import { effortOptions, uniqueValues, type CatalogContents, type CatalogSource } from "./shared.js";
import type { CodexModelDescriptor, ModelCatalogDeps, ModelOption, ModelServiceTierOption } from "./types.js";

const MAX_CODEX_MODEL_PAGES = 50;

/** A model as `model/list` describes it, or undefined for an entry that names
 * none. A field of the wrong type reads as absent. */
function decodeModel(value: unknown): CodexModelDescriptor | undefined {
  if (!isRecord(value) || typeof value.model !== "string" || !value.model.trim()) return undefined;
  return {
    model: value.model,
    ...withoutUndefined({
      displayName: optionalString(value.displayName),
      description: optionalString(value.description),
      hidden: optionalBoolean(value.hidden),
      isDefault: optionalBoolean(value.isDefault),
      defaultReasoningEffort: optionalString(value.defaultReasoningEffort),
      supportedReasoningEfforts: decodeEfforts(value.supportedReasoningEfforts),
      serviceTiers: Array.isArray(value.serviceTiers) ? value.serviceTiers.flatMap(decodeTier) : undefined,
    }),
  };
}

/** An empty list says the model takes no effort, so one with nothing valid in
 * it is left out instead. */
function decodeEfforts(value: unknown): CodexModelDescriptor["supportedReasoningEfforts"] {
  if (!Array.isArray(value)) return undefined;
  const efforts = value.flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.reasoningEffort === "string" ? [{ reasoningEffort: entry.reasoningEffort }] : [],
  );
  return efforts.length > 0 || value.length === 0 ? efforts : undefined;
}

function decodeTier(value: unknown): ModelServiceTierOption[] {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") return [];
  return [{ id: value.id, name: value.name, description: optionalString(value.description) ?? "" }];
}

/** The page of models a `model/list` was answered with, or undefined for an answer without a list. */
function answeredModels(
  answer: unknown,
): { models: CodexModelDescriptor[]; nextCursor: string | undefined } | undefined {
  const { data, nextCursor } = optionalRecord(answer) ?? {};
  if (!Array.isArray(data)) return undefined;
  return {
    models: data.map(decodeModel).filter((model) => model !== undefined),
    nextCursor: optionalString(nextCursor),
  };
}

/** Every model of the pages `requestPage` answers with, which are Codex's own
 * replies. Throws when one holds no list, or when they don't come to an end. */
export async function collectCodexModels(
  requestPage: (cursor?: string) => Promise<unknown>,
): Promise<CodexModelDescriptor[]> {
  const models: CodexModelDescriptor[] = [];
  const asked = new Set<string | undefined>();
  let cursor: string | undefined;
  do {
    if (asked.has(cursor)) throw new CodexTurnError("Codex answered model/list with a page it had already given");
    if (asked.size === MAX_CODEX_MODEL_PAGES)
      throw new CodexTurnError(`Codex's model/list has more than ${MAX_CODEX_MODEL_PAGES} pages`);
    asked.add(cursor);
    const reply = await requestPage(cursor);
    const page = answeredModels(reply);
    if (!page) throw new CodexTurnError("Codex answered model/list without a list of models");
    models.push(...page.models);
    cursor = page.nextCursor;
  } while (cursor);
  return models;
}

/** Every model Codex offers. Settles once the app-server it asked has exited. */
export function listCodexModels(
  executablePath: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<CodexModelDescriptor[]> {
  return withCodexAppServer({ executablePath, cwd, ...withoutUndefined({ env, signal }) }, (client) =>
    collectCodexModels((cursor) => client.request("model/list", cursor ? { cursor } : {})),
  );
}

function codexModel(model: CodexModelDescriptor, isDefault: boolean, hostDefault: string | undefined): ModelOption {
  const supported = model.supportedReasoningEfforts?.map(({ reasoningEffort }) => reasoningEffort);
  const providerDefault = model.defaultReasoningEffort?.trim() || undefined;
  const discovered = uniqueValues([...(supported ?? []), providerDefault ?? ""]);
  // The host's configured default wins so the UI matches what a run without a
  // saved effort will actually send, but not where Codex says the model
  // doesn't take it.
  const hostChoice = supported ? discovered.find((effort) => effort === hostDefault) : hostDefault;
  const defaultEffort = hostChoice ?? providerDefault ?? null;
  return {
    id: model.model,
    label: model.displayName?.trim() || model.model,
    ...(model.description?.trim() ? { description: model.description.trim() } : {}),
    efforts: effortOptions(uniqueValues([...discovered, defaultEffort ?? ""])),
    ...(supported ? {} : { effortsKnown: false }),
    serviceTiers: (model.serviceTiers ?? []).map((tier) => ({ ...tier })),
    defaultEffort,
    isDefault,
  };
}

export async function codexCatalog(
  { clis: { codex }, configuredDescription, defaultEffort, cwd }: CatalogSource,
  discover: NonNullable<ModelCatalogDeps["listCodexModels"]>,
): Promise<CatalogContents> {
  const configured = codex.model;
  let source: "codex-app-server" | "codex-config" = "codex-app-server";
  let discoveryError: string | undefined;
  let discovered: CodexModelDescriptor[] = [];
  try {
    discovered = await discover(codex.executable, cwd, codex.env);
  } catch (error) {
    if (!configured) throw error;
    source = "codex-config";
    discoveryError = errorMessage(error);
  }
  const visible = discovered
    .map((model) => ({ ...model, model: model.model.trim() }))
    .filter((model) => !model.hidden && model.model);
  if (configured && !visible.some((model) => model.model === configured)) {
    visible.unshift({ model: configured, description: configuredDescription });
  }
  return {
    source,
    ...withoutUndefined({ discoveryError }),
    supportsCustomModel: false,
    models: visible.map((model) =>
      codexModel(model, configured ? model.model === configured : model.isDefault === true, defaultEffort),
    ),
  };
}
