import { vi } from "vitest";
import { captureRequests, makeFakeChild, send, type FakeChild, type RpcMessage } from "./fake-child.js";

/** Hermes 0.23.6's session ids, as probed live. */
export const SESSION = "local-769498dffd5ca23dc8092559bc2573344ffd230ba93e76aac29664cf254404c5";
export const FORK = "local-85077ad2b925bd887eee24a411a71f4283417f40bef03733a036620331b9eef0";

const MODELS = [
  { name: "ChatGPT or Codex Subscription · gpt-5.5", value: "openai-codex:gpt-5.5" },
  { name: "Anthropic · claude-haiku-5-5", value: "anthropic:claude-haiku-5-5" },
];
/** Models that offer a service tier. */
const TIERED = new Set(["openai-codex:gpt-5.5"]);
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

export interface HermesConfig {
  policy?: string;
  model?: string;
  /** Unset means the session follows its profile's effort. */
  effort?: string;
  tier?: string;
}

/** Hermes 0.23.6's config options, in the order and shape it sends them. */
export function configOptions(values: HermesConfig = {}) {
  const model = values.model ?? "openai-codex:gpt-5.5";
  const options: Array<Record<string, unknown>> = [
    {
      currentValue: values.policy ?? "ask",
      options: [{ name: "Default", value: "ask" }, { name: "Accept Edits", value: "workspace_session" }, { name: "Don't Ask", value: "session" }],
      category: "mode",
      id: "edit_approval_policy",
      name: "Edits",
      type: "select",
    },
    { currentValue: model, options: MODELS, category: "model", id: "model", name: "Model", type: "select" },
    {
      currentValue: values.effort ?? "default",
      options: [...(values.effort ? [] : ["default"]), ...EFFORTS].map((value) => ({ name: value, value })),
      category: "thought_level",
      id: "reasoning_effort",
      name: "Reasoning effort",
      type: "select",
    },
  ];
  if (TIERED.has(model)) {
    options.push({
      currentValue: values.tier ?? "normal",
      options: ["normal", "fast", "auto", "cold"].map((value) => ({ name: value, value })),
      category: "other",
      id: "service_tier",
      name: "Service tier",
      type: "select",
    });
  }
  return options;
}

export interface FakeHermes {
  child: FakeChild;
  requests: RpcMessage[];
  config: HermesConfig;
  update(update: Record<string, unknown>, sessionId?: string): void;
  respond(id: RpcMessage["id"], result: unknown): void;
  fail(id: RpcMessage["id"], error: { code: number; message: string; data?: unknown }): void;
  ask(id: number | string, method: string, params: Record<string, unknown>): void;
  method(name: string): RpcMessage[];
  exit(): void;
  spawnFn: never;
}

export interface FakeHermesOptions {
  version?: string;
  name?: string;
  config?: HermesConfig;
  /** Answer `session/load` and `session/fork` with not_found. */
  missing?: boolean;
  onPrompt?: (message: RpcMessage, hermes: FakeHermes) => void;
  /** Handles any message the runner writes first (its replies too); return
   * true to take it over. */
  onRequest?: (message: RpcMessage, hermes: FakeHermes) => boolean | void;
}

const notFound = { code: -32603, message: "Internal error", data: { details: "not_found" } };

