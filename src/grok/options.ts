/** What a Grok session and its turn take. */
import type { AcpModelDescriptor } from "../acp/config.js";
import { invalidOptions } from "../errors.js";
import { assertTimerMs } from "../timing.js";
import type {
  AcpMcpServer,
  AgentSession,
  CliLaunchOptions,
  CommonTurnOptions,
  RunResult,
  TurnPermissions,
} from "../types.js";

/** Of `env`, Grok's API keys and server overrides are left out (see GROK_STRIPPED_ENV_VARS). */
export interface StartGrokAcpOptions extends CliLaunchOptions {
  cwd: string;
  /** Gives up on starting: closes the process and rejects with AbortError. */
  signal?: AbortSignal;
  /** "default" keeps Grok's own choice. */
  model?: string;
  /** Grok's reasoning effort. */
  effort?: string;
  /** Instructions added to Grok's own. They go on the command line
   * (`--rules=`), since grok takes them no other way: other local processes
   * can read them, so put no secrets here. On Windows, a line break in them
   * fails the start when `grok` is a `.cmd` shim. */
  appendSystemPrompt?: string;
}

export interface CreateGrokSessionOptions extends StartGrokAcpOptions {
  resumeSessionId?: string;
  mcpServers?: AcpMcpServer[];
  /** How long a cancelled prompt may take to answer before the process is stopped. Default 3 s. */
  interruptGraceMs?: number;
}

/** Refuses options no session can be opened with. */
export function checkGrokOptions({ interruptGraceMs }: CreateGrokSessionOptions): void {
  assertTimerMs("interruptGraceMs", interruptGraceMs, invalidGrokOptions);
}

export type GrokTurnOptions = CommonTurnOptions & TurnPermissions;

export interface GrokSession extends Omit<AgentSession, "steer" | "compact"> {
  readonly models: AcpModelDescriptor[];
  /** Run the session's one turn. A second call rejects. */
  runTurn(options: GrokTurnOptions): Promise<RunResult>;
}

export type GrokLoginOptions = Pick<StartGrokAcpOptions, "cwd" | "env" | "executablePath" | "spawnFn" | "signal">;

export const invalidGrokOptions = (message: string, code?: string) => invalidOptions("grok", message, code);
