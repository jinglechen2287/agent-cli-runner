import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OpencodeTurnError } from "../src/errors.js";
import { createOpencodeSession } from "../src/opencode/session.js";
import { opencodeSessionKey, opencodeSessions } from "../src/opencode/registry.js";
import { answer, FORK, fakeOpencode, SESSION, type FakeOpencode } from "./helpers/fake-opencode.js";
import { open, fleet } from "./helpers/opencode-session.js";

afterEach(() => {
  vi.useRealTimers();
});

/** A subagent's tool call. */
const READ = {
  sessionUpdate: "tool_call",
  toolCallId: "call_1",
  name: "read",
  title: "read",
  kind: "read",
  status: "in_progress",
  rawInput: {},
};

describe("OpenCode owned sessions", () => {
  it("opens a side fork read-only and deletes it on close", async () => {
    const { spawned, envs, spawnFn } = fleet({ onPrompt: answer("PINEAPPLE") });
    const session = await createOpencodeSession({
      cwd: "/tmp/project",
      spawnFn,
      env: {},
      forkSessionId: SESSION,
      permissionMode: "bypassPermissions",
    });
    expect(session.sessionId).toBe(FORK);
    expect(envs[0]!.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(JSON.parse(envs[0]!.OPENCODE_CONFIG_CONTENT!).policies[0]).toEqual({
      action: "tool.use",
      resource: "*",
      effect: "deny",
    });
    const sets = spawned[0]!
      .method("session/set_config_option")
      .map((message) => [message.params?.configId, message.params?.value]);
    expect(sets).toEqual([["mode", "plan"]]);
    await session.close();
    expect(spawned[0]!.method("session/delete")[0]?.params).toEqual({ sessionId: FORK });
  });

  it("refuses a fork answered with its source's id, and leaves the source alone", async () => {
    const opencode = fakeOpencode({
      onRequest(message, fake) {
        if (message.method !== "session/fork") return false;
        fake.respond(message.id, { sessionId: SESSION });
        return true;
      },
    });
    await expect(open(opencode, { forkSessionId: SESSION })).rejects.toMatchObject({ code: "fork_failed" });
    expect(opencode.method("session/delete")).toHaveLength(0);
  });

  it("deletes an ephemeral session through a fresh process when its own died", async () => {
    const { spawned, spawnFn } = fleet();
    const notes: string[] = [];
    const session = await createOpencodeSession({
      cwd: "/tmp/project",
      spawnFn,
      env: {},
      ephemeral: true,
      onDiagnostic: (note) => notes.push(note),
    });
    spawned[0]!.exit();
    await vi.waitFor(() => expect(spawned).toHaveLength(2));
    await vi.waitFor(() => expect(spawned[1]!.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION }));
    await session.close();
    expect(notes).toEqual([]);
  });

  it("retries a delete through a fresh process when its own dies mid-request", async () => {
    let first = true;
    const { spawned, spawnFn } = fleet({
      onRequest(message, fake) {
        if (message.method !== "session/delete" || !first) return false;
        first = false;
        fake.exit();
        return true;
      },
    });
    const session = await createOpencodeSession({ cwd: "/tmp/project", spawnFn, env: {}, ephemeral: true });
    await session.close();
    expect(spawned).toHaveLength(2);
    expect(spawned[1]!.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION });
  });

  it("deletes the session it opened when opening fails afterwards", async () => {
    const opencode = fakeOpencode();
    await expect(open(opencode, { ephemeral: true, model: "openai/gpt-9" })).rejects.toMatchObject({
      code: "model_unavailable",
    });
    expect(opencode.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION });
  });

  it("runs an isolated turn in a temp folder and fails it on any tool call", async () => {
    const opencode = fakeOpencode({
      onPrompt(_message, fake) {
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_1",
          name: "read",
          title: "read",
          kind: "read",
          status: "pending",
          rawInput: {},
        });
      },
    });
    const session = await open(opencode, { isolated: true });
    expect(session.cwd).not.toBe("/tmp/project");
    expect(existsSync(session.cwd)).toBe(true);
    await expect(session.runTurn({ prompt: "title" })).rejects.toMatchObject({ code: "tool_used" });
    expect(opencode.method("session/cancel")).toHaveLength(1);
    // Retired with the turn: nothing the process does after counts.
    expect(session.closed).toBe(true);
    await session.close();
    expect(existsSync(session.cwd)).toBe(false);
    expect(opencode.method("session/delete")).toHaveLength(1);
  });

  it("fails an isolated turn on a tool call without an id too", async () => {
    const { toolCallId: _id, ...nameless } = READ;
    const opencode = fakeOpencode({ onPrompt: (_message, fake) => fake.update(nameless) });
    const session = await open(opencode, { isolated: true });
    await expect(session.runTurn({ prompt: "title" })).rejects.toMatchObject({ code: "tool_used" });
    await session.close();
  });

  it.each([
    [
      "in a subagent's own update",
      (fake: FakeOpencode) => fake.childUpdate({ childSessionId: "ses_child", type: "update", update: READ }),
    ],
    [
      "in an update tagged as a subagent's",
      (fake: FakeOpencode) =>
        fake.update({
          ...READ,
          _meta: { "opencode/child-session": { id: "ses_child", parentID: SESSION, title: "look" } },
        }),
    ],
  ])("fails an isolated turn on a tool call that arrives %s", async (_where, send) => {
    const onToolUse = vi.fn();
    const onBackgroundAgentUpdate = vi.fn();
    const opencode = fakeOpencode({ onPrompt: (_message, fake) => send(fake) });
    const session = await open(opencode, { isolated: true });
    await expect(session.runTurn({ prompt: "title", onToolUse, onBackgroundAgentUpdate })).rejects.toMatchObject({
      code: "tool_used",
    });
    expect(onToolUse).not.toHaveBeenCalled();
    expect(onBackgroundAgentUpdate).not.toHaveBeenCalled();
    expect(session.closed).toBe(true);
    await session.close();
  });

  it("rejects options that cannot go together, and owned sessions OpenCode cannot delete", async () => {
    const opencode = fakeOpencode({ without: ["delete"] });
    await expect(open(opencode, { isolated: true, config: {} })).rejects.toThrow("cannot take config");
    await expect(open(opencode, { forkSessionId: "a", resumeSessionId: "b" })).rejects.toThrow("both resume and fork");
    await expect(
      open(opencode, { mcpServers: [{ type: "sse", name: "s", url: "https://x" } as never] }),
    ).rejects.toMatchObject({ code: "mcp_sse_unsupported" });
    await expect(open(opencode, { ephemeral: true })).rejects.toMatchObject({ code: "delete_unsupported" });
  });

  it("rejects config that can't be written as JSON", async () => {
    const config: Record<string, unknown> = {};
    config.self = config;
    await expect(open(fakeOpencode(), { config })).rejects.toMatchObject({
      name: "OpencodeTurnError",
      kind: "invalid_request",
    });
  });

  it("rejects a permission mode it doesn't know", async () => {
    await expect(open(fakeOpencode(), { permissionMode: "default" as never })).rejects.toMatchObject({
      name: "OpencodeTurnError",
      code: "mode_unavailable",
    });
  });

  it("rejects a timing option setTimeout cannot hold", async () => {
    await expect(open(fakeOpencode(), { subagentHoldMs: 2_147_483_648 })).rejects.toThrow("subagentHoldMs");
  });

  it("opens in an absolute folder", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode, { cwd: "project" });
    expect(opencode.method("session/new")[0]?.params?.cwd).toBe(resolve("project"));
    expect(session.cwd).toBe(resolve("project"));
    await session.close();
  });

  it("counts a turn on any handle open on a session as busy", async () => {
    const first = fakeOpencode({ onPrompt: () => {} });
    const running = await open(first);
    const turn = running.runTurn({ prompt: "busy" });
    turn.catch(() => {});
    const second = await open(fakeOpencode(), { resumeSessionId: SESSION });
    try {
      expect(opencodeSessions.busy(opencodeSessionKey(SESSION, {}))).toBe(true);
      await expect(second.runTurn({ prompt: "also" })).rejects.toMatchObject({ code: "session_busy" });
      await second.close();
      expect(opencodeSessions.busy(opencodeSessionKey(SESSION, {}))).toBe(true);
    } finally {
      await running.close();
    }
    expect(opencodeSessions.busy(opencodeSessionKey(SESSION, {}))).toBe(false);
  });

  it("is closed by the time close() tells a subagent's listener", async () => {
    const opencode = fakeOpencode({
      onPrompt(_message, fake) {
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_sub",
          name: "subagent",
          status: "pending",
          rawInput: {},
        });
        fake.childUpdate({ type: "status", status: "running" });
      },
    });
    const session = await open(opencode);
    const seen: Array<[string, boolean]> = [];
    const turn = session.runTurn({
      prompt: "delegate",
      onBackgroundAgentUpdate: (info) => seen.push([info.status, session.closed]),
    });
    turn.catch(() => {});
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await session.close();
    expect(seen).toEqual([
      ["running", false],
      ["interrupted", true],
    ]);
  });
});

