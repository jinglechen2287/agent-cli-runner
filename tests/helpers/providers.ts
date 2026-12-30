/**
 * What the suites that run against every provider need of each: a CLI to play,
 * how a session or a run is started on it, and values that its fake knows. A
 * new provider goes in here, and the compiler asks for the rest. What a suite
 * expects of a provider stays in the suite.
 */
import { afterEach } from "vitest";
import type { AcpMcpServer } from "../../src/types.js";
import type { HermesExec } from "../../src/hermes/options.js";
import {
  createAgySession,
  createClaudeSession,
  createCodexAppServerSession,
  createGrokSession,
  createHermesSession,
  createOpencodeSession,
  runAgy,
  runClaude,
  runCodex,
  runGrok,
  runHermes,
  runOpencode,
  type AgentCallbacks,
  type AgentProvider,
  type AgentSession,
  type AgentTurnOptions,
  type ClaudeQueryFn,
  type RunResult,
} from "../../src/index.js";
import type { AgyStepReader } from "../../src/agy/step-reader.js";
import type { SpawnFn } from "../../src/types.js";
import { writeReport } from "./agy-brain.js";
import { dataRoot, errorStep, home, launch, makeConversationDb, replyStep } from "./agy-session.js";
import type { FakeAcp, FakeAcpScript } from "./fake-acp.js";
import { fakeAgy, SESSION as AGY_SESSION } from "./fake-agy.js";
import { fakeSpawn, makeFakeChild, type FakeChild, type RpcMessage } from "./fake-child.js";
import { assistant, EXECUTABLE, makeFakeQuery, result } from "./fake-claude.js";
import { fakeCodex, THREAD } from "./fake-codex.js";
import { fakeGrok, SESSION as GROK_SESSION } from "./fake-grok.js";
import { fakeHermes, SESSION as HERMES_SESSION } from "./fake-hermes.js";
import { fakeOpencode, SESSION as OPENCODE_SESSION } from "./fake-opencode.js";
import { subagentCall } from "./opencode-session.js";

/** Where sessions and runs work, unless a test says otherwise. */
export const PROJECT = "/tmp/project";

/** What a CLI brings along for a session to be started on it. */
export interface CliOptions {
  spawnFn: SpawnFn;
  env?: NodeJS.ProcessEnv;
  /** Claude: the Agent SDK's part. */
  queryFn?: ClaudeQueryFn;
  /** agy: its step log. */
  stepReader?: AgyStepReader | null;
  /** Hermes: how long it may take to confirm a stop. */
  interruptGraceMs?: number;
}

/** What a session of any provider can be opened with. */
export interface OpenOptions extends CliOptions {
  cwd?: string;
  executablePath?: string;
  model?: string;
  effort?: string;
  signal?: AbortSignal;
  resumeSessionId?: string;
}

/** What a session of any ACP provider can be opened with. */
export interface AcpOpenOptions extends OpenOptions {
  mode?: string;
  mcpServers?: AcpMcpServer[];
  isolated?: boolean;
  ephemeral?: boolean;
  replyQuietMs?: number;
  onDiagnostic?: (message: string) => void;
  onContinuation?: () => (AgentCallbacks & { onEnd?: () => void }) | undefined;
}

