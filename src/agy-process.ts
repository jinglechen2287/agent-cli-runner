/**
 * A signed-in `agy acp` process that outlives the sessions opened on it, one
 * at a time. Starting agy takes over a second, most of it spent asking Google
 * about the account and its models, so a host that expects another turn keeps
 * the process, as T3 Code does.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startAgyAcp, type StartedAgyAcp } from "./agy-client.js";
import { agyDataRoot, agyGeminiDir } from "./agy-paths.js";
import { withoutUndefined } from "./internal.js";
import { resolveExecutable } from "./process.js";
import type { SpawnFn } from "./types.js";

/** What the process is started with, and every session opened on it runs with. */
export interface AgyProcessLaunch {
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  geminiDir?: string;
  appDataDir?: string;
  authMethod?: string;
  /** Answer every approval agy asks for with "allow once", and start agy
   * with `--dangerously-skip-permissions`, since a subagent's approvals never
   * reach the host and would otherwise hold its turn forever. */
  dangerouslySkipPermissions?: boolean;
}

export interface AgyProcessOptions extends AgyProcessLaunch {
  cwd: string;
  /** Gives up on starting. */
  signal?: AbortSignal;
}

export interface AgyProcess {
  /** It takes no more sessions. A session ends it when it can't be sure that nothing of its own still runs there. */
  readonly closed: boolean;
  /** Whether a session opened on it now would be like one on a new process. Not while a session is open, nor once a file agy reads as it starts has changed, agy was updated, something else wrote to a conversation after its session closed, which agy answers from its own older copy of, or another agy replaced the descriptions its model reads of the tools of an MCP server a session brought. Sign-ins aren't looked at: a host that lets its user change accounts checks that itself. */
  isCurrent(): Promise<boolean>;
  onClose(handler: (error: Error) => void): () => void;
  close(): Promise<void>;
}

/** A session's hold on the process, until it is released or the process ends. */
export interface AgyProcessLease {
  started: StartedAgyAcp;
  launch: AgyProcessLaunch;
  /** The session has opened with these MCP servers, by name, whose tools the model reads of in files. */
  opened(servers: readonly string[]): Promise<void>;
  /** The session has closed and left nothing running, so the process can take another. */
  release(sessionId: string): Promise<void>;
}

const leases = new WeakMap<AgyProcess, (cwd: string) => AgyProcessLease>();

/** Takes the process for a session in `cwd`. Throws when it has closed, has a session open, or was started in another folder. */
export function leaseAgyProcess(held: AgyProcess, cwd: string): AgyProcessLease {
  const lease = leases.get(held);
  if (!lease) throw new Error("not a process startAgyProcess started");
  return lease(cwd);
}

/** A session's options without those that belong to its process. */
export function withoutLaunch<T extends AgyProcessLaunch>(options: T): Omit<T, keyof AgyProcessLaunch> {
  const { executablePath: _path, env: _env, spawnFn: _spawn, geminiDir: _gemini, appDataDir: _data, authMethod: _auth, dangerouslySkipPermissions: _skip, ...own } = options;
  return own;
}

/** A settings folder with more files than this isn't compared, and its process never counts as current. */
const MAX_FILES = 5_000;
const MAX_DEPTH = 8;
const SKIPPED = new Set([".git", "node_modules"]);

