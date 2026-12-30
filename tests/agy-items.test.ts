import { describe, expect, it } from "vitest";
import { acpToolResult, mergeAcpToolCall, type AcpToolCall } from "../src/acp/items.js";
import {
  agyToolName,
  agyToolUse,
  isAgyScheduleCall,
  isAgySubagentCall,
  isAgyTaskControlCall,
  toolOutlivesPrompt,
} from "../src/agy/items.js";

function call(update: Record<string, unknown>): AcpToolCall {
  return mergeAcpToolCall(undefined, update)!;
}

describe("agy tool names", () => {
  it("maps agy's tools to the shared names and keeps unknown ones", () => {
    const names: Array<[string, string]> = [
      ["run_command", "Bash"],
      ["view_file", "Read"],
      ["read_file", "Read"],
      ["write_to_file", "Write"],
      ["write_file", "Write"],
      ["replace_file_content", "Edit"],
      ["multi_replace_file_content", "Edit"],
      ["edit_file", "Edit"],
      ["sed_file", "Edit"],
      ["notebook_edit", "NotebookEdit"],
      ["grep_search", "Grep"],
      ["find_by_name", "Glob"],
      ["list_dir", "LS"],
      ["search_web", "WebSearch"],
      ["read_url_content", "WebFetch"],
      ["manage_task", "manage_task"],
    ];
    for (const [agy, shared] of names) {
      expect(agyToolName(call({ toolCallId: "c", name: agy, title: `Run ${agy}` }))).toBe(shared);
    }
    expect(
      agyToolName(call({ toolCallId: "c", name: "invoke_subagent", kind: "other", title: "Run invoke_subagent" })),
    ).toBe("Agent");
  });
});

describe("agyToolUse and acpToolResult", () => {
  it("summarizes a shell command and flags a nonzero exit as an error", () => {
    const started = call({
      toolCallId: "call_1",
      name: "run_command",
      kind: "execute",
      title: "echo hi",
      status: "in_progress",
      rawInput: { CommandLine: "echo  hi\nthere" },
    });
    expect(agyToolUse(started)).toEqual({
      callId: "call_1",
      name: "Bash",
      summary: "echo hi there",
      input: { CommandLine: "echo  hi\nthere" },
    });
    expect(acpToolResult(started)).toBeUndefined();
    const done = mergeAcpToolCall(started, {
      toolCallId: "call_1",
      status: "completed",
      rawOutput: { output: "boom", exit_code: 1 },
    })!;
    expect(acpToolResult(done)).toEqual({
      callId: "call_1",
      content: { output: "boom", exit_code: 1 },
      isError: true,
      structured: { output: "boom", exit_code: 1 },
    });
    // ACP's null means "unchanged", as an omitted field does.
    const kept = mergeAcpToolCall(done, { toolCallId: "call_1", status: "completed", rawOutput: null, content: null })!;
    expect(acpToolResult(kept)).toEqual(acpToolResult(done));
  });

  it("reads T3's other command spellings", () => {
    expect(
      agyToolUse(call({ toolCallId: "c", name: "run_command", kind: "execute", rawInput: { command_line: "ls" } }))
        .summary,
    ).toBe("ls");
    expect(
      agyToolUse(call({ toolCallId: "c", name: "run_command", kind: "execute", args: { commandLine: "pwd" } })).summary,
    ).toBe("pwd");
  });

  it("uses the file path for file tools, the role for subagents, and the title otherwise", () => {
    expect(
      agyToolUse(
        call({
          toolCallId: "c",
          name: "read_file",
          kind: "read",
          title: "File ../../x/a.txt",
          locations: [{ path: "/x/a.txt" }],
        }),
      ).summary,
    ).toBe("/x/a.txt");
    expect(
      agyToolUse(
        call({
          toolCallId: "c",
          name: "invoke_subagent",
          kind: "other",
          title: "Run invoke_subagent",
          rawInput: { Role: "Fast Worker", Prompt: "p" },
        }),
      ).summary,
    ).toBe("Fast Worker");
    expect(
      agyToolUse(call({ toolCallId: "c", name: "grep_search", kind: "search", title: "Search for foo" })).summary,
    ).toBe("Search for foo");
    expect(
      agyToolUse(call({ toolCallId: "c", name: "manage_task", kind: "other", title: "Run manage_task" })).summary,
    ).toBeUndefined();
  });

  it("names every file of an edit", () => {
    const edit = call({
      toolCallId: "c",
      name: "replace_file_content",
      kind: "edit",
      locations: [{ path: "/x/a.ts" }, { path: "/x/b.ts" }],
    });
    expect(agyToolUse(edit)).toMatchObject({ name: "Edit", filePaths: ["/x/a.ts", "/x/b.ts"] });
  });

  it("treats a failed status as an error", () => {
    const failed = call({ toolCallId: "c", name: "read_file", status: "failed", content: [{ type: "content" }] });
    expect(acpToolResult(failed)).toMatchObject({ callId: "c", isError: true, content: [{ type: "content" }] });
  });
});

