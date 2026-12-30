import { describe, expect, it, vi } from "vitest";
import { runCodex, type RunCodexOptions, type ToolResultInfo, type ToolUseInfo } from "../src/index.js";
import { fakeCodex, type FakeCodex } from "./helpers/fake-codex.js";

/** Run one turn whose events `script` sends, and complete it. */
async function runTurn(script: (codex: FakeCodex) => void, callbacks: Partial<RunCodexOptions>): Promise<FakeCodex> {
  const codex = fakeCodex({
    onTurn(server) {
      script(server);
      server.endTurn();
    },
  });
  await runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn, ...callbacks });
  return codex;
}

/** The calls a turn reported, and their results. */
async function reported(
  script: (codex: FakeCodex) => void,
): Promise<{ uses: ToolUseInfo[]; results: ToolResultInfo[] }> {
  const uses: ToolUseInfo[] = [];
  const results: ToolResultInfo[] = [];
  await runTurn(script, { onToolUse: (use) => uses.push(use), onToolResult: (result) => results.push(result) });
  return { uses, results };
}

const DOCS = "https://developers.openai.com/codex/app-server";

describe("Codex web calls", () => {
  /** A webSearch item, blank when it starts and filled in when it completes. */
  const web = (codex: FakeCodex, id: string, query: string, action: Record<string, unknown>) => {
    codex.itemStarted({ type: "webSearch", id, query: "", action: null });
    codex.itemCompleted({ type: "webSearch", id, query, action });
  };
  const raw = (codex: FakeCodex, item: Record<string, unknown>) => codex.event("rawResponseItem/completed", { item });
  const rawCall = (codex: FakeCodex, call_id: string, input: string) =>
    raw(codex, { type: "custom_tool_call", call_id, name: "exec", input });
  const rawOutput = (codex: FakeCodex, call_id: string, ...parts: string[]) =>
    raw(codex, {
      type: "custom_tool_call_output",
      call_id,
      output: parts.map((text) => ({ type: "input_text", text })),
    });

  it("waits for authoritative completed items before mapping them", async () => {
    const onToolUse = vi.fn();
    await runTurn(
      (codex) => {
        web(codex, "web-1", "codex app server", { type: "search", query: "codex app server" });
        web(codex, "web-2", "", { type: "openPage", url: DOCS });
        web(codex, "web-3", "turn/start", { type: "findInPage", url: DOCS, pattern: "turn/start" });
      },
      { onToolUse },
    );

    expect(onToolUse.mock.calls.map(([use]) => use)).toEqual([
      expect.objectContaining({ callId: "web-1", name: "WebSearch", summary: "codex app server" }),
      expect.objectContaining({
        callId: "web-2",
        name: "WebFetch",
        summary: DOCS,
        input: expect.objectContaining({ url: DOCS }),
      }),
      expect.objectContaining({
        callId: "web-3",
        name: "WebFetch",
        summary: `turn/start · ${DOCS}`,
        input: expect.objectContaining({ url: DOCS, prompt: "Find turn/start in page" }),
      }),
    ]);
  });

  it("enriches hosted fetches and partial find actions from raw web outputs", async () => {
    const page = "https://example.test/wiki/Foo_(bar)";
    const readme = "https://github.com/openai/codex/blob/main/codex-rs/app-server/README_(draft).md";
    const callbacks: Array<{ type: "use" | "result"; value: unknown }> = [];
    const codex = await runTurn(
      (server) => {
        rawCall(server, "raw-unrelated", 'const r = await tools.exec_command({cmd:"rg tools.web__run( src"}); text(r)');
        rawCall(server, "raw-open", `const r = await tools.web__run({open:[{ref_id:"${page}"}]}); text(r)`);
        web(server, "web-open", "", { type: "other" });
        rawOutput(server, "raw-open", "Script completed\nOutput:\n", `Example page (${page})\nSource: open`);
        rawCall(
          server,
          "raw-find",
          'const r = await tools.web__run({find:[{ref_id:"turn1view0",pattern:"rawResponseItem/completed"}]}); text(r)',
        );
        rawOutput(server, "raw-find", `Codex app-server notes (${readme})\nFind results`);
        web(server, "web-find", "rawResponseItem/completed", {
          type: "findInPage",
          url: null,
          pattern: "rawResponseItem/completed",
        });
        server.say("Done");
      },
      {
        onToolUse: (value) => callbacks.push({ type: "use", value }),
        onToolResult: (value) => callbacks.push({ type: "result", value }),
      },
    );

    expect(codex.params("initialize")).toMatchObject({ capabilities: { experimentalApi: true } });
    expect(codex.params("thread/start")).toMatchObject({ experimentalRawEvents: true });
    expect(callbacks).toEqual([
      {
        type: "use",
        value: expect.objectContaining({
          callId: "web-open",
          name: "WebFetch",
          summary: page,
          input: expect.objectContaining({ url: page }),
        }),
      },
      {
        type: "result",
        value: expect.objectContaining({ callId: "web-open", content: expect.objectContaining({ url: page }) }),
      },
      {
        type: "use",
        value: expect.objectContaining({
          callId: "web-find",
          name: "WebFetch",
          summary: `rawResponseItem/completed · ${readme}`,
          input: expect.objectContaining({ url: readme, prompt: "Find rawResponseItem/completed in page" }),
        }),
      },
      {
        type: "result",
        value: expect.objectContaining({ callId: "web-find", content: expect.objectContaining({ url: readme }) }),
      },
    ]);
  });

  it("gives a page's URL to its own call though an earlier one is replayed", async () => {
    const onToolUse = vi.fn();
    await runTurn(
      (codex) => {
        web(codex, "web-1", "codex", { type: "search", query: "codex" });
        rawCall(codex, "raw-open", `const r = await tools.web__run({open:[{ref_id:"${DOCS}"}]}); text(r)`);
        web(codex, "web-1", "codex", { type: "search", query: "codex" });
        web(codex, "web-2", "", { type: "other" });
      },
      { onToolUse },
    );
    expect(onToolUse.mock.calls.map(([{ callId, summary }]) => [callId, summary])).toEqual([
      ["web-1", "codex"],
      ["web-2", DOCS],
    ]);
  });

  it.each([
    ["the app-server exits", (codex: FakeCodex) => void setImmediate(() => codex.exit(1))],
    ["Codex fails it", (codex: FakeCodex) => codex.failTurn({ message: "overloaded" })],
  ])("still reports a web call it holds for its URL when a turn ends because %s", async (_name, end) => {
    const codex = fakeCodex({
      onTurn(server) {
        rawCall(server, "raw-open", `const r = await tools.web__run({open:[{ref_id:"turn1view0"}]}); text(r)`);
        web(server, "web-1", "", { type: "openPage", url: null });
        end(server);
      },
    });
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", spawnFn: codex.spawnFn, onToolUse, onToolResult }),
    ).rejects.toThrow();
    expect(onToolUse).toHaveBeenCalledWith(expect.objectContaining({ callId: "web-1", name: "WebFetch" }));
    expect(onToolResult).toHaveBeenCalledWith(expect.objectContaining({ callId: "web-1" }));
  });

  it("does not guess a fetch URL when raw web call correlation is ambiguous", async () => {
    const onToolUse = vi.fn();
    await runTurn(
      (codex) => {
        for (const id of ["raw-first", "raw-second"]) {
          rawCall(codex, id, `const r = await tools.web__run({open:[{ref_id:"${id}"}]}); text(r)`);
        }
        web(codex, "web-ambiguous", "", { type: "other" });
        rawOutput(codex, "raw-first", "Page (https://first.test/)");
        rawOutput(codex, "raw-second", "Page (https://second.test/)");
      },
      { onToolUse },
    );

    expect(onToolUse.mock.calls).toEqual([
      [
        {
          callId: "web-ambiguous",
          name: "WebFetch",
          input: { type: "webSearch", id: "web-ambiguous", query: "", action: { type: "other" } },
        },
      ],
    ]);
  });
});

