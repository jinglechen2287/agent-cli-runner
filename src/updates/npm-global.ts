/**
 * Recognise a global npm, bun, pnpm or yarn package folder from a resolved
 * binary path. Shared by the CLI install classifiers, so that a project's own
 * `node_modules` is never mistaken for a global install.
 */
import { envValue } from "../child-env.js";
import { homeFolder } from "../folders.js";
import { followed, slashed } from "./paths.js";

type NonNpmGlobalManager = "bun" | "pnpm" | "yarn";

/** A manager that says where its global packages are: `npm root -g`,
 * `pnpm root -g` and `yarn global dir`. bun has no such command. */
export type AskedManager = "npm" | "pnpm" | "yarn";

/** What it takes to tell a global install from a project's own copy. */
export interface InstallLookup {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** The folder a manager answers with, or null when it doesn't say. */
  globalFolder: (manager: AskedManager) => Promise<string | null>;
}

/** The bun, pnpm or yarn whose global folder a path is named like
 * (case-insensitive, forward or backslashes). Only a hint: a project can sit
 * in a folder of that name. */
export function nonNpmManagerNamedIn(rawPath: string): NonNpmGlobalManager | null {
  const normalized = slashed(rawPath).toLowerCase();
  if (normalized.includes("/.bun/install/global/")) return "bun";
  if (/\/pnpm\/global\//.test(normalized)) return "pnpm";
  if (normalized.includes("/yarn/global/") || normalized.includes("/yarn/data/global/")) return "yarn";
  return null;
}

/** Where bun keeps its global packages and the commands they bring, from the
 * variables bun reads (`open_global_dir` in its source, 1.4.4). Either one set
 * in the user's `bunfig.toml` instead is not seen. */
export function bunGlobalFolders(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): { packages: string; bin: string } {
  const value = (name: string): string | undefined => envValue(env, name, platform) || undefined;
  // On Windows bun never looks at HOME, which a Unix shell there may set.
  const home = (platform === "win32" ? value("USERPROFILE") : undefined) ?? homeFolder(env, platform);
  const bun = slashed(value("BUN_INSTALL") ?? `${slashed(value("XDG_CACHE_HOME") ?? home)}/.bun`);
  return {
    packages: `${slashed(value("BUN_INSTALL_GLOBAL_DIR") ?? `${bun}/install/global`)}/node_modules`,
    bin: value("BUN_INSTALL_BIN") ?? `${bun}/bin`,
  };
}

/** A path to compare with others of its platform. Windows ignores the case. */
const comparable = (path: string, platform: NodeJS.Platform): string =>
  platform === "win32" ? slashed(path).toLowerCase() : slashed(path);

/** Where a folder leads once links are followed, to compare with a real path. */
const comparableFolder = async (named: string, platform: NodeJS.Platform): Promise<string> =>
  comparable(await followed(named), platform);

/** Whether two names lead to one folder. */
export const sameFolder = async (one: string, other: string, platform: NodeJS.Platform): Promise<boolean> =>
  (await comparableFolder(one, platform)) === (await comparableFolder(other, platform));

/** The global package manager that owns `packageName` at `realPath`, or null
 * when that is not a global folder this can vouch for. Being somewhere in a
 * manager's folder is not enough, since a project can sit there: the manager's
 * own entry for the package has to lead to this copy. */
export async function globalNpmManagerAt(
  realPath: string,
  packageName: string,
  { platform, env, globalFolder }: InstallLookup,
): Promise<"npm" | NonNpmGlobalManager | null> {
  const path = comparable(realPath, platform);
  // The nearest one: a package can hold a project with a copy of its own.
  const at = path.lastIndexOf(`/node_modules/${packageName}/`);
  if (at === -1) return null;
  const copy = `${path.slice(0, at)}/node_modules/${packageName}`;
  /** Whether the entry in the `node_modules` folder `packages` is this copy.
   * pnpm's is a link into its store. */
  const isEntryOf = async (packages: string): Promise<boolean> =>
    copy === (await comparableFolder(`${slashed(packages)}/${packageName}`, platform));
  if (await isEntryOf(bunGlobalFolders(env, platform).packages)) return "bun";
  const named = nonNpmManagerNamedIn(path);
  if (named === "pnpm" || named === "yarn") {
    const answer = await globalFolder(named);
    // yarn names the folder above its `node_modules`.
    if (answer && (await isEntryOf(named === "yarn" ? `${slashed(answer)}/node_modules` : answer))) return named;
  }
  if (platform === "win32") {
    const appData = envValue(env, "APPDATA", platform);
    if (appData && (await isEntryOf(`${slashed(appData)}/npm/node_modules`))) return "npm";
  } else if (!path.slice(0, at).endsWith("/lib")) {
    return null;
  }
  // A project can sit in a folder named `lib` too, and its updater would then
  // change the global copy. Only npm knows where that one is.
  const global = await globalFolder("npm");
  return global && (await isEntryOf(global)) ? "npm" : null;
}
