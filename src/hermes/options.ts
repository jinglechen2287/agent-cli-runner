/** What a Hermes session and its turns take, and which options go together. */
import { checkAcpOptions } from "../acp/options.js";
import type { AcpPermissionCallback } from "../acp/permission.js";
import type { ContinuationOutcome } from "../acp/run.js";
import { HermesTurnError, invalidOptions } from "../errors.js";
import type { ExecCliResult } from "../exec-cli.js";
import type {
  AcpMcpServer,
  AgentCallbacks,
  AgentCompactOptions,
  AgentSession,
  AgentSteerOptions,
  AgentTurnOptions,
  CliLaunchOptions,
  RunResult,
} from "../types.js";
import { hermesName } from "./items.js";
import { assertHermesSessionId } from "./registry.js";

/** One of Hermes's modes: `default` (ask before edits), `accept_edits`
 * (allow edits in the workspace and temp folder) or `dont_ask` (allow every
 * edit but sensitive paths). Modes only govern file edits. */
export type HermesMode = "default" | "accept_edits" | "dont_ask";

/** An MCP server for the session: stdio, http or sse. */
export type HermesMcpServer = AcpMcpServer;
export type HermesPermissionCallback = AcpPermissionCallback;

/** Runs the `hermes` CLI with `args` to completion. Swappable for tests.
 * `signal`, when there is one, should stop the command. One stopped at its
 * `timeoutMs` rejects with `killed: true` on the error, as `execFile` does. */
export type HermesExec = (
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
) => Promise<ExecCliResult>;

/** Callbacks for output Hermes produces while no turn is open. */
export interface HermesContinuationHandlers extends AgentCallbacks {
  onPermissionRequest?: HermesPermissionCallback;
  /** The continuation ended: its reply went quiet, or the session closed. */
  onEnd?: (outcome: ContinuationOutcome) => void;
}

export interface CreateHermesSessionOptions extends CliLaunchOptions {
  cwd: string;
  /** Gives up on opening the session. */
  signal?: AbortSignal;
  /** A Hermes profile (`hermes -p <profile>`); its sessions, config and
   * tools are its own. The default profile without it. */
  profile?: string;
  resumeSessionId?: string;
  /** Open a throwaway copy of this session, deleted on close. Not read-only:
   * Hermes has no such mode, so only the permission callback guards it. */
  forkSessionId?: string;
  /** The model for every turn that doesn't name its own, as
   * `provider:model`; "default" keeps the one the session opened with. */
  model?: string;
  /** Hermes's reasoning effort, e.g. `low` or `high`. */
  effort?: string;
  /** Hermes's service tier, e.g. `fast`, where the model offers one. */
  serviceTier?: string;
  mode?: HermesMode;
  mcpServers?: HermesMcpServer[];
  /** Answers the approvals that reach no turn: those Hermes asks while the
   * session opens (a model-switch warning, approvals re-sent on resume), and
   * a turn's or continuation's when it has no callback of its own. */
  onPermissionRequest?: HermesPermissionCallback;
  /** Answers questions that reach no turn, as `onMcpElicitation` does for a turn. */
  onMcpElicitation?: AgentCallbacks["onMcpElicitation"];
  /** Start Hermes with `--yolo` (no dangerous-command approvals), in mode
   * `dont_ask`, and allow every approval once. New sessions only. */
  dangerouslySkipPermissions?: boolean;
  /** A one-off run on a tool-free profile (`profile` is required): a fresh
   * temp cwd, no MCP servers, and nothing left behind. Rejects with
   * `isolated_unsupported` unless `/tools` reports no tools. */
  isolated?: boolean;
  /** A session deleted when it closes. It cannot resume a session. */
  ephemeral?: boolean;
  /** Output Hermes produces while no turn is open (a finished background
   * command). Without it that output is dropped and approvals are refused. */
  onContinuation?: (start: { reason: "output" | "permission" }) => HermesContinuationHandlers | undefined;
  interruptGraceMs?: number;
  /** See {@link HERMES_REPLY_QUIET_MS}. */
  replyQuietMs?: number;
  /** Short notes on cleanup that failed, such as a session Hermes would not delete. */
  onDiagnostic?: (message: string) => void;
  /** Runs the `hermes` CLI for deletes; see {@link HermesExec}. */
  exec?: HermesExec;
}

/** A turn's own settings go back when it ends. */
export type HermesTurnOptions = AgentTurnOptions & {
  serviceTier?: string;
  mode?: HermesMode;
};

/** `instructions` becomes the focus of Hermes's `/compress <focus>`. */
export type HermesCompactOptions = AgentCompactOptions;

export interface HermesSession extends AgentSession {
  runTurn(options: HermesTurnOptions): Promise<RunResult>;
  /** Replace the running prompt's direction: the prompt is cancelled and the
   * same turn goes on with this text. Rejects with SteerRejectedError when no
   * prompt is running. */
  steer(options: AgentSteerOptions): Promise<void>;
  /** Compact the conversation with Hermes's `/compress`, as a turn of its own. */
  compact(options?: HermesCompactOptions): Promise<RunResult>;
}

export const invalidHermesOptions = (message: string, code?: string) => invalidOptions("hermes", message, code);

export function checkHermesOptions(options: CreateHermesSessionOptions): void {
  checkAcpOptions(options, {
    label: "Hermes",
    invalid: invalidHermesOptions,
    timers: ["interruptGraceMs", "replyQuietMs"],
  });
  if (options.resumeSessionId) assertHermesSessionId(options.resumeSessionId);
  if (options.forkSessionId) assertHermesSessionId(options.forkSessionId);
  if (options.dangerouslySkipPermissions && (options.resumeSessionId || options.forkSessionId)) {
    // Hermes fixes --yolo into a session's policy when it is created.
    throw invalidHermesOptions("dangerouslySkipPermissions applies to new Hermes sessions only, not a resume or fork");
  }
  const names = new Map<string, string>();
  for (const server of options.mcpServers ?? []) {
    // Two that read the same would report each other's tools.
    const key = hermesName(server.name);
    const other = names.get(key);
    if (other !== undefined)
      throw invalidHermesOptions(`MCP servers "${other}" and "${server.name}" read the same to Hermes; rename one`);
    names.set(key, server.name);
  }
  if (options.isolated && options.profile === undefined) {
    throw new HermesTurnError("isolated Hermes runs need a tool-free profile (`profile`)", {
      kind: "unsupported",
      code: "isolated_unsupported",
    });
  }
}
