import { captureRequests, fakeSpawn, makeFakeChild, send, type FakeChild, type RpcMessage } from "./fake-child.js";
import type { SpawnFn } from "../../src/types.js";

/** A tool call as an ACP agent reports it, whole in every update. */
export interface FakeToolCall {
  toolCallId: string;
  [field: string]: unknown;
}

/** A scripted ACP agent: what a test makes it say, and what it was sent. */
export interface FakeAcp {
  child: FakeChild;
  /** Everything the runner wrote, its replies to `ask` too. */
  requests: RpcMessage[];
  spawnFn: SpawnFn;
  /** How the process was started, once it was. */
  launch?: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv };
  /** The requests and notifications of one method. */
  method(name: string): RpcMessage[];
  /** Resolves once the runner has sent `count` messages of a method, with the
   * last of them, and rejects when it sends too few in time. */
  received(name: string, count?: number): Promise<RpcMessage>;
  /** What the runner answered to the request asked as `id`. */
  reply(id: RpcMessage["id"]): RpcMessage | undefined;
  notify(method: string, params: Record<string, unknown>): void;
  /** Send a session/update, for the fake's own session unless told otherwise. */
  update(update: Record<string, unknown>, sessionId?: string): void;
  /** Answer a request the runner sent. */
  respond(id: RpcMessage["id"], result: unknown): void;
  fail(id: RpcMessage["id"], error: { code: number; message: string; data?: unknown }): void;
  /** Ask the runner something, as the agent's own requests do. */
  ask(id: number | string, method: string, params: Record<string, unknown>): void;
  /** The process goes away by itself. */
  exit(): void;
  say(text: string, messageId?: string): void;
  think(text: string): void;
  /** Report how much of the context is used, which closes a reply. */
  measure(used: number): void;
  startTool(call: FakeToolCall): void;
  updateTool(call: FakeToolCall, status: string, rawOutput?: unknown): void;
}

/** What a test scripts of an agent. */
export interface FakeAcpScript<T> {
  /** Handles session/prompt; without it prompts stay open for the test. */
  onPrompt?: (message: RpcMessage, agent: T) => void;
  /** Handles any message the runner writes first, its replies too; return true
   * to take it over. */
  onRequest?: (message: RpcMessage, agent: T) => boolean | void;
}

export interface FakeAcpOptions<T, Extra> {
  sessionId: string;
  script: FakeAcpScript<T>;
  /** What this agent has on top of the shared parts. */
  extra: (agent: FakeAcp) => Extra;
  /** Answers the requests the script left alone, prompts aside. */
  handle: (message: RpcMessage, params: Record<string, unknown>, agent: T) => void;
}

/** How long `received` waits. It ends before Vitest's own limit, so that the
 * failure names what was missing. */
const RECEIVED_MS = 4_000;
// Taken before a test fakes the timers: the bound is real time.
const { setTimeout: startTimer, clearTimeout: stopTimer } = globalThis;

/** The parts every fake ACP agent shares, one per spawn. */
export function fakeAcp<Extra extends object>(options: FakeAcpOptions<FakeAcp & Extra, Extra>): FakeAcp & Extra {
  const { sessionId: ownSession, script } = options;
  const child = makeFakeChild({ exitOnKill: true });
  const write = (message: RpcMessage): void => send(child, { jsonrpc: "2.0", ...message });
  const spawn = fakeSpawn(child);
  /** Looks again at what was received, for each `received` still waiting. */
  const waiting = new Set<() => void>();
  const base: FakeAcp = {
    child,
    requests: [],
    spawnFn(command, args, spawnOptions) {
      agent.launch = { command, args, env: spawnOptions.env ?? {} };
      return spawn(command, args, spawnOptions);
    },
    method: (name) => agent.requests.filter((message) => message.method === name),
    received: (name, count = 1) =>
      new Promise((resolve, reject) => {
        const done = (): void => {
          stopTimer(deadline);
          waiting.delete(look);
        };
        const look = (): void => {
          const found = agent.method(name)[count - 1];
          if (!found) return;
          done();
          resolve(found);
        };
        const deadline = startTimer(() => {
          done();
          reject(new Error(`the runner sent ${agent.method(name).length} of ${count} ${name}`));
        }, RECEIVED_MS);
        waiting.add(look);
        look();
      }),
    reply: (id) => agent.requests.find((message) => message.id === id && message.method === undefined),
    notify: (method, params) => write({ method, params }),
    update: (update, sessionId = ownSession) => write({ method: "session/update", params: { sessionId, update } }),
    respond: (id, result) => write({ id, result }),
    fail: (id, error) => write({ id, error }),
    ask: (id, method, params) => write({ id, method, params }),
    exit: () => {
      child.emit("close", 1);
    },
    say: (text, messageId) =>
      agent.update({
        sessionUpdate: "agent_message_chunk",
        ...(messageId ? { messageId } : {}),
        content: { type: "text", text },
      }),
    think: (text) => agent.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }),
    measure: (used) => agent.update({ sessionUpdate: "usage_update", used, size: 1_048_576 }),
    startTool: (call) => agent.update({ sessionUpdate: "tool_call", ...call, status: "in_progress" }),
    updateTool: (call, status, rawOutput) =>
      agent.update({
        sessionUpdate: "tool_call_update",
        ...call,
        status,
        ...(rawOutput === undefined ? {} : { rawOutput }),
      }),
  };
  const agent: FakeAcp & Extra = Object.assign(base, options.extra(base));
  const answer = (message: RpcMessage): void => {
    if (script.onRequest?.(message, agent)) return;
    // The rest is a reply to a request of the agent's own.
    if (message.method === undefined) return;
    if (message.method === "session/prompt") script.onPrompt?.(message, agent);
    else options.handle(message, message.params ?? {}, agent);
  };
  agent.requests = captureRequests(child, (message) => {
    answer(message);
    for (const look of [...waiting]) look();
  });
  return agent;
}

/** The text of a prompt the runner sent. */
export const promptText = (message: RpcMessage): string =>
  (message.params?.prompt as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";

/** Lets what was written reach the other side, and its answer come back. */
export const tick = () => new Promise((resolve) => setImmediate(resolve));
