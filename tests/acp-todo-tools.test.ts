/** The to-do tools of the ACP providers that have one, which all take `todos`. */
import { describe, expect, it } from "vitest";
import type { AcpToolCall } from "../src/acp/items.js";
import { grokToolUse } from "../src/grok/items.js";
import { hermesToolUse } from "../src/hermes/items.js";
import { opencodeToolUse } from "../src/opencode/items.js";
import type { ToolUseInfo } from "../src/types.js";

const TOOLS: ReadonlyArray<{ provider: string; tool: string; toolUse: (call: AcpToolCall) => ToolUseInfo }> = [
  { provider: "opencode", tool: "todowrite", toolUse: (call) => opencodeToolUse(call) },
  { provider: "grok", tool: "todo_write", toolUse: (call) => grokToolUse(call) },
  { provider: "hermes", tool: "todo", toolUse: (call) => hermesToolUse(call) },
];

describe.each(TOOLS)("the to-do tool of $provider", ({ tool, toolUse }) => {
  const use = (rawInput: Record<string, unknown>) => toolUse({ toolCallId: "t", name: tool, rawInput });
  const todos = [
    { id: "1", content: "Inspect", status: "completed" },
    { id: "2", content: "Build", status: "in_progress" },
  ];

  it("is a TodoWrite with the plan it writes", () => {
    expect(use({ todos })).toEqual({
      callId: "t",
      name: "TodoWrite",
      summary: "1/2 steps completed",
      planItems: [
        { text: "Inspect", status: "completed" },
        { text: "Build", status: "in_progress" },
      ],
      input: { todos },
    });
  });

  it.each([
    ["no list", {}],
    ["an empty list", { todos: [] }],
    ["an entry that can't be read", { todos: [...todos, { id: "3" }] }],
    ["changes to the list the agent has", { todos, merge: true }],
  ])("keeps the agent's own name given %s", (_what, input) => {
    expect(use(input).name).toBe(tool);
  });
});