/** A file's size and time, or "-" when it isn't there. */
async function stamp(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${path}:${info.size}:${info.mtimeMs}`;
  } catch {
    return `${path}:-`;
  }
}

/** Every file below `folder`, linked ones too, since a skill's folder is often a link. Folders themselves don't count: agy makes empty ones for skills. */
async function filesBelow(folder: string, found: string[] = [], depth = 0): Promise<string[]> {
  if (depth > MAX_DEPTH) throw new Error("too many folders");
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join(folder, entry.name);
    const isFolder = entry.isDirectory() || (entry.isSymbolicLink() && await stat(path).then((info) => info.isDirectory(), () => false));
    if (isFolder) await filesBelow(path, found, depth + 1);
    else if (found.push(path) > MAX_FILES) throw new Error("too many files");
  }
  return found;
}

/** What agy reads as it starts, to compare with later: the program, its settings, rules, skills, plugins and MCP servers, and the project's own skills. Undefined when there is too much of it. */
async function settingsState(cwd: string, { env = process.env, executablePath, geminiDir, appDataDir }: AgyProcessLaunch): Promise<string | undefined> {
  const program = executablePath || "agy";
  const home = agyGeminiDir({ geminiDir, env });
  const files = [
    resolveExecutable(program, env, { cwd }) ?? program,
    ...["GEMINI.md", "AGENTS.md", "settings.json"].map((name) => join(home, name)),
    join(agyDataRoot({ geminiDir, appDataDir, env }), "settings.json"),
  ];
  try {
    const folders = [join(home, "config"), join(cwd, ".agents"), join(cwd, ".gemini")];
    for (const found of await Promise.all(folders.map((folder) => filesBelow(folder)))) files.push(...found);
  } catch {
    return undefined;
  }
  return (await Promise.all(files.sort().map(stamp))).join("\n");
}

/** The state of a saved conversation, whose newest steps are in the log beside it. */
async function conversationState(root: string, sessionId: string): Promise<string> {
  return (await Promise.all([".db", ".db-wal"].map((suffix) => stamp(join(root, "conversations", `${sessionId}${suffix}`))))).join("\n");
}

/** The launch options alone, since a host may pass the options of its first session, whose own must not reach the next. */
function launchOf(options: AgyProcessOptions): AgyProcessLaunch {
  const { executablePath, env, spawnFn, geminiDir, appDataDir, authMethod, dangerouslySkipPermissions } = options;
  return withoutUndefined({ executablePath, env, spawnFn, geminiDir, appDataDir, authMethod, dangerouslySkipPermissions });
}

/** What agy wrote of a server's tools as it connected, for its model to read before it calls one. Every agy process writes to the same folder. By content, since another process with the same tools writes the same. */
async function toolsState(root: string, server: string): Promise<string> {
  const folder = join(root, "mcp", server);
  const names = (await readdir(folder).catch(() => [])).sort();
  const texts = await Promise.all(names.map((name) => readFile(join(folder, name), "utf8").catch(() => "")));
  return createHash("sha256").update(JSON.stringify([names, texts])).digest("hex");
}

/** Start `agy acp` and sign in, for `createAgySession({ process })` to open sessions on. */
export async function startAgyProcess(options: AgyProcessOptions): Promise<AgyProcess> {
  const cwd = resolve(options.cwd);
  const launch = launchOf(options);
  const root = agyDataRoot({ geminiDir: launch.geminiDir, appDataDir: launch.appDataDir, env: launch.env ?? process.env });
  // Before it starts, so a change made meanwhile counts as one.
  const startedWith = await settingsState(cwd, launch);
  const { dangerouslySkipPermissions: skipPermissions = false, ...start } = launch;
  const started = await startAgyAcp({ cwd, ...start, skipPermissions, ...(options.signal ? { signal: options.signal } : {}) });
  const { client, whenExited } = started;
  let closed = false;
  let leased = false;
  /** Each conversation it has had open, as it was left. */
  const conversations = new Map<string, string>();
  /** Each MCP server it has connected to, as it described its tools then. */
  const servers = new Map<string, string>();
  client.onClose(() => { closed = true; });

  const held: AgyProcess = {
    get closed() {
      return closed;
    },
    async isCurrent() {
      if (closed || leased || startedWith === undefined) return false;
      const [settings, ...unchanged] = await Promise.all([
        settingsState(cwd, launch),
        ...[...conversations].map(async ([id, state]) => await conversationState(root, id) === state),
        ...[...servers].map(async ([name, state]) => await toolsState(root, name) === state),
      ]);
      return !closed && !leased && settings === startedWith && unchanged.every(Boolean);
    },
    onClose: (handler) => client.onClose(handler),
    async close() {
      client.close();
      await whenExited;
    },
  };
  leases.set(held, (sessionCwd) => {
    if (closed) throw new Error("agy process is closed");
    // Its own skills, and what `isCurrent` looks at, are those of the folder it was started in.
    if (resolve(sessionCwd) !== cwd) throw new Error("agy process was started in another folder");
    if (leased) throw new Error("agy process already has a session open");
    leased = true;
    return {
      started,
      launch,
      async opened(names) {
        // It connects once to a server, and describes its tools then.
        for (const name of names) if (!servers.has(name)) servers.set(name, await toolsState(root, name));
      },
      async release(sessionId) {
        conversations.set(sessionId, await conversationState(root, sessionId));
        leased = false;
      },
    };
  });
  return held;
}
