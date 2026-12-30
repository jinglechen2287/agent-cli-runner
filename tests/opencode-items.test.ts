import { describe, expect, it } from "vitest";
import { mergeAcpToolCall, type AcpToolCall } from "../src/acp/items.js";
import {
  opencodeAgentStatus,
  opencodeBackgroundShell,
  opencodeChildSessionId,
  opencodeTargetChildSessionId,
  opencodeToolName,
  opencodeToolResult,
  opencodeToolUse,
} from "../src/opencode/items.js";

function call(update: Record<string, unknown>): AcpToolCall {
  return mergeAcpToolCall(undefined, update)!;
}

describe("OpenCode tool names", () => {
  it("maps OpenCode's tools to the shared names and keeps unknown ones", () => {
    const names: Array<[string, string]> = [
      ["shell", "Bash"],
      ["read", "Read"],
      ["write", "Write"],
      ["edit", "Edit"],
      ["apply_patch", "Edit"],
      ["patch", "Edit"],
      ["glob", "Glob"],
      ["grep", "Grep"],
      ["list", "LS"],
      ["webfetch", "WebFetch"],
      ["websearch", "WebSearch"],
      ["subagent", "Agent"],
      ["task", "Agent"],
      ["github_create_issue", "github_create_issue"],
    ];
    for (const [opencode, shared] of names) {
      expect(opencodeToolName(call({ toolCallId: "c", name: opencode }))).toBe(shared);
    }
  });

  it("falls back to the first title when OpenCode sends no name", () => {
    expect(opencodeToolName(call({ toolCallId: "c", title: "read" }))).toBe("Read");
  });
});

describe("opencodeToolUse", () => {
  it("summarizes a shell command, a file, a pattern, a URL, a query and a subagent", () => {
    const use = (name: string, rawInput: Record<string, unknown>) =>
      opencodeToolUse(call({ toolCallId: "c", name, rawInput }));
    expect(use("shell", { command: "ls  -la\n.", cwd: "/tmp" })).toEqual({
      callId: "c",
      name: "Bash",
      summary: "ls -la .",
      input: { command: "ls  -la\n.", cwd: "/tmp" },
    });
    expect(use("read", { path: "a.txt" }).summary).toBe("a.txt");
    expect(use("write", { filePath: "/tmp/b.txt" }).summary).toBe("/tmp/b.txt");
    expect(use("grep", { pattern: "TODO" }).summary).toBe("TODO");
    expect(use("webfetch", { url: "https://x" }).summary).toBe("https://x");
    expect(use("websearch", { query: "acp" }).summary).toBe("acp");
    expect(use("subagent", { agent: "general", description: "Read a.txt" }).summary).toBe("Read a.txt");
  });

  it("reads a file path from the call's locations when its input has none yet", () => {
    const use = opencodeToolUse(
      call({ toolCallId: "c", name: "write", rawInput: {}, locations: [{ path: "/tmp/c.txt" }] }),
    );
    expect(use).toEqual({ callId: "c", name: "Write", summary: "/tmp/c.txt", input: {} });
  });
});

describe("opencodeToolResult", () => {
  it("reports nothing while the call runs, and flags a failure or a nonzero exit", () => {
    expect(opencodeToolResult(call({ toolCallId: "c", status: "in_progress" }))).toBeUndefined();
    expect(opencodeToolResult(call({ toolCallId: "c", status: "failed", rawOutput: { error: "Blocked" } }))).toEqual({
      callId: "c",
      content: { error: "Blocked" },
      isError: true,
      structured: { error: "Blocked" },
    });
    expect(
      opencodeToolResult(
        call({ toolCallId: "c", status: "completed", rawOutput: { output: "", metadata: { exit: 2 } } }),
      )?.isError,
    ).toBe(true);
  });

  it("shows OpenCode's content, keeping its raw output as the structured result", () => {
    const content = [{ type: "content", content: { type: "text", text: "Read file a.txt, lines 1-1\n1: hello" } }];
    expect(opencodeToolResult(call({ toolCallId: "c", status: "completed", content, rawOutput: {} }))).toEqual({
      callId: "c",
      content,
      structured: {},
    });
  });
});

describe("opencodeBackgroundShell", () => {
  it("is the shell id of a command OpenCode left running in the background", () => {
    const running = call({
      toolCallId: "c",
      name: "shell",
      status: "completed",
      rawOutput: { metadata: { status: "running", shellID: "sh_1" } },
    });
    expect(opencodeBackgroundShell(running)).toBe("sh_1");
    expect(
      opencodeBackgroundShell(
        call({ toolCallId: "c", name: "shell", status: "completed", rawOutput: { metadata: { exit: 0 } } }),
      ),
    ).toBeUndefined();
  });
});

