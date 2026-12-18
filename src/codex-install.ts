/**
 * How the Codex CLI on PATH was installed, and how to parse its GitHub
 * latest-release redirect tag. Recognised installs skip `codex doctor --json`
 * during update checks; anything else falls back to doctor.
 */
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { homebrewCaskAt, resolveRealPath } from "./homebrew.js";
import { globalNpmManagerAt } from "./npm-global.js";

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

/** The install a real binary path belongs to. `codexHome` is the resolved Codex home directory where the standalone installer puts `packages/standalone/releases/`. */
export function codexInstallAt(real: string, codexHome: string): CodexInstall {
  const cask = homebrewCaskAt(real);
  if (cask) return cask.cask === "codex" ? { kind: "homebrew", ...cask } : { kind: "other" };
  const path = real.replaceAll("\\", "/");
  const normalizedHome = codexHome.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalizedHome && path.startsWith(`${normalizedHome}/packages/standalone/releases/`)) {
    return { kind: "standalone" };
  }
  const manager = globalNpmManagerAt(path, CODEX_NPM_PACKAGE);
  if (manager === "npm" || manager === "bun" || manager === "pnpm") return { kind: manager };
  return { kind: "other" };
}

/** How the Codex binary on PATH was installed. Compares resolved folders so macOS `/var` vs `/private/var` matches. */
export async function resolveCodexInstall(
  executable: string,
  env: NodeJS.ProcessEnv,
): Promise<CodexInstall> {
  const real = await resolveRealPath(executable, env);
  if (!real) return { kind: "other" };
  const rawHome = env.HOME ?? env.USERPROFILE ?? homedir();
  const rawCodexHome = env.CODEX_HOME || join(rawHome, ".codex");
  const codexHome = await realpath(rawCodexHome).catch(() => rawCodexHome);
  return codexInstallAt(real, codexHome);
}
