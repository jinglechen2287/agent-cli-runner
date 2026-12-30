/**
 * Each provider's fake CLI playing one whole turn by itself: text, a tool call
 * with its result, usage and the answer, one message per event loop turn. It
 * can ask the host something on the way, take a steer, and compact. What the
 * CLI was sent, what it did and what the host was told go in one log, in the
 * order it happened. For tests that stop a turn wherever it is.
 */
import { resolve } from "node:path";
import {
  createClaudeSession,
  type AcpPermissionRequest,
  type AgentCallbacks,
  type AgentProvider,
  type AgentSession,
  type AgentTurnOptions,
  type ClaudeQueryFn,
} from "../../src/index.js";
import { agySessionKey, agySessions } from "../../src/agy/registry.js";
import { agyDataRoot } from "../../src/agy/paths.js";
import { claudeSessionKey, claudeSessions } from "../../src/claude/registry.js";
import { codexHome } from "../../src/codex/home.js";
import { codexThreadKey, codexThreads } from "../../src/codex/registry.js";
import { hermesSessionKey, hermesSessions } from "../../src/hermes/registry.js";
import { opencodeSessionKey, opencodeSessions } from "../../src/opencode/registry.js";
import type { SessionKey, SessionRegistry } from "../../src/session-registry.js";
import type { FakeAcp } from "./fake-acp.js";
import { SESSION as AGY_SESSION } from "./fake-agy.js";
import { fakeSpawn, makeFakeChild, type FakeChild, type RpcMessage } from "./fake-child.js";
import { assistant, EXECUTABLE, makeFakeQuery, result } from "./fake-claude.js";
import { fakeCodex, THREAD } from "./fake-codex.js";
import { SESSION as HERMES_SESSION } from "./fake-hermes.js";
import { SESSION as OPENCODE_SESSION } from "./fake-opencode.js";
import { acpFixtures, providerFixtures, type AcpFixture, type AcpOpenOptions } from "./providers.js";

export type LogEntry = Entry & {
  /** It is of the second handle on the conversation, not the first. */
  second?: true;
};

type Entry =
  /** The runner started the CLI. */
  | { kind: "launched" }
  /** The runner wrote to the CLI. A prompt says whose it is, a setting its new
   * value, and a reply which question it is to and what it decides. */
  | { kind: "sent"; what: string; prompt?: string; setting?: [name: string, value: string]; reply?: Reply }
  /** The CLI answered a request of the runner's, which is about to read it. */
  | { kind: "replied"; to: string }
  /** The CLI took up a prompt or a steer: it works on it from here. */
  | { kind: "took"; prompt: string }
  /** The CLI asks the host something, and waits. */
  | { kind: "asked"; question: string }
  /** The host heard something, through the callbacks of `turn`. `words` is all of it, as JSON. */
  | { kind: "told"; what: string; turn: string; words: string }
  /** The host said yes to it. */
  | { kind: "allowed"; question: string }
  /** The CLI has given its answer to this prompt: the turn may end well from here on. */
  | { kind: "answered"; prompt: string }
  /** The CLI is done with what it was working on, answered or cancelled. */
  | { kind: "idle" }
  /** The runner is told something that decides what a stop comes to. `read`: an
   * event loop turn later, by when it has taken that in. */
  | { kind: "milestone"; what: Milestone; read?: true }
  /** What the CLI has of its settings from here on, by its own names for them. */
  | { kind: "keeps"; settings: Record<string, string> }
  /** The CLI's process is gone. */
  | { kind: "gone" }
  /** What the test did, or saw. */
  | { kind: "test"; what: string };

/** The runner's answer to a question of the CLI's. */
export interface Reply {
  /** The question. */
  to: string;
  /** The id of the option it names, or the action, as the runner wrote it. */
  chose: string | undefined;
  /** What that comes to. `"unreadable"`: nothing the CLI had offered. */
  decision: "allowed" | "refused" | "cancelled" | "unreadable";
}

export type Milestone =
  /** Codex says which turn a prompt started, so that it can be interrupted. */
  | "named"
  /** Something the turn started outlives it. */
  | "left running"
  /** Claude has compacted, and only counts what is left. */
  | "counting";

/** A question the host was asked, and what became of it. */
export interface HostQuestion {
  signal: AbortSignal;
  /** The host has said yes. */
  answered: boolean;
}

