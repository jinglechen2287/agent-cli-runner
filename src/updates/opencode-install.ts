/**
 * How the OpenCode on PATH was installed, and which OpenCode 2.x release is
 * newest. Only installs whose updater this library knows are vouched for.
 */
import { realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveExecutable, resolveRealPath } from "../executable.js";
import { homeFolder } from "../folders.js";
import { homebrewFormulaAt } from "./homebrew.js";
import { isRecord } from "../internal.js";
import { OPENCODE_MAJOR } from "../opencode/config.js";
import { bunGlobalFolders, globalNpmManagerAt, sameFolder, type InstallLookup } from "./npm-global.js";
import { followed, pathWithin } from "./paths.js";
import { compareVersions, parseVersion, type ParsedSemver } from "../semver.js";
import { parseJsonRecord } from "./json.js";

/** The install methods `opencode upgrade --method` takes that this library
 * recognizes, plus Homebrew, which is upgraded through brew. */
export type OpencodeInstall =
  | { kind: "homebrew"; formula: string; brew: string }
  | { kind: "curl" | "npm" | "pnpm" | "bun" | "yarn" }
  | { kind: "unknown" };

/** OpenCode 2's npm package. */
const OPENCODE_NPM_PACKAGE = "@opencode/cli";
export const OPENCODE_NPM_URL = `https://registry.npmjs.org/${OPENCODE_NPM_PACKAGE}`;

/** The install a real binary path belongs to. `home` is the home folder,
 * where the curl installer puts `.opencode/bin/opencode`. */
export async function opencodeInstallAt(real: string, home: string, lookup: InstallLookup): Promise<OpencodeInstall> {
  const formula = homebrewFormulaAt(real);
  if (formula) return formula.formula === "opencode" ? { kind: "homebrew", ...formula } : { kind: "unknown" };
  if ((await pathWithin(real, join(home, ".opencode", "bin"))) === "opencode") return { kind: "curl" };
  // Only a manager's global folder: `opencode upgrade --method` upgrades the
  // global copy, so a project's own node_modules is left to its project.
  const manager = await globalNpmManagerAt(real, OPENCODE_NPM_PACKAGE, lookup);
  return manager ? { kind: manager } : { kind: "unknown" };
}

const isDirectory = (path: string) =>
  stat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );

/** On Windows a package manager puts a shim on PATH, not a link: the package
 * sits beside it (npm) or in bun's global folder, for a shim in bun's `bin`. */
async function windowsPackageFolder(shim: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const dir = dirname(shim);
  const beside = join(dir, "node_modules", OPENCODE_NPM_PACKAGE);
  if (await isDirectory(beside)) return realpath(beside);
  const bun = bunGlobalFolders(env, "win32");
  if (!(await sameFolder(dir, bun.bin, "win32"))) return undefined;
  const global = join(bun.packages, OPENCODE_NPM_PACKAGE);
  return (await isDirectory(global)) ? realpath(global) : undefined;
}

/** How the OpenCode on PATH was installed. */
export async function resolveOpencodeInstall(
  executable: string,
  env: NodeJS.ProcessEnv,
  { platform = process.platform, globalFolder }: Pick<InstallLookup, "globalFolder"> & Partial<InstallLookup>,
): Promise<OpencodeInstall> {
  const lookup = { platform, env, globalFolder };
  const home = homeFolder(env, platform);
  if (platform === "win32") {
    const found = resolveExecutable(executable, env, { platform });
    if (!found) return { kind: "unknown" };
    const folder = await windowsPackageFolder(await followed(found), env);
    return folder ? opencodeInstallAt(join(folder, "bin", "opencode"), home, lookup) : { kind: "unknown" };
  }
  const real = await resolveRealPath(executable, env, { platform });
  return real ? opencodeInstallAt(real, home, lookup) : { kind: "unknown" };
}

/** `value` when it is a stable version of the major this library drives and nothing else. */
function stableVersion(value: string): ParsedSemver | undefined {
  const parsed = parseVersion(value);
  return parsed?.version === value && parsed.major === OPENCODE_MAJOR && parsed.prerelease.length === 0
    ? parsed
    : undefined;
}

/** The newest OpenCode 2.x release in the npm registry's document for
 * `@opencode/cli`: its `latest` tag while that is on major 2, otherwise the
 * highest stable 2.x version it lists. */
export function latestOpencode2(text: string): string | null {
  const document = parseJsonRecord(text);
  if (!document) return null;
  const tags = isRecord(document["dist-tags"]) ? document["dist-tags"] : {};
  if (typeof tags.latest === "string" && stableVersion(tags.latest)) return tags.latest;
  const versions = isRecord(document.versions) ? Object.keys(document.versions) : [];
  const listed = versions.map(stableVersion).filter((version) => version !== undefined);
  return listed.sort(compareVersions).at(-1)?.version ?? null;
}
