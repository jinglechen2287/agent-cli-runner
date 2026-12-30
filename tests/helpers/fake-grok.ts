import { fakeAcp, type FakeAcp, type FakeAcpScript } from "./fake-acp.js";

export const SESSION = "grok-session-1";

export type FakeGrok = FakeAcp;
export type FakeGrokOptions = FakeAcpScript<FakeGrok>;

/** A scripted `grok agent stdio`, signed in and offering one model. */
export function fakeGrok(options: FakeGrokOptions = {}): FakeGrok {
  return fakeAcp<object>({
    sessionId: SESSION,
    script: options,
    extra: () => ({}),
    handle(message, _params, grok) {
      switch (message.method) {
        case "initialize":
          grok.respond(message.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
            authMethods: [{ id: "cached_token" }],
          });
          return;
        case "authenticate":
          grok.respond(message.id, {});
          return;
        case "session/new":
        case "session/load":
          grok.respond(message.id, {
            sessionId: SESSION,
            models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7", name: "Grok" }] },
          });
          return;
        default:
          return;
      }
    },
  });
}