export interface ScriptedCli {
  log: LogEntry[];
  /** `own`: with settings of its own, which take requests too. */
  open(signal?: AbortSignal, own?: boolean): Promise<AgentSession>;
  /** The CLI says something by itself, with no prompt open, and a session opened
   * with this has a continuation for it. Where the provider has those. */
  byItself?: { open(onEnd: () => void): Promise<AgentSession>; speak(): void };
  /** What a turn changes of the session's settings, where it can. */
  settings: Partial<AgentTurnOptions>;
  /** It can be scripted to leave something running that outlives the turn. */
  canLeaveRunning: boolean;
  /** The CLI refuses the next setting it is sent, where it takes any. */
  refuseSetting?(): void;
  /** Another CLI, for a second handle on the same conversation. Where the provider keeps track of those. */
  sibling?(): ScriptedCli;
  /** The CLI goes away by itself, with exit code 1. */
  exit(): void;
  /** It was started and has not gone. */
  running(): boolean;
  /** A session of this process still holds the conversation. */
  held(): boolean;
}

/** What the CLI does in the turn "first" besides answering it. */
export interface Script {
  /** Ask the host so many things at once, and wait for every answer. */
  asks?: number;
  /** Leave something running that outlives the turn. */
  leavesRunning?: boolean;
}

/** What a turn's prompt and the CLI's answer to it say. */
export const promptOf = (turn: string): string => `Do the ${turn} thing.`;
export const answerOf = (turn: string): string => `The ${turn} thing is done.`;
/** Only the turn "first" is ever a compaction. */
const turnOf = (prompt: string): string =>
  /\/comp(act|ress)/.test(prompt) ? "first" : (/Do the (\w+) thing/.exec(prompt)?.[1] ?? "unknown");
const compacts = (prompt: string): boolean => /\/comp(act|ress)/.test(prompt);

/** Every notification callback, each of which goes in the log, and to `also`. */
export function loggedCallbacks(
  log: LogEntry[],
  turn: string,
  also: (what: string) => void = () => {},
): AgentCallbacks {
  const note =
    (what: string) =>
    (...args: unknown[]): void => {
      log.push({ kind: "told", what, turn, words: JSON.stringify(args) });
      also(what);
    };
  return {
    onSessionId: note("onSessionId"),
    onAssistantText: note("onAssistantText"),
    onAssistantTextDelta: note("onAssistantTextDelta"),
    onThinkingDelta: note("onThinkingDelta"),
    onThinkingStart: note("onThinkingStart"),
    onThinkingEnd: note("onThinkingEnd"),
    onToolUse: note("onToolUse"),
    onToolResult: note("onToolResult"),
    onBackgroundAgentUpdate: note("onBackgroundAgentUpdate"),
    onStderr: note("onStderr"),
    onUsage: note("onUsage"),
    onCompaction: note("onCompaction"),
    onCompactionStart: note("onCompactionStart"),
    onCompactionFailed: note("onCompactionFailed"),
    onMcpStatus: note("onMcpStatus"),
  } satisfies Record<Exclude<keyof AgentCallbacks, "onMcpElicitation">, () => void>;
}

/** How long the host thinks about a question, in event loop turns, and how much longer about each further one. */
const THINKING_TURNS = 3;
const FURTHER_TURNS = 2;

/** The ids of the questions a script asks. Each question holds its id in what
 * the host is shown, so that every answer can be told by the question it is to. */
const questionIds = ({ asks = 0 }: Script): string[] =>
  Array.from({ length: asks }, (_, index) => `question-${index + 1}`);
const questionIn = (request: unknown): string => {
  const [id] = /question-\d+/.exec(JSON.stringify(request)) ?? [];
  if (!id) throw new Error(`the host was asked what no script asks: ${JSON.stringify(request)}`);
  return id;
};

/** The questions a CLI has open. It goes on once the last of them is answered. */
function createQuestions(note: (entry: Entry) => void, goOn: () => void) {
  const open = new Set<string>();
  return {
    ask(ids: readonly string[], put: (id: string) => void): "waits" {
      for (const id of ids) open.add(id);
      for (const id of ids) {
        note({ kind: "asked", question: id });
        put(id);
      }
      return "waits";
    },
    answered(id: string): void {
      if (open.delete(id) && open.size === 0) goOn();
    },
  };
}

