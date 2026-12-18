/**
 * Recognise a global npm, bun, pnpm or yarn package directory from a resolved
 * binary path. Shared by CLI install classifiers so a project's own
 * `node_modules` is never mistaken for a global install.
 */
export type GlobalNpmManager = "npm" | "bun" | "pnpm" | "yarn";
export type NonNpmGlobalManager = "bun" | "pnpm" | "yarn";

/** Recognise a bun, pnpm or yarn global package directory in a path (case-insensitive, forward or backslashes). */
export function nonNpmGlobalManagerAt(rawPath: string): NonNpmGlobalManager | null {
  const normalized = rawPath.replaceAll("\\", "/").toLowerCase();
  if (normalized.includes("/.bun/install/global/")) return "bun";
  if (/\/pnpm\/global\//.test(normalized)) return "pnpm";
  if (normalized.includes("/yarn/global/") || normalized.includes("/yarn/data/global/")) return "yarn";
  return null;
}

/** The global package manager that owns `packageName` at `realPath`, or null when `realPath` is not inside a recognised global directory for that package. */
export function globalNpmManagerAt(realPath: string, packageName: string): GlobalNpmManager | null {
  const path = realPath.replaceAll("\\", "/");
  const pkg = `/node_modules/${packageName}/`;
  if (!path.includes(pkg)) return null;
  const nonNpm = nonNpmGlobalManagerAt(path);
  if (nonNpm) return nonNpm;
  // npm's global root is `<prefix>/lib/node_modules` (`<prefix>/node_modules`
  // under `%APPDATA%\npm` on Windows). Telling it from a project that happens
  // to sit in a folder named `lib` would mean asking npm for its prefix; the
  // folder names are taken as they are.
  if (path.includes(`/lib${pkg}`) || path.includes(`/npm${pkg}`)) return "npm";
  return null;
}
