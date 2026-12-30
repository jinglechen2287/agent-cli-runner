import { describe, expect, it } from "vitest";
import { answer, fakeHermes, SESSION } from "./helpers/fake-hermes.js";
import { open } from "./helpers/hermes-session.js";

describe("Hermes permissions and questions", () => {
  const editCard = {
    sessionId: SESSION,
    toolCall: {
      toolCallId: "edit-approval-1",
      title: "Approve edit: /tmp/project/a.ts",
      kind: "edit",
      content: [{ type: "diff", path: "/tmp/project/a.ts", oldText: "a", newText: "b" }],
      rawInput: { tool: "patch", arguments: { path: "/tmp/project/a.ts" } },
    },
    options: [
      { optionId: "allow_once", kind: "allow_once", name: "Allow" },
      { optionId: "deny", kind: "reject_once", name: "Deny" },
    ],
  };

  it("asks the turn's callback with the paths, and declines without one", async () => {
    let asks = 0;
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        asks += 1;
        fake.ask(`perm-${asks}`, "session/request_permission", editCard);
        setTimeout(() => answer("ok")(message, fake), 5);
      },
    });
    const session = await open(hermes);
    const requests: unknown[] = [];
    await session.runTurn({
      prompt: "edit",
      onPermissionRequest: async (request) => {
        requests.push(request);
        return "allow_once";
      },
    });
    expect(requests[0]).toMatchObject({
      kind: "approval",
      paths: ["/tmp/project/a.ts"],
      toolCall: { name: "Edit", summary: "Approve edit: /tmp/project/a.ts", input: { tool: "patch" } },
    });
    await session.runTurn({ prompt: "edit again" });
    const answers = hermes.requests
      .filter((m) => m.method === undefined && typeof m.id === "string")
      .map((m) => m.result);
    expect(answers).toEqual([
      { outcome: { outcome: "selected", optionId: "allow_once" } },
      { outcome: { outcome: "selected", optionId: "deny" } },
    ]);
    await session.close();
  });

  it("hands a question to onMcpElicitation as a form from server hermes", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.ask("q-1", "elicitation/create", {
          sessionId: SESSION,
          mode: "form",
          message: "Which file?",
          requestedSchema: {
            type: "object",
            properties: { answer: { type: "string", enum: ["a", "b"] } },
            required: ["answer"],
          },
        });
        setTimeout(() => answer("ok")(message, fake), 5);
      },
    });
    const session = await open(hermes);
    const seen: unknown[] = [];
    await session.runTurn({
      prompt: "ask",
      onMcpElicitation: async (request) => {
        seen.push(request);
        return { action: "accept", content: { answer: "a" } };
      },
    });
    expect(seen[0]).toMatchObject({ serverName: "hermes", mode: "form", message: "Which file?" });
    expect(hermes.requests.find((m) => m.id === "q-1" && m.method === undefined)?.result).toEqual({
      action: "accept",
      content: { answer: "a" },
    });
    await session.close();
  });

  it("hands over a question without fields as a form that has none", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.ask("q-1", "elicitation/create", {
          sessionId: SESSION,
          mode: "form",
          message: "Go on?",
          requestedSchema: {},
        });
        setTimeout(() => answer("ok")(message, fake), 5);
      },
    });
    const session = await open(hermes);
    const seen: unknown[] = [];
    await session.runTurn({
      prompt: "ask",
      onMcpElicitation: async (request) => {
        seen.push(request);
        return { action: "accept" };
      },
    });
    expect(seen).toMatchObject([{ mode: "form", requestedSchema: { type: "object", properties: {} } }]);
    await session.close();
  });
});