interface PermissionOption {
  kind: string;
}
const allows = ({ kind }: PermissionOption): boolean => kind.startsWith("allow");

const ACTIONS = new Map<unknown, Reply["decision"]>([
  ["accept", "allowed"],
  ["decline", "refused"],
  ["cancel", "cancelled"],
]);
const elicitationReply = (to: string, action: string | undefined): Reply => ({
  to,
  chose: action,
  decision: ACTIONS.get(action) ?? "unreadable",
});

/** Reads the runner's answer to a permission request as the CLI does, by the options it offered. */
function permissionReply(
  to: string,
  offered: readonly OfferedOption[],
  outcome: { outcome?: string; optionId?: string } | undefined,
): Reply {
  if (outcome?.outcome === "cancelled") return { to, chose: undefined, decision: "cancelled" };
  const chose = outcome?.outcome === "selected" ? outcome.optionId : undefined;
  const option = offered.find(({ optionId }) => optionId === chose);
  return { to, chose, decision: option ? (allows(option) ? "allowed" : "refused") : "unreadable" };
}

/** The callbacks that answer a question, by whichever name the provider asks it: always with yes. */
export function answeringCallbacks(log: LogEntry[], turn: string, asked: HostQuestion[]): object {
  const answer =
    <Request>(what: string, yes: (request: Request) => unknown) =>
    async (request: Request, { signal }: { signal: AbortSignal }): Promise<unknown> => {
      log.push({ kind: "told", what, turn, words: "[]" });
      const question: HostQuestion = { signal, answered: false };
      const thinking = THINKING_TURNS + FURTHER_TURNS * asked.length;
      asked.push(question);
      for (let turns = 0; turns < thinking; turns += 1) await new Promise((resolve) => setImmediate(resolve));
      question.answered = true;
      log.push({ kind: "allowed", question: questionIn(request) });
      return yes(request);
    };
  return {
    onPermissionRequest: answer("onPermissionRequest", ({ options }: AcpPermissionRequest) => options.find(allows)?.id),
    onMcpElicitation: answer("onMcpElicitation", () => ({ action: "accept", content: {} })),
  };
}

/** One thing a CLI does. `"waits"`: nothing more until `proceed`. */
type Line = () => void | "waits";

interface Playing {
  turn: string;
  lines: Line[];
  stopped: Line[];
  waiting: boolean;
  cancelled: boolean;
}

/** Plays what a CLI says, one line per event loop turn, until it is cut off. */
function createPlayer(note: (entry: Entry) => void) {
  let current: Playing | undefined;
  let gone = false;
  const next = (playing: Playing): void => {
    setImmediate(() => {
      if (gone || current !== playing) return;
      const line = playing.lines.shift();
      if (!line) return;
      playing.waiting = line() === "waits";
      if (!playing.waiting) next(playing);
    });
  };
  /** `lines`, the last of which leaves the CLI with nothing to do. */
  const endingWith = (lines: Line[], before: () => void = () => {}): Line[] => [
    ...lines.slice(0, -1),
    () => {
      before();
      current = undefined;
      lines.at(-1)?.();
      note({ kind: "idle" });
    },
  ];
  return {
    /** The turn it works on. */
    get turn() {
      return current && !current.cancelled ? current.turn : undefined;
    },
    /** Say `lines`, the last of which answers the prompt; or, stopped before that, `stopped`. */
    play(turn: string, lines: Line[], stopped: Line[]): void {
      note({ kind: "took", prompt: turn });
      current = {
        turn,
        stopped,
        waiting: false,
        cancelled: false,
        lines: endingWith(lines, () => note({ kind: "answered", prompt: turn })),
      };
      next(current);
    },
    /** What it was waiting for has come. */
    proceed(): void {
      if (!current?.waiting) return;
      current.waiting = false;
      next(current);
    },
    /** Stop, if there is anything to stop. The CLI has a last word before it
     * says so, and waits for the answer to a question it has asked. */
    cancel(): void {
      if (!current || current.cancelled) return;
      const { waiting, turn, stopped } = current;
      current = {
        turn,
        stopped: [],
        waiting,
        cancelled: true,
        lines: endingWith(stopped),
      };
      if (!waiting) next(current);
    },
    end(): void {
      gone = true;
      note({ kind: "gone" });
      current = undefined;
    },
  };
}

