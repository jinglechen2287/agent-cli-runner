/** The options of a session or a turn that only some providers take. The others refuse them. */
import type { AgyTurnOptions, CreateAgySessionOptions } from "./agy/options.js";
import type { ClaudeSessionTurnOptions, CreateClaudeSessionOptions } from "./claude/options.js";
import type {
  CodexAppServerTurnOptions,
  CreateCodexAppServerSessionOptions,
  RunCodexOptions,
} from "./codex/options.js";
import { invalidOptions } from "./errors.js";
import type { CreateGrokSessionOptions, GrokTurnOptions } from "./grok/options.js";
import type { CreateHermesSessionOptions, HermesTurnOptions } from "./hermes/options.js";
import type { CreateOpencodeSessionOptions, OpencodeTurnOptions } from "./opencode/options.js";
import { PROVIDER_CAPABILITIES, type AgentProvider } from "./providers.js";
import type { AgentCallbacks, AgentTurnOptions } from "./types.js";

/** What each provider's sessions and turns take. */
interface Taken extends Record<AgentProvider, { session: object; turn: object }> {
  claude: { session: CreateClaudeSessionOptions; turn: ClaudeSessionTurnOptions };
  codex: { session: CreateCodexAppServerSessionOptions; turn: CodexAppServerTurnOptions };
  agy: { session: CreateAgySessionOptions; turn: AgyTurnOptions };
  opencode: { session: CreateOpencodeSessionOptions; turn: OpencodeTurnOptions };
  hermes: { session: CreateHermesSessionOptions; turn: HermesTurnOptions };
  grok: { session: CreateGrokSessionOptions; turn: GrokTurnOptions };
}
type Taking = "session" | "turn";

/** What a host can pass to any session or turn, or to `runCodex`. */
type AnyOptions = Taken[AgentProvider][Taking] | RunCodexOptions;

type NameIn<Options> = Options extends unknown ? keyof Options : never;
/** Every option there is, but for a turn's callbacks. */
type OptionName = Exclude<NameIn<AnyOptions>, keyof AgentCallbacks>;
/** `Names`, each of which has to be an option. */
type Among<Names extends OptionName> = Names;

/** The options that a provider may leave out without a word. */
type HarmlessOption = Among<
  /** Every session takes them, and a turn runs with its session's. */
  | "cwd"
  | "env"
  | "executablePath"
  | "spawnFn"
  /** Every turn takes them. */
  | "prompt"
  | "signal"
  | "timeoutMs"
  /** A turn and a compaction that can't take images refuse them below. */
  | "imagePaths"
  /** A host may pass one set of callbacks to every provider. */
  | "onPermissionRequest"
  | "onContinuation"
  | "onDiagnostic"
  | "onArchiveError"
  /** They say how long the runner waits for a CLI, and each CLI has waits of its own. */
  | "interruptGraceMs"
  | "followUpGraceMs"
  | "absorbedFollowUpGraceMs"
  | "steerGraceMs"
  | "replyQuietMs"
  | "subagentHoldMs"
  | "commandHoldMs"
  | "abandonedCommandHoldMs"
  | "inactivityTimeoutMs"
  | "outcomePollDelaysMs"
  | "requestTimeoutMs"
  | "archiveTimeoutMs"
  /** They replace how the runner reaches a CLI or its files, mostly in tests. */
  | "queryFn"
  | "stepReader"
  | "exec"
  /** They change what a list of threads shows and how usage is reported, not what the agent does. */
  | "archive"
  | "contextWindow"
>;

/** The options that change what the agent may do, what it is told, whose
 * conversation it has or whether that is kept, where it works, as whom, or what
 * it costs. A new option is one of these, so BOUNDARIES fails to compile until
 * it is there or among the harmless ones. */
type BoundaryOption = Exclude<OptionName, HarmlessOption>;

