/**
 * OpenCode's model list, read from a throwaway ACP session in the host's
 * folder (so project models count), which is deleted afterwards.
 */
import { hasCapability, type AcpModelDescriptor } from "../acp/config.js";
import { discoverAcpModels, openThrowaway, readThrowawaySession } from "../acp/discovery.js";
import { closeAcpSession } from "../acp/open.js";
import { ownOptions } from "../own-options.js";
import { OpencodeTurnError } from "../errors.js";
import { safeCallback, withoutUndefined } from "../internal.js";
import type { CliLaunchOptions } from "../types.js";
import { opencodeAccount } from "./account.js";
import { opencodeRequestError, opencodeTurnError, openOpencodeConversation } from "./client.js";
import { opencodeLaunch } from "./config.js";

export type OpencodeModelDescriptor = AcpModelDescriptor;

const DISCOVERY_TIMEOUT_MS = 60_000;

const deletes = (capabilities: Record<string, unknown>): boolean =>
  hasCapability(capabilities, "sessionCapabilities", "delete");

export interface ListOpencodeModelsOptions extends CliLaunchOptions {
  /** The caller's folder. A relative `executablePath` is found from it. */
  cwd: string;
  /** Gives up on listing, and rejects with AbortError. */
  signal?: AbortSignal;
  /** Short notes on cleanup that failed. */
  onDiagnostic?: (message: string) => void;
}

/** Every model OpenCode offers in `cwd`, with its thinking levels. A model
 * OpenCode refuses to switch to is listed with them unknown; a timeout or a
 * lost process fails the whole list rather than returning part of it. */
export async function listOpencodeModels(given: ListOpencodeModelsOptions): Promise<OpencodeModelDescriptor[]> {
  const { cwd, executablePath = "opencode", ...options } = ownOptions(given);
  const account = opencodeAccount({
    env: options.env,
    cwd,
    launch: opencodeLaunch({ role: "session" }),
    spawnFn: options.spawnFn,
  });
  return readThrowawaySession({
    cwd,
    executablePath,
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    signal: options.signal,
    open: (start) =>
      openThrowaway(
        start,
        (folder) => account.start({ cwd: folder, executablePath: start.executablePath }, start.signal),
        ({ client, agent }) =>
          openOpencodeConversation(
            client,
            agent,
            { kind: "new" },
            { cwd: start.cwd, mcpServers: [] },
            DISCOVERY_TIMEOUT_MS,
          ),
      ),
    read: ({ client, sessionId, opened }) =>
      discoverAcpModels(client, sessionId, opened.configOptions, {
        fail: opencodeTurnError,
        skipFailedModels: true,
      }),
    async closeSession({ client, agent, sessionId }) {
      if (!deletes(agent.capabilities)) await closeAcpSession(client, agent.capabilities, sessionId);
    },
    saved: {
      label: "OpenCode",
      registry: account.registry,
      key: account.key,
      while: account.removesWhile,
      async remove({ client, sessionId, agent }, start) {
        if (!deletes(agent.capabilities)) return;
        await account.remove({
          sessionId,
          client,
          place: start,
          ...withoutUndefined({ onDiagnostic: options.onDiagnostic }),
        });
      },
    },
    toError: (error) => opencodeRequestError(error, "OpenCode could not list its models"),
    timedOut: (cause) => new OpencodeTurnError("OpenCode model discovery timed out", { code: "timeout", cause }),
    diagnose: (message) => safeCallback(() => options.onDiagnostic?.(message)),
  });
}