/** Notes when the child is gone, killed or not. */
function watchChild(child: FakeChild, ended: () => void): { launched(): void; running(): boolean } {
  let state: "waiting" | "running" | "gone" = "waiting";
  child.on("close", () => {
    state = "gone";
    ended();
  });
  return {
    launched: () => {
      state = "running";
    },
    running: () => state === "running",
  };
}

const isHeld = (registry: SessionRegistry, key: SessionKey): boolean => {
  const release = registry.claimUnopened(key);
  release?.();
  return release === undefined;
};

const cwd = resolve("/tmp/project");
let started = 0;
/** An environment of its own for each CLI, so that no two share a saved session. */
const freshEnv = (): NodeJS.ProcessEnv => ({ PATH: "/bin", HOME: `/tmp/no-such-home-${(started += 1)}` });

/** What carries words of the host's to the model. */
const RPC_PROMPTS = new Set([
  "session/prompt",
  "turn/start",
  "turn/steer",
  "_session/steering",
  "thread/compact/start",
]);

/** Puts every message of a CLI that speaks JSON-RPC in the log. What the CLI
 * writes arrives an event loop turn later, so that the runner is seen waiting
 * for each answer. */
function watchRpc(
  child: FakeChild,
  note: (entry: Entry) => void,
  {
    running,
    replied,
    milestone,
  }: {
    running: () => boolean;
    /** The runner answered this question. */
    replied: (question: string) => void;
    /** What a message of the CLI's tells, `to` being the request it answers. */
    milestone?: (message: RpcMessage, to: string | undefined) => Milestone | undefined;
  },
): void {
  const { stdin, stdout } = child;
  const requests = new Map<unknown, string>();
  /** What the CLI asked, by the id of the request. */
  const questions = new Map<unknown, RpcMessage>();
  const readReply = ({ id, result }: RpcMessage): Reply => {
    const { method, params } = questions.get(id) ?? {};
    const { outcome, action } = (result ?? {}) as {
      outcome?: { outcome?: string; optionId?: string };
      action?: string;
    };
    return method === "session/request_permission"
      ? permissionReply(String(id), params?.options as OfferedOption[], outcome)
      : elicitationReply(String(id), action);
  };
  const read = stdin.write.bind(stdin) as (chunk: unknown) => boolean;
  stdin.write = ((chunk: unknown) => {
    const message = JSON.parse(String(chunk)) as RpcMessage;
    const { id, method, params = {} } = message;
    if (method) {
      if (id !== undefined) requests.set(id, method);
      const { configId, value, modelId } = params;
      note({
        kind: "sent",
        what: method,
        ...(RPC_PROMPTS.has(method)
          ? { prompt: method === "thread/compact/start" ? "first" : turnOf(JSON.stringify(params)) }
          : {}),
        ...(typeof configId === "string" ? { setting: [configId, String(value)] } : {}),
        ...(typeof modelId === "string" ? { setting: ["model", modelId] } : {}),
      });
    } else {
      note({ kind: "sent", what: "a reply", reply: readReply(message) });
      setImmediate(() => replied(String(id)));
    }
    return read(chunk);
  }) as typeof stdin.write;

  const write = stdout.write.bind(stdout) as (chunk: unknown) => boolean;
  stdout.write = ((chunk: unknown) => {
    const message = JSON.parse(String(chunk)) as RpcMessage & { result?: Record<string, unknown> };
    const { id, method, params, result } = message;
    const update = params?.update as Record<string, unknown> | undefined;
    const options = (result?.configOptions ?? update?.configOptions) as
      Array<{ id: string; currentValue: string }> | undefined;
    if (method !== undefined && id !== undefined) questions.set(id, message);
    if (options)
      note({ kind: "keeps", settings: Object.fromEntries(options.map((option) => [option.id, option.currentValue])) });
    setImmediate(() => {
      if (!running()) return;
      const to = method === undefined ? requests.get(id) : undefined;
      if (to) note({ kind: "replied", to });
      const what = milestone?.(message, to);
      if (what) {
        note({ kind: "milestone", what });
        setImmediate(() => note({ kind: "milestone", what, read: true }));
      }
      write(chunk);
    });
    return true;
  }) as typeof stdout.write;
}

