/**
 * How the OpenCode on PATH was installed, and which OpenCode 2.x release is
 * newest. Only installs whose updater this library knows are vouched for.
 */
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { homebrewFormulaAt, resolveRealPath } from "./homebrew.js";
import { isRecord } from "./internal.js";
import { resolveExecutable } from "./process.js";

/** The install methods `opencode upgrade --method` takes that this library
 * recognizes, plus Homebrew, which is upgraded through brew. */
export type OpencodeInstall =
  | { kind: "homebrew"; formula: string; brew: string }
  | { kind: "curl" | "npm" | "pnpm" | "bun" | "yarn" }
  | { kind: "unknown" };

/** OpenCode 2's npm package. */
export const OPENCODE_NPM_PACKAGE = "@opencode/cli";
export const OPENCODE_NPM_URL = `https://registry.npmjs.org/${OPENCODE_NPM_PACKAGE}`;

/** The install a real binary path belongs to. `home` is the resolved home
 * folder, where the curl installer puts `.opencode/bin/opencode`. */
export function opencodeInstallAt(real: string, home: string): OpencodeInstall {
  const formula = homebrewFormulaAt(real);
  if (formula) return formula.formula === "opencode" ? { kind: "homebrew", ...formula } : { kind: "unknown" };
  const path = real.replaceAll("\\", "/");
  if (path === `${home.replaceAll("\\", "/")}/.opencode/bin/opencode`) return { kind: "curl" };
  const pkg = `/node_modules/${OPENCODE_NPM_PACKAGE}/`;
  if (!path.includes(pkg)) return { kind: "unknown" };
  // Only a manager's global folder: `opencode upgrade --method` upgrades the
  // global copy, so a project's own node_modules is left to its project.
  if (path.includes(`/.bun/install/global${pkg}`)) return { kind: "bun" };
  if (/\/pnpm\/global\//.test(path)) return { kind: "pnpm" };
  if (path.includes(`/yarn/global${pkg}`)) return { kind: "yarn" };
  // npm's global root is `<prefix>/lib/node_modules` (`<prefix>/node_modules`
  // under `%APPDATA%\npm` on Windows). Telling it from a project that happens
  // to sit in a folder named `lib` would mean asking npm for its prefix; the
  // folder names are taken as they are.
  if (path.includes(`/lib${pkg}`) || path.includes(`/npm${pkg}`)) return { kind: "npm" };
  return { kind: "unknown" };
}

const isDirectory = (path: string) => stat(path).then((info) => info.isDirectory(), () => false);

/** On Windows a package manager puts a shim on PATH, not a link: the package
 * sits beside it (npm) or in bun's global folder next to bun's `bin`. */
async function windowsPackagePath(shim: string): Promise<string | undefined> {
  const dir = dirname(shim);
  const beside = join(dir, "node_modules", ...OPENCODE_NPM_PACKAGE.split("/"));
  if (await isDirectory(beside)) return join(beside, "bin", "opencode");
  if (dir.replaceAll("\\", "/").endsWith("/.bun/bin")) {
    const global = join(dir, "..", "install", "global", "node_modules", ...OPENCODE_NPM_PACKAGE.split("/"));
    if (await isDirectory(global)) return join(global, "bin", "opencode");
  }
  return undefined;
}

/** How the OpenCode on PATH was installed. Compares resolved folders: on
 * macOS a home under /var is really /private/var. */
export async function resolveOpencodeInstall(
  executable: string,
  env: NodeJS.ProcessEnv,
  { platform = process.platform }: { platform?: NodeJS.Platform } = {},
): Promise<OpencodeInstall> {
  const rawHome = env.HOME ?? env.USERPROFILE ?? homedir();
  const home = await realpath(rawHome).catch(() => rawHome);
  if (platform === "win32") {
    const found = resolveExecutable(executable, env, { platform });
    if (!found) return { kind: "unknown" };
    const real = await realpath(found).catch(() => found);
    const pkg = await windowsPackagePath(real);
    return pkg ? opencodeInstallAt(await realpath(pkg).catch(() => pkg), home) : { kind: "unknown" };
  }
  const real = await resolveRealPath(executable, env);
  if (!real) return { kind: "unknown" };
  // The curl installer's binary is compared by folder, resolved like `real`.
  const curlDir = await realpath(join(rawHome, ".opencode", "bin")).catch(() => undefined);
  if (curlDir && real === join(curlDir, "opencode")) return { kind: "curl" };
  return opencodeInstallAt(real, home);
}

function stableVersion(value: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** The newest OpenCode 2.x release in the npm registry's document for
 * `@opencode/cli`: its `latest` tag while that is on major 2, otherwise the
 * highest stable 2.x version it lists. */
export function latestOpencode2(text: string): string | null {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(document)) return null;
  const tags = isRecord(document["dist-tags"]) ? document["dist-tags"] : {};
  const latest = typeof tags.latest === "string" ? tags.latest : undefined;
  if (latest && stableVersion(latest)?.[0] === 2) return latest;
  const versions = isRecord(document.versions) ? Object.keys(document.versions) : [];
  let best: { version: string; parts: [number, number, number] } | undefined;
  for (const version of versions) {
    const parts = stableVersion(version);
    if (!parts || parts[0] !== 2) continue;
    if (!best || parts[1] > best.parts[1] || (parts[1] === best.parts[1] && parts[2] > best.parts[2])) {
      best = { version, parts };
    }
  }
  return best?.version ?? null;
}
