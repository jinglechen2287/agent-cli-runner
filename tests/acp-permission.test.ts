import { describe, expect, it } from "vitest";
import {
  ACP_CANCELLED,
  askAcpPermission,
  permissionVerdict,
  acpSelected,
  permissionOptions,
} from "../src/acp/permission.js";

const choices = permissionOptions([
  { optionId: "once", kind: "allow_once", name: "Allow once" },
  { optionId: "always", kind: "allow_always", name: "Always allow" },
  { optionId: "reject", kind: "reject_once", name: "Reject" },
]);
const toolCall = { callId: "c1", name: "Bash", summary: "ls" };

describe("askAcpPermission", () => {
  it("rejects an approval when no callback answers it, and cancels a question", async () => {
    const ended = new AbortController().signal;
    expect(await askAcpPermission({ kind: "approval", toolCall, choices, ended })).toEqual(acpSelected("reject"));
    expect(await askAcpPermission({ kind: "question", toolCall, choices, ended })).toEqual(ACP_CANCELLED);
  });

  it("selects the option the callback names and shows it the options", async () => {
    let seen: unknown;
    const answer = await askAcpPermission({
      kind: "approval",
      toolCall,
      choices,
      ended: new AbortController().signal,
      callback: async (request) => {
        seen = request;
        return "once";
      },
    });
    expect(answer).toEqual(acpSelected("once"));
    expect(seen).toEqual({
      kind: "approval",
      toolCall,
      options: [
        { id: "once", name: "Allow once", kind: "allow_once" },
        { id: "always", name: "Always allow", kind: "allow_always" },
        { id: "reject", name: "Reject", kind: "reject_once" },
      ],
    });
  });

  it('cancels for "cancel", an unknown option, or a turn that ended first', async () => {
    const ended = new AbortController();
    expect(
      await askAcpPermission({
        kind: "approval",
        toolCall,
        choices,
        ended: ended.signal,
        callback: async () => "cancel",
      }),
    ).toEqual(ACP_CANCELLED);
    expect(
      await askAcpPermission({
        kind: "approval",
        toolCall,
        choices,
        ended: ended.signal,
        callback: async () => "nope",
      }),
    ).toEqual(ACP_CANCELLED);
    const late = askAcpPermission({
      kind: "approval",
      toolCall,
      choices,
      ended: ended.signal,
      callback: () => new Promise<string>(() => {}),
    });
    ended.abort();
    expect(await late).toEqual(ACP_CANCELLED);
  });

  it("cancels a request whose turn already ended, with or without a callback", async () => {
    const ended = new AbortController();
    ended.abort();
    expect(await askAcpPermission({ kind: "approval", toolCall, choices, ended: ended.signal })).toEqual(ACP_CANCELLED);
    expect(
      await askAcpPermission({
        kind: "approval",
        toolCall,
        choices,
        ended: ended.signal,
        callback: async () => "once",
      }),
    ).toEqual(ACP_CANCELLED);
  });

  it("is cancelled by any of several signals", async () => {
    const withdrawn = new AbortController();
    const answer = askAcpPermission({
      kind: "approval",
      toolCall,
      choices,
      ended: [new AbortController().signal, withdrawn.signal],
      callback: () => new Promise<string>(() => {}),
    });
    withdrawn.abort();
    expect(await answer).toEqual(ACP_CANCELLED);
  });

  it("rejects when the callback throws", async () => {
    const answer = await askAcpPermission({
      kind: "approval",
      toolCall,
      choices,
      ended: new AbortController().signal,
      callback: async () => {
        throw new Error("boom");
      },
    });
    expect(answer).toEqual(acpSelected("reject"));
  });
});

describe("permissionVerdict", () => {
  const plain = { kind: "approval", foreign: false, isolated: false, stopped: false, allowAll: false } as const;

  it.each([
    [{}, "ask"],
    [{ allowAll: true }, "allow"],
    // Allowing everything is for tool calls: a question is the user's to answer.
    [{ allowAll: true, kind: "question" }, "ask"],
    [{ foreign: true }, "refuse"],
    [{ isolated: true }, "refuse"],
    [{ stopped: true }, "refuse"],
    [{ allowAll: true, foreign: true }, "refuse"],
    [{ allowAll: true, isolated: true }, "refuse"],
    [{ allowAll: true, stopped: true }, "refuse"],
  ] as const)("%j is answered with %s", (given, verdict) => {
    expect(permissionVerdict({ ...plain, ...given })).toBe(verdict);
  });
});
