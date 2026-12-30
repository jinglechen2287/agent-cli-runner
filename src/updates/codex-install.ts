/**
 * How the Codex CLI on PATH was installed, and how to parse its GitHub
 * latest-release redirect tag. Recognised installs skip `codex doctor --json`
 * during update checks; anything else falls back to doctor.
 */
import { codexHome } from "../codex/home.js";
import { resolveRealPath } from "../executable.js";
import { homebrewCaskAt } from "./homebrew.js";
import { globalNpmManagerAt, type InstallLookup } from "./npm-global.js";
import { pathWithin } from "./paths.js";

export type CodexInstall =
  | { kind: "homebrew"; cask: string; brew: string }
  | { kind: "standalone" }
  | { kind: "npm" | "bun" | "pnpm" }
  | { kind: "other" };

export const CODEX_GITHUB_LATEST_URL = "https://github.com/openai/codex/releases/latest";
export const CODEX_NPM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";

const CODEX_NPM_PACKAGE = "@openai/codex";

/** Extract the SemVer string from a GitHub latest-release redirect URL (e.g. `.../releases/tag/rust-v0.179.0`). */
export function parseCodexReleaseTag(location: string): string | null {
  const match = /\/releases\/tag\/(?:rust-)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[/?#]|$)/.exec(location);
  return match?.[1] ?? null;
}

/** The install a real binary path belongs to. The standalone
 * installer puts its releases in `codexHome`. */
export async function codexInstallAt(real: string, codexHome: string, lookup: InstallLookup): Promise<CodexInstall> {
  const cask = homebrewCaskAt(real);
  if (cask) return cask.cask === "codex" ? { kind: "homebrew", ...cask } : { kind: "other" };
  const inHome = await pathWithin(real, codexHome);
  if (inHome?.startsWith("packages/standalone/releases/")) return { kind: "standalone" };
  const manager = await globalNpmManagerAt(real, CODEX_NPM_PACKAGE, lookup);
  if (manager === "npm" || manager === "bun" || manager === "pnpm") return { kind: manager };
  return { kind: "other" };
}

/** How the Codex binary on PATH was installed. */
export async function resolveCodexInstall(
  executable: string,
  env: NodeJS.ProcessEnv,
  { platform = process.platform, globalFolder }: Pick<InstallLookup, "globalFolder"> & Partial<InstallLookup>,
): Promise<CodexInstall> {
  const real = await resolveRealPath(executable, env, { platform });
  if (!real) return { kind: "other" };
  return codexInstallAt(real, codexHome(env, platform), { platform, env, globalFolder });
}
