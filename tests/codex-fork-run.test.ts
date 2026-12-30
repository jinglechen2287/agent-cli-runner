import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CODEX_FORK_CONFIG, runCodex } from "../src/index.js";
import { fakeCodex, FORK, turnInfo } from "./helpers/fake-codex.js";

const CONFIGURED = { config: { mcp_servers: { linear: { url: "https://mcp.example" }, probe: { command: "probe" } } } };

/** Written out, so that a change to what an isolated fork may do shows up here. */
const EVERYTHING_OFF = {
  web_search: "disabled",
  features: {
    multi_agent: false,
    multi_agent_v2: false,
    goals: false,
    shell_tool: false,
    unified_exec: false,
    apps: false,
    image_generation: false,
    view_image: false,
    sleep_tool: false,
    browser_use: false,
    computer_use: false,
  },
};

describe("isolated Codex forks", () => {
  const fork = { prompt: "what token?", cwd: "/tmp/project", isolated: true, forkSessionId: "parent-1" };

  it("forks the thread ephemerally, read-only and tool-less, and answers on the fork", async () => {
    const codex = fakeCodex({ configRead: CONFIGURED, onTurn: (server) => server.reply("ZEBRA-4471") });
    const result = await runCodex({ ...fork, model: "gpt-test", spawnFn: codex.spawnFn });

    expect(codex.params("config/read")).toEqual({ cwd: resolve("/tmp/project") });
    expect(codex.params("thread/fork")).toEqual({
      threadId: "parent-1",
      cwd: resolve("/tmp/project"),
      model: "gpt-test",
      ephemeral: true,
      excludeTurns: true,
      sandbox: "read-only",
      approvalPolicy: "never",
      experimentalRawEvents: true,
      // Every configured MCP server is switched off by name: an empty table
      // would merge with the user's config and leave them all running.
      config: {
        ...EVERYTHING_OFF,
        mcp_servers: { linear: { enabled: false }, probe: { enabled: false } },
      },
    });
    expect(codex.params("turn/start")).toMatchObject({ threadId: FORK });
    expect(result).toMatchObject({ text: "ZEBRA-4471", exitCode: 0, sessionId: FORK });
  });

  it("interrupts and rejects a fork that starts a tool", async () => {
    const codex = fakeCodex({
      onTurn: (server) =>
        server.itemStarted({ type: "commandExecution", id: "command-1", command: "ls", status: "inProgress" }),
    });
    await expect(runCodex({ ...fork, spawnFn: codex.spawnFn })).rejects.toThrow(/Bash/);
    expect(codex.params("turn/interrupt")).toEqual({ threadId: FORK, turnId: "turn-1" });
  });

  it.each([
    ["starts", "itemStarted", "inProgress"],
    ["reports only the end of", "itemCompleted", "completed"],
  ] as const)(
    "interrupts and rejects a fork that %s an item beyond a message or reasoning",
    async (_name, report, status) => {
      for (const item of [
        {
          type: "collabAgentToolCall",
          id: "agent-1",
          tool: "spawnAgent",
          receiverThreadIds: ["a"],
          agentsStates: { a: { status: "running" } },
        },
        { type: "commandExecution", id: "command-1", command: "ls" },
        { type: "somethingNew", id: "new-1" },
      ]) {
        const told: string[] = [];
        const codex = fakeCodex({
          onTurn(server) {
            server[report]({ ...item, status });
            server.reply("Done");
          },
        });
        const run = runCodex({
          ...fork,
          spawnFn: codex.spawnFn,
          onToolUse: ({ name }) => told.push(name),
          onToolResult: ({ callId }) => told.push(callId),
          onBackgroundAgentUpdate: ({ id }) => told.push(id),
        });
        await expect(run).rejects.toMatchObject({ name: "CodexTurnError" });
        expect(codex.methods).toContain("turn/interrupt");
        expect(told).toEqual([]);
      }
    },
  );

  it.each([
    ["the answer to its start", { status: "completed", answered: true }],
    ["the answer to a start that goes on", { status: "inProgress", answered: true }],
    ["the end of the turn", { status: "inProgress", answered: false }],
  ])("rejects a fork whose tool only %s lists, though it answered", async (_name, { status, answered }) => {
    const command = { type: "commandExecution", id: "command-1", command: "ls", status: "completed" };
    const told: string[] = [];
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "turn/start") return false;
        server.respond(message.id, { turn: { ...turnInfo(server.turnId, status), items: answered ? [command] : [] } });
        server.say("Done");
        server.notify("turn/completed", {
          threadId: server.threadId,
          turn: { ...turnInfo(server.turnId), items: answered ? [] : [command] },
        });
        return true;
      },
    });
    await expect(
      runCodex({ ...fork, spawnFn: codex.spawnFn, onToolUse: ({ name }) => told.push(name) }),
    ).rejects.toMatchObject({ name: "CodexTurnError", message: expect.stringContaining("Bash") });
    expect(told).toEqual([]);
  });

  it("forks nothing when the config the fork must switch off can't be read", async () => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "config/read") return false;
        server.fail(message.id, { code: -32603, message: "config unreadable" });
        return true;
      },
    });
    await expect(runCodex({ ...fork, spawnFn: codex.spawnFn })).rejects.toThrow(/config unreadable/);
    expect(codex.methods).toEqual(["initialize", "initialized", "config/read"]);
  });

  it.each([
    null,
    {},
    { config: null },
    { config: [] },
    { config: { mcp_servers: null } },
    { config: { mcp_servers: ["linear"] } },
    { config: { mcp_servers: "linear" } },
  ])("forks nothing when the config answered is malformed: %j", async (configRead) => {
    const codex = fakeCodex({ configRead });
    await expect(runCodex({ ...fork, spawnFn: codex.spawnFn })).rejects.toMatchObject({ name: "CodexTurnError" });
    expect(codex.methods).toEqual(["initialize", "initialized", "config/read"]);
  });

  it("takes a config without MCP servers as having none", async () => {
    const codex = fakeCodex({ configRead: { config: { model: null } }, onTurn: (server) => server.reply("ok") });
    await runCodex({ ...fork, spawnFn: codex.spawnFn });
    expect(codex.params("thread/fork")?.config).toEqual({ ...EVERYTHING_OFF, mcp_servers: {} });
  });

  it("refuses a change to the config every isolated fork shares", () => {
    const features: Record<string, boolean> = CODEX_FORK_CONFIG.features;
    expect(() => {
      features.shell_tool = true;
    }).toThrow(TypeError);
    expect(CODEX_FORK_CONFIG).toEqual(EVERYTHING_OFF);
  });
});

