/**
 * Where agy keeps a session's files, and safe ways to reach them. The step-log
 * reader, the subagent reader and isolated-run cleanup all build their paths
 * here, so a session id can never lead outside agy's data root.
 */
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { envValue } from "../child-env.js";
import { homeFolder, withAbsoluteFolder } from "../folders.js";

/** agy's default `--app-data-dir`, beneath the gemini dir. */
const AGY_DEFAULT_APP_DATA_DIR = "antigravity-cli";

export interface AgyDataRootOptions {
  /** agy's `--gemini-dir`. */
  geminiDir?: string | undefined;
  /** agy's `--app-data-dir`, which agy joins beneath the gemini dir. */
  appDataDir?: string | undefined;
  /** The child's environment: its GEMINI_HOME and HOME decide the default. */
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

/** The gemini dir agy uses: `geminiDir`, else GEMINI_HOME, else ~/.gemini. */
export function agyGeminiDir(options: Omit<AgyDataRootOptions, "appDataDir">): string {
  if (options.geminiDir) return resolve(options.geminiDir);
  const { env, platform = process.platform } = options;
  const home = envValue(env, "GEMINI_HOME", platform);
  return home ? resolve(home) : join(homeFolder(env, platform), ".gemini");
}

/** The directory holding agy's `conversations/`, `brain/` and `annotations/`. */
export function agyDataRoot(options: AgyDataRootOptions): string {
  return join(agyGeminiDir(options), options.appDataDir || AGY_DEFAULT_APP_DATA_DIR);
}

/** Where an agy keeps its data, as it is started with it. */
export interface AgyDataPlace {
  env: NodeJS.ProcessEnv;
  geminiDir?: string;
  appDataDir?: string;
}

/** `given` as it is now, and the data root it leads to. An agy is started with
 * these and its files are found and deleted by them, though the host changes its
 * environment or this process its folder meanwhile. */
export function agyDataPlace(
  given: { env?: NodeJS.ProcessEnv | undefined; geminiDir?: string | undefined; appDataDir?: string | undefined },
  platform: NodeJS.Platform = process.platform,
): {
  data: AgyDataPlace;
  root: string;
} {
  const env = withAbsoluteFolder(given.env ?? process.env, "GEMINI_HOME", platform);
  const data: AgyDataPlace = {
    env,
    ...(given.geminiDir ? { geminiDir: resolve(given.geminiDir) } : {}),
    ...(given.appDataDir ? { appDataDir: given.appDataDir } : {}),
  };
  return { data, root: agyDataRoot({ ...data, platform }) };
}

/** A session, conversation or message id agy generates: word characters and
 * dashes only, so it can be a path segment without climbing anywhere. */
export function isAgyId(id: string): boolean {
  return /^[\w-]+$/.test(id);
}

/** Whether `name` names a file or folder right here: no separators, no `.` or `..`. */
export const isPlainName = (name: string): boolean => /^[\w.-]+$/.test(name) && name !== "." && name !== "..";

/** `root` joined with `segments`, when that path exists and no segment below
 * the root is a symbolic link. Segments must be plain names: no separators,
 * no `.` or `..`. Anything else answers undefined. */
export async function literalPath(root: string, segments: readonly string[]): Promise<string | undefined> {
  let path = root;
  for (const segment of segments) {
    if (!isPlainName(segment)) return undefined;
    path = join(path, segment);
    try {
      if ((await lstat(path)).isSymbolicLink()) return undefined;
    } catch {
      return undefined;
    }
  }
  return path;
}

/** The folder of small files agy keeps on a conversation's subagents, or of the
 * messages in its inbox, as {@link literalPath} finds it. */
export const generatedDir = (
  root: string,
  conversationId: string,
  leaf: "subagents" | "messages",
): Promise<string | undefined> => literalPath(root, ["brain", conversationId, ".system_generated", leaf]);
