/** What an OpenCode session and its turns take, and which options go together. */
import { checkAcpOptions } from "../acp/options.js";
import type { AcpPermissionCallback } from "../acp/permission.js";
import { invalidOptions } from "../errors.js";
import type {
  AcpMcpServer,
  AcpRemoteMcpServer,
  AcpStdioMcpServer,
  AgentCompactOptions,
  AgentSession,
  AgentSteerOptions,
  AgentTurnOptions,
  CliLaunchOptions,
  RunResult,
} from "../types.js";
import { OPENCODE_PERMISSION_MODES, type OpencodePermissionMode } from "./config.js";

/** An MCP server for the session: stdio or http. */
export type OpencodeMcpServer = AcpStdioMcpServer | AcpRemoteMcpServer<"http">;

export type OpencodePermissionCallback = AcpPermissionCallback;

export interface CreateOpencodeSessionOptions extends CliLaunchOptions {
  cwd: string;
  /** Gives up on opening the session. */
  signal?: AbortSignal;
  resumeSessionId?: string;
  /** Open a throwaway copy of this session: read-only, deleted on close. */
  forkSessionId?: string;
  /** The model for every turn that doesn't name its own, as
   * `provider/model`; "default" keeps OpenCode's own choice. */
  model?: string;
  /** A thinking level the session's model offers (OpenCode's variant). */
  effort?: string;
  /** OpenCode's mode (agent), e.g. `build` or `plan`. */
  mode?: string;
  permissionMode?: OpencodePermissionMode;
  /** Raw OpenCode config, merged after the permission mode's. Its
   * `permissions` and `policies` lists are appended to the mode's. */
  config?: Record<string, unknown>;
  appendSystemPrompt?: string;
  mcpServers?: OpencodeMcpServer[];
  /** A one-off metadata run: a fresh temp cwd, no tools, nothing left behind. */
  isolated?: boolean;
  /** A session deleted when it closes. It cannot resume a session. */
  ephemeral?: boolean;
  interruptGraceMs?: number;
  /** See {@link OPENCODE_REPLY_QUIET_MS}. */
  replyQuietMs?: number;
  /** See {@link OPENCODE_SUBAGENT_HOLD_MS}. */
  subagentHoldMs?: number;
  /** Short notes on cleanup that failed, such as a session OpenCode would
   * not delete. */
  onDiagnostic?: (message: string) => void;
}

export type OpencodeTurnOptions = AgentTurnOptions & {
  mode?: string;
};

/** OpenCode's `/compact` takes no focus. */
export type OpencodeCompactOptions = Omit<AgentCompactOptions, "instructions">;

export interface OpencodeSession extends AgentSession {
  runTurn(options: OpencodeTurnOptions): Promise<RunResult>;
  /** Hand more input to the running prompt. Rejects with SteerRejectedError
   * when no prompt is running. */
  steer(options: AgentSteerOptions): Promise<void>;
  /** Compact the conversation with OpenCode's `/compact`, as a turn of its own. */
  compact(options?: OpencodeCompactOptions): Promise<RunResult>;
}

export const invalidOpencodeOptions = (message: string, code?: string) => invalidOptions("opencode", message, code);

export function checkOpencodeOptions(options: CreateOpencodeSessionOptions): void {
  checkAcpOptions(options, {
    label: "OpenCode",
    invalid: invalidOpencodeOptions,
    timers: ["interruptGraceMs", "replyQuietMs", "subagentHoldMs"],
    isolatedRefuses: [
      [options.permissionMode !== undefined, "set a permission mode"],
      [options.config !== undefined, "take config"],
    ],
  });
  // The types say both too, though not to JavaScript.
  const { permissionMode } = options;
  if (permissionMode !== undefined && !OPENCODE_PERMISSION_MODES.includes(permissionMode)) {
    throw invalidOpencodeOptions(
      `OpenCode permission mode "${String(permissionMode)}" is not one of ${OPENCODE_PERMISSION_MODES.join(", ")}`,
      "mode_unavailable",
    );
  }
  const servers: readonly AcpMcpServer[] = options.mcpServers ?? [];
  if (servers.some((server) => server.type === "sse")) {
    throw invalidOpencodeOptions("OpenCode takes stdio and http MCP servers, not sse", "mcp_sse_unsupported");
  }
}