describe("Codex plans, subagents and tools", () => {
  it("reports a replayed call and its result once", async () => {
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    await runTurn(
      (codex) => {
        for (const item of [
          { type: "commandExecution", id: "command-1", command: "ls", exitCode: 0, status: "completed" },
          { type: "webSearch", id: "web-1", query: "codex", action: { type: "search", query: "codex" } },
        ]) {
          for (let replay = 0; replay < 2; replay += 1) {
            codex.itemStarted(item);
            codex.itemCompleted(item);
          }
        }
      },
      { onToolUse, onToolResult },
    );
    expect(onToolUse.mock.calls.map(([{ callId }]) => callId)).toEqual(["command-1", "web-1"]);
    expect(onToolResult.mock.calls.map(([{ callId }]) => callId)).toEqual(["command-1", "web-1"]);
  });

  it("reports calls that have no id apart, each with its result", async () => {
    const calls = await reported((codex) => {
      for (const command of ["ls", "pwd"])
        codex.itemCompleted({ type: "commandExecution", command, status: "completed" });
      for (const query of ["one", "two"])
        codex.itemCompleted({ type: "webSearch", query, action: { type: "search", query } });
    });
    expect(calls.uses.map(({ summary }) => summary)).toEqual(["ls", "pwd", "one", "two"]);
    expect(new Set(calls.uses.map(({ callId }) => callId)).size).toBe(4);
    expect(calls.results.map(({ callId }) => callId)).toEqual(calls.uses.map(({ callId }) => callId));
  });

  it("pairs a call's start with its end when neither has an id", async () => {
    const calls = await reported((codex) => {
      const command = (name: string) => ({ type: "commandExecution", command: name });
      const mcp = (query: string) => ({ type: "mcpToolCall", server: "docs", tool: "search", arguments: { query } });
      for (const item of [command("ls"), command("pwd"), mcp("a"), mcp("b")]) codex.itemStarted(item);
      for (const item of [command("pwd"), command("ls"), mcp("b"), mcp("a")]) codex.itemCompleted(item);
    });
    expect(calls.uses).toHaveLength(4);
    const [ls, pwd, a, b] = calls.uses.map(({ callId }) => callId);
    expect(calls.results.map(({ callId }) => callId)).toEqual([pwd, ls, b, a]);
  });

  describe("when a call without an id names its arguments in another order as it ends", () => {
    const mcp = (args: unknown) => ({ type: "mcpToolCall", server: "docs", tool: "search", arguments: args });
    const dynamic = (args: unknown) => ({ type: "dynamicToolCall", tool: "search", arguments: args });
    const told = async (started: unknown[], completed: unknown[]) => {
      const { uses, results } = await reported((codex) => {
        for (const item of started) codex.itemStarted(item as Record<string, unknown>);
        for (const item of completed) codex.itemCompleted(item as Record<string, unknown>);
      });
      const ids = uses.map(({ callId }) => callId);
      return { uses: uses.length, results: results.map(({ callId }) => ids.indexOf(callId)) };
    };

    it.each([
      ["an MCP tool", mcp],
      ["a dynamic tool", dynamic],
    ])("reports one use of %s", async (_name, call) => {
      await expect(
        told(
          [call({ query: "a", options: { limit: 5, sort: { by: "date", desc: true } }, in: [{ from: 1, to: 2 }] })],
          [call({ in: [{ to: 2, from: 1 }], options: { sort: { desc: true, by: "date" }, limit: 5 }, query: "a" })],
        ),
      ).resolves.toEqual({ uses: 1, results: [0] });
    });

    it("gives each of several calls its own result, ended in reverse", async () => {
      await expect(
        told(
          ["a", "b", "c"].map((query) => mcp({ query, limit: 5 })),
          ["c", "b", "a"].map((query) => mcp({ limit: 5, query })),
        ),
      ).resolves.toEqual({ uses: 3, results: [2, 1, 0] });
    });

    it("pairs calls alike in the order they started", async () => {
      const [one, other] = [mcp({ query: "a", limit: 5 }), mcp({ limit: 5, query: "a" })];
      await expect(told([one, other], [other, one])).resolves.toEqual({ uses: 2, results: [0, 1] });
    });

    it.each([
      ["the order of a list", { in: ["a", "b"] }, { in: ["b", "a"] }],
      ["a number and its text", { limit: 1 }, { limit: "1" }],
      ["null and its text", { limit: null }, { limit: "null" }],
      ["a list and an object", { in: ["a"] }, { in: { 0: "a" } }],
      ["where a value is nested", { in: [["a"], "b"] }, { in: [["a", "b"]] }],
      ["which key has a value", { from: "a", to: "b" }, { from: "b", to: "a" }],
    ])("still tells calls apart by %s", async (_name, one, other) => {
      await expect(told([mcp(one), mcp(other)], [mcp(other), mcp(one)])).resolves.toEqual({ uses: 2, results: [1, 0] });
    });
  });

  it("pairs calls without an id that a summary can't tell apart", async () => {
    const calls = await reported((codex) => {
      const edit = (...paths: string[]) => ({ type: "fileChange", changes: paths.map((path) => ({ path })) });
      const command = (line: string) => ({ type: "commandExecution", command: line });
      const started = [edit("a.ts", "b.ts"), edit("c.ts", "d.ts"), command("printf 'a b'"), command("printf 'a  b'")];
      for (const item of started) codex.itemStarted(item);
      for (const item of [...started].reverse()) codex.itemCompleted(item);
    });
    expect(calls.uses).toHaveLength(4);
    expect(calls.results.map(({ callId }) => callId)).toEqual(calls.uses.map(({ callId }) => callId).reverse());
  });

  it("fills in a web call without an id that was blank when it started", async () => {
    const calls = await reported((codex) => {
      codex.itemStarted({ type: "webSearch", query: "", action: null });
      codex.itemCompleted({ type: "webSearch", query: "codex", action: { type: "search", query: "codex" } });
    });
    expect(calls.uses.map(({ summary }) => summary)).toEqual(["codex"]);
    expect(calls.results.map(({ callId }) => callId)).toEqual(calls.uses.map(({ callId }) => callId));
  });

  describe("when a web search ends without an id", () => {
    const search = (query: string, action: Record<string, unknown> | null) => ({
      type: "webSearch",
      query,
      action: action && { type: "search", ...action },
    });

    it("tells it from another by all of its queries, not only the first", async () => {
      const [beta, gamma] = ["beta", "gamma"].map((other) => search("", { queries: ["alpha", other] }));
      const { uses, results } = await reported((codex) => {
        codex.itemStarted({ ...beta, id: "beta" });
        codex.itemStarted({ ...gamma, id: "gamma" });
        for (const item of [gamma!, beta!]) codex.itemCompleted(item);
      });
      expect(uses).toMatchObject([
        { callId: "gamma", input: { action: gamma!.action } },
        { callId: "beta", input: { action: beta!.action } },
      ]);
      expect(results.map(({ callId }) => callId)).toEqual(["gamma", "beta"]);
    });

    it.each([
      ["among its queries as it ends", search("", { query: "alpha" }), search("alpha", { queries: ["alpha"] })],
      ["outside its action as it starts", search("alpha", null), search("", { queries: ["alpha", "beta"] })],
      ["outside its action as it ends", search("", { queries: ["alpha", "beta"] }), search("alpha", null)],
    ])("finds the one that Codex named %s", async (_name, start, end) => {
      const { uses, results } = await reported((codex) => {
        codex.itemStarted({ ...start, id: "web-1" });
        codex.itemCompleted(end);
      });
      expect([uses, results].map((calls) => calls.map(({ callId }) => callId))).toEqual([["web-1"], ["web-1"]]);
    });
  });

  describe("when only one of a call's events has an id", () => {
    const ls = { type: "commandExecution", command: "ls" };
    const named = { ...ls, id: "cmd-1" };

    it.each([
      ["its start", [named, ls]],
      ["its end", [ls, named]],
    ])("reports the call once, by the first id told, for %s", async (_name, [start, end]) => {
      const { uses, results } = await reported((codex) => {
        codex.itemStarted(start!);
        codex.itemCompleted(end!);
        // Told of again, by the id it has.
        codex.itemStarted(named);
        codex.itemCompleted(named);
      });
      expect(uses).toHaveLength(1);
      expect(results.map(({ callId }) => callId)).toEqual([uses[0]!.callId]);
      if (start === named) expect(uses[0]!.callId).toBe("cmd-1");
    });

    it("fills in a web call that was blank when it started", async () => {
      const { uses, results } = await reported((codex) => {
        codex.itemStarted({ type: "webSearch", id: "web-1", query: "", action: null });
        codex.itemCompleted({ type: "webSearch", query: "codex", action: { type: "search", query: "codex" } });
      });
      expect(uses).toMatchObject([{ callId: "web-1", summary: "codex" }]);
      expect(results).toMatchObject([{ callId: "web-1" }]);
    });

    it("gives each of two commands alike its own result", async () => {
      const { uses, results } = await reported((codex) => {
        codex.itemStarted(named);
        codex.itemStarted(ls);
        codex.itemCompleted({ ...ls, aggregatedOutput: "without" });
        codex.itemCompleted({ ...named, aggregatedOutput: "with" });
      });
      expect(uses).toHaveLength(2);
      expect(uses[0]!.callId).toBe("cmd-1");
      expect(results).toMatchObject([
        { callId: uses[1]!.callId, content: { aggregatedOutput: "without" } },
        { callId: "cmd-1", content: { aggregatedOutput: "with" } },
      ]);
    });

    it("pairs commands alike in the order they started", async () => {
      const { uses, results } = await reported((codex) => {
        for (let count = 0; count < 3; count += 1) codex.itemStarted(ls);
        for (const id of ["a", "b", "c"]) codex.itemCompleted({ ...ls, id });
      });
      expect(uses).toHaveLength(3);
      expect(results.map(({ callId }) => callId)).toEqual(uses.map(({ callId }) => callId));
    });

    it("tells a call from one alike that has another id", async () => {
      const { uses, results } = await reported((codex) => {
        codex.itemStarted(named);
        codex.itemCompleted({ ...ls, id: "cmd-2" });
        codex.itemCompleted(named);
      });
      expect(uses.map(({ callId }) => callId)).toEqual(["cmd-1", "cmd-2"]);
      expect(results.map(({ callId }) => callId)).toEqual(["cmd-2", "cmd-1"]);
    });
  });

  it("reports each update of a plan", async () => {
    const onToolUse = vi.fn();
    await runTurn(
      (codex) => {
        for (const status of ["inProgress", "completed"])
          codex.event("turn/plan/updated", { plan: [{ step: "Inspect", status }] });
      },
      { onToolUse },
    );
    expect(onToolUse.mock.calls.map(([{ summary }]) => summary)).toEqual([
      "0/1 steps completed",
      "1/1 steps completed",
    ]);
  });

  it("reports a plan as a todo list", async () => {
    const onToolUse = vi.fn();
    await runTurn(
      (codex) =>
        codex.event("turn/plan/updated", {
          explanation: null,
          plan: [
            { step: "Inspect", status: "completed" },
            { step: "Implement", status: "inProgress" },
          ],
        }),
      { onToolUse },
    );
    expect(onToolUse).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "TodoWrite",
        summary: "1/2 steps completed",
        planItems: [
          { text: "Inspect", status: "completed" },
          { text: "Implement", status: "in_progress" },
        ],
      }),
    );
  });

  it("reports each change of a subagent as a whole snapshot", async () => {
    const onBackgroundAgentUpdate = vi.fn();
    await runTurn(
      (codex) => {
        const collab = { type: "collabAgentToolCall", id: "collab-1", receiverThreadIds: ["agent-1"] };
        codex.itemStarted(
          {
            ...collab,
            tool: "spawnAgent",
            prompt: "Inspect auth",
            agentsStates: { "agent-1": { status: "running", message: null } },
          },
          { startedAtMs: 2_000 },
        );
        codex.itemCompleted(
          {
            ...collab,
            tool: "wait",
            prompt: null,
            agentsStates: { "agent-1": { status: "completed", message: "Auth is sound" } },
          },
          { completedAtMs: 3_000 },
        );
      },
      { onBackgroundAgentUpdate },
    );
    expect(onBackgroundAgentUpdate.mock.calls.map(([agent]) => agent)).toEqual([
      expect.objectContaining({
        id: "agent-1",
        parentToolCallId: "collab-1",
        description: "Inspect auth",
        status: "running",
        startedAt: 2_000,
      }),
      expect.objectContaining({
        id: "agent-1",
        description: "Inspect auth",
        status: "completed",
        summary: "Auth is sound",
        endedAt: 3_000,
      }),
    ]);
  });

  it("ends a subagent anew each time it finishes", async () => {
    const onBackgroundAgentUpdate = vi.fn();
    const state = (codex: FakeCodex, tool: string, status: string, completedAtMs: number) =>
      codex.itemCompleted(
        {
          type: "collabAgentToolCall",
          id: `collab-${completedAtMs}`,
          tool,
          receiverThreadIds: ["agent-1"],
          agentsStates: { "agent-1": { status } },
        },
        { completedAtMs },
      );
    await runTurn(
      (codex) => {
        state(codex, "spawnAgent", "completed", 1_000);
        state(codex, "wait", "completed", 2_000);
        state(codex, "sendInput", "running", 3_000);
        state(codex, "wait", "completed", 4_000);
      },
      { onBackgroundAgentUpdate },
    );
    expect(onBackgroundAgentUpdate.mock.calls.map(([{ status, endedAt }]) => [status, endedAt])).toEqual([
      ["completed", 1_000],
      ["completed", 1_000],
      ["running", undefined],
      ["completed", 4_000],
    ]);
  });

  it("tells nothing of a subagent's last end once it runs again", async () => {
    const onBackgroundAgentUpdate = vi.fn();
    const states: Array<[tool: string, status: string, message?: string]> = [
      ["spawnAgent", "completed", "Auth is sound"],
      ["wait", "completed"],
      ["sendInput", "running"],
      ["wait", "completed"],
      ["sendInput", "running"],
      ["wait", "errored", "out of tokens"],
      ["sendInput", "running"],
      ["wait", "completed", "Tests pass"],
    ];
    await runTurn(
      (codex) =>
        states.forEach(([tool, status, message], index) =>
          codex.itemCompleted(
            {
              type: "collabAgentToolCall",
              id: `collab-${index}`,
              tool,
              prompt: tool === "spawnAgent" ? "Inspect auth" : "Go on",
              receiverThreadIds: ["agent-1"],
              agentsStates: { "agent-1": { status, message } },
            },
            { completedAtMs: index },
          ),
        ),
      { onBackgroundAgentUpdate },
    );
    const known = {
      id: "agent-1",
      provider: "codex",
      parentToolCallId: "collab-0",
      description: "Inspect auth",
      startedAt: 0,
    };
    expect(onBackgroundAgentUpdate.mock.calls.map(([agent]) => agent)).toEqual([
      { ...known, status: "completed", summary: "Auth is sound", updatedAt: 0, endedAt: 0 },
      { ...known, status: "completed", summary: "Auth is sound", updatedAt: 1, endedAt: 0 },
      { ...known, status: "running", updatedAt: 2 },
      { ...known, status: "completed", updatedAt: 3, endedAt: 3 },
      { ...known, status: "running", updatedAt: 4 },
      { ...known, status: "failed", error: "out of tokens", updatedAt: 5, endedAt: 5 },
      { ...known, status: "running", updatedAt: 6 },
      { ...known, status: "completed", summary: "Tests pass", updatedAt: 7, endedAt: 7 },
    ]);
  });

  it.each([
    ["one file", ["src/a b.ts"]],
    ["several files", ["src/b.ts", "src/a.ts", "src/b.ts"]],
  ])("names the files of an edit of %s, in Codex's order", async (_name, paths) => {
    const onToolUse = vi.fn();
    await runTurn(
      (codex) =>
        codex.itemStarted({
          type: "fileChange",
          id: "edit-1",
          changes: paths.map((path) => ({ path, kind: { type: "update" }, diff: "" })),
          status: "inProgress",
        }),
      { onToolUse },
    );
    expect(onToolUse).toHaveBeenCalledWith(expect.objectContaining({ name: "Edit", filePaths: [...new Set(paths)] }));
  });

  it("marks a failed call's result as an error", async () => {
    const onToolResult = vi.fn();
    await runTurn(
      (codex) => {
        codex.itemCompleted({
          type: "commandExecution",
          id: "exited",
          command: "false",
          exitCode: 1,
          status: "completed",
        });
        codex.itemCompleted({ type: "mcpToolCall", id: "failed", server: "s", tool: "t", status: "failed" });
      },
      { onToolResult },
    );
    expect(onToolResult.mock.calls.map(([{ callId, isError }]) => [callId, isError])).toEqual([
      ["exited", true],
      ["failed", true],
    ]);
  });

  it.each([
    [{ server: "probe", tool: "ask" }, "mcp__probe__ask"],
    [{ tool: "ask" }, "ask"],
    [{}, "MCP"],
  ])("names an MCP tool given as %j in both item spellings", async (item, name) => {
    for (const type of ["mcpToolCall", "mcp_tool_call"]) {
      const { uses } = await reported((codex) => codex.itemStarted({ type, id: "call-1", ...item }));
      expect(uses).toMatchObject([{ name }]);
    }
  });
});

