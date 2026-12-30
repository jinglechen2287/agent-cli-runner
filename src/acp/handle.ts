/** The session a host drives: its turns, started the same way for every ACP provider. */
import { assertAdmissible } from "../admission.js";
import { invalidOptions, SteerRejectedError } from "../errors.js";
import type { AgentProvider } from "../providers.js";
import { startedNow, type RunLimits } from "../run-limits.js";
import type { AgentCompactOptions, CommonTurnOptions, RunResult, TurnImages, TurnPermissions } from "../types.js";
import type { AcpCommands } from "./commands.js";
import { ownTurn } from "../own-options.js";
import type { AcpRun } from "./run.js";
import { prepareTurn, type PromptBlocksOptions } from "./prompt.js";
import type { AcpSession } from "./session.js";

/** What every ACP turn takes, and the mode that some do. */
export type AcpTurnOptions = CommonTurnOptions & TurnImages & TurnPermissions & { mode?: string };

export interface AcpHandleOptions<Run extends AcpRun, Options extends AcpTurnOptions> {
  provider: AgentProvider;
  session: AcpSession<Run>;
  /** Names the agent in errors, e.g. "OpenCode". */
  label: string;
  /** The session may use no tool, and its turns set no mode. */
  isolated: boolean;
  /** Where the session runs. */
  cwd: string;
  /** The folder the host opened it for, which a relative image path starts from. */
  hostCwd: string;
  /** Refuse options that don't go with the session's. */
  check?: (options: Options) => void;
  /** Waits for what a turn can't start beside. Undefined once there is nothing. */
  obstacle?: (limits: RunLimits) => Promise<void> | undefined;
  /** The agent's slash commands, where a compaction is one that it may not have. */
  commands?: AcpCommands;
  /** The session runs one turn: it takes no other from when that starts. */
  singleTurn?: boolean;
  newRun: (kind: "turn" | "compact", options: Options) => Run;
  /** Apply the turn's own settings. */
  settings?: (options: Options, run: Run) => Promise<void>;
  prompt: (options: Options) => Omit<PromptBlocksOptions, "imagePaths" | "label">;
  /** Send the prompt. The run may have been stopped by whatever this waits for. */
  send: (run: Run, prompt: ReadonlyArray<Record<string, unknown>>) => void | Promise<void>;
}

/** What a host can do with every ACP session. */
export interface AcpHandle<Options> {
  readonly sessionId: string;
  readonly cwd: string;
  readonly closed: boolean;
  runTurn(options: Options): Promise<RunResult>;
  onClose(handler: (error: Error) => void): () => void;
  close(): Promise<void>;
}

/** What a compaction takes beside its instructions. */
type CompactionLimits = Omit<AgentCompactOptions, "instructions">;

/** Makes a session's `compact`, for an agent that compacts by a slash command.
 * `command` writes the turn that sends it, with the host's instructions, or refuses. */
type Compaction<Options> = (
  command: (instructions: string, own: CompactionLimits) => Options,
) => (options?: AgentCompactOptions) => Promise<RunResult>;

export function createAcpHandle<Run extends AcpRun, Options extends AcpTurnOptions>(
  options: AcpHandleOptions<Run, Options>,
): { handle: AcpHandle<Options>; compaction: Compaction<Options> } {
  const {
    provider,
    label,
    isolated,
    session,
    cwd,
    hostCwd,
    check,
    obstacle,
    commands,
    singleTurn = false,
    newRun,
    settings,
    prompt,
    send,
  } = options;
  const { state } = session;

  /** Everything between taking the session and having the prompt out. */
  const getReady = async (run: Run, kind: "turn" | "compact", own: Options): Promise<void> => {
    // A /compact sent as the session opens or resumes can beat the agent's
    // word of what commands it has, and nothing else runs yet. A stop, timeout
    // or close ends the wait with the run.
    if (kind === "compact" && commands && !(await commands.offers("compact", run.stopped)) && !run.over) {
      throw session.noCompactCommand();
    }
    const blocks = await prepareTurn(run, {
      settings: async () => settings?.(own, run),
      prompt: () => ({ ...prompt(own), label, imagePaths: own.imagePaths }),
    });
    if (blocks) await send(run, blocks);
  };

  /** Start a turn that is admissible. What the caller changes of `given` afterwards changes nothing. */
  const start = (kind: "turn" | "compact", given: Options): Promise<RunResult> => {
    const own = startedNow(ownTurn(given, hostCwd));
    if (isolated && own.mode !== undefined) throw invalidOptions(provider, `isolated ${label} runs cannot set a mode`);
    check?.(own);
    return session.admit(
      () => obstacle?.(own),
      () => {
        if (singleTurn) session.spend();
        const run = newRun(kind, own);
        return session.start(run, own, () => getReady(run, kind, own));
      },
    );
  };

  const handle: AcpHandle<Options> = {
    get sessionId() {
      return state.sessionId;
    },
    cwd,
    get closed() {
      return state.phase === "closed";
    },
    async runTurn(given) {
      assertAdmissible(provider, "turn", given, session.assertFree);
      return start("turn", given);
    },
    onClose: session.onClose,
    close: session.close,
  };
  const compaction: Compaction<Options> = (command) => async (given) => {
    const { instructions, ...own } = given ?? {};
    assertAdmissible(provider, "compaction", own, session.assertFree);
    return start("compact", command(instructions?.trim() ?? "", own));
  };
  return { handle, compaction };
}

/** The turn that a steer goes into. `prompting`: whether a prompt of its own is
 * out that takes more, which each agent shows in its own way. */
export function steerableRun<Run extends AcpRun>(
  { state }: Pick<AcpSession<Run>, "state">,
  label: string,
  prompting: (run: Run) => boolean,
): Run {
  const { phase, run } = state;
  if (phase === "closed" || run?.kind !== "turn" || run.interruption || !prompting(run)) {
    throw new SteerRejectedError(`${label} session has no prompt running to steer`);
  }
  return run;
}