/** Notes what one of the CLIs on a conversation does, in the log they share. */
const noteFor =
  (log: LogEntry[], second: boolean) =>
  (entry: Entry): void =>
    void log.push(second ? { ...entry, second: true } : entry);

/** A CLI on the conversation of another, whose log it writes to. */
interface Joining {
  log: LogEntry[];
  env: NodeJS.ProcessEnv;
}

const TOOL = { toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" } };
interface OfferedOption extends PermissionOption {
  optionId: string;
  name: string;
}
const OPTIONS: OfferedOption[] = [
  { optionId: "option-1", name: "Reject", kind: "reject_once" },
  { optionId: "option-2", name: "Allow", kind: "allow_once" },
];

interface AcpCli extends AcpFixture {
  held?: (env: NodeJS.ProcessEnv) => boolean;
  /** What it says of a compaction before it answers the prompt. */
  compaction?: (fake: FakeAcp) => void;
  /** The tool call of something that outlives the turn. */
  leaves?: Record<string, unknown>;
  /** A prompt sent while another runs ends that one and takes its place. */
  takesNextPrompt?: boolean;
}

function acpCli(provider: AcpCli, script: Script, joining?: Joining): ScriptedCli {
  const { fake: makeFake, savedSession: session, turnSettings: settings = {}, held } = provider;
  const log = joining?.log ?? [];
  const note = noteFor(log, joining !== undefined);
  const player = createPlayer(note);
  const questions = createQuestions(note, player.proceed);
  const env = joining?.env ?? freshEnv();
  /** Prompts it has yet to answer. */
  const unanswered: Array<RpcMessage["id"]> = [];
  let refusing = false;
  const answer = (self: FakeAcp, stopReason: string): void => {
    for (const id of unanswered.splice(0)) {
      self.respond(id, { stopReason, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    }
  };
  let openTool: (() => void) | undefined;
  /** Ends the tool call under way, as a CLI does before it turns to something else. */
  const endTool = (): void => {
    openTool?.();
    openTool = undefined;
  };
  /** The rest of a turn from its answer on. */
  const ending = (self: FakeAcp, turn: string): Line[] => [
    () => self.measure(100),
    () => self.say(answerOf(turn), `${turn}-2`),
    () => answer(self, "end_turn"),
  ];
  const stopped = (self: FakeAcp, turn: string): Line[] => [
    () => self.say(`A last word on the ${turn} thing`, `${turn}-3`),
    endTool,
    () => answer(self, "cancelled"),
  ];
  const fake = makeFake({
    onPrompt({ id, params }, self) {
      const text = JSON.stringify(params?.prompt);
      const turn = turnOf(text);
      if (player.turn !== undefined && !provider.takesNextPrompt) {
        self.fail(id, { code: -32600, message: "a prompt is running" });
        return;
      }
      // Another prompt ends the one that runs.
      endTool();
      answer(self, "end_turn");
      unanswered.push(id);
      if (compacts(text)) {
        player.play(
          turn,
          [() => provider.compaction?.(self), () => self.measure(50), () => answer(self, "end_turn")],
          stopped(self, turn),
        );
        return;
      }
      const tool = { ...TOOL, toolCallId: `${turn}-tool` };
      const { asks, leavesRunning } = turn === "first" ? script : {};
      player.play(
        turn,
        [
          () => self.say(`Starting the ${turn} `, `${turn}-1`),
          () => self.say("thing.", `${turn}-1`),
          () => {
            self.startTool(tool);
            openTool = () =>
              self.updateTool(tool, "completed", leavesRunning ? provider.leaves : `what the ${turn} tool found`);
          },
          ...(asks
            ? [
                () =>
                  questions.ask(questionIds(script), (question) =>
                    self.ask(question, "session/request_permission", {
                      sessionId: session,
                      toolCall: { ...tool, rawInput: { command: `ls ${question}` } },
                      options: OPTIONS,
                    }),
                  ),
              ]
            : []),
          endTool,
          ...ending(self, turn),
        ],
        stopped(self, turn),
      );
    },
    onRequest({ id, method }, self) {
      if (refusing && method?.startsWith("session/set_")) {
        refusing = false;
        self.fail(id, { code: -32603, message: "no such setting" });
        return true;
      }
      switch (method) {
        case "session/cancel":
          player.cancel();
          return true;
        case "_session/steering":
          if (player.turn === undefined) self.respond(id, { outcome: "promptRequired", reason: "noRunningTurn" });
          else {
            self.respond(id, { outcome: "injected" });
            player.play("steered", [endTool, ...ending(self, "steered")], stopped(self, "steered"));
          }
          return true;
        default:
          return false;
      }
    },
  });
  const process = watchChild(fake.child, player.end);
  watchRpc(fake.child, note, {
    running: process.running,
    replied: questions.answered,
    milestone: ({ params }) =>
      script.leavesRunning && JSON.stringify(params)?.includes('"status":"completed"') ? "left running" : undefined,
  });
  const { spawnFn } = fake;
  fake.spawnFn = (...args) => {
    process.launched();
    note({ kind: "launched" });
    return spawnFn(...args);
  };
  const open = (options: Partial<AcpOpenOptions>) =>
    provider.open({ cwd, env, spawnFn: fake.spawnFn, replyQuietMs: 1, ...options });
  return {
    log,
    settings,
    canLeaveRunning: provider.leaves !== undefined,
    refuseSetting: () => {
      refusing = true;
    },
    open: (signal, own) =>
      open({
        ...(joining ? { resumeSessionId: session } : {}),
        ...(own ? settings : {}),
        ...(signal ? { signal } : {}),
      }),
    ...(provider.continues
      ? {
          byItself: {
            open: (onEnd: () => void) =>
              open({ onContinuation: () => ({ ...loggedCallbacks(log, "continuation"), onEnd }) }),
            speak: () => fake.say(answerOf("continuation"), "by-itself"),
          },
        }
      : {}),
    ...(held ? { sibling: () => acpCli(provider, {}, { log, env }) } : {}),
    exit: () => fake.exit(),
    running: process.running,
    held: () => held?.(env) ?? false,
  };
}

function codexCli(script: Script, joining?: Joining): ScriptedCli {
  const log = joining?.log ?? [];
  const note = noteFor(log, joining !== undefined);
  const env = joining?.env ?? freshEnv();
  const player = createPlayer(note);
  const questions = createQuestions(note, player.proceed);
  const compaction = { type: "contextCompaction", id: "c1" };
  const ending = (turn: string): Line[] => [
    () =>
      codex.event("thread/tokenUsage/updated", {
        tokenUsage: {
          last: { totalTokens: 60, inputTokens: 50, cachedInputTokens: 0, outputTokens: 10 },
          modelContextWindow: 1_000,
        },
      }),
    () => codex.say(answerOf(turn)),
    () => codex.endTurn(),
  ];
  /** The interrupts it has yet to answer. The runner takes the answer for word
   * that the turn has stopped, so this Codex sends it no sooner. */
  const interrupts: Array<RpcMessage["id"]> = [];
  const stopped = (turn: string): Line[] => [
    () => codex.say(`A last word on the ${turn} thing`),
    () => {
      for (const id of interrupts.splice(0)) codex.respond(id, {});
      codex.endTurn(codex.turnId, "interrupted");
    },
  ];
  const codex = fakeCodex({
    onRequest({ id, method, params }) {
      const turn = turnOf(JSON.stringify(params));
      const command = { type: "commandExecution", id: `${turn}-tool`, command: "ls" };
      switch (method) {
        case "turn/interrupt":
          if (player.turn === undefined) codex.respond(id, {});
          else interrupts.push(id);
          player.cancel();
          return true;
        case "turn/steer":
          if (player.turn === undefined) codex.fail(id, { code: -32600, message: "no active turn to steer" });
          else {
            codex.respond(id, { turnId: codex.turnId });
            player.play(turn, ending(turn), stopped(turn));
          }
          return true;
        case "thread/compact/start":
          player.play(
            "first",
            [
              () => codex.respond(id, {}),
              () => codex.startTurn(),
              () => codex.itemStarted(compaction),
              () => codex.itemCompleted(compaction),
              () => codex.endTurn(),
            ],
            stopped("first"),
          );
          return true;
        case "turn/start":
          player.play(
            turn,
            [
              () => codex.ackTurn(id),
              () => codex.startTurn(),
              () =>
                codex.event("item/agentMessage/delta", { itemId: `${turn}-1`, delta: `Starting the ${turn} thing.` }),
              () => codex.say(`Starting the ${turn} thing.`),
              () => codex.itemStarted(command),
              ...(script.asks && turn === "first"
                ? [
                    () =>
                      questions.ask(questionIds(script), (question) =>
                        codex.ask(question, "mcpServer/elicitation/request", {
                          threadId: codex.threadId,
                          turnId: codex.turnId,
                          serverName: "probe",
                          _meta: null,
                          message: `Sure of ${question}?`,
                          mode: "form",
                          requestedSchema: { type: "object", properties: { name: { type: "string" } } },
                        }),
                      ),
                  ]
                : []),
              () =>
                codex.itemCompleted({
                  ...command,
                  exitCode: 0,
                  status: "completed",
                  aggregatedOutput: `what the ${turn} tool found`,
                }),
              ...ending(turn),
            ],
            stopped(turn),
          );
          return true;
        default:
          return false;
      }
    },
  });
  const process = watchChild(codex.child, player.end);
  watchRpc(codex.child, note, {
    running: process.running,
    replied: questions.answered,
    // A compaction's reply names no turn.
    milestone: ({ method }, to) => (to === "turn/start" || method === "turn/started" ? "named" : undefined),
  });
  return {
    log,
    settings: {},
    canLeaveRunning: false,
    open: (signal) =>
      providerFixtures.codex.open({
        cwd,
        env,
        ...(joining ? { resumeSessionId: THREAD } : {}),
        spawnFn: (...args) => {
          process.launched();
          note({ kind: "launched" });
          return codex.spawnFn(...args);
        },
        ...(signal ? { signal } : {}),
      }),
    sibling: () => codexCli({}, { log, env }),
    exit: () => codex.exit(1),
    running: process.running,
    held: () => isHeld(codexThreads, codexThreadKey(codexHome(env), THREAD)),
  };
}

function claudeCli(script: Script, joining?: Joining & { id: string }): ScriptedCli {
  const log = joining?.log ?? [];
  const note = noteFor(log, joining !== undefined);
  const player = createPlayer(note);
  const questions = createQuestions(note, player.proceed);
  const query = makeFakeQuery();
  const child = makeFakeChild({ exitOnKill: true });
  const process = watchChild(child, player.end);
  const spawn = fakeSpawn(child);
  const id = joining?.id ?? `${String((started += 1)).padStart(8, "0")}-1111-4111-8111-111111111111`;
  /** The prompts it has read and not answered. */
  let reading: string[] = [];
  const block = (content: Record<string, unknown>, type = "assistant") => ({
    type,
    parent_tool_use_id: null,
    message: { role: type, content: [content] },
  });
  const init = { type: "system", subtype: "init", session_id: id, model: "claude-opus-5-5" };
  const ended = (text: string): void => {
    query.emit(
      result(text, {
        session_id: id,
        user_message_uuids: reading,
        ...(text
          ? {
              usage: { input_tokens: 10, output_tokens: 5 },
              modelUsage: { "claude-opus-5-5": { inputTokens: 10, outputTokens: 5, contextWindow: 200_000 } },
            }
          : {}),
      }),
    );
    reading = [];
  };
  const ending = (turn: string): Line[] => [() => query.emit(assistant(answerOf(turn))), () => ended(answerOf(turn))];
  const stopped = (turn: string): Line[] => [
    () => query.emit(assistant(`A last word on the ${turn} thing`)),
    () => query.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [], session_id: id }),
  ];
  const ask = (): "waits" =>
    questions.ask(questionIds(script), (question) => {
      const { signal } = new AbortController();
      const form = {
        serverName: "probe",
        message: `Sure of ${question}?`,
        mode: "form" as const,
        requestedSchema: { type: "object", properties: {} },
      };
      void query
        .options()
        .onElicitation?.(form, { signal, requestId: question })
        .then((answer) => {
          note({ kind: "sent", what: "a reply", reply: elicitationReply(question, answer?.action) });
          setImmediate(() => questions.answered(question));
        });
    });
  const start = (prompt: string, uuid: string | undefined): void => {
    const turn = turnOf(prompt);
    note({ kind: "sent", what: "a prompt", prompt: turn });
    if (uuid) reading.push(uuid);
    if (compacts(prompt)) {
      player.play(
        turn,
        [
          () => query.emit(init),
          () =>
            query.emit({
              type: "system",
              subtype: "compact_boundary",
              compact_metadata: { trigger: "manual", pre_tokens: 18_078 },
            }),
          () => ended(""),
        ],
        stopped(turn),
      );
      return;
    }
    if (player.turn !== undefined) {
      player.play(turn, ending(turn), stopped(turn));
      return;
    }
    const { asks, leavesRunning } = turn === "first" ? script : {};
    player.play(
      turn,
      [
        () => query.emit(init),
        () =>
          query.emit({
            type: "stream_event",
            parent_tool_use_id: null,
            event: {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: `Starting the ${turn} thing.` },
            },
          }),
        () => query.emit(assistant(`Starting the ${turn} thing.`)),
        () => query.emit(block({ type: "tool_use", id: `${turn}-tool`, name: "Bash", input: { command: "ls" } })),
        ...(asks ? [ask] : []),
        ...(leavesRunning
          ? [() => query.emit({ type: "system", subtype: "task_started", task_id: "bash-1", task_type: "local_bash" })]
          : []),
        () =>
          query.emit(
            block({ type: "tool_result", tool_use_id: `${turn}-tool`, content: `what the ${turn} tool found` }, "user"),
          ),
        ...ending(turn),
      ],
      stopped(turn),
    );
  };
  query.interrupt.mockImplementation(async () => {
    note({ kind: "sent", what: "interrupt" });
    player.cancel();
  });
  query.getContextUsage.mockImplementation(async () => {
    note({ kind: "milestone", what: "counting" });
    note({ kind: "milestone", what: "counting", read: true });
    await new Promise((resolve) => setImmediate(resolve));
    return { totalTokens: 4_180, maxTokens: 200_000, model: "claude-opus-5-5" };
  });
  const queryFn: ClaudeQueryFn = ({ prompt, options }) => {
    options.spawnClaudeCodeProcess?.({ command: EXECUTABLE, args: [], env: {}, signal: new AbortController().signal });
    async function* read(): typeof prompt extends AsyncIterable<infer Message> ? AsyncGenerator<Message> : never {
      for await (const message of prompt) {
        if (process.running()) start(JSON.stringify(message.message.content), message.uuid);
        yield message;
      }
    }
    return query.queryFn({ prompt: read(), options });
  };
  return {
    log,
    settings: {},
    canLeaveRunning: true,
    open: (signal) =>
      createClaudeSession({
        cwd,
        executablePath: EXECUTABLE,
        ...(joining ? { resumeSessionId: id } : { newSessionId: id }),
        queryFn,
        spawnFn: (...args) => {
          process.launched();
          note({ kind: "launched" });
          return spawn(...args);
        },
        ...(signal ? { signal } : {}),
      }),
    sibling: () => claudeCli({}, { log, env: {}, id }),
    exit() {
      child.exit(1);
      child.closePipes();
      query.fail(new Error("Claude Code process exited with code 1"));
    },
    running: process.running,
    held: () => isHeld(claudeSessions, claudeSessionKey(id)),
  };
}

