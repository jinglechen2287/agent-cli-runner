/**
 * What a Codex run or turn takes, and the session a run can reuse. Kept
 * apart from the runners so that any module can import it without a cycle.
 */
import { resolve } from "node:path";
import type { CodexAppServerClient, CodexConfigOverrides } from "./client.js";
import { withoutUndefined } from "../internal.js";
import { copyPlain, withoutBlank } from "../own-options.js";
import type {
  AgentCompactOptions,
  AgentSession,
  AgentSteerOptions,
  AgentTurnOptions,
  CommonRunOptions,
  RunResult,
  SpawnFn,
} from "../types.js";

/** A per-turn sandbox override, mirroring app-server's SandboxPolicy union.
 * `turn/start` documents it as applying "for this turn and subsequent turns",
 * so hosts that flip it (e.g. a read-only plan turn) must send an explicit
 * policy on every turn rather than relying on the thread's starting value. */
export type CodexSandboxPolicy =
  | { type: "dangerFullAccess" }
  | { type: "readOnly"; networkAccess?: boolean }
  | {
      type: "workspaceWrite";
      networkAccess?: boolean;
      writableRoots?: string[];
      excludeSlashTmp?: boolean;
      excludeTmpdirEnvVar?: boolean;
    }
  | { type: "externalSandbox"; networkAccess?: "restricted" | "enabled" };

export interface RunCodexOptions extends CommonRunOptions {
  /** Preserve the historical full-host-access behavior for trusted callers. */
  dangerouslyBypassApprovalsAndSandbox?: boolean;
  /** Sandbox override passed directly to app-server's `turn/start`. Sticky
   * across turns on the same thread — see {@link CodexSandboxPolicy}. */
  sandboxPolicy?: CodexSandboxPolicy;
  /** Working directory for this turn alone, from `cwd` when relative, sent as `turn/start`'s `cwd`.
   * That override is sticky too, so every turn sends `turnCwd ?? cwd` and a
   * turn without one returns the thread to `cwd`. App-server runs only. */
  turnCwd?: string;
  /** Text applied as developer instructions for the thread. An isolated run
   * puts it on the command line (`-c developer_instructions=`), which other
   * processes on the machine can read, because `codex exec` has no other
   * channel for it: keep secrets out. */
  appendSystemPrompt?: string;
  /** Resume an existing app-server thread by id. */
  resumeSessionId?: string;
  /** Images supplied as app-server local-image inputs. A relative path starts from `cwd`. */
  imagePaths?: string[];
  /** Model used for the turn and usage attribution. */
  model?: string;
  /** Explicit context-window fallback when app-server omits one. */
  contextWindow?: number;
  /** Reasoning effort passed directly to app-server's `turn/start`, or as
   * the `model_reasoning_effort` config override on isolated `codex exec`. */
  effort?: string;
  /** Service tier passed directly to app-server's `turn/start`.
   * Null explicitly clears a tier retained by the thread. Rejected on
   * isolated runs — `codex exec` has no equivalent. */
  serviceTier?: string | null;
  /** Reuse an initialized app-server connection. When omitted, regular runs
   * create and close a connection for this turn. Its app-server has started,
   * so `env`, `executablePath` and `spawnFn` are refused with it. */
  appServerClient?: CodexAppServerClient;
  /** Reuse an app-server process with one thread already started or resumed. */
  appServerSession?: CodexAppServerSession;
  /** Run a non-persistent one-shot request without user config or rules.
   * Codex app-server cannot currently reproduce both ignore flags per thread,
   * so this narrow metadata path intentionally remains on `codex exec`. */
  isolated?: boolean;
  /** Fork this existing app-server thread for a side run, on a one-off
   * app-server: an ephemeral copy that sees the thread's history and writes
   * nothing back. With `isolated`, its tools and MCP servers are turned off
   * (see {@link CODEX_FORK_CONFIG}) and one it starts anyway interrupts the
   * run, which rejects. Without, it keeps Codex's tools under the caller's
   * `sandboxPolicy`. */
  forkSessionId?: string;
  /** Config overrides for a guarded fork, sent on `thread/fork` — e.g.
   * `{ mcp_servers: { name: { url } } }`. Only a guarded fork takes them: an
   * isolated one's config is what keeps its tools off. */
  forkConfig?: CodexConfigOverrides;
}

/** What one turn takes on a session: what every provider's does, but for the
 * permission requests Codex never makes, and Codex's own. */
