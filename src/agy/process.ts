/**
 * A signed-in `agy acp` process that outlives the sessions opened on it, one
 * at a time. Starting agy takes over a second, most of it spent asking Google
 * about the account and its models, so a host that expects another turn keeps
 * the process. A session runs on it only if it asks for the same launch.
 */
import { resolve } from "node:path";
import { childEnv, envValue } from "../child-env.js";
import { createCloseNotice } from "../close-notice.js";
import { mapBounded } from "../concurrency.js";
import { AbortError, AgyTurnError, invalidOptions, SessionStateError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import type { CliLaunchOptions } from "../types.js";
import { AGY_DEFAULTS, agyRequestError, startAgyAcp, type StartedAgyAcp } from "./client.js";
import { agyDataPlace, agyGeminiDir } from "./paths.js";
import { conversationState, DESCRIPTION_BYTES, FILES_AT_ONCE, settingsState, toolsState } from "./staleness.js";

/** What the process is started with, and every session opened on it runs with. */
export interface AgyProcessLaunch extends CliLaunchOptions {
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
  /** Whether a session opened on it now would be like one on a new process. Not while a session is
   * open, nor once a file agy reads as it starts has changed, agy was updated, something else
   * wrote to a conversation after its session closed, which agy answers from its own older copy
   * of, or another agy replaced the descriptions its model reads of the tools of an MCP server a
   * session brought, or those can't be compared. Sign-ins aren't looked at: a host that lets its user change accounts checks
   * that itself. */
  isCurrent(): Promise<boolean>;
  onClose(handler: (error: Error) => void): () => void;
  close(): Promise<void>;
}

/** A session's hold on the process, until it is released or the process ends. */
export interface AgyProcessLease {
  started: StartedAgyAcp;
  /** The session has opened with these MCP servers, by name, whose tools the model reads of in files. */
  opened(servers: readonly string[]): Promise<void>;
  /** The session has closed and left nothing running, so the process can take another. */
  release(sessionId: string): Promise<void>;
}

const processes = new WeakMap<AgyProcess, { launch: AgyProcessLaunch; lease: (cwd: string) => AgyProcessLease }>();

function known(held: AgyProcess): { launch: AgyProcessLaunch; lease: (cwd: string) => AgyProcessLease } {
  const found = processes.get(held);
  if (!found) throw invalidOptions("agy", "not a process startAgyProcess started");
  return found;
}

/** What the process was started with. */
export function agyProcessLaunch(held: AgyProcess): AgyProcessLaunch {
  return known(held).launch;
}

/** Takes the process for a session in `cwd`. Throws when it has closed, has a session open, or was
 * started in another folder. */
export function leaseAgyProcess(held: AgyProcess, cwd: string): AgyProcessLease {
  return known(held).lease(cwd);
}

/** The variables that decide which account agy uses, or where it reaches Google. */
const ACCOUNT_VARIABLE = /^(?:GEMINI|GOOGLE|ANTIGRAVITY)_/i;

/** The account variables, by name, that agy would get different values for from two environments. */
function otherAccount(asked: NodeJS.ProcessEnv, started: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const [mine, its] = [childEnv("agy", asked, platform), childEnv("agy", started, platform)];
  const names = [...Object.keys(mine), ...Object.keys(its)]
    .filter((name) => ACCOUNT_VARIABLE.test(name))
    .map((name) => (platform === "win32" ? name.toUpperCase() : name));
  // The data folder is compared by where it leads.
  return [...new Set(names)]
    .filter((name) => name !== "GEMINI_HOME" && envValue(mine, name, platform) !== envValue(its, name, platform))
    .map((name) => `\`${name}\``);
}

/** What `options` say of the launch that differs from `launch`, by name. Nothing
 * they leave out does. */
export function launchDifferences(
  options: AgyProcessLaunch,
  launch: AgyProcessLaunch,
  platform: NodeJS.Platform = process.platform,
): string[] {
  // Where the options lead that the session has of its own. An environment that
  // names a folder does so too: only one that names none leaves it to the process.
  const namesFolder = options.env !== undefined && Boolean(envValue(options.env, "GEMINI_HOME", platform));
  const place = agyDataPlace(
    {
      env: options.env ?? launch.env,
      geminiDir: options.geminiDir || (namesFolder ? undefined : launch.geminiDir),
      appDataDir: options.appDataDir || launch.appDataDir,
    },
    platform,
  );
  const its = agyDataPlace(launch, platform);
  return [
    // agy reads its rules and settings from the Gemini folder itself, which two launches with one data folder can differ in.
    place.root !== its.root || agyGeminiDir({ ...place.data, platform }) !== agyGeminiDir({ ...its.data, platform })
      ? "data folder"
      : undefined,
    ...(["executablePath", "authMethod"] as const).map((name) => {
      const { [name]: asked } = options;
      return asked && asked !== (launch[name] || AGY_DEFAULTS[name]) ? `\`${name}\`` : undefined;
    }),
    options.dangerouslySkipPermissions !== undefined &&
    options.dangerouslySkipPermissions !== (launch.dangerouslySkipPermissions ?? false)
      ? "`dangerouslySkipPermissions`"
      : undefined,
    ...(options.env && launch.env ? otherAccount(options.env, launch.env, platform) : []),
  ].filter((name) => name !== undefined);
}

/** A session's options without those that belong to its process. */
export function withoutLaunch<T extends AgyProcessLaunch>(options: T): Omit<T, keyof AgyProcessLaunch> {
  const {
    executablePath: _path,
    env: _env,
    spawnFn: _spawn,
    geminiDir: _gemini,
    appDataDir: _data,
    authMethod: _auth,
    dangerouslySkipPermissions: _skip,
    ...own
  } = options;
  return own;
}

/** Refuse a session on a kept process whose own launch options say something
 * else than the process was started with: it would run as another account, or
 * with more allowed, than it asks for. The same ones are fine, since a host may
 * have one set of options for both. */
export function refuseOtherLaunch(held: AgyProcess, options: AgyProcessLaunch): void {
  const other = launchDifferences(options, known(held).launch);
  if (other.length > 0)
    throw invalidOptions(
      "agy",
      `the agy process was started with another ${other.join(" and ")} than this session asks for`,
    );
}

/** The launch options alone, since a host may pass the options of its first session, whose own must
 * not reach the next. */
function launchOf(options: AgyProcessOptions): AgyProcessLaunch {
  const { executablePath, spawnFn, authMethod, dangerouslySkipPermissions } = options;
  // Sessions opened on it later must find the folders it was started with.
  return {
    ...agyDataPlace(options).data,
    ...withoutUndefined({ executablePath, spawnFn, authMethod, dangerouslySkipPermissions }),
  };
}

/** agy keeps every conversation it has had open in memory, so each is looked at
 * again. Past so many, a new process costs less than that. */
const MAX_CONVERSATIONS = 500;

/** Start `agy acp` and sign in, for `createAgySession({ process })` to open sessions on. */
export async function startAgyProcess(options: AgyProcessOptions): Promise<AgyProcess> {
  if (options.signal?.aborted) throw new AbortError();
  const cwd = resolve(options.cwd);
  const launch = launchOf(options);
  const { root } = agyDataPlace(launch);
  // Before it starts, so a change made meanwhile counts as one.
  const startedWith = await settingsState(cwd, launch);
  const { dangerouslySkipPermissions: skipPermissions = false, ...start } = launch;
  const started = await startAgyAcp({
    cwd,
    ...start,
    skipPermissions,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const { client, stop } = started;
  const notice = createCloseNotice();
  let closed = false;
  let leased = false;
  /** Each conversation it has had open, as it was left. */
  const conversations = new Map<string, string | undefined>();
  /** Each MCP server it has connected to, as it described its tools then, if that can be told. */
  const servers = new Map<string, string | undefined>();
  client.onClose((error) => {
    closed = true;
    notice.tell(agyRequestError(error, "agy exited"));
  });

  /** Whether every server's tools are described as when it connected. One server after another. */
  const describedAlike = async (): Promise<boolean> => {
    const budget = { left: DESCRIPTION_BYTES };
    for (const [name, state] of servers) {
      if (state === undefined || (await toolsState(root, name, budget)) !== state) return false;
    }
    return true;
  };

  const held: AgyProcess = {
    get closed() {
      return closed;
    },
    async isCurrent() {
      if (closed || leased || startedWith === undefined || conversations.size > MAX_CONVERSATIONS) return false;
      const settings = await settingsState(cwd, launch);
      const unchanged = await mapBounded(
        [...conversations],
        FILES_AT_ONCE,
        async ([id, state]) => state !== undefined && (await conversationState(root, id)) === state,
      );
      return settings === startedWith && unchanged.every(Boolean) && (await describedAlike()) && !closed && !leased;
    },
    onClose: notice.onClose,
    async close() {
      notice.because(new AgyTurnError("agy process closed", { code: "process_closed" }));
      await stop();
    },
  };
  const lease = (sessionCwd: string): AgyProcessLease => {
    if (closed) throw new SessionStateError("closed", "agy process is closed");
    // Its own skills, and what `isCurrent` looks at, are those of the folder it was started in.
    if (resolve(sessionCwd) !== cwd) throw invalidOptions("agy", "agy process was started in another folder");
    if (leased) throw new SessionStateError("busy", "agy process already has a session open");
    leased = true;
    return {
      started,
      async opened(names) {
        // It connects once to a server, and describes its tools then.
        const budget = { left: DESCRIPTION_BYTES };
        for (const name of names) if (!servers.has(name)) servers.set(name, await toolsState(root, name, budget));
      },
      async release(sessionId) {
        conversations.set(sessionId, await conversationState(root, sessionId));
        leased = false;
      },
    };
  };
  processes.set(held, { launch, lease });
  return held;
}
