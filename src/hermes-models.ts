/**
 * Hermes's model list, read from a throwaway session that is deleted
 * afterwards. Nothing is switched: Hermes lists every configured provider's
 * models in one option, and one global list of reasoning efforts.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findOption, parseConfigOptions, type AcpModelDescriptor } from "./acp-config.js";
import { HermesTurnError } from "./errors.js";
import { hermesExecutable, startHermesAcp } from "./hermes-client.js";
import { deleteReserved, type HermesExec } from "./hermes-sessions.js";
import { errorMessage, isRecord, safeCallback } from "./internal.js";
import { childEnv } from "./process.js";
import type { SpawnFn } from "./types.js";

export type HermesModelDescriptor = AcpModelDescriptor;

const DISCOVERY_TIMEOUT_MS = 90_000;
/** Hermes offers this effort only while a session follows its profile's. */
const INHERITED_EFFORT = "default";

export interface ListHermesModelsOptions {
  /** The Hermes profile whose models to list. */
  profile?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  exec?: HermesExec;
  /** Short notes on cleanup that failed. */
  onDiagnostic?: (message: string) => void;
}

/** The models in a session's config options. Only the current model lists
 * its service tiers: Hermes shows the tiers of the selected model alone. */
export function hermesModelsFrom(configOptions: unknown): HermesModelDescriptor[] {
  const options = parseConfigOptions(configOptions) ?? [];
  const model = findOption(options, "model");
  if (!model) throw new HermesTurnError("Hermes offered no model option");
  const effort = findOption(options, "thought_level");
  const efforts = (effort?.values ?? []).map((choice) => choice.value).filter((value) => value !== INHERITED_EFFORT);
  const currentEffort = effort?.currentValue && effort.currentValue !== INHERITED_EFFORT ? effort.currentValue : undefined;
  const tiers = findOption(options, "service_tier")?.values.map((choice) => choice.value) ?? [];
  return model.values.map((choice) => {
    const isCurrent = choice.value === model.currentValue;
    return {
      id: choice.value,
      label: choice.name ?? choice.value,
      efforts,
      ...(isCurrent && currentEffort ? { defaultEffort: currentEffort } : {}),
      ...(isCurrent && tiers.length ? { serviceTiers: tiers } : {}),
      isCurrent,
    };
  });
}

/** Every model the profile offers. The session it reads them from is opened
 * in a temp folder and deleted afterwards; a failed delete goes to
 * `onDiagnostic`. */
export async function listHermesModels(
  executable: string,
  cwd: string,
  options: ListHermesModelsOptions = {},
): Promise<HermesModelDescriptor[]> {
  // Resolved before the session moves to a temp folder.
  const executablePath = hermesExecutable(cwd, executable) ?? executable;
  const env = childEnv("hermes", options.env ?? process.env);
  const folder = await mkdtemp(join(tmpdir(), "agent-cli-runner-hermes-models-"));
  let sessionId: string | undefined;
  try {
    const { client, whenExited } = await startHermesAcp({
      executablePath,
      cwd: folder,
      env,
      ...(options.profile !== undefined ? { profile: options.profile } : {}),
      ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
    });
    try {
      const opened = await client.request("session/new", { cwd: folder, mcpServers: [] }, DISCOVERY_TIMEOUT_MS);
      const record = isRecord(opened) ? opened : {};
      if (typeof record.sessionId === "string" && record.sessionId) sessionId = record.sessionId;
      return hermesModelsFrom(record.configOptions);
    } finally {
      client.close();
      await whenExited;
    }
  } finally {
    if (sessionId) {
      await deleteReserved(sessionId, {
        env,
        executablePath,
        ...(options.profile !== undefined ? { profile: options.profile } : {}),
        ...(options.exec ? { exec: options.exec } : {}),
      }).catch((error: unknown) => {
        safeCallback(() => options.onDiagnostic?.(`Could not delete Hermes's model-listing session ${sessionId}: ${errorMessage(error)}`));
      });
    }
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}
