import { fakeAcp, type FakeAcp, type FakeAcpScript } from "./fake-acp.js";
import type { RpcMessage } from "./fake-child.js";

export { promptText, tick } from "./fake-acp.js";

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
    options: [
      { value: "build", name: "build" },
      { value: "plan", name: "plan" },
    ],
  });
  return options;
}

export interface FakeOpencode extends FakeAcp {
  /** Tell of a child session, as OpenCode's own notification does. */
  childUpdate(params: Record<string, unknown>): void;
}

export interface FakeOpencodeOptions extends FakeAcpScript<FakeOpencode> {
  version?: string;
  steering?: boolean;
  image?: boolean;
  /** Session capabilities to leave out, e.g. "delete". */
  without?: string[];
  commands?: string[];
}

/** A scripted `opencode acp` speaking OpenCode 2.4.4's ACP, one per spawn. */
export function fakeOpencode(options: FakeOpencodeOptions = {}): FakeOpencode {
  let config = configOptions();
  const sessionCapabilities = Object.fromEntries(
    ["additionalDirectories", "close", "delete", "fork", "list", "resume"]
      .filter((name) => !options.without?.includes(name))
      .map((name) => [name, {}]),
  );
  return fakeAcp<Pick<FakeOpencode, "childUpdate">>({
    sessionId: SESSION,
    script: options,
    extra: (opencode) => ({
      childUpdate: (params) =>
        opencode.notify("opencode/session/child_update", {
          rootSessionId: SESSION,
          childSessionId: CHILD,
          parentSessionId: SESSION,
          depth: 1,
          title: "Read a.txt and report",
          ...params,
        }),
    }),
    handle(message, params, opencode) {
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
            authMethods: [
              {
                description: "Run `opencode auth login` in the terminal",
                name: "Login with opencode",
                id: "opencode-login",
              },
            ],
            ...(options.steering === false ? {} : { _meta: { steering: { supported: true } } }),
            agentInfo: { name: "OpenCode", version: options.version ?? "2.4.4" },
          });
          return;
        case "session/new":
        case "session/resume":
        case "session/fork": {
          const id =
            message.method === "session/fork"
              ? FORK
              : message.method === "session/new"
                ? SESSION
                : (params.sessionId as string);
          opencode.respond(message.id, {
            ...(message.method === "session/resume" ? {} : { sessionId: id }),
            configOptions: config,
          });
          opencode.update(
            {
              sessionUpdate: "available_commands_update",
              availableCommands: (options.commands ?? ["init", "review", "compact"]).map((name) => ({
                name,
                description: name,
              })),
            },
            id,
          );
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
        default:
          return;
      }
    },
  });
}

/** A prompt OpenCode answers with prose, a usage update and end_turn. */
export function answer(text: string, used = 10_539) {
  return (message: RpcMessage, opencode: FakeOpencode) => {
    const sessionId = (message.params?.sessionId as string | undefined) ?? SESSION;
    opencode.update(
      { sessionUpdate: "agent_message_chunk", messageId: "msg_1", content: { type: "text", text } },
      sessionId,
    );
    opencode.update(
      { sessionUpdate: "usage_update", used, size: 200_000, cost: { amount: 0, currency: "USD" } },
      sessionId,
    );
    opencode.respond(message.id, {
      stopReason: "end_turn",
      usage: { inputTokens: 7693, outputTokens: 170, totalTokens: 20919, thoughtTokens: 8, cachedReadTokens: 13056 },
      _meta: {},
    });
  };
}
