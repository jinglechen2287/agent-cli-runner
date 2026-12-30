import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { answerMcpElicitation } from "../src/mcp-elicitation.js";
import type { McpElicitationRequest } from "../src/types.js";

const request: McpElicitationRequest = {
  serverName: "docs",
  message: "Go on?",
  mode: "url",
  url: "https://example.test",
};

describe("answerMcpElicitation", () => {
  it("hands back the host's answer", async () => {
    const answer = { action: "accept" as const, content: { ok: true } };
    await expect(answerMcpElicitation(async () => answer, request, [])).resolves.toEqual(answer);
  });

  it("declines without a callback, and cancels when the callback throws", async () => {
    await expect(answerMcpElicitation(undefined, request, [])).resolves.toEqual({ action: "decline" });
    const failing = async () => {
      throw new Error("no window");
    };
    await expect(answerMcpElicitation(failing, request, [])).resolves.toEqual({ action: "cancel" });
  });

  it("cancels, and tells the callback, when any signal fires", async () => {
    const [first, second] = [new AbortController(), new AbortController()];
    let seen: AbortSignal | undefined;
    const answer = answerMcpElicitation(
      (_request, { signal }) => {
        seen = signal;
        return new Promise(() => {});
      },
      request,
      [first.signal, second.signal],
    );
    await vi.waitFor(() => expect(seen).toBeDefined());
    second.abort();
    await expect(answer).resolves.toEqual({ action: "cancel" });
    expect(seen?.aborted).toBe(true);
  });

  it("leaves a signal as it was, whether the question was asked or a later signal had fired already", async () => {
    const { signal } = new AbortController();
    await answerMcpElicitation(async () => ({ action: "decline" as const }), request, [signal]);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    await expect(
      answerMcpElicitation(async () => ({ action: "accept" as const }), request, [signal, AbortSignal.abort()]),
    ).resolves.toEqual({ action: "cancel" });
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });
});
