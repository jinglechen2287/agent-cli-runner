import { vi, type Mock } from "vitest";
import type { SpawnFn } from "../../src/types.js";
import { captureRequests, fakeSpawn, makeFakeChild, send, type FakeChild, type RpcMessage } from "./fake-child.js";

export { tick } from "./fake-acp.js";

export const THREAD = "thread-1";
/** The copy `thread/fork` answers with. */
export const FORK = "fork-1";

type Id = RpcMessage["id"];
type Fields = Record<string, unknown>;

/** A turn as app-server reports it. */
export function turnInfo(id: string, status = "completed", error: unknown = null): Fields {
  return {
    id,
    items: [],
    itemsView: { type: "full" },
    status,
    error,
    startedAt: 1,
    completedAt: 2,
    durationMs: 1_000,
  };
}

/** A scripted `codex app-server`: what a test makes it say, and what it was sent. */
export interface FakeCodex {
  child: FakeChild;
  spawnFn: Mock<SpawnFn>;
  /** Everything the runner wrote, its replies to `ask` too. */
  requests: RpcMessage[];
  /** The method of each message the runner wrote, in order. */
  readonly methods: Array<string | undefined>;
  /** The thread opened last. Events are on it unless they say otherwise. */
  threadId: string;
  /** The turn asked for last: "turn-1", then "turn-2". Compactions count.
   * Events are its own unless they say otherwise. */
  turnId: string;
  method(name: string): RpcMessage[];
  /** The parameters of the first request of a method. */
  params(name: string): Fields | undefined;
  /** Resolves once the runner has sent `count` messages of a method, with the last of them. */
  received(name: string, count?: number): Promise<RpcMessage>;
  /** What the runner answered to the request asked as `id`, once it has. */
  answerTo(id: number | string): Promise<RpcMessage>;
  respond(id: Id, result: unknown): void;
  fail(id: Id, error: { code: number; message: string; data?: unknown }): void;
  /** Ask the runner something, as app-server's own requests do. */
  ask(id: number | string, method: string, params: Fields): void;
  notify(method: string, params: Fields): void;
  /** A notification of the turn's, which carries its thread and turn ids. */
  event(method: string, params?: Fields): void;
  itemStarted(item: Fields, about?: Fields): void;
  itemCompleted(item: Fields, about?: Fields): void;
  /** The model's reply, whole. */
  say(text: string, about?: Fields): void;
  /** Answer `turn/start`. */
  ackTurn(id: Id, turnId?: string, status?: string, error?: unknown): void;
  /** Tell of a turn by `turn/started`. */
  startTurn(turnId?: string): void;
  /** Tell of a turn's end by `turn/completed`. */
  endTurn(turnId?: string, status?: string, error?: unknown): void;
  /** An `error` notification for the turn. */
  failTurn(error: Fields, about?: Fields): void;
  /** Say `text` and complete the turn. */
  reply(text: string): void;
  /** The process goes away by itself. */
  exit(code?: number): void;
}

export interface FakeCodexOptions {
  threadId?: string;
  model?: string;
  /** What `config/read` answers. */
  configRead?: unknown;
  /** Handles any message first, replies to `ask` too; return true to take it over. */
  onRequest?: (message: RpcMessage, codex: FakeCodex) => boolean | void;
  /** Runs once a turn is acknowledged. Without it the turn stays open for the test. */
  onTurn?: (codex: FakeCodex, message: RpcMessage) => void;
  /** Answers `thread/compact/start`. Without it the request gets its empty reply. */
  onCompact?: (codex: FakeCodex, message: RpcMessage) => void;
  /** Whether a kill makes the process exit, which it does unless told not to. */
  exitOnKill?: boolean;
}

/** A scripted app-server that answers the handshake, opens threads and
 * acknowledges turns, one per spawn. */
