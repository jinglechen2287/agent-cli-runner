import { vi } from "vitest";
import { captureRequests, makeFakeChild, send, type FakeChild, type RpcMessage } from "./fake-child.js";

export const SESSION = "ses_dc2290e1affeHgpuH533FlZKG3";
export const FORK = "ses_dc228f79dffeWTZh70xWljx3MS";
export const CHILD = "ses_dc2268622ffeEpBcr1mhIkJv37";

const MODELS = [
  { value: "opencode/big-pickle", name: "OpenCode / Big Pickle" },
  { value: "opencode/deepseek-v4.1-flash-free", name: "OpenCode / DeepSeek V4.1 Flash Free" },
];
const EFFORTS: Readonly<Record<string, string[]>> = {
  "opencode/deepseek-v4.1-flash-free": ["low", "high", "max", "default"],
};

/** OpenCode 2.4.4's config options: a model, an effort for models with
 * variants, and a mode. */
export function configOptions(values: { model?: string; effort?: string; mode?: string } = {}) {
  const model = values.model ?? "opencode/big-pickle";
  const options: Array<Record<string, unknown>> = [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: MODELS },
  ];
  const efforts = EFFORTS[model];
  if (efforts) {
    options.push({
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue: values.effort ?? "default",
      options: efforts.map((value) => ({ value, name: value })),
    });
  }
  options.push({
    id: "mode",
    name: "Session Mode",
    category: "mode",
    type: "select",
    currentValue: values.mode ?? "build",
    options: [{ value: "build", name: "build" }, { value: "plan", name: "plan" }],
  });
  return options;
}

export interface FakeOpencode {
  child: FakeChild;
  requests: RpcMessage[];
  update(update: Record<string, unknown>, sessionId?: string): void;
  childUpdate(params: Record<string, unknown>): void;
  respond(id: RpcMessage["id"], result: unknown): void;
  fail(id: RpcMessage["id"], error: { code: number; message: string }): void;
  ask(id: number | string, method: string, params: Record<string, unknown>): void;
  notify(method: string, params: Record<string, unknown>): void;
  method(name: string): RpcMessage[];
  exit(): void;
  spawnFn: never;
}

export interface FakeOpencodeOptions {
  version?: string;
  steering?: boolean;
  image?: boolean;
  /** Session capabilities to leave out, e.g. "delete". */
  without?: string[];
  commands?: string[];
  onPrompt?: (message: RpcMessage, opencode: FakeOpencode) => void;
  /** Handles any request first; return true to take it over. */
  onRequest?: (message: RpcMessage, opencode: FakeOpencode) => boolean | void;
}

/** A scripted `opencode acp` speaking OpenCode 2.4.4's ACP, one per spawn. */
export function fakeOpencode(options: FakeOpencodeOptions = {}): FakeOpencode {
  const child = makeFakeChild();
  child.kill = vi.fn(() => {
    queueMicrotask(() => child.emit("close", null));
    return true;
  });
  let config = configOptions();
  const sessionCapabilities = Object.fromEntries(
    ["additionalDirectories", "close", "delete", "fork", "list", "resume"]
      .filter((name) => !options.without?.includes(name))
      .map((name) => [name, {}]),
  );
  const opencode: FakeOpencode = {
    child,
    requests: [],
    update(update, sessionId = SESSION) {
      send(child, { jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
    },
    childUpdate(params) {
      send(child, {
        jsonrpc: "2.0",
        method: "opencode/session/child_update",
        params: { rootSessionId: SESSION, childSessionId: CHILD, parentSessionId: SESSION, depth: 1, title: "Read a.txt and report", ...params },
      });
    },
    respond(id, result) {
      send(child, { jsonrpc: "2.0", id, result });
    },
    fail(id, error) {
      send(child, { jsonrpc: "2.0", id, error });
    },
    ask(id, method, params) {
      send(child, { jsonrpc: "2.0", id, method, params });
    },
    notify(method, params) {
      send(child, { jsonrpc: "2.0", method, params });
    },
    method(name) {
      return opencode.requests.filter((message) => message.method === name);
    },
    exit() {
      child.emit("close", 1);
    },
    spawnFn: (() => child) as never,
  };
  opencode.requests = captureRequests(child, (message) => {
    if (message.method === undefined) return;
    if (options.onRequest?.(message, opencode)) return;
    const params = message.params ?? {};
    switch (message.method) {
      case "initialize":
        opencode.respond(message.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true, sse: false },
            promptCapabilities: { embeddedContext: true, image: options.image ?? true },
            sessionCapabilities,
            _meta: { "opencode/child-session-updates": true },
          },
          authMethods: [{ description: "Run `opencode auth login` in the terminal", name: "Login with opencode", id: "opencode-login" }],
          ...(options.steering === false ? {} : { _meta: { steering: { supported: true } } }),
          agentInfo: { name: "OpenCode", version: options.version ?? "2.4.4" },
        });
        return;
      case "session/new":
      case "session/resume":
      case "session/fork": {
        const id = message.method === "session/fork" ? FORK : message.method === "session/new" ? SESSION : params.sessionId as string;
        opencode.respond(message.id, {
          ...(message.method === "session/resume" ? {} : { sessionId: id }),
          configOptions: config,
        });
        opencode.update({
          sessionUpdate: "available_commands_update",
          availableCommands: (options.commands ?? ["init", "review", "compact"]).map((name) => ({ name, description: name })),
        }, id);
        return;
      }
      case "session/set_config_option": {
        const current = Object.fromEntries(config.map((option) => [option.id, option.currentValue as string]));
        const configId = params.configId as string;
        current[configId] = params.value as string;
        // Switching model starts its effort at the default.
        if (configId === "model") delete current.effort;
        config = configOptions({
          ...(current.model ? { model: current.model } : {}),
          ...(current.effort ? { effort: current.effort } : {}),
          ...(current.mode ? { mode: current.mode } : {}),
        });
        opencode.respond(message.id, { configOptions: config });
        return;
      }
      case "session/close":
      case "session/delete":
        opencode.respond(message.id, {});
        return;
      case "_session/steering":
        opencode.respond(message.id, { outcome: "injected" });
        return;
      case "session/prompt":
        options.onPrompt?.(message, opencode);
        return;
      default:
        return;
    }
  });
  return opencode;
}

/** A prompt OpenCode answers with prose, a usage update and end_turn. */
export function answer(text: string, used = 10_539) {
  return (message: RpcMessage, opencode: FakeOpencode) => {
    const sessionId = (message.params?.sessionId as string | undefined) ?? SESSION;
    opencode.update({ sessionUpdate: "agent_message_chunk", messageId: "msg_1", content: { type: "text", text } }, sessionId);
    opencode.update({ sessionUpdate: "usage_update", used, size: 200_000, cost: { amount: 0, currency: "USD" } }, sessionId);
    opencode.respond(message.id, {
      stopReason: "end_turn",
      usage: { inputTokens: 7693, outputTokens: 170, totalTokens: 20919, thoughtTokens: 8, cachedReadTokens: 13056 },
      _meta: {},
    });
  };
}

export const tick = () => new Promise((resolve) => setImmediate(resolve));
