/**
 * Grok Build's models: those an opened session reports, and the whole list
 * read from a throwaway one.
 */
import { findOption, parseConfigOptions, type AcpModelDescriptor } from "../acp/config.js";
import { discoverAcpModels, openThrowaway, readThrowawaySession } from "../acp/discovery.js";
import { ownOptions } from "../own-options.js";
import { isRecord, withoutUndefined } from "../internal.js";
import { grokRequestError, grokTurnError, openGrokConversation, startGrokAcp } from "./client.js";
import type { StartGrokAcpOptions } from "./options.js";

export type GrokModelDescriptor = AcpModelDescriptor;

const DISCOVERY_TIMEOUT_MS = 60_000;

/** The models in Grok's answer to opening a session, from its config options
 * or its older `models` field. Only the current one's efforts are known. */
export function grokSessionModels(opened: Record<string, unknown>): GrokModelDescriptor[] {
  const options = parseConfigOptions(opened.configOptions) ?? [];
  const model = findOption(options, "model");
  const effort = findOption(options, "thought_level");
  const models = isRecord(opened.models) ? opened.models : {};
  const current = model?.currentValue ?? models.currentModelId;
  const choices = model?.values.length
    ? model.values
    : (Array.isArray(models.availableModels) ? models.availableModels : [])
        .filter(isRecord)
        .map((choice) => ({ value: choice.modelId, name: choice.name }));
  return choices.flatMap(({ value, name }) => {
    if (typeof value !== "string") return [];
    const isCurrent = value === current;
    // The older `models` field says nothing of efforts.
    const effortsKnown = isCurrent && Boolean(effort ?? model?.values.length);
    return [
      {
        id: value,
        label: typeof name === "string" ? name : value,
        isCurrent,
        efforts: isCurrent && effort ? effort.values.map((choice) => choice.value) : [],
        ...(effortsKnown ? {} : { effortsKnown }),
        ...(isCurrent && effort?.currentValue ? { defaultEffort: effort.currentValue } : {}),
      },
    ];
  });
}

export type ListGrokModelsOptions = Pick<StartGrokAcpOptions, "cwd" | "env" | "executablePath" | "spawnFn" | "signal">;

/** Every model Grok offers this login, with its efforts. Grok 2.0.25 does not
 * persist unprompted sessions. Keep discovery out of the project and leave
 * user sessions untouched. */
export function listGrokModels(options: ListGrokModelsOptions): Promise<GrokModelDescriptor[]> {
  const { cwd, env, executablePath = "grok", spawnFn, signal } = ownOptions(options);
  return readThrowawaySession({
    cwd,
    executablePath,
    tempPrefix: "agent-cli-runner-grok-models-",
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    signal,
    open: (start) =>
      openThrowaway(
        start,
        (folder) =>
          startGrokAcp({
            cwd: folder,
            env,
            executablePath: start.executablePath,
            signal: start.signal,
            ...withoutUndefined({ spawnFn }),
          }),
        (started) => openGrokConversation(started, { kind: "new" }, { cwd: start.cwd, mcpServers: [] }),
      ),
    async read({ client, sessionId, opened }) {
      const option = findOption(parseConfigOptions(opened.configOptions) ?? [], "model");
      if (!option?.values.length) return grokSessionModels(opened);
      return discoverAcpModels(client, sessionId, opened.configOptions, {
        skipFailedModels: true,
        fail: grokTurnError,
      });
    },
    toError: grokRequestError,
    timedOut: (cause) => grokTurnError("Grok model discovery timed out", { code: "timeout", cause }),
  });
}