describe("child sessions", () => {
  it("maps child statuses to background agent statuses", () => {
    expect(
      ["created", "running", "completed", "failed", "error", "cancelled", "interrupted", "odd"].map(
        opencodeAgentStatus,
      ),
    ).toEqual(["pending", "running", "completed", "failed", "failed", "interrupted", "interrupted", undefined]);
  });

  it("reads the child session a subagent call started from its result", () => {
    const started = call({
      toolCallId: "c",
      name: "subagent",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "The subagent is working in the background (sessionID: ses_abc123). You will…",
          },
        },
      ],
    });
    const nobody = () => false;
    expect(opencodeChildSessionId(started, nobody)).toBe("ses_abc123");
    expect(opencodeChildSessionId(call({ toolCallId: "c", name: "subagent" }), nobody)).toBeUndefined();
  });

  it("takes no session id that a subagent only quotes, unless it is the one child it can be", () => {
    const quoting = (...texts: string[]) =>
      call({
        toolCallId: "c",
        name: "subagent",
        status: "completed",
        rawOutput: { output: texts.join("\n") },
      });
    const known =
      (...ids: string[]) =>
      (id: string) =>
        ids.includes(id);
    const log = "The log says sessionID: ses_other started at noon.";
    expect(opencodeChildSessionId(quoting(log), known())).toBeUndefined();
    expect(opencodeChildSessionId(quoting(log, "sessionID: ses_mine"), known("ses_mine"))).toBe("ses_mine");
    expect(opencodeChildSessionId(quoting(log, "sessionID: ses_mine"), known("ses_mine", "ses_other"))).toBeUndefined();
  });

  describe("tells OpenCode's own word of a launch from a subagent's", () => {
    const announcement = (id: string) => `The subagent is working in the background (sessionID: ${id}). You will…`;
    const text = (words: string) => ({ content: [{ type: "content", content: { type: "text", text: words } }] });
    const metadata = (fields: Record<string, unknown>) => ({ rawOutput: { metadata: fields } });
    const childOf = (fields: Record<string, unknown>, ...known: string[]) =>
      opencodeChildSessionId(call({ toolCallId: "c", name: "subagent", status: "completed", ...fields }), (id) =>
        known.includes(id),
      );

    it.each([
      ["metadata of a running child", metadata({ sessionID: "ses_mine", status: "running" })],
      [
        "metadata without a status, beside the announcement",
        { ...metadata({ sessionID: "ses_mine" }), ...text(announcement("ses_mine")) },
      ],
      [
        "metadata, over words that name another",
        { ...metadata({ sessionID: "ses_mine", status: "running" }), ...text(announcement("ses_other")) },
      ],
      ["the announcement as the raw output", { rawOutput: { output: announcement("ses_mine") } }],
    ])("takes %s", (_name, fields) => {
      expect(childOf(fields)).toBe("ses_mine");
    });

    it.each([
      ["a line that looks like an announcement", text("Example subagent in the logs (sessionID: ses_Fake)")],
      ["an announcement further on in its words", text(`The log says:\n${announcement("ses_Fake")}`)],
      ["an announcement in some other field", metadata({ note: announcement("ses_Fake") })],
      ["metadata of a child that has ended", metadata({ sessionID: "ses_Fake", status: "completed" })],
    ])("takes no unknown child from %s", (_name, fields) => {
      expect(childOf(fields)).toBeUndefined();
    });

    it("ties a call to an ended child that is known", () => {
      expect(childOf(metadata({ sessionID: "ses_mine", status: "completed" }), "ses_mine")).toBe("ses_mine");
    });
  });

  it("reads only the canonical sessionID from a follow-up subagent call's input", () => {
    expect(
      opencodeTargetChildSessionId(call({ toolCallId: "c", name: "subagent", rawInput: { sessionID: "ses_1" } })),
    ).toBe("ses_1");
    expect(
      opencodeTargetChildSessionId(call({ toolCallId: "c", name: "subagent", rawInput: { sessionID: " ses_2 " } })),
    ).toBe("ses_2");
    expect(
      opencodeTargetChildSessionId(
        call({ toolCallId: "c", name: "subagent", rawInput: {}, args: { sessionID: "ses_4" } }),
      ),
    ).toBe("ses_4");
    expect(
      opencodeTargetChildSessionId(call({ toolCallId: "c", name: "subagent", args: { sessionID: "ses_5" } })),
    ).toBe("ses_5");
    expect(
      opencodeTargetChildSessionId(call({ toolCallId: "c", name: "subagent", rawInput: { sessionId: "ses_ignored" } })),
    ).toBeUndefined();
    expect(
      opencodeTargetChildSessionId(
        call({ toolCallId: "c", name: "subagent", rawInput: { session_id: "ses_ignored" } }),
      ),
    ).toBeUndefined();
    expect(
      opencodeTargetChildSessionId(call({ toolCallId: "c", name: "subagent", rawInput: { sessionID: "   " } })),
    ).toBeUndefined();
    expect(
      opencodeTargetChildSessionId(call({ toolCallId: "c", name: "subagent", rawInput: { agent: "general" } })),
    ).toBeUndefined();
  });
});

it("keeps distinct locations of an edit in order", () => {
  const paths = ["a.ts", "b.ts"];
  const edit = opencodeToolUse(
    call({ name: "patch", toolCallId: "p", locations: [...paths, paths[0]].map((path) => ({ path })) }),
  );
  expect(edit.filePaths).toEqual(paths);
});

it("recognizes single and repeated nested calls from completed execute metadata", () => {
  const use = (...names: string[]) =>
    opencodeToolUse(
      call({
        toolCallId: "e",
        name: "execute",
        rawOutput: { metadata: { toolCalls: names.map((tool) => ({ tool })) } },
      }),
    );
  expect(use("parity.ping").name).toBe("mcp__parity__ping");
  expect(use("parity.ping", "parity.ping", "parity.pong").nestedToolNames).toEqual([
    "mcp__parity__ping",
    "mcp__parity__ping",
    "mcp__parity__pong",
  ]);
});

it("reports the input file together with a distinct result path", () => {
  const edit = opencodeToolUse(
    call({
      toolCallId: "edit",
      name: "patch",
      rawInput: { path: "first.ts" },
      rawOutput: { metadata: { files: [{ file: "second.ts" }] } },
    }),
  );
  expect(edit.filePaths).toEqual(["first.ts", "second.ts"]);
});

it("keeps exact file names behind a single-line edit summary", () => {
  const paths = ["one\ntwo.ts", "three.ts"];
  const use = opencodeToolUse(call({ toolCallId: "e", name: "edit", locations: paths.map((path) => ({ path })) }));
  expect(use.summary).toBe(paths[0]!.replace("\n", " "));
  expect(use.filePaths).toEqual(paths);
});
