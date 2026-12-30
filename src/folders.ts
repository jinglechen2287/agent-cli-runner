/** Folders as a CLI finds them, and as they really are. */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { envValue, removeEnv } from "./child-env.js";

/** The user's home folder, as a CLI started in `env` would find it. */
export function homeFolder(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  return envValue(env, "HOME", platform) ?? envValue(env, "USERPROFILE", platform) ?? homedir();
}

/** The folder a CLI started in `env` keeps its data in: the one that the
 * variable `name` says, else `fallback` in the home folder. */
export function dataFolder(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: readonly string[],
  platform: NodeJS.Platform,
): string {
  return realFolder(envValue(env, name, platform) || join(homeFolder(env, platform), ...fallback));
}

/** A copy of `env` in which the folder that `name` says is absolute. A CLI finds
 * a relative one from the folder it runs in, and not all of an account's do in the same. */
export function withAbsoluteFolder(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const copy = { ...env };
  const folder = envValue(copy, name, platform);
  if (!folder) return copy;
  removeEnv(copy, name, platform);
  copy[name] = resolve(folder);
  return copy;
}

/** `folder` without links or other spellings, as far as it exists, for a key:
 * one folder must have one key, however a caller names it. */
export function realFolder(folder: string): string {
  const absolute = resolve(folder);
  try {
    return realpathSync.native(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realFolder(parent), basename(absolute));
  }
}
