// A host written in TypeScript, as strict as one can be. It is only compiled,
// by check-consumer.mjs, to show that the shipped declarations hold up in a
// project of someone else's.
import {
  createAgySession,
  createClaudeSession,
  createCodexAppServerSession,
  createGrokSession,
  createHermesSession,
  createOpencodeSession,
  PROVIDER_CAPABILITIES,
  ProviderTurnError,
  runAgy,
  runClaude,
  runCodex,
  runGrok,
  runHermes,
  runOpencode,
  SessionStateError,
  type AcpPermissionCallback,
  type AgentCallbacks,
  type AgentProvider,
  type AgentSession,
  type AgentTurnOptions,
  type AgyTurnOptions,
  type ClaudeHooks,
  type CodexAppServerTurnOptions,
  type CreateAgySessionOptions,
  type CreateClaudeSessionOptions,
  type CreateCodexAppServerSessionOptions,
  type CreateGrokSessionOptions,
  type CreateHermesSessionOptions,
  type CreateOpencodeSessionOptions,
  type HermesTurnOptions,
  type OpencodeTurnOptions,
  type RunResult,
} from "agent-cli-runner";

const cwd = "/tmp/project";

const callbacks: AgentCallbacks = {
  onAssistantText: (text) => console.log(text.length),
  onToolUse: ({ name, input }) => console.log(name, input?.command),
  onToolResult: ({ callId, refinedUse }) => console.log(callId, refinedUse?.filePaths),
  onUsage: ({ contextTokens, contextWindow }) => console.log(contextTokens, contextWindow),
  onMcpElicitation: async (request) =>
    request.mode === "form" ? { action: "accept", content: {} } : { action: "decline" },
};
const onPermissionRequest: AcpPermissionCallback = async ({ options }) =>
  options.find(({ kind }) => kind === "reject_once")?.id ?? "cancel";

const hooks: ClaudeHooks = { PreToolUse: [{ matcher: "Bash", hooks: [async () => ({ continue: true })] }] };
const claude: CreateClaudeSessionOptions = {
  cwd,
  hooks,
  permissionMode: "plan",
  mcpServers: { docs: { type: "http", url: "http://localhost/mcp" } },
};
const codex: CreateCodexAppServerSessionOptions = { cwd, model: "gpt-5.5" };
const agy: CreateAgySessionOptions = {
  cwd,
  ephemeral: true,
  onContinuation: () => ({ ...callbacks, onEnd: ({ error }) => console.log(error?.message) }),
};
const opencode: CreateOpencodeSessionOptions = { cwd, mcpServers: [{ name: "docs", command: "docs-server" }] };
const hermes: CreateHermesSessionOptions = { cwd, mode: "accept_edits", onPermissionRequest };
const grok: CreateGrokSessionOptions = { cwd, effort: "high" };

const open: Record<AgentProvider, () => Promise<AgentSession>> = {
  claude: () => createClaudeSession(claude),
  codex: () => createCodexAppServerSession(codex),
  agy: () => createAgySession(agy),
  opencode: () => createOpencodeSession(opencode),
  hermes: () => createHermesSession(hermes),
  grok: () => createGrokSession(grok),
};

/** Drives a session of any provider alike. */
async function ask<Session extends AgentSession>(
  session: Session,
  prompt: string,
  signal?: AbortSignal,
): Promise<RunResult | undefined> {
  const options: AgentTurnOptions = { prompt, ...callbacks, onPermissionRequest, ...(signal ? { signal } : {}) };
  try {
    return await session.runTurn(options);
  } catch (error) {
    if (error instanceof SessionStateError && error.code === "busy") await session.steer?.({ prompt });
    else if (error instanceof ProviderTurnError && error.retryable) console.log(error.resetAt);
    else throw error;
    return undefined;
  } finally {
    await session.close();
  }
}

export async function askEach(prompt: string, signal: AbortSignal): Promise<string[]> {
  const answers: string[] = [];
  for (const provider of Object.keys(PROVIDER_CAPABILITIES) as AgentProvider[]) {
    answers.push((await ask(await open[provider](), prompt, signal))?.text ?? "");
  }
  return answers;
}

/** What only some providers' turns take. */
export async function ownTurns(): Promise<void> {
  const codexTurn: CodexAppServerTurnOptions = { prompt: "go", effort: "high", imagePaths: ["shot.png"] };
  const agyTurn: AgyTurnOptions = { prompt: "go", mode: "plan", model: "default" };
  const opencodeTurn: OpencodeTurnOptions = { prompt: "go", mode: "build", onPermissionRequest };
  const hermesTurn: HermesTurnOptions = { prompt: "go", serviceTier: "fast", ...callbacks };
  await (await createCodexAppServerSession(codex)).runTurn(codexTurn);
  await (await createAgySession(agy)).runTurn(agyTurn);
  await (await createOpencodeSession(opencode)).runTurn(opencodeTurn);
  await (await createHermesSession(hermes)).runTurn(hermesTurn);
}

export const runs = (prompt: string): Array<Promise<RunResult>> => [
  runClaude({ ...claude, ...callbacks, prompt, timeoutMs: 60_000 }),
  runCodex({ cwd, prompt, isolated: true, effort: "low" }),
  runAgy({ cwd, prompt, imagePaths: ["shot.png"], onPermissionRequest }),
  runOpencode({ cwd, prompt, isolated: true }),
  runHermes({ cwd, prompt, onPermissionRequest }),
  runGrok({ cwd, prompt, ...callbacks, onPermissionRequest }),
];