export interface OneShotOptions extends CliOptions, AgentCallbacks {
  prompt: string;
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** A fake CLI, and what a test can make it do in the latest turn. */
export interface ProviderCli {
  options: CliOptions;
  /** The prompts it has been sent. */
  prompts(): number;
  /** All that the latest prompt said, as JSON. */
  lastPrompt(): string;
  /** All that it has been sent. */
  heard(): unknown;
  /** Say how many tokens the context holds. */
  measure(tokens: number): void;
  /** A subagent of the turn's starts or completes. Where a test can play one in a few lines. */
  subagent?(status: "running" | "completed"): void;
  /** Stream the start of a message, and leave it open. */
  begin(text: string): void;
  /** Send one message that makes for several calls to the host. */
  severalAtOnce(): void;
  /** Start a tool call with this input, and ask whether it may run, twice,
   * naming only the call's id. Where the host is asked. */
  askForTool?(input: Record<string, unknown>): void;
  /** End the turn with this answer. */
  answer(text: string): void;
  /** Fail the turn for an HTTP status the model's API answered with. */
  failWith(status: number): void;
  /** Go away by itself, with exit code 1. */
  exit(): void;
}

export interface ProviderFixture<Options extends OpenOptions = OpenOptions> {
  /** A new CLI. */
  cli(): ProviderCli;
  /** Open a session. It gets the very object it is given, with what its provider needs added. */
  open(options: Options): Promise<AgentSession>;
  /** Run one turn without a session. */
  run(options: OneShotOptions): Promise<RunResult>;
  /** Start a CLI that writes `stderr` and exits with `code` before it answers
   * anything. Settles as the call does that its caller hears of it from. */
  failStart(stderr: string, code: number): Promise<unknown>;
  /** A model, and an effort where that is apart, other than the CLI starts with. Where a turn can have its own. */
  turnSettings?: Pick<AgentTurnOptions, "model" | "effort">;
  /** A saved session. */
  savedSession: string;
}

export interface AcpFixture extends ProviderFixture<AcpOpenOptions> {
  /** A new agent that does what `script` says. */
  fake(script?: FakeAcpScript<FakeAcp>): FakeAcp;
  /** A mode other than the one its fake opens with. Where a session can have one. */
  otherMode?: string;
  /** What makes its sessions allow every tool call, where they can. */
  allowAll?: object;
  /** Its sessions take `onContinuation`. */
  continues?: true;
}

export const WENT_WRONG = "Something went wrong upstream.";

/** `options` itself, with `defaults` for what it leaves out: a host may keep the
 * object and change it later. The type says only what every provider takes, as
 * agents differ in the modes and MCP servers they know. */
const withDefaults = <Defaults extends object>(options: OpenOptions, defaults: Defaults): OpenOptions & Defaults =>
  Object.assign(options, { ...defaults, ...options });

/** What a CLI that speaks JSON-RPC does to die on its first request. */
function dying(stderr: string, code: number) {
  let dead = false;
  return {
    onRequest(_message: unknown, { child }: { child: FakeChild }): boolean {
      if (dead) return true;
      dead = true;
      child.stderr.write(stderr);
      setImmediate(() => child.emit("close", code));
      return true;
    },
  };
}

/** A Claude CLI, whose process starts with the SDK's query. */
function claudeCli() {
  const query = makeFakeQuery();
  const child = makeFakeChild({ exitOnKill: true });
  const queryFn: ClaudeQueryFn = (params) => {
    params.options.spawnClaudeCodeProcess?.({
      command: EXECUTABLE,
      args: [],
      env: {},
      signal: new AbortController().signal,
    });
    return query.queryFn(params);
  };
  /** The process ends with a code, as the SDK reports it. */
  const exit = (code: number): void => {
    child.exitCode = code;
    child.emit("exit", code, null);
    query.fail(new Error(`Claude Code process exited with code ${code}`));
  };
  const cli: ProviderCli = {
    options: { queryFn, spawnFn: fakeSpawn(child) },
    prompts: () => query.prompts.length,
    lastPrompt: () => JSON.stringify(query.prompts.at(-1)),
    heard() {
      const { pathToClaudeCodeExecutable, model, effort } = query.options();
      return { pathToClaudeCodeExecutable, model, effort, prompts: query.prompts };
    },
    measure: (tokens) =>
      query.emit({
        ...assistant("Measured"),
        message: { content: [], usage: { input_tokens: tokens, output_tokens: 5 } },
      }),
    subagent: (status) =>
      query.emit(
        status === "running"
          ? {
              type: "system",
              subtype: "task_started",
              task_id: "agent-1",
              task_type: "local_agent",
              description: "Look around",
            }
          : { type: "system", subtype: "task_notification", task_id: "agent-1", status },
      ),
    begin: (text) =>
      query.emit({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      }),
    severalAtOnce: () =>
      query.emit({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          content: [
            { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
            { type: "tool_use", id: "t2", name: "Bash", input: { command: "pwd" } },
            { type: "text", text: "Half" },
          ],
          usage: { input_tokens: 5, output_tokens: 5 },
        },
      }),
    answer(text) {
      query.emit(assistant(text));
      query.emit(result(text));
    },
    failWith: (status) => query.emit(result(WENT_WRONG, { is_error: true, api_error_status: status })),
    exit: () => exit(1),
  };
  return { cli, child, exit };
}

function codexCli(): ProviderCli {
  // Whether a stop is answered is each test's to say.
  const codex = fakeCodex({ onRequest: ({ method }) => method === "turn/interrupt" });
  return {
    options: { spawnFn: codex.spawnFn },
    prompts: () => codex.method("turn/start").length,
    lastPrompt: () => JSON.stringify(codex.method("turn/start").at(-1)?.params),
    heard: () => codex.requests,
    measure: (tokens) =>
      codex.event("thread/tokenUsage/updated", {
        tokenUsage: {
          last: { totalTokens: tokens, inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0 },
          modelContextWindow: 1_000,
        },
      }),
    subagent: (status) =>
      codex.itemCompleted({
        type: "collabAgentToolCall",
        id: `collab-${status}`,
        tool: status === "running" ? "spawnAgent" : "wait",
        prompt: status === "running" ? "Look around" : null,
        receiverThreadIds: ["agent-1"],
        agentsStates: { "agent-1": { status } },
      }),
    begin: (delta) => codex.event("item/agentMessage/delta", { itemId: "m1", delta }),
    severalAtOnce: () =>
      codex.itemCompleted({
        type: "commandExecution",
        id: "t1",
        command: "ls",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "a",
      }),
    answer: (text) => codex.reply(text),
    failWith: (httpStatusCode) =>
      codex.failTurn({ message: WENT_WRONG, codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode } } }),
    exit: () => codex.exit(1),
  };
}