export function fakeCodex(options: FakeCodexOptions = {}): FakeCodex {
  const child = makeFakeChild({ exitOnKill: options.exitOnKill ?? true });
  let turns = 0;
  let messages = 0;
  const waiting = new Set<() => void>();
  /** Resolves with what `find` finds, now or in a later message. */
  const once = (find: () => RpcMessage | undefined): Promise<RpcMessage> =>
    new Promise((resolve) => {
      const look = (): void => {
        const found = find();
        if (!found) return;
        waiting.delete(look);
        resolve(found);
      };
      waiting.add(look);
      look();
    });

  const codex: FakeCodex = {
    child,
    spawnFn: vi.fn(fakeSpawn(child)),
    requests: [],
    get methods() {
      return codex.requests.map(({ method }) => method);
    },
    threadId: options.threadId ?? THREAD,
    turnId: "",
    method: (name) => codex.requests.filter(({ method }) => method === name),
    params: (name) => codex.method(name)[0]?.params,
    received: (name, count = 1) => once(() => codex.method(name)[count - 1]),
    answerTo: (id) => once(() => codex.requests.find((message) => message.id === id && message.method === undefined)),
    respond: (id, result) => send(child, { id, result }),
    fail: (id, error) => send(child, { id, error }),
    ask: (id, method, params) => send(child, { id, method, params }),
    notify: (method, params) => send(child, { method, params }),
    event: (method, params) => codex.notify(method, { threadId: codex.threadId, turnId: codex.turnId, ...params }),
    itemStarted: (item, about) => codex.event("item/started", { item, ...about }),
    itemCompleted: (item, about) => codex.event("item/completed", { item, ...about }),
    say: (text, about) => codex.itemCompleted({ type: "agentMessage", id: `message-${++messages}`, text }, about),
    ackTurn: (id, turnId = codex.turnId, status = "inProgress", error) =>
      codex.respond(id, { turn: turnInfo(turnId, status, error) }),
    startTurn: (turnId = codex.turnId) =>
      codex.notify("turn/started", { threadId: codex.threadId, turn: turnInfo(turnId, "inProgress") }),
    endTurn: (turnId = codex.turnId, status, error) =>
      codex.notify("turn/completed", { threadId: codex.threadId, turn: turnInfo(turnId, status, error) }),
    failTurn: (error, about) => codex.event("error", { willRetry: false, error, ...about }),
    reply: (text) => {
      codex.say(text);
      codex.endTurn();
    },
    exit: (code = 0) => {
      child.emit("close", code);
    },
  };

  const opened = (id: Id, threadId: string): void => {
    codex.threadId = threadId;
    codex.respond(id, { thread: { id: threadId }, ...(options.model ? { model: options.model } : {}) });
  };

  const answer = (message: RpcMessage): void => {
    switch (message.method) {
      case "initialize":
        codex.respond(message.id, { userAgent: "codex-test" });
        return;
      case "config/read":
        codex.respond(message.id, "configRead" in options ? options.configRead : { config: { mcp_servers: {} } });
        return;
      case "thread/start":
        opened(message.id, codex.threadId);
        return;
      case "thread/resume":
        opened(message.id, String(message.params?.threadId));
        return;
      case "thread/fork":
        opened(message.id, FORK);
        return;
      case "turn/start":
        codex.ackTurn(message.id);
        options.onTurn?.(codex, message);
        return;
      case "thread/compact/start":
        if (options.onCompact) options.onCompact(codex, message);
        else codex.respond(message.id, {});
        return;
      case "turn/steer":
        codex.respond(message.id, { turnId: codex.turnId });
        return;
      case "turn/interrupt":
      case "thread/archive":
        codex.respond(message.id, {});
        return;
      default:
        return;
    }
  };

  codex.requests = captureRequests(child, (message) => {
    if (message.method === "turn/start" || message.method === "thread/compact/start") {
      turns += 1;
      codex.turnId = `turn-${turns}`;
    }
    if (!options.onRequest?.(message, codex)) answer(message);
    for (const look of [...waiting]) look();
  });
  return codex;
}
