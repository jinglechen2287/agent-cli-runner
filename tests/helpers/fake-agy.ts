import { fakeAcp, type FakeAcp, type FakeAcpScript } from "./fake-acp.js";
import type { RpcMessage } from "./fake-child.js";

export { tick } from "./fake-acp.js";

export const SESSION = "11111111-2222-4333-8444-555555555555";
export const FORK = "99999999-2222-4333-8444-555555555555";

export function configOptions(values: { model?: string; thought?: string | null; mode?: string } = {}) {
  const model = values.model ?? "gemini-3.8-flash";
  const options: Array<Record<string, unknown>> = [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
        { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" },
      ],
    },
  ];
  if (values.thought !== null && model.startsWith("gemini")) {
    options.push({
      id: "thought_level",
      category: "thought_level",
      type: "select",
      currentValue: values.thought ?? "high",
      options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
    });
  }
  options.push({
    id: "mode",
    category: "mode",
    type: "select",
    currentValue: values.mode ?? "default",
    options: [{ value: "default" }, { value: "accept-edits" }, { value: "auto" }, { value: "plan" }],
  });
  return options;
}

export interface FakeAgy extends FakeAcp {
  prompts(): RpcMessage[];
  /** Answer the newest prompt as ended for this reason. */
  endPrompt(stopReason?: string): void;
}

export interface FakeAgyOptions extends FakeAcpScript<FakeAgy> {
  version?: string;
  appendCapability?: boolean;
  image?: boolean;
  /** False for an agy before 1.5.23, which can't fork a session. */
  fork?: boolean;
  /** What session/fork answers as the copy's id; FORK unless given. */
  forkId?: unknown;
  /** Handles session/cancel; without it agy ignores a cancel. */
  onCancel?: (agy: FakeAgy) => void;
  commands?: string[];
  /** Leave the commands for the test to announce, as agy does a moment
   * after it answers session/new or session/resume. */
  holdCommands?: boolean;
}

/** A scripted `agy acp`: answers the handshake, opens sessions and tracks
 * config options the way agy 1.5.13 does. */
export function fakeAgy(options: FakeAgyOptions = {}): FakeAgy {
  let config = configOptions();
  return fakeAcp<Pick<FakeAgy, "prompts" | "endPrompt">>({
    sessionId: SESSION,
    script: options,
    extra: (agy) => ({
      prompts: () => agy.method("session/prompt"),
      endPrompt: (stopReason = "end_turn") => agy.respond(agy.method("session/prompt").at(-1)?.id, { stopReason }),
    }),
    handle(message, params, agy) {
      switch (message.method) {
        case "initialize":
          agy.respond(message.id, {
            protocolVersion: 1,
            agentInfo: { name: "Antigravity ACP Server", version: options.version ?? "1.5.13" },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: options.image ?? true, audio: false, embeddedContext: true },
              sessionCapabilities: {
                resume: {},
                close: {},
                load: {},
                list: {},
                ...(options.fork === false ? {} : { fork: {} }),
              },
              ...(options.appendCapability === false
                ? {}
                : { _meta: { antigravity: { systemPrompt: { append: true } } } }),
            },
          });
          return;
        case "authenticate":
          agy.respond(message.id, {});
          return;
        case "session/new":
        case "session/fork":
        case "session/resume":
          agy.respond(message.id, {
            ...(message.method === "session/new" ? { sessionId: SESSION } : {}),
            ...(message.method === "session/fork" ? { sessionId: "forkId" in options ? options.forkId : FORK } : {}),
            modes: {
              currentModeId: "default",
              availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }],
            },
            configOptions: config,
          });
          if (!options.holdCommands) {
            agy.update(
              {
                sessionUpdate: "available_commands_update",
                availableCommands: (options.commands ?? ["compact", "plan"]).map((name) => ({ name })),
              },
              message.method === "session/fork" ? FORK : SESSION,
            );
          }
          return;
        case "session/set_config_option": {
          const current = Object.fromEntries(config.map((option) => [option.id, option.currentValue as string]));
          current[params.configId as string] = params.value as string;
          config = configOptions({
            model: current.model,
            mode: current.mode,
            ...(current.thought_level ? { thought: current.thought_level } : {}),
          });
          agy.respond(message.id, { configOptions: config });
          return;
        }
        case "session/set_mode":
        case "session/close":
          agy.respond(message.id, {});
          return;
        case "session/cancel":
          options.onCancel?.(agy);
          return;
        default:
          return;
      }
    },
  });
}

/** A turn agy answers with prose, a usage update and end_turn. */
export function answer(text: string, used = 100) {
  return (message: RpcMessage, agy: FakeAgy) => {
    agy.say(text);
    agy.measure(used);
    agy.respond(message.id, {
      stopReason: "end_turn",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cachedReadTokens: 3,
        cachedWriteTokens: 0,
        thoughtTokens: 2,
        totalTokens: 18,
      },
    });
  };
}