/** A scripted `hermes acp` speaking Hermes 0.23.6's ACP, one per spawn. */
export function fakeHermes(options: FakeHermesOptions = {}): FakeHermes {
  const child = makeFakeChild();
  child.kill = vi.fn(() => {
    queueMicrotask(() => child.emit("close", null));
    return true;
  });
  const hermes: FakeHermes = {
    child,
    requests: [],
    config: { ...options.config },
    update(update, sessionId = SESSION) {
      send(child, { jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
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
    method(name) {
      return hermes.requests.filter((message) => message.method === name);
    },
    exit() {
      child.emit("close", 1);
    },
    spawnFn: (() => child) as never,
  };
  const opened = (id: string) => ({
    _meta: { hermes: { sessionProvenance: { acpSessionId: id, sessionKind: "root", compressionDepth: 0 } } },
    configOptions: configOptions(hermes.config),
    modes: { availableModes: [{ id: "default" }, { id: "accept_edits" }, { id: "dont_ask" }], currentModeId: "default" },
  });
  hermes.requests = captureRequests(child, (message) => {
    // Replies to the fake's own requests reach onRequest too.
    if (options.onRequest?.(message, hermes)) return;
    if (message.method === undefined) return;
    const params = message.params ?? {};
    switch (message.method) {
      case "initialize":
        hermes.respond(message.id, {
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { fork: {}, list: {}, resume: {} } },
          agentInfo: { name: options.name ?? "hermes-agent", version: options.version ?? "0.23.6" },
          authMethods: [{ args: ["--setup"], id: "hermes-setup", name: "Configure Hermes provider", type: "terminal" }],
          protocolVersion: 1,
        });
        return;
      case "session/new":
        hermes.respond(message.id, { ...opened(SESSION), sessionId: SESSION });
        return;
      case "session/load":
        if (options.missing) {
          hermes.fail(message.id, notFound);
          return;
        }
        hermes.respond(message.id, opened(params.sessionId as string));
        return;
      case "session/fork":
        if (options.missing) {
          hermes.fail(message.id, notFound);
          return;
        }
        hermes.respond(message.id, { ...opened(FORK), sessionId: FORK });
        return;
      case "session/set_config_option": {
        const value = params.value as string;
        switch (params.configId) {
          case "edit_approval_policy":
            hermes.config.policy = value;
            break;
          case "model":
            hermes.config.model = value;
            if (!TIERED.has(value)) delete hermes.config.tier;
            break;
          case "reasoning_effort":
            // `default` makes the session follow its profile again.
            if (value === "default") delete hermes.config.effort;
            else hermes.config.effort = value;
            break;
          case "service_tier":
            hermes.config.tier = value;
            break;
          default:
            break;
        }
        hermes.update({ configOptions: configOptions(hermes.config), sessionUpdate: "config_option_update" }, params.sessionId as string);
        hermes.respond(message.id, { configOptions: configOptions(hermes.config) });
        return;
      }
      case "session/set_model":
        hermes.config.model = params.modelId as string;
        if (!TIERED.has(hermes.config.model)) delete hermes.config.tier;
        hermes.update({ configOptions: configOptions(hermes.config), sessionUpdate: "config_option_update" }, params.sessionId as string);
        hermes.respond(message.id, {});
        return;
      case "session/prompt":
        options.onPrompt?.(message, hermes);
        return;
      default:
        return;
    }
  });
  return hermes;
}

/** The prompt's text. */
export const promptText = (message: RpcMessage) =>
  ((message.params?.prompt as Array<{ text?: string }>)[0]?.text) ?? "";

/** A prompt Hermes answers with prose, a context update and its running totals. */
export function answer(text: string, totals = { inputTokens: 1200, cachedReadTokens: 8000, outputTokens: 40 }) {
  return (message: RpcMessage, hermes: FakeHermes) => {
    const sessionId = (message.params?.sessionId as string | undefined) ?? SESSION;
    hermes.update({ content: { text, type: "text" }, messageId: "msg-1", sessionUpdate: "agent_message_chunk" }, sessionId);
    hermes.update({ sessionUpdate: "usage_update", size: 272_000, used: 9_240 }, sessionId);
    hermes.respond(message.id, {
      stopReason: "end_turn",
      usage: { ...totals, thoughtTokens: 0, totalTokens: totals.inputTokens + totals.cachedReadTokens + totals.outputTokens },
    });
  };
}

/** A slash command's reply: one chunk with no message id, then end_turn. */
export function slashReply(text: string) {
  return (message: RpcMessage, hermes: FakeHermes) => {
    hermes.update({ content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" }, message.params?.sessionId as string);
    hermes.respond(message.id, { stopReason: "end_turn" });
  };
}

export const tick = () => new Promise((resolve) => setImmediate(resolve));
