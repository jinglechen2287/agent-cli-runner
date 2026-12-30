import { fakeAcp, type FakeAcp, type FakeAcpScript } from "./fake-acp.js";
import type { RpcMessage } from "./fake-child.js";

export { promptText, tick } from "./fake-acp.js";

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
      options: [
        { name: "Default", value: "ask" },
        { name: "Accept Edits", value: "workspace_session" },
        { name: "Don't Ask", value: "session" },
      ],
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

export interface FakeHermes extends FakeAcp {
  config: HermesConfig;
}

export interface FakeHermesOptions extends FakeAcpScript<FakeHermes> {
  version?: string;
  name?: string;
  config?: HermesConfig;
  /** Answer `session/load` and `session/fork` with not_found. */
  missing?: boolean;
  /** The models Hermes warns of before it switches to them. It then asks with
   * an approval card, `model-card-1` and up by request id, and answers the
   * switch once the card is: made when it is allowed, refused otherwise. */
  confirmModel?: (model: string) => boolean;
}

const switchCancelled = { code: -32603, message: "Internal error", data: { details: "model_switch_cancelled" } };
const notFound = { code: -32603, message: "Internal error", data: { details: "not_found" } };

/** A scripted `hermes acp` speaking Hermes 0.23.6's ACP, one per spawn. */
export function fakeHermes(options: FakeHermesOptions = {}): FakeHermes {
  const config: HermesConfig = { ...options.config };
  let asked = 0;
  /** What to do about each model card that is open, by its request id. */
  const cards = new Map<RpcMessage["id"], (allowed: boolean) => void>();
  const setModel = (model: string): void => {
    config.model = model;
    if (!TIERED.has(model)) delete config.tier;
  };
  /** Makes the switch `message` asks for and tells of it with `done`, at once or when its card allows it. */
  const switchModel = (hermes: FakeAcp, message: RpcMessage, model: string, done: () => void): void => {
    const settle = (allowed: boolean): void => {
      if (!allowed) {
        hermes.fail(message.id, switchCancelled);
        return;
      }
      setModel(model);
      done();
    };
    if (!options.confirmModel?.(model)) {
      settle(true);
      return;
    }
    asked += 1;
    const card = `model-card-${asked}`;
    cards.set(card, settle);
    hermes.ask(card, "session/request_permission", {
      sessionId: message.params?.sessionId,
      toolCall: { toolCallId: `model-confirm-${asked}`, title: "Expensive Model Warning", kind: "other" },
      options: [
        { optionId: "allow_once", kind: "allow_once", name: "Switch" },
        { optionId: "deny", kind: "reject_once", name: "Keep" },
      ],
    });
  };
  /** Takes the runner's answer to a model card. */
  const answered = ({ id, result }: RpcMessage): boolean => {
    const settle = cards.get(id);
    if (!settle) return false;
    cards.delete(id);
    const { outcome } = (result ?? {}) as { outcome?: { outcome?: string; optionId?: string } };
    settle(outcome?.outcome === "selected" && outcome.optionId === "allow_once");
    return true;
  };
  const opened = (id: string) => ({
    _meta: { hermes: { sessionProvenance: { acpSessionId: id, sessionKind: "root", compressionDepth: 0 } } },
    configOptions: configOptions(config),
    modes: {
      availableModes: [{ id: "default" }, { id: "accept_edits" }, { id: "dont_ask" }],
      currentModeId: "default",
    },
  });
  return fakeAcp<Pick<FakeHermes, "config">>({
    sessionId: SESSION,
    script: {
      ...options,
      onRequest: (message, hermes) =>
        options.onRequest?.(message, hermes) || (message.method === undefined && answered(message)),
    },
    extra: () => ({ config }),
    handle(message, params, hermes) {
      switch (message.method) {
        case "initialize":
          hermes.respond(message.id, {
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
              sessionCapabilities: { fork: {}, list: {}, resume: {} },
            },
            agentInfo: { name: options.name ?? "hermes-agent", version: options.version ?? "0.23.6" },
            authMethods: [
              { args: ["--setup"], id: "hermes-setup", name: "Configure Hermes provider", type: "terminal" },
            ],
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
          const changed = (): void => {
            hermes.update(
              { configOptions: configOptions(config), sessionUpdate: "config_option_update" },
              params.sessionId as string,
            );
            hermes.respond(message.id, { configOptions: configOptions(config) });
          };
          switch (params.configId) {
            case "edit_approval_policy":
              config.policy = value;
              break;
            case "model":
              switchModel(hermes, message, value, changed);
              return;
            case "reasoning_effort":
              // `default` makes the session follow its profile again.
              if (value === "default") delete config.effort;
              else config.effort = value;
              break;
            case "service_tier":
              config.tier = value;
              break;
            default:
              break;
          }
          changed();
          return;
        }
        case "session/set_model":
          switchModel(hermes, message, params.modelId as string, () => {
            hermes.update(
              { configOptions: configOptions(config), sessionUpdate: "config_option_update" },
              params.sessionId as string,
            );
            hermes.respond(message.id, {});
          });
          return;
        default:
          return;
      }
    },
  });
}

/** A prompt Hermes answers with prose, a context update and its running totals. */
export function answer(text: string, totals = { inputTokens: 1200, cachedReadTokens: 8000, outputTokens: 40 }) {
  return (message: RpcMessage, hermes: FakeHermes) => {
    const sessionId = (message.params?.sessionId as string | undefined) ?? SESSION;
    hermes.update(
      { content: { text, type: "text" }, messageId: "msg-1", sessionUpdate: "agent_message_chunk" },
      sessionId,
    );
    hermes.update({ sessionUpdate: "usage_update", size: 272_000, used: 9_240 }, sessionId);
    hermes.respond(message.id, {
      stopReason: "end_turn",
      usage: {
        ...totals,
        thoughtTokens: 0,
        totalTokens: totals.inputTokens + totals.cachedReadTokens + totals.outputTokens,
      },
    });
  };
}

/** A slash command's reply: one chunk with no message id, then end_turn. */
export function slashReply(text: string) {
  return (message: RpcMessage, hermes: FakeHermes) => {
    hermes.update(
      { content: { text, type: "text" }, sessionUpdate: "agent_message_chunk" },
      message.params?.sessionId as string,
    );
    hermes.respond(message.id, { stopReason: "end_turn" });
  };
}
