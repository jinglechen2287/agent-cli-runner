/**
 * agy's model list, read the way T3 Code reads it: open a throwaway ACP
 * session, take the model option's values, and select each model in turn to
 * read its thinking levels (they're reported for the selected model only).
 * The session never runs a prompt, so agy saves nothing; its files are
 * removed anyway.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAgyAcp } from "./agy-client.js";
import { agyDataRoot } from "./agy-paths.js";
import { removeAgySessionFiles } from "./agy-session.js";
import { discoverAcpModels, type AcpModelDescriptor } from "./acp-config.js";
import { AgyTurnError } from "./errors.js";
import { isRecord } from "./internal.js";

export type AgyModelDescriptor = AcpModelDescriptor;

const DISCOVERY_TIMEOUT_MS = 30_000;

/** agy's `--app-data-dir` and `--gemini-dir`, for a host whose sessions use
 * their own profile, and the environment to run it in (this process's by default). */
export interface AgyDiscoveryFolders {
  appDataDir?: string;
  geminiDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** Every model agy offers this account, with its thinking levels. */
export async function listAgyModels(
  executablePath: string,
  _cwd: string,
  { env = process.env, ...folders }: AgyDiscoveryFolders = {},
): Promise<AgyModelDescriptor[]> {
  const cwd = await mkdtemp(join(tmpdir(), "agent-cli-runner-agy-"));
  try {
    const { client, whenExited } = await startAgyAcp({ executablePath, cwd, env, ...folders });
    let sessionId: string | undefined;
    const deadline = setTimeout(() => client.close(), DISCOVERY_TIMEOUT_MS);
    deadline.unref?.();
    try {
      const opened = await client.request("session/new", { cwd, mcpServers: [] }, DISCOVERY_TIMEOUT_MS);
      const record = isRecord(opened) ? opened : {};
      if (typeof record.sessionId !== "string") throw new AgyTurnError("agy did not return a session id");
      sessionId = record.sessionId;
      return await discoverAcpModels(client, sessionId, record.configOptions, {
        fail: () => new AgyTurnError("agy offered no model option"),
      });
    } finally {
      clearTimeout(deadline);
      if (sessionId) await client.request("session/close", { sessionId }, 2_000).catch(() => {});
      client.close();
      await whenExited;
      if (sessionId) await removeAgySessionFiles(agyDataRoot({ env, ...folders }), sessionId);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