/** A new CLI of each provider. */
export const scriptedClis: Record<AgentProvider, (script?: Script) => ScriptedCli> = {
  claude: (script = {}) => claudeCli(script),
  codex: (script = {}) => codexCli(script),
  agy: (script = {}) =>
    acpCli(
      {
        ...acpFixtures.agy,
        held: (env) => isHeld(agySessions, agySessionKey(agyDataRoot({ env }), AGY_SESSION)),
        compaction: (agy) => agy.say("A summary of it all", "summary"),
        takesNextPrompt: true,
      },
      script,
    ),
  opencode: (script = {}) =>
    acpCli(
      {
        ...acpFixtures.opencode,
        held: (env) => isHeld(opencodeSessions, opencodeSessionKey(OPENCODE_SESSION, env)),
        compaction(opencode) {
          opencode.update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
          opencode.update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed", summary: [] });
        },
        leaves: { output: "Running in the background.", metadata: { status: "running", shellID: "sh_1" } },
      },
      script,
    ),
  hermes: (script = {}) =>
    acpCli(
      {
        ...acpFixtures.hermes,
        held: (env) => isHeld(hermesSessions, hermesSessionKey({ env }, HERMES_SESSION)),
        // A slash command's reply has no message id.
        compaction: (hermes) => hermes.say("Compressed 40 messages into a summary."),
      },
      script,
    ),
  grok: (script = {}) => acpCli(acpFixtures.grok, script),
};
