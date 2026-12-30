/**
 * How Claude Code was installed, from where its binary really lives and what
 * `claude doctor` says. The path wins where it is telling: Claude's own
 * detection calls a bun, pnpm or yarn global install `npm-global`, and `claude
 * update` would then run npm and leave that copy untouched.
 */
import { join } from "node:path";
import { resolveRealPath, type ResolveExecutableOptions } from "../executable.js";
import { homeFolder } from "../folders.js";
import { homebrewCaskAt } from "./homebrew.js";
import { nonNpmManagerNamedIn } from "./npm-global.js";
import { pathWithin, slashed } from "./paths.js";

export type ClaudeChannel = "stable" | "latest";

export type ClaudeInstall =
  /** The native installer. `claude update` updates it. */
  | { kind: "native"; channel: ClaudeChannel | null }
  /** A global or local npm install. `claude update` runs npm itself. */
  | { kind: "npm"; channel: ClaudeChannel | null }
  /** A cask Claude publishes. Its channel is the cask's, not doctor's. */
  | { kind: "homebrew"; cask: string; brew: string; channel: ClaudeChannel }
  /** Something only its own manager can update. */
  | { kind: "other"; manager: string }
  | { kind: "unknown"; likelyNative?: true };

interface ClaudeDoctor {
  /** The installation type doctor reports as running, e.g. `native`, `npm-global`, `package-manager`. */
  running: string | null;
  packageManager: string | null;
  path: string | null;
  invoked: string | null;
  configInstallMethod: string | null;
  channel: ClaudeChannel | null;
}

/** The casks Claude publishes, and the channel each follows. */
const CLAUDE_CASKS = new Map<string, ClaudeChannel>([
  ["claude-code", "stable"],
  ["claude-code@latest", "latest"],
]);

function line(output: string, label: string): string | null {
  const match = output.match(new RegExp(`^${label}:[ \\t]*(.+?)[ \\t]*$`, "im"));
  return match?.[1] ?? null;
}

/** What doctor says about the install, or null when it names none. */
export function parseClaudeDoctor(output: string): ClaudeDoctor | null {
  const running = line(output, "Running")?.split(/\s/)[0]?.toLowerCase() ?? null;
  const configInstallMethod = line(output, "Config install method")?.split(/\s/)[0]?.toLowerCase() ?? null;
  if (!running && !configInstallMethod) return null;
  const rawChannel = line(output, "Auto-update channel")?.toLowerCase();
  return {
    running,
    packageManager: line(output, "Package manager"),
    path: line(output, "Path"),
    invoked: line(output, "Invoked"),
    configInstallMethod,
    channel: rawChannel === "stable" || rawChannel === "latest" ? rawChannel : null,
  };
}

/** The manager `claude update` doesn't drive whose folder this looks like. The
 * name is enough here: it only ever refuses an update, where a wrong guess the
 * other way would have npm change some other copy. */
function globalPackageManager(path: string): string | null {
  const manager = nonNpmManagerNamedIn(path);
  if (manager) return manager;
  // pnpm's store can also appear behind a shell shim without `/pnpm/global/`.
  if (slashed(path).toLowerCase().includes("/.pnpm/")) return "pnpm";
  return null;
}

/** How Claude Code was installed, given the executable's real path and doctor's report. */
export function classifyClaudeInstall(realPath: string | null, doctor: ClaudeDoctor | null): ClaudeInstall {
  const paths = [realPath, doctor?.path, doctor?.invoked].filter((path): path is string => Boolean(path));
  for (const path of paths) {
    const cask = homebrewCaskAt(path);
    if (!cask) continue;
    const channel = CLAUDE_CASKS.get(cask.cask);
    return channel ? { kind: "homebrew", ...cask, channel } : { kind: "other", manager: "homebrew" };
  }
  for (const path of paths) {
    const manager = globalPackageManager(path);
    if (manager) return { kind: "other", manager };
  }
  if (!doctor) return { kind: "unknown" };
  const { channel } = doctor;
  switch (doctor.running) {
    case "native":
      return { kind: "native", channel };
    case "npm-global":
    case "npm-local":
      return { kind: "npm", channel };
    case "package-manager":
      return { kind: "other", manager: doctor.packageManager ?? "a package manager" };
    case "development":
      return { kind: "other", manager: "development" };
    case null:
      break;
    default:
      return { kind: "unknown" };
  }
  // Builds before the Running line said only what the config recorded.
  switch (doctor.configInstallMethod) {
    case "native":
      return { kind: "native", channel };
    case "global":
    case "local":
      return { kind: "npm", channel };
    default:
      return { kind: "unknown" };
  }
}

/** Whether `realPath` sits under `<home>/.local/share/claude/versions/`, the
 * layout Claude Code's native installer uses. */
async function isNativeClaudePath(
  realPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<boolean> {
  return (
    (await pathWithin(realPath, join(homeFolder(env, platform), ".local", "share", "claude", "versions"))) !== undefined
  );
}

/** How the Claude Code on PATH was installed. `doctorOutput` is null when
 * `claude doctor` has not run yet or could not be run. The answer is then
 * `unknown` unless the binary's path alone settles the install. */
export async function resolveClaudeInstall(
  executable: string,
  env: NodeJS.ProcessEnv,
  doctorOutput: string | null,
  { platform = process.platform }: Pick<ResolveExecutableOptions, "platform"> = {},
): Promise<ClaudeInstall> {
  const realPath = await resolveRealPath(executable, env, { platform });
  const classified = classifyClaudeInstall(realPath, doctorOutput === null ? null : parseClaudeDoctor(doctorOutput));
  if (
    doctorOutput === null &&
    classified.kind === "unknown" &&
    realPath &&
    (await isNativeClaudePath(realPath, env, platform))
  ) {
    return { kind: "unknown", likelyNative: true };
  }
  return classified;
}