/** The CLI around a fake ACP agent. `failWith` fails its prompt, as each agent says it in its own way. */
function acpCli(
  peer: FakeAcp,
  failWith: (prompt: RpcMessage["id"], status: number) => void,
  more: Partial<CliOptions> & Pick<ProviderCli, "subagent"> = {},
): ProviderCli {
  const { subagent, ...options } = more;
  const prompt = (): RpcMessage | undefined => peer.method("session/prompt").at(-1);
  return {
    options: { spawnFn: peer.spawnFn, ...options },
    prompts: () => peer.method("session/prompt").length,
    lastPrompt: () => JSON.stringify(prompt()?.params),
    heard: () => peer.requests,
    measure: peer.measure,
    ...(subagent ? { subagent } : {}),
    begin: (text) => peer.say(text, "m1"),
    severalAtOnce() {
      peer.say("Half", "m1");
      // The call ends the text before it, and has its result already.
      peer.update({
        sessionUpdate: "tool_call",
        toolCallId: "t1",
        title: "ls",
        kind: "execute",
        status: "completed",
        rawInput: { command: "ls" },
        rawOutput: "a",
      });
    },
    askForTool(rawInput) {
      peer.startTool({ toolCallId: "t1", title: "ls", kind: "execute", rawInput });
      for (const id of ["q1", "q2"]) {
        peer.ask(id, "session/request_permission", {
          sessionId: prompt()?.params?.sessionId,
          toolCall: { toolCallId: "t1" },
          options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
        });
      }
    },
    answer(text) {
      peer.say(text, "m1");
      peer.respond(prompt()?.id, { stopReason: "end_turn" });
    },
    failWith: (status) => failWith(prompt()?.id, status),
    exit: () => peer.exit(),
  };
}

/** What the `hermes` command was asked in this test, which is how a Hermes
 * session is deleted. It fails each time. */
export const hermesCommands: Array<readonly string[]> = [];
const recordCommand: HermesExec = async (args) => {
  hermesCommands.push(args);
  return { stdout: "", stderr: "", exitCode: 1 };
};
afterEach(() => {
  hermesCommands.length = 0;
});

/** How long an agent that ends a reply by falling quiet has to be. */
const QUIET_MS = 20;

export type AcpProvider = Exclude<AgentProvider, "claude" | "codex">;