interface Takers {
  /** The providers whose sessions take it. */
  session: readonly AgentProvider[];
  /** Those whose turns on an open session do. */
  turn: readonly AgentProvider[];
  /** Whether `runCodex` takes it, where that isn't what a Codex session does. */
  codexRun?: boolean;
  /** An empty list, or null, asks for something too: no tools at all, or the
   * provider's own tier back. */
  emptyAsks?: boolean;
}

/** The providers whose session or turn has an option in its type. */
type TakersOf<Name extends OptionName, What extends Taking> = {
  [Provider in AgentProvider]: Name extends keyof Taken[Provider][What] ? Provider : never;
}[AgentProvider];

/** Lists the providers that take each option, and none that doesn't: a list with
 * another fails to compile. `Unlisted` holds the lists to being whole. */
const LISTED = {
  isolated: { session: ["claude", "agy", "opencode", "hermes"], turn: [], codexRun: true },
  ephemeral: { session: ["agy", "opencode", "hermes"], turn: [] },
  forkSessionId: { session: ["claude", "agy", "opencode", "hermes"], turn: [], codexRun: true },
  appendSystemPrompt: { session: ["claude", "codex", "agy", "opencode", "grok"], turn: [] },
  mcpServers: { session: ["claude", "agy", "opencode", "hermes", "grok"], turn: [] },
  permissionMode: { session: ["claude", "opencode"], turn: [] },
  mode: { session: ["agy", "opencode", "hermes"], turn: ["agy", "opencode", "hermes"] },
  sandboxPolicy: { session: [], turn: ["codex"], codexRun: true },
  tools: { session: ["claude"], turn: [], emptyAsks: true },
  allowedTools: { session: ["claude"], turn: [] },
  disallowedTools: { session: ["claude"], turn: [] },
  dangerouslySkipPermissions: { session: ["agy", "hermes"], turn: [] },
  dangerouslyBypassApprovalsAndSandbox: { session: ["codex"], turn: [] },
  hooks: { session: ["claude"], turn: [] },
  serviceTier: { session: ["hermes"], turn: ["codex", "hermes"], codexRun: true, emptyAsks: true },
  config: { session: ["codex", "opencode"], turn: [], codexRun: false },
  settings: { session: ["claude"], turn: [] },
  settingSources: { session: ["claude"], turn: [], emptyAsks: true },
  strictMcpConfig: { session: ["claude"], turn: [] },
  newSessionId: { session: ["claude"], turn: [] },
  resumeSessionId: { session: ["claude", "codex", "agy", "opencode", "hermes", "grok"], turn: [] },
  model: {
    session: ["claude", "codex", "agy", "opencode", "hermes", "grok"],
    turn: ["codex", "agy", "opencode", "hermes"],
  },
  // A Codex session has none of its own: each turn says its effort.
  effort: {
    session: ["claude", "agy", "opencode", "hermes", "grok"],
    turn: ["codex", "agy", "opencode", "hermes"],
    codexRun: true,
  },
  turnCwd: { session: [], turn: ["codex"], codexRun: true },
  forkConfig: { session: [], turn: [], codexRun: true },
  profile: { session: ["hermes"], turn: [] },
  geminiDir: { session: ["agy"], turn: [] },
  appDataDir: { session: ["agy"], turn: [] },
  authMethod: { session: ["agy"], turn: [] },
  eagerMcpServers: { session: ["agy"], turn: [] },
  // A CLI that runs already, with an account, permissions or a conversation of its own.
  process: { session: ["agy"], turn: [] },
  appServerClient: { session: [], turn: [], codexRun: true },
  appServerSession: { session: [], turn: [], codexRun: true },
} as const satisfies { [Name in BoundaryOption]: Takers & { [What in Taking]: ReadonlyArray<TakersOf<Name, What>> } };

/** The options whose list leaves out a provider that takes them, by its type. */
type Unlisted = {
  [Name in BoundaryOption]: {
    [What in Taking]: [Exclude<TakersOf<Name, What>, (typeof LISTED)[Name][What][number]>] extends [never]
      ? never
      : Name;
  }[Taking];
}[BoundaryOption];