describe("subagent and held-tool predicates", () => {
  it("recognizes subagent launches by T3's titles, not MCP calls", () => {
    for (const title of [
      "Running start_subagent",
      "Run start_subagent?",
      "Running invoke_subagent",
      "Run invoke_subagent?",
      "Run invoke_subagent",
    ]) {
      expect(isAgySubagentCall(call({ toolCallId: "c", kind: "other", title }))).toBe(true);
    }
    expect(
      isAgySubagentCall(
        call({ toolCallId: "c", kind: "other", title: "Run invoke_subagent", _meta: { is_mcp_tool_call: true } }),
      ),
    ).toBe(false);
    expect(isAgySubagentCall(call({ toolCallId: "c", kind: "execute", title: "Run invoke_subagent" }))).toBe(false);
  });

  it("holds commands that are not daemons, and schedule calls", () => {
    expect(toolOutlivesPrompt(call({ toolCallId: "c", kind: "execute", rawInput: { CommandLine: "sleep 5" } }))).toBe(
      true,
    );
    expect(
      toolOutlivesPrompt(
        call({ toolCallId: "c", kind: "execute", rawInput: { CommandLine: "serve", IsDaemon: true } }),
      ),
    ).toBe(false);
    expect(toolOutlivesPrompt(call({ toolCallId: "c", kind: "other", title: "Run schedule" }))).toBe(true);
    expect(toolOutlivesPrompt(call({ toolCallId: "c", kind: "read", title: "File x" }))).toBe(false);
  });

  it("recognizes manage_task calls across every action so they don't supersede other commands", () => {
    for (const action of ["status", "list", "send_input", "kill"]) {
      expect(
        isAgyTaskControlCall(
          call({
            toolCallId: "c",
            name: "manage_task",
            kind: "other",
            title: "Run manage_task",
            rawInput: { Action: action },
          }),
        ),
      ).toBe(true);
    }
    expect(
      isAgyTaskControlCall(call({ toolCallId: "c", name: "manage_task", kind: "other", title: "Run manage_task" })),
    ).toBe(true);
    expect(
      isAgyTaskControlCall(
        call({
          toolCallId: "c",
          name: "manage_task",
          kind: "other",
          title: "Run manage_task",
          _meta: { is_mcp_tool_call: true },
        }),
      ),
    ).toBe(false);
    expect(
      isAgyTaskControlCall(call({ toolCallId: "c", name: "run_command", kind: "execute", title: "sleep 5" })),
    ).toBe(false);
    expect(isAgyTaskControlCall(call({ toolCallId: "c", name: "read_file", kind: "read", title: "File x" }))).toBe(
      false,
    );
    expect(isAgyScheduleCall(call({ toolCallId: "c", kind: "other", title: "Run schedule" }))).toBe(true);
    expect(isAgyScheduleCall(call({ toolCallId: "c", kind: "other", title: "Running schedule" }))).toBe(true);
    expect(
      isAgyScheduleCall(
        call({ toolCallId: "c", kind: "other", title: "Run schedule", _meta: { is_mcp_tool_call: true } }),
      ),
    ).toBe(false);
  });
});

it("recognizes the MCP identity, checklist state and task operation", () => {
  const use = (name: string, rawInput: Record<string, unknown>) =>
    agyToolUse(call({ name, rawInput, toolCallId: "c" }));
  expect(use("call_mcp_tool", { ServerName: "parity", ToolName: "ping" }).name).toBe("mcp__parity__ping");
  expect(use("manage_task", { Action: "kill" }).name).toBe("TaskStop");
  const steps = [
    { title: "Inspect", status: "done" },
    { title: "Build", status: "in_progress" },
  ];
  expect(use("update_steps", { steps })).toMatchObject({
    name: "TodoWrite",
    planItems: [
      { text: "Inspect", status: "completed" },
      { text: "Build", status: "in_progress" },
    ],
  });
});
