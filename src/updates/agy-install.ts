/**
 * Where agy's releases are published and how it was installed. The
 * auto-updater that agy itself uses publishes `{version, url, sha512}` for each platform.
 */
import { join } from "node:path";
import { resolveRealPath, type ResolveExecutableOptions } from "../executable.js";
import { homeFolder } from "../folders.js";
import { homebrewCaskAt } from "./homebrew.js";
import { parseJsonRecord } from "./json.js";
import { pathWithin } from "./paths.js";

const AGY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const RELEASE_URL_PREFIX = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";

/** The auto-updater's name for a platform, e.g. `darwin_arm64`. */
export function antigravityCliTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  musl = false,
): string | null {
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) return null;
  const os = platform === "win32" ? "windows" : platform;
  return `${os}_${arch === "x64" ? "amd64" : arch}${platform === "linux" && musl ? "_musl" : ""}`;
}

let musl: boolean | undefined;

/** Whether this machine is a Linux on musl rather than glibc. Asked once:
 * building the report that says so takes a while. */
function isMusl(): boolean {
  if (process.platform !== "linux") return false;
  if (musl === undefined) {
    const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
    musl = !report?.header?.glibcVersionRuntime;
  }
  return musl;
}

/** The manifest URL for a platform, this machine's by default, or null on a platform agy doesn't ship. */
export function agyManifestUrl(platform: NodeJS.Platform = process.platform): string | null {
  const target = antigravityCliTarget(platform, process.arch, platform === "linux" && isMusl());
  return target ? `${AGY_MANIFEST_BASE}/${target}.json` : null;
}

/** The version a manifest names, when the manifest is well formed and points
 * at Google's release bucket. */
export function parseAgyManifest(text: string): string | null {
  const manifest = parseJsonRecord(text);
  if (!manifest) return null;
  const { version, url, sha512 } = manifest;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return null;
  if (typeof url !== "string" || !url.startsWith(`${RELEASE_URL_PREFIX}${version}-`)) return null;
  if (typeof sha512 !== "string" || !/^[a-fA-F0-9]{128}$/.test(sha512)) return null;
  return version;
}

export type AgyInstall = { kind: "native" } | { kind: "homebrew"; cask: string; brew: string } | { kind: "unknown" };

/** How the agy on PATH was installed: Homebrew's antigravity-cli cask, the
 * official installer (`~/.local/bin/agy`), or something this library can't
 * vouch for, such as a binary copied somewhere by hand. */
export async function resolveAgyInstall(
  executable: string,
  env: NodeJS.ProcessEnv,
  { platform = process.platform }: Pick<ResolveExecutableOptions, "platform"> = {},
): Promise<AgyInstall> {
  const real = await resolveRealPath(executable, env, { platform });
  if (!real) return { kind: "unknown" };
  const cask = homebrewCaskAt(real);
  if (cask) return cask.cask === "antigravity-cli" ? { kind: "homebrew", ...cask } : { kind: "unknown" };
  // The official installer writes the binary itself to ~/.local/bin/agy.
  const file = await pathWithin(real, join(homeFolder(env, platform), ".local", "bin"));
  return { kind: file === "agy" ? "native" : "unknown" };
}
