/** Checking a user's choice of model, effort and service tier against a catalog. */
import { CLAUDE_FALLBACK_EFFORTS } from "./claude.js";
import type { ModelCatalog, ModelOption, ModelSelection, ModelSelectionInput } from "./types.js";

/** The listed model a legacy agy id such as `gemini-3.8-flash-high` belongs
 * to: agy sessions accept those ids, so the catalog does too. */
function legacyAgyFamily(catalog: ModelCatalog, model: string): ModelOption | undefined {
  if (catalog.provider !== "agy") return undefined;
  const families = catalog.models.filter(({ id }) => id !== "default" && model.startsWith(`${id}-`));
  // The longest name is the closest: `x-lite-high` is an `x-lite`, not an `x`.
  return families.sort((a, b) => b.id.length - a.id.length)[0];
}

/** The effort a model runs with when none was chosen. A legacy agy id names
 * its own: the family's default would override it. */
function defaultEffort(
  model: string | null,
  listed: ModelOption | undefined,
  family: ModelOption | undefined,
): string | null {
  if (!family || !model) return listed?.defaultEffort ?? null;
  const named = model.slice(family.id.length + 1);
  return family.efforts.some(({ id }) => id === named) ? named : null;
}

/** The efforts a selection may name, or undefined when any may be tried. */
function allowedEfforts(catalog: ModelCatalog, option: ModelOption | undefined): readonly string[] | undefined {
  if (option) return option.effortsKnown === false ? undefined : option.efforts.map(({ id }) => id);
  return catalog.provider === "claude" ? CLAUDE_FALLBACK_EFFORTS : undefined;
}

export function validateSelection(catalog: ModelCatalog, input: ModelSelectionInput): ModelSelection {
  const model = input.model?.trim() || null;
  const markedDefault = catalog.models.find((candidate) => candidate.isDefault);
  const defaultOption = markedDefault ?? catalog.models[0];
  const listed = model ? catalog.models.find((candidate) => candidate.id === model) : defaultOption;
  const family = model && !listed ? legacyAgyFamily(catalog, model) : undefined;
  const option = listed ?? family;
  if (model && !option && !catalog.supportsCustomModel) {
    throw new Error(`Model is not available: ${model}`);
  }
  // A custom model (no catalog entry) still inherits the host's default
  // effort, which every catalog entry advertises via the default model —
  // otherwise the run silently drops the effort the UI displays.
  const effort =
    input.effort === undefined ? defaultEffort(model, listed ?? defaultOption, family) : input.effort?.trim() || null;
  const allowed = allowedEfforts(catalog, option ?? markedDefault);
  if (effort && allowed && !allowed.includes(effort)) {
    throw new Error(`${model ?? "Default model"} does not support effort ${effort}`);
  }
  const serviceTier = input.serviceTier?.trim() || null;
  if (serviceTier && !option?.serviceTiers.some((candidate) => candidate.id === serviceTier)) {
    throw new Error(`${model ?? "Default model"} does not support service tier ${serviceTier}`);
  }
  return { model, effort, serviceTier };
}
