/**
 * Hermes's model list, read from a throwaway session that is deleted
 * afterwards. Nothing is switched: Hermes lists every configured provider's
 * models in one option, and one global list of reasoning efforts.
 */
import { findOption, parseConfigOptions, type AcpModelDescriptor } from "../acp/config.js";
import { openThrowaway, readThrowawaySession } from "../acp/discovery.js";
import { ownOptions } from "../own-options.js";
import { HermesTurnError } from "../errors.js";
import { safeCallback } from "../internal.js";
import type { CliLaunchOptions } from "../types.js";
import { hermesAccount } from "./account.js";
import { hermesRequestError, openHermesConversation } from "./client.js";
import type { HermesExec } from "./options.js";
import { INHERITED_EFFORT } from "./settings.js";

export type HermesModelDescriptor = AcpModelDescriptor;

/** Long enough for Hermes to start its gateway first. */
const DISCOVERY_TIMEOUT_MS = 120_000;

export interface ListHermesModelsOptions extends CliLaunchOptions {
  /** The caller's folder. A relative `executablePath` is found from it. */
  cwd: string;
  /** The Hermes profile whose models to list. */
  profile?: string;
  /** Gives up on listing, and rejects with AbortError. */
  signal?: AbortSignal;
  exec?: HermesExec;
  /** Short notes on cleanup that failed. */
  onDiagnostic?: (message: string) => void;
}

/** The models in a session's config options. Only the current model lists
 * its service tiers: Hermes shows the tiers of the selected model alone. */
function hermesModelsFrom(configOptions: unknown): HermesModelDescriptor[] {
  const options = parseConfigOptions(configOptions) ?? [];
  const model = findOption(options, "model");
  if (!model) throw new HermesTurnError("Hermes offered no model option");
  const effort = findOption(options, "thought_level");
  const efforts = (effort?.values ?? []).map((choice) => choice.value).filter((value) => value !== INHERITED_EFFORT);
  const currentEffort =
    effort?.currentValue && effort.currentValue !== INHERITED_EFFORT ? effort.currentValue : undefined;
  const tiers = findOption(options, "service_tier")?.values.map((choice) => choice.value) ?? [];
  return model.values.map((choice) => {
    const isCurrent = choice.value === model.currentValue;
    return {
      id: choice.value,
      label: choice.name ?? choice.value,
      efforts: [...efforts],
      ...(isCurrent && currentEffort ? { defaultEffort: currentEffort } : {}),
      ...(isCurrent && tiers.length ? { serviceTiers: [...tiers] } : {}),
      isCurrent,
    };
  });
}

/** Every model the profile offers. The session it reads them from is opened
 * in a temp folder and deleted afterwards; a failed delete goes to
 * `onDiagnostic`. */
export function listHermesModels(given: ListHermesModelsOptions): Promise<HermesModelDescriptor[]> {
  const { cwd, executablePath = "hermes", ...options } = ownOptions(given);
  const { profile, spawnFn, exec, env } = options;
  const account = hermesAccount({ env, profile, spawnFn, exec });
  const diagnose = (message: string): void => safeCallback(() => options.onDiagnostic?.(message));
  return readThrowawaySession({
    cwd,
    executablePath,
    tempPrefix: "agent-cli-runner-hermes-models-",
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    signal: options.signal,
    open: (start) =>
      openThrowaway(
        start,
        (folder) => account.start({ cwd: folder, executablePath: start.executablePath, signal: start.signal }),
        ({ client, agent }) =>
          openHermesConversation(
            client,
            agent,
            { kind: "new" },
            { cwd: start.cwd, mcpServers: [] },
            DISCOVERY_TIMEOUT_MS,
          ),
      ),
    read: async ({ opened }) => hermesModelsFrom(opened.configOptions),
    saved: {
      label: "Hermes",
      registry: account.registry,
      key: account.key,
      while: account.removesWhile,
      remove: ({ sessionId }, { executablePath }) => account.remove(sessionId, { executablePath }),
    },
    toError: (error) => hermesRequestError(error, "Hermes could not list its models", { phase: "open" }),
    timedOut: (cause) => new HermesTurnError("Hermes model discovery timed out", { code: "timeout", cause }),
    diagnose,
  });
}
