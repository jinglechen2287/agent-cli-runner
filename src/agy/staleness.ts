/** What agy read as it started, or as it had a conversation open, to tell later
 * whether a new process would read something else. */
import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { mapBounded } from "../concurrency.js";
import { resolveExecutable } from "../executable.js";
import { isRecord } from "../internal.js";
import { agyDataRoot, agyGeminiDir, isAgyId, isPlainName, literalPath, type AgyDataPlace } from "./paths.js";
import { hashFolder, type ReadBudget } from "./records.js";

/** A settings folder with more files than this isn't compared, and its process never counts as current. */
const MAX_FILES = 5_000;
const MAX_DEPTH = 8;
const SKIPPED = new Set([".git", "node_modules"]);

/** Files looked at together: a folder of thousands would use up the handles this process may have. */
export const FILES_AT_ONCE = 16;

/** What a file that isn't there answers with. A link to itself leads to none either. */
const GONE: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
const isGone = (error: unknown): boolean => isRecord(error) && typeof error.code === "string" && GONE.has(error.code);

/** A file's size and time, or "-" when it isn't there. Rejects when that can't be told. */
async function stamp(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${path}:${info.size}:${info.mtimeMs}`;
  } catch (error) {
    if (isGone(error)) return `${path}:-`;
    throw error;
  }
}

/** Every file below `folder`, linked ones too, since a skill's folder is often a link. Folders
 * themselves don't count: agy makes empty ones for skills. Rejects when one can't be read. */
async function filesBelow(folder: string, found: string[] = [], depth = 0): Promise<string[]> {
  if (depth > MAX_DEPTH) throw new Error("too many folders");
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
    if (isGone(error)) return [];
    throw error;
  });
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(folder, entry.name);
    const isFolder =
      entry.isDirectory() ||
      (entry.isSymbolicLink() &&
        (await stat(path).then(
          (info) => info.isDirectory(),
          () => false,
        )));
    if (isFolder) await filesBelow(path, found, depth + 1);
    else if (found.push(path) > MAX_FILES) throw new Error("too many files");
  }
  return found;
}

/** What agy reads as it starts, to compare with later: the program, its settings, rules, skills,
 * plugins and MCP servers, and the project's own skills. Undefined when there is too much of it, or not all of it can be read. */
export async function settingsState(
  cwd: string,
  { env = process.env, executablePath, geminiDir, appDataDir }: Partial<AgyDataPlace> & { executablePath?: string },
): Promise<string | undefined> {
  const program = executablePath || "agy";
  const home = agyGeminiDir({ geminiDir, env });
  const files = [
    resolveExecutable(program, env, { cwd }) ?? program,
    ...["GEMINI.md", "AGENTS.md", "settings.json"].map((name) => join(home, name)),
    join(agyDataRoot({ geminiDir, appDataDir, env }), "settings.json"),
  ];
  try {
    const folders = [join(home, "config"), join(cwd, ".agents"), join(cwd, ".gemini")];
    // One after another, so that they share the limit on files.
    const found: string[] = [];
    for (const folder of folders) await filesBelow(folder, found);
    return (await mapBounded([...files, ...found].sort(), FILES_AT_ONCE, stamp)).join("\n");
  } catch {
    return undefined;
  }
}

/** The state of a saved conversation, whose newest steps are in the log beside
 * it. Undefined when it can't be told. */
export async function conversationState(root: string, sessionId: string): Promise<string | undefined> {
  if (!isAgyId(sessionId)) return undefined;
  const stamps = [".db", ".db-wal"].map((suffix) => stamp(join(root, "conversations", `${sessionId}${suffix}`)));
  return (await Promise.all(stamps).catch(() => undefined))?.join("\n");
}

/** Whether agy has no folder for a server, rather than one that can't be read. */
async function undescribed(root: string, server: string): Promise<boolean> {
  // Any other name could lead elsewhere.
  if (!isPlainName(server)) return false;
  return lstat(join(root, "mcp", server)).then(
    () => false,
    (error: unknown) => isRecord(error) && error.code === "ENOENT",
  );
}

/** How much of all the servers' tool descriptions is read to compare them once.
 * With more than this, whether they changed can't be told. */
export const DESCRIPTION_BYTES = 16 * 1024 * 1024;

/** What agy wrote of a server's tools as it connected, for its model to read before it calls one.
 * Every agy process writes to the same folder. By content, since another process with the same
 * tools writes the same. Undefined when it can't be told. */
export async function toolsState(root: string, server: string, budget: ReadBudget): Promise<string | undefined> {
  const folder = await literalPath(root, ["mcp", server]);
  if (folder === undefined) return (await undescribed(root, server)) ? "none" : undefined;
  return hashFolder(folder, budget);
}
