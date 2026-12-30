/**
 * agy's model list: open a throwaway ACP session, take the model option's values, and select each model in turn to
 * read its thinking levels (they're reported for the selected model only).
 * The session never runs a prompt, so agy saves nothing; its files are
 * removed anyway.
 */
import type { AcpModelDescriptor } from "../acp/config.js";
import { discoverAcpModels, openThrowaway, readThrowawaySession } from "../acp/discovery.js";
import { closeAcpSession } from "../acp/open.js";
import { ownOptions } from "../own-options.js";
import { AgyTurnError } from "../errors.js";
import { safeCallback, withoutUndefined } from "../internal.js";
import type { CliLaunchOptions } from "../types.js";
import { agyRequestError, openAgySession, startAgyAcp } from "./client.js";
import { removeAgySessionFiles } from "./files.js";
import { agyDataPlace } from "./paths.js";
import { agySessionKey, agySessions } from "./registry.js";
import { agyTook } from "./settings.js";

export type AgyModelDescriptor = AcpModelDescriptor;

const DISCOVERY_TIMEOUT_MS = 60_000;

export interface ListAgyModelsOptions extends CliLaunchOptions {
  /** The caller's folder. A relative `executablePath` is found from it. */
  cwd: string;
  /** agy's `--app-data-dir` and `--gemini-dir`, for a host whose sessions use
   * their own profile. */
  appDataDir?: string;
  geminiDir?: string;
  /** Gives up on listing, and rejects with AbortError. */
  signal?: AbortSignal;
  /** Short notes on cleanup that failed. */
  onDiagnostic?: (message: string) => void;
}

/** Every model agy offers this account, with its thinking levels. */
export function listAgyModels(options: ListAgyModelsOptions): Promise<AgyModelDescriptor[]> {
  const { cwd, executablePath = "agy", spawnFn, signal, onDiagnostic, ...place } = ownOptions(options);
  const { data, root } = agyDataPlace(place);
  const diagnose = (message: string): void => safeCallback(() => onDiagnostic?.(message));
  return readThrowawaySession({
    cwd,
    executablePath,
    tempPrefix: "agent-cli-runner-agy-",
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    signal,
    open: (start) =>
      openThrowaway(
        start,
        (folder) =>
          startAgyAcp({
            executablePath: start.executablePath,
            cwd: folder,
            signal: start.signal,
            ...withoutUndefined({ spawnFn }),
            ...data,
          }),
        (connection) =>
          openAgySession(connection, { kind: "new" }, { cwd: start.cwd, mcpServers: [] }, DISCOVERY_TIMEOUT_MS),
      ),
    read: ({ client, sessionId, opened }) =>
      discoverAcpModels(client, sessionId, opened.configOptions, {
        fail: () => new AgyTurnError("agy offered no model option"),
        taken: agyTook,
      }),
    closeSession: ({ client, agent, sessionId }) => closeAcpSession(client, agent.capabilities, sessionId),
    saved: {
      label: "agy",
      registry: agySessions,
      key: (sessionId) => agySessionKey(root, sessionId),
      while: "stopped",
      remove: ({ sessionId }) => removeAgySessionFiles(root, sessionId, diagnose),
    },
    toError: (error) => agyRequestError(error, "agy could not list its models"),
    timedOut: (cause) => new AgyTurnError("agy model discovery timed out", { code: "timeout", cause }),
    diagnose,
  });
}