describe("OpenCode session opening and failures", () => {
  it("resumes a session by id", async () => {
    const opencode = fakeOpencode({ onPrompt: answer("PINEAPPLE") });
    const session = await open(opencode, { resumeSessionId: "ses_old" });
    expect(session.sessionId).toBe("ses_old");
    expect(opencode.method("session/resume")[0]?.params).toMatchObject({
      sessionId: "ses_old",
      cwd: resolve("/tmp/project"),
      mcpServers: [],
    });
    await session.close();
  });

  it("refuses an OpenCode that is not 2.x", async () => {
    const opencode = fakeOpencode({ version: "1.19.6" });
    await expect(open(opencode)).rejects.toMatchObject({ kind: "unsupported", code: "unsupported_version" });
  });

  it("classifies a failed prompt and a stop reason other than end_turn", async () => {
    let call = 0;
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        call += 1;
        if (call === 1) fake.fail(message.id, { code: -32603, message: "Internal error: 429 Too Many Requests" });
        else fake.respond(message.id, { stopReason: "max_tokens" });
      },
    });
    const session = await open(opencode);
    await expect(session.runTurn({ prompt: "a" })).rejects.toMatchObject({ kind: "usage_limit", retryable: true });
    const stopped = session.runTurn({ prompt: "b" });
    await expect(stopped).rejects.toBeInstanceOf(OpencodeTurnError);
    await expect(stopped).rejects.toMatchObject({ stopReason: "max_tokens" });
    await session.close();
  });

  it("refuses images when OpenCode takes none", async () => {
    const opencode = fakeOpencode({ image: false });
    const session = await open(opencode);
    await expect(session.runTurn({ prompt: "a", imagePaths: ["/tmp/a.png"] })).rejects.toMatchObject({
      code: "images_unsupported",
    });
    await session.close();
  });

  it("fails the running turn when the process exits", async () => {
    const opencode = fakeOpencode();
    const session = await open(opencode);
    const turn = session.runTurn({ prompt: "a" });
    await vi.waitFor(() => expect(opencode.method("session/prompt")).toHaveLength(1));
    opencode.exit();
    await expect(turn).rejects.toThrow("exited");
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });
});
