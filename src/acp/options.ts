/** Refusing options of a session that don't go together, the same way for every ACP provider. */
import { assertTimerMs } from "../timing.js";

interface OwnershipOptions {
  isolated?: boolean;
  ephemeral?: boolean;
  resumeSessionId?: string;
  forkSessionId?: string;
  mcpServers?: readonly unknown[];
  mode?: string;
  dangerouslySkipPermissions?: boolean;
}

export interface CheckAcpOptions<Options> {
  /** Names the agent in errors, e.g. "OpenCode". */
  label: string;
  invalid: (message: string) => Error;
  /** Options that hold milliseconds. */
  timers: ReadonlyArray<keyof Options & string>;
  /** What else an isolated run can't have, by the words for it. */
  isolatedRefuses?: ReadonlyArray<readonly [refused: boolean, what: string]>;
}

/** An isolated run starts from nothing and may touch nothing, so it takes no
 * conversation, no tools and no say in what may run. A session that resumes a
 * conversation can't delete it either. */
export function checkAcpOptions<Options extends OwnershipOptions>(
  options: Options,
  { label, invalid, timers, isolatedRefuses = [] }: CheckAcpOptions<Options>,
): void {
  for (const name of timers) {
    const value: unknown = options[name];
    assertTimerMs(name, typeof value === "number" ? value : value === undefined ? undefined : Number.NaN, invalid);
  }
  if (options.ephemeral && options.resumeSessionId)
    throw invalid(`ephemeral ${label} sessions cannot resume a session`);
  if (!options.isolated) return;
  const refusals: ReadonlyArray<readonly [boolean, string]> = [
    [Boolean(options.resumeSessionId || options.forkSessionId), "resume or fork a session"],
    [Boolean(options.mcpServers?.length), "take MCP servers"],
    [options.mode !== undefined, "set a mode"],
    [options.dangerouslySkipPermissions === true, "skip permissions"],
    ...isolatedRefuses,
  ];
  for (const [refused, what] of refusals) if (refused) throw invalid(`isolated ${label} runs cannot ${what}`);
}
