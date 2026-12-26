/**
 * OpenCode's model list, read from a throwaway ACP session in the host's
 * folder (so project models count), which is deleted afterwards.
 */
import { resolve } from "node:path";
import { discoverAcpModels, type AcpModelDescriptor } from "./acp-config.js";
import { OpencodeTurnError } from "./errors.js";
import { isRecord } from "./internal.js";
import { hasCapability } from "./acp-config.js";
import { startOpencodeAcp } from "./opencode-client.js";
import { opencodeChildEnv, opencodeLaunch } from "./opencode-config.js";
import { deleteOpencodeSessions, type StartOpencodeCleanup } from "./opencode-session.js";
import type { SpawnFn } from "./types.js";

export type OpencodeModelDescriptor = AcpModelDescriptor;

const DISCOVERY_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 5_000;

export interface ListOpencodeModelsOptions {
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
}

/** Every model OpenCode offers in `cwd`, with its thinking levels. A model
 * OpenCode refuses to switch to is listed without them; a timeout or a lost
 * process fails the whole list rather than returning part of it. */
export async function listOpencodeModels(
  executablePath: string,
  folder: string,
  options: ListOpencodeModelsOptions = {},
): Promise<OpencodeModelDescriptor[]> {
  const cwd = resolve(folder);
  const env = opencodeChildEnv(options.env ?? process.env, opencodeLaunch({ role: "session" }));
  const launch = { executablePath, cwd, env, ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}) };
  const start: StartOpencodeCleanup = (signal) => startOpencodeAcp({ ...launch, signal });
  const { client, whenExited, agent } = await startOpencodeAcp(launch);
  let alive = true;
  client.onClose(() => {
    alive = false;
  });
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    client.close();
  }, DISCOVERY_TIMEOUT_MS);
  deadline.unref?.();
  let sessionId: string | undefined;
  try {
    const opened = await client.request("session/new", { cwd, mcpServers: [] }, DISCOVERY_TIMEOUT_MS);
    const record = isRecord(opened) ? opened : {};
    if (typeof record.sessionId !== "string") throw new OpencodeTurnError("OpenCode did not return a session id");
    sessionId = record.sessionId;
    return await discoverAcpModels(client, sessionId, record.configOptions, {
      fail: (message) => new OpencodeTurnError(message),
      skipFailedModels: true,
    });
  } catch (error) {
    if (timedOut) throw new OpencodeTurnError("OpenCode model discovery timed out", { code: "timeout", cause: error });
    throw error;
  } finally {
    clearTimeout(deadline);
    if (sessionId) {
      if (hasCapability(agent.capabilities, "sessionCapabilities", "delete")) {
        await deleteOpencodeSessions({ ids: [sessionId], ...(alive ? { client } : {}), start });
      } else if (alive) {
        await client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS).catch(() => {});
      }
    }
    client.close();
    await whenExited;
  }
}