describe("Codex usage", () => {
  const counted =
    (tokenUsage: Record<string, unknown> = {}) =>
    (codex: FakeCodex) =>
      codex.event("thread/tokenUsage/updated", {
        tokenUsage: {
          last: { totalTokens: 60, inputTokens: 50, cachedInputTokens: 0, outputTokens: 10 },
          ...tokenUsage,
        },
      });

  it.each([
    ["Codex's own figure", { modelContextWindow: 258_400 }, { contextWindow: 100_000 }, 258_400],
    ["the host's figure when Codex reports none", {}, { contextWindow: 100_000 }, 100_000],
    ["the model's usual one when nobody says", {}, {}, 272_000],
  ])("reports as the window %s", async (_name, tokenUsage, options, contextWindow) => {
    const onUsage = vi.fn();
    await runTurn(counted(tokenUsage), { model: "gpt-5.2", onUsage, ...options });
    expect(onUsage).toHaveBeenCalledWith(expect.objectContaining({ model: "gpt-5.2", contextWindow }));
  });
});

describe("Codex streamed text", () => {
  // A pooled connection carries other threads' turns, and an interrupted turn
  // can trail deltas after the next one starts.
  const FOREIGN = { threadId: "thread-9", turnId: "turn-9" };
  const STALE = { turnId: "turn-0" };

  it("streams agent message deltas for the active turn and ignores foreign ones", async () => {
    const onAssistantTextDelta = vi.fn();
    const onAssistantText = vi.fn();
    // Word boundaries arrive as leading spaces and paragraph breaks as
    // whitespace-only chunks — both must survive verbatim or streamed
    // words jam together.
    const chunks = ["Hel", "lo", " there", "\n\n", "friend"];
    await runTurn(
      (codex) => {
        for (const delta of chunks) codex.event("item/agentMessage/delta", { itemId: "m1", delta });
        codex.event("item/agentMessage/delta", { ...FOREIGN, itemId: "m9", delta: "other thread" });
        codex.event("item/agentMessage/delta", { ...STALE, itemId: "m0", delta: "stale turn" });
        codex.say("Hello there\n\nfriend");
      },
      { onAssistantTextDelta, onAssistantText },
    );
    expect(onAssistantTextDelta.mock.calls.map(([chunk]) => chunk)).toEqual(chunks);
    expect(onAssistantText).toHaveBeenCalledWith("Hello there\n\nfriend");
  });

  it("reports where each of the active turn's reasoning items starts and ends, though none carries text", async () => {
    const calls: string[] = [];
    const reasoning = { type: "reasoning", id: "reasoning-1", summary: [], content: [], text: "Hi" };
    const message = { type: "agentMessage", id: "message-1", text: "Hi" };
    await runTurn(
      (codex) => {
        codex.itemStarted(reasoning, STALE);
        codex.itemStarted(reasoning);
        codex.itemCompleted(reasoning);
        codex.itemStarted(message);
        codex.itemCompleted(message);
      },
      {
        onThinkingStart: () => calls.push("start"),
        onThinkingEnd: () => calls.push("end"),
        onAssistantText: (text) => calls.push(text),
      },
    );
    expect(calls).toEqual(["start", "end", "Hi"]);
  });

  it.each([
    ["never told of", "completed", false, []],
    ["left open", "completed", true, ["start", "end"]],
    ["left open", "failed", true, ["start"]],
  ] as const)(
    "reports no end of reasoning that was %s in a turn that %s, unless it had begun and the turn got past it",
    async (_what, status, started, expected) => {
      const calls: string[] = [];
      const reasoning = { type: "reasoning", id: "reasoning-1", summary: [], content: [] };
      await runTurn(
        (codex) => {
          if (started) codex.itemStarted(reasoning);
          codex.notify("turn/completed", {
            threadId: codex.threadId,
            turn: { id: codex.turnId, status, items: [reasoning], error: null },
          });
        },
        { onThinkingStart: () => calls.push("start"), onThinkingEnd: () => calls.push("end") },
      ).catch(() => {});
      expect(calls).toEqual(expected);
    },
  );

  it("streams reasoning summary and raw text deltas for the active turn and ignores foreign ones", async () => {
    const onThinkingDelta = vi.fn();
    await runTurn(
      (codex) => {
        codex.event("item/reasoning/summaryTextDelta", { itemId: "r1", delta: "Checking ", summaryIndex: 0 });
        codex.event("item/reasoning/textDelta", { itemId: "r2", delta: "details", contentIndex: 0 });
        codex.event("item/reasoning/summaryTextDelta", {
          ...FOREIGN,
          itemId: "r9",
          delta: "foreign thread",
          summaryIndex: 0,
        });
        codex.event("item/reasoning/textDelta", { ...STALE, itemId: "r0", delta: "stale turn", contentIndex: 0 });
      },
      { onThinkingDelta },
    );
    expect(onThinkingDelta.mock.calls.map(([chunk]) => chunk)).toEqual(["Checking ", "details"]);
  });
});
