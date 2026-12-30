/** Taking in what the host passes, so that nothing it changes afterwards counts. */
import type { AcpMcpServer } from "./types.js";
import { resolve } from "node:path";
import { invalidOptions } from "./errors.js";
import { errorMessage } from "./internal.js";
import type { AgentProvider } from "./providers.js";

/** The options that name something, or are a text. */
const TEXTS = [
  "executablePath",
  "model",
  "effort",
  "mode",
  "serviceTier",
  "profile",
  "turnCwd",
  "appendSystemPrompt",
  "resumeSessionId",
  "forkSessionId",
  "newSessionId",
] as const;
type Texts = { [Name in (typeof TEXTS)[number]]?: string | null };

/** A copy of `given` in which a blank name or text counts as none: a host may
 * pass on an empty settings field. */
export function withoutBlank<T extends Texts>(given: T): T {
  const own = { ...given };
  for (const name of TEXTS) if (own[name] === "") delete own[name];
  return own;
}

/** The environment a CLI is to run in, as it is now: the one given, or this
 * process's. Whose conversation a call is about, and as whom it runs, is read
 * from it more than once, and may not change in between. */
export const ownEnv = (given: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv => ({ ...(given ?? process.env) });

/** A session's options, no longer shared with the caller: what the runner
 * checks, launches with and later deletes by can't change under it. Nor can its
 * folder, though this process moves to another one. */
export function ownOptions<T extends Texts & { cwd?: string; mcpServers?: AcpMcpServer[]; env?: NodeJS.ProcessEnv }>(
  given: T,
): T & { env: NodeJS.ProcessEnv } {
  const lists = Object.fromEntries(
    Object.entries(given).flatMap(([name, value]: [string, unknown]) =>
      Array.isArray(value) ? [[name, [...value]]] : [],
    ),
  );
  const own = {
    ...withoutBlank(given),
    ...lists,
    ...(given.cwd === undefined ? {} : { cwd: resolve(given.cwd) }),
    env: ownEnv(given.env),
  };
  // Empty in another shape, it is none as well.
  if (!Array.isArray(given.mcpServers)) {
    delete own.mcpServers;
    return own;
  }
  const mcpServers = given.mcpServers.map((server): AcpMcpServer =>
    "url" in server
      ? { ...server, ...(server.headers ? { headers: { ...server.headers } } : {}) }
      : {
          ...server,
          ...(server.args ? { args: [...server.args] } : {}),
          ...(server.env ? { env: { ...server.env } } : {}),
        },
  );
  return { ...own, mcpServers };
}

/** A turn's options, no longer shared with the caller, who may reuse the object
 * for something else while the turn still gets ready. Relative image paths start
 * from `cwd`, whatever folder this process is in. */
export function ownTurn<T extends Texts & { imagePaths?: string[] }>(given: T, cwd: string): T {
  return {
    ...withoutBlank(given),
    ...(given.imagePaths ? { imagePaths: given.imagePaths.map((path) => resolve(cwd, path)) } : {}),
  };
}

/** A deep copy of an option that goes to a CLI as JSON. One that can't, such as
 * a function, a proxy or an object that holds itself, is refused. */
export function copyPlain<T>(provider: AgentProvider, name: string, value: T): T {
  try {
    const copy = structuredClone(value);
    JSON.stringify(copy);
    return copy;
  } catch (error) {
    throw invalidOptions(provider, `${name} must be plain data: ${errorMessage(error)}`);
  }
}