describe.each([
  ["isolated", { isolated: true }],
  ["guarded", {}],
])("%s Codex forks", (_name, options) => {
  it.each([
    ["the thread it was to copy", { id: "parent-1" }],
    ["no thread", {}],
  ])("start no turn when the fork answers with %s", async (_answer, thread) => {
    const codex = fakeCodex({
      onRequest(message, server) {
        if (message.method !== "thread/fork") return false;
        server.respond(message.id, { thread });
        return true;
      },
      onTurn: (server) => server.reply("on the wrong thread"),
    });
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp/project", forkSessionId: "parent-1", ...options, spawnFn: codex.spawnFn }),
    ).rejects.toMatchObject({ name: "CodexTurnError", code: "fork_failed" });
    expect(codex.methods).not.toContain("turn/start");
  });
});

describe("guarded Codex forks", () => {
  const fork = {
    prompt: "what's the first line of notes.txt?",
    cwd: "/tmp/project",
    forkSessionId: "parent-1",
    sandboxPolicy: { type: "readOnly", networkAccess: true },
  } as const;

  it("forks with the caller's sandbox, leaving its tools on", async () => {
    const codex = fakeCodex({
      onTurn(server) {
        const command = {
          type: "commandExecution",
          id: "command-1",
          command: "head -1 notes.txt",
          cwd: "/tmp/project",
        };
        server.itemStarted({ ...command, status: "inProgress" });
        server.itemCompleted({ ...command, status: "completed", aggregatedOutput: "first line", exitCode: 0 });
        server.reply("first line");
      },
    });
    const result = await runCodex({
      ...fork,
      model: "gpt-test",
      appendSystemPrompt: "answer once",
      spawnFn: codex.spawnFn,
    });

    expect(codex.params("thread/fork")).toEqual({
      threadId: "parent-1",
      cwd: resolve("/tmp/project"),
      model: "gpt-test",
      developerInstructions: "answer once",
      ephemeral: true,
      excludeTurns: true,
      sandbox: "read-only",
      approvalPolicy: "never",
      experimentalRawEvents: true,
    });
    expect(codex.params("turn/start")).toMatchObject({
      threadId: FORK,
      sandboxPolicy: { type: "readOnly", networkAccess: true },
    });
    expect(result).toMatchObject({ text: "first line", exitCode: 0 });
  });

  it("sends the fork's config on thread/fork", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.endTurn() });
    const forkConfig = { mcp_servers: { tools: { url: "http://127.0.0.1:1/mcp" } } };
    await runCodex({ ...fork, forkConfig, spawnFn: codex.spawnFn });
    expect(codex.params("thread/fork")).toMatchObject({
      threadId: "parent-1",
      sandbox: "read-only",
      config: forkConfig,
    });
  });
});