/** Fails to compile, and names them, while there are any. */
const BOUNDARIES: Readonly<Record<BoundaryOption, Takers>> & Record<Unlisted, never> = LISTED;

/** Whether an option asks for anything. An empty value counts as none, unless
 * `emptyAsks` says otherwise. */
function asks(value: unknown, { emptyAsks = false }: Pick<Takers, "emptyAsks">): boolean {
  if (value === undefined || value === false || value === "" || (value === null && !emptyAsks)) return false;
  return emptyAsks || value === null || typeof value !== "object" || Object.keys(value).length > 0;
}

/** Codex's options of earlier versions, and what they are called now. */
const RENAMED: ReadonlyMap<string, BoundaryOption> = new Map([
  ["developerInstructions", "appendSystemPrompt"],
  ["reasoningEffort", "effort"],
]);

function refuse(
  provider: AgentProvider,
  what: "session" | "turn" | "run" | "compaction",
  options: object,
  takes: (takers: Takers) => boolean,
): void {
  const given = new Map<string, unknown>(Object.entries(options));
  for (const [name, now] of RENAMED) {
    if (asks(given.get(name), {}))
      throw invalidOptions(provider, `\`${name}\` is now \`${now}\``, "option_unsupported");
  }
  for (const [name, takers] of Object.entries(BOUNDARIES)) {
    if (takes(takers) || !asks(given.get(name), takers)) continue;
    const instead = what === "turn" && takers.session.includes(provider) ? ": set it on the session" : "";
    throw invalidOptions(provider, `A ${provider} ${what} takes no \`${name}\`${instead}`, "option_unsupported");
  }
}

/** Refuse images. An empty list is none. */
function refuseImages(provider: AgentProvider, what: "turn" | "compaction", options: object): void {
  const { imagePaths }: Pick<AgentTurnOptions, "imagePaths"> = options;
  if (imagePaths?.length) throw invalidOptions(provider, `A ${provider} ${what} takes no images`, "option_unsupported");
}

/** Refuse a session with one of these options that its provider doesn't know.
 * Left out, the session would run with more than the host allowed it, or
 * without the conversation it named. TypeScript doesn't catch that in an
 * object that was made for several providers. */
export function refuseUnsupportedSessionOptions(provider: AgentProvider, options: object): void {
  refuse(provider, "session", options, ({ session }) => session.includes(provider));
  const servers = "mcpServers" in options ? options.mcpServers : undefined;
  // Claude names its servers by key, as the Agent SDK does. Read the wrong way, a
  // server would go missing or get a number for a name.
  const named = provider === "claude";
  if (asks(servers, BOUNDARIES.mcpServers) && Array.isArray(servers) === named) {
    throw invalidOptions(
      provider,
      `${provider} takes \`mcpServers\` as ${named ? "an object with a server under each name" : "a list of servers, each with its `name`"}`,
    );
  }
}

/** The same for `runCodex`, which takes some that a Codex session doesn't. */
export const refuseUnsupportedCodexRunOptions = (options: object): void =>
  refuse("codex", "run", options, ({ session, codexRun }) => codexRun ?? session.includes("codex"));

/** Refuse a compaction with an option of a turn's or a session's. It takes its
 * instructions, limits and callbacks, on every provider. */
export function refuseUnsupportedCompactOptions(provider: AgentProvider, options: object): void {
  refuse(provider, "compaction", options, () => false);
  refuseImages(provider, "compaction", options);
}

/** Refuse a turn with an option that its provider takes only for a session or
 * not at all, or that PROVIDER_CAPABILITIES says it can't take: left out, the
 * turn would run without the host's images, or on another model. An empty value
 * counts as none. */
export function refuseUnsupportedTurnOptions(provider: AgentProvider, options: object): void {
  refuse(provider, "turn", options, ({ turn }) => turn.includes(provider));
  if (!PROVIDER_CAPABILITIES[provider].images) refuseImages(provider, "turn", options);
}