export const acpFixtures: Record<AcpProvider, AcpFixture> = {
  agy: {
    allowAll: { dangerouslySkipPermissions: true },
    fake: fakeAgy,
    cli() {
      const agy = fakeAgy();
      const dir = home();
      makeConversationDb(dir);
      let step = replyStep(1);
      return acpCli(
        agy,
        (_prompt, status) => {
          step = { ...errorStep(1, `UPSTREAM (code ${status}): ${WENT_WRONG}`), reachedModel: false };
          agy.endPrompt();
        },
        {
          env: { HOME: dir },
          subagent(status) {
            if (status === "running") launch(agy, dataRoot(dir), "call_1", "child-1");
            else {
              writeReport(dataRoot(dir), AGY_SESSION, "child-1", "m1", "done", new Date().toISOString());
              // agy says nothing of it. Its files are read again as the prompt ends.
              agy.say("The subagent is done.", "m2");
              agy.endPrompt();
            }
          },
          stepReader: { lastIndex: () => 0, lastStepAfter: () => step },
        },
      );
    },
    open: (options) =>
      createAgySession(withDefaults(options, { cwd: PROJECT, stepReader: null, replyQuietMs: QUIET_MS })),
    run: (options) => runAgy({ cwd: PROJECT, stepReader: null, ...options }),
    failStart: (stderr, code) => acpFixtures.agy.open({ spawnFn: fakeAgy(dying(stderr, code)).spawnFn }),
    // agy's effort is part of the model it is sent.
    turnSettings: { model: "claude-sonnet-4-6" },
    otherMode: "plan",
    savedSession: AGY_SESSION,
    continues: true,
  },
  opencode: {
    allowAll: { permissionMode: "bypassPermissions" },
    fake: fakeOpencode,
    cli() {
      const opencode = fakeOpencode();
      return acpCli(
        opencode,
        (prompt, status) => opencode.fail(prompt, { code: -32603, message: WENT_WRONG, data: { status } }),
        {
          subagent: (status) =>
            status === "running" ? subagentCall(opencode) : opencode.childUpdate({ type: "status", status }),
        },
      );
    },
    open: (options) => createOpencodeSession(withDefaults(options, { cwd: PROJECT, env: {} })),
    run: (options) => runOpencode({ cwd: PROJECT, env: {}, ...options }),
    failStart: (stderr, code) => acpFixtures.opencode.open({ spawnFn: fakeOpencode(dying(stderr, code)).spawnFn }),
    turnSettings: { model: "opencode/deepseek-v4.1-flash-free", effort: "high" },
    otherMode: "plan",
    savedSession: OPENCODE_SESSION,
  },
  hermes: {
    allowAll: { dangerouslySkipPermissions: true },
    fake: fakeHermes,
    cli() {
      const hermes = fakeHermes();
      // Hermes says it in words alone.
      return acpCli(
        hermes,
        (prompt, status) => {
          hermes.say(`HTTP ${status}: ${WENT_WRONG}`);
          hermes.fail(prompt, { code: -32603, message: "Internal error", data: { details: "admitted_turn_failed" } });
        },
        { interruptGraceMs: 5 },
      );
    },
    open: (options) =>
      createHermesSession(
        withDefaults(options, { cwd: PROJECT, env: {}, replyQuietMs: QUIET_MS, exec: recordCommand }),
      ),
    run: (options) => runHermes({ cwd: PROJECT, env: {}, ...options }),
    failStart: (stderr, code) => acpFixtures.hermes.open({ spawnFn: fakeHermes(dying(stderr, code)).spawnFn }),
    turnSettings: { model: "anthropic:claude-haiku-5-5", effort: "high" },
    otherMode: "accept_edits",
    savedSession: HERMES_SESSION,
    continues: true,
  },
  grok: {
    fake: fakeGrok,
    cli() {
      const grok = fakeGrok();
      return acpCli(grok, (prompt, status) => grok.fail(prompt, { code: status, message: WENT_WRONG }));
    },
    open: (options) => createGrokSession(withDefaults(options, { cwd: PROJECT })),
    run: (options) => runGrok({ cwd: PROJECT, ...options }),
    failStart: (stderr, code) => acpFixtures.grok.open({ spawnFn: fakeGrok(dying(stderr, code)).spawnFn }),
    savedSession: GROK_SESSION,
  },
};

/** The session that the fake Claude's results name. */
const CLAUDE_SESSION = "11111111-1111-4111-8111-111111111111";

export const providerFixtures: Record<AgentProvider, ProviderFixture> = {
  claude: {
    cli: () => claudeCli().cli,
    open: (options) =>
      createClaudeSession(
        withDefaults(options, {
          cwd: PROJECT,
          executablePath: EXECUTABLE,
          ...(options.resumeSessionId ? {} : { newSessionId: CLAUDE_SESSION }),
        }),
      ),
    run: (options) => runClaude({ cwd: PROJECT, executablePath: EXECUTABLE, newSessionId: CLAUDE_SESSION, ...options }),
    // The CLI starts with the session, and its failure is the first turn's.
    async failStart(stderr, code) {
      const { cli, child, exit } = claudeCli();
      const session = await providerFixtures.claude.open(cli.options);
      const turn = session.runTurn({ prompt: "go" });
      child.stderr.write(stderr);
      setImmediate(() => exit(code));
      return turn;
    },
    savedSession: CLAUDE_SESSION,
  },
  codex: {
    cli: codexCli,
    open: (options) => createCodexAppServerSession(withDefaults(options, { cwd: PROJECT })),
    run: (options) => runCodex({ cwd: PROJECT, ...options }),
    failStart: (stderr, code) => providerFixtures.codex.open({ spawnFn: fakeCodex(dying(stderr, code)).spawnFn }),
    turnSettings: { model: "gpt-5.5", effort: "high" },
    savedSession: THREAD,
  },
  ...acpFixtures,
};

export const providerNames = Object.keys(providerFixtures) as AgentProvider[];
export const acpProviderNames = Object.keys(acpFixtures) as AcpProvider[];