export type CodexAppServerTurnOptions = Omit<AgentTurnOptions, "onPermissionRequest"> &
  Pick<RunCodexOptions, "contextWindow" | "sandboxPolicy" | "serviceTier" | "turnCwd">;

/** The options whose blank value means none. */
type TextName = "executablePath" | "model" | "appendSystemPrompt" | "effort";
/** What {@link plainOptions} reads. A turn has no environment of its own. */
type GivenOptions = Pick<RunCodexOptions, TextName | "env">;

/** A copy of `options` as the rest of the code reads them, a blank text left
 * out. The environment is copied too: a run checks who has its thread by the
 * CODEX_HOME in it, may then wait, and launches with it. */
export function plainOptions<T extends GivenOptions>(options: T): Omit<T, TextName> & Pick<RunCodexOptions, TextName> {
  const { executablePath, model, appendSystemPrompt, effort, ...others } = withoutBlank(options);
  return {
    ...others,
    ...(options.env ? { env: { ...options.env } } : {}),
    ...withoutUndefined({
      executablePath: executablePath || undefined,
      model: model || undefined,
      appendSystemPrompt: appendSystemPrompt || undefined,
      effort: effort || undefined,
    }),
  };
}

/** A copy of a turn's options as {@link plainOptions} makes it, down to the parts
 * that say what it may touch, so that nothing the caller changes later reaches
 * the turn. Its relative paths start from `cwd`. */
export function copyTurnOptions<T extends RunCodexOptions | CodexAppServerTurnOptions>(options: T, cwd: string) {
  const copy = plainOptions<T & GivenOptions>(options);
  if (copy.sandboxPolicy) copy.sandboxPolicy = copyPlain("codex", "sandboxPolicy", copy.sandboxPolicy);
  if (copy.imagePaths) copy.imagePaths = copy.imagePaths.map((path) => resolve(cwd, path));
  if (copy.turnCwd) copy.turnCwd = resolve(cwd, copy.turnCwd);
  return copy;
}

export interface CreateCodexAppServerSessionOptions {
  cwd: string;
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  /** Limit for each request to the app-server. 10 s unless
   * given, and 60 s to start it, to open the thread and to start a turn. */
  requestTimeoutMs?: number;
  /** Gives up on opening: closes the app-server and, once it has exited,
   * rejects with an `AbortError`. It has no say once the session is open. */
  signal?: AbortSignal;
  resumeSessionId?: string;
  model?: string;
  /** Text applied as developer instructions for the thread. */
  appendSystemPrompt?: string;
  dangerouslyBypassApprovalsAndSandbox?: boolean;
  /** Config overrides for the thread, sent on `thread/start` and
   * `thread/resume` — e.g. `{ mcp_servers: { name: { url } } }`. */
  config?: CodexConfigOverrides;
  /** Archive the thread with `thread/archive` when the session closes, once
   * it has run a turn: the rollout moves to Codex's archived sessions, kept
   * on disk but out of the history a Codex client lists by default. */
  archive?: boolean;
  /** How long close waits for the archive; 2 s unless given. */
  archiveTimeoutMs?: number;
  /** Told the thread's id when close couldn't archive it: Codex refused, didn't
   * answer in time, or had already exited. The session closes all the same. */
  onArchiveError?: (threadId: string, error: Error) => void;
}

export interface CodexAppServerSession extends AgentSession {
  /** The same as `sessionId`, under Codex's own name for it. */
  readonly threadId: string;
  runTurn(options: CodexAppServerTurnOptions): Promise<RunResult>;
  /** Hand more input to the running turn through `turn/steer`, once the turn
   * is identified. Rejects with a {@link SteerRejectedError} when no turn is
   * running, the turn ends before the steer is sent, or Codex refuses it. Once
   * sent, it resolves when Codex takes it, even if the turn has ended by then,
   * and rejects with a {@link SteerOutcomeUnknownError} when Codex never answers. */
  steer(options: CodexAppServerSteerOptions): Promise<void>;
  /** Compact the thread with Codex's own `thread/compact/start`, as a turn of
   * its own: it settles with empty text, and reports Codex's estimate of the
   * compacted history through `onUsage`. It can't be steered. */
  compact(options?: CodexAppServerCompactOptions): Promise<RunResult>;
}

/** Codex decides itself what the summary keeps: `compact()` refuses instructions. */
export type CodexAppServerCompactOptions = Omit<AgentCompactOptions, "instructions">;

export type CodexAppServerSteerOptions = AgentSteerOptions;
