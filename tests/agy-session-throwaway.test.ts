import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { agySessionKey, agySessions } from "../src/agy/registry.js";
import { AbortError, AgyTurnError } from "../src/index.js";
import { writeLaunchMessage, writeSubagent } from "./helpers/agy-brain.js";
import { dataRoot, home, makeConversationDb, methods, open, PROJECT } from "./helpers/agy-session.js";
import { answer, configOptions, fakeAgy, FORK, SESSION, tick } from "./helpers/fake-agy.js";

/** `parent` launched `child`, as both their records say. */
function launched(root: string, parent: string, child: string): void {
  writeSubagent(root, parent, child);
  writeLaunchMessage(root, parent, child, `call-${child}`);
}

describe("an ordinary session", () => {
  it("keeps its files when it closes", async () => {
    const dir = home();
    makeConversationDb(dir);
    const session = await open(fakeAgy(), { env: { HOME: dir } });
    await session.close();
    expect(readdirSync(join(dataRoot(dir), "conversations"))).toEqual([`${SESSION}.db`]);
  });
});

describe("isolated runs", () => {
  it("runs in a fresh temp cwd in default mode and leaves nothing behind", async () => {
    const dir = home();
    const root = dataRoot(dir);
    for (const sub of ["conversations", "annotations", join("brain", SESSION)])
      mkdirSync(join(root, sub), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    writeFileSync(join(root, "annotations", `${SESSION}.pbtxt`), "");
    writeFileSync(join(root, "conversations", "other.db"), "");
    mkdirSync(join(dir, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(dir, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { x: { command: "x" } } }),
    );
    const agy = fakeAgy({ onPrompt: answer("A title") });
    const session = await open(agy, { isolated: true, env: { HOME: dir } });
    const cwd = session.cwd;
    expect(cwd).not.toBe(PROJECT);
    expect(cwd).toContain("agent-cli-runner-agy-");
    expect(agy.requests.find((message) => message.method === "session/new")?.params?.cwd).toBe(cwd);
    expect((await session.runTurn({ prompt: "Title this" })).text).toBe("A title");
    await session.close();
    expect(existsSync(cwd)).toBe(false);
    expect(readdirSync(join(root, "conversations"))).toEqual(["other.db"]);
    expect(existsSync(join(root, "brain", SESSION))).toBe(false);
    expect(existsSync(join(root, "annotations", `${SESSION}.pbtxt`))).toBe(false);
  });

  it("removes the session's files when opening fails after agy created it", async () => {
    const dir = home();
    const root = dataRoot(dir);
    mkdirSync(join(root, "conversations"), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    const agy = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option") return false;
        fake.fail(message.id, { code: -32603, message: "no" });
        return true;
      },
    });
    await expect(open(agy, { isolated: true, model: "claude-sonnet-4-6", env: { HOME: dir } })).rejects.toMatchObject({
      name: "AgyTurnError",
      kind: "provider_error",
      code: -32603,
    });
    expect(readdirSync(join(root, "conversations"))).toEqual([]);
  });

  it("fails on any tool call and cancels agy", async () => {
    const agy = fakeAgy({
      onPrompt(_message, fake) {
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_1",
          name: "list_dir",
          kind: "read",
          status: "in_progress",
        });
      },
    });
    const session = await open(agy, { isolated: true });
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({ name: "AgyTurnError", code: "tool_used" });
    expect(methods(agy)).toContain("session/cancel");
  });

  it("cannot be combined with resume, MCP servers, a mode or skipped permissions", async () => {
    for (const extra of [
      { resumeSessionId: "s" },
      { mcpServers: [{ name: "x", command: "x" }] },
      { mode: "plan" },
      { dangerouslySkipPermissions: true },
    ]) {
      await expect(open(fakeAgy(), { isolated: true, ...extra })).rejects.toMatchObject({
        name: "AgyTurnError",
        kind: "invalid_request",
        code: "invalid_options",
      });
    }
  });
});

describe("ephemeral sessions", () => {
  it("keep their cwd and tools, and delete the session's files on close", async () => {
    const dir = home();
    const root = dataRoot(dir);
    for (const sub of ["conversations", "annotations", join("brain", SESSION)])
      mkdirSync(join(root, sub), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    writeFileSync(join(root, "annotations", `${SESSION}.pbtxt`), "");
    writeFileSync(join(root, "conversations", "other.db"), "");
    const agy = fakeAgy({
      onPrompt(_message, fake) {
        fake.update({
          sessionUpdate: "tool_call",
          toolCallId: "call_1",
          name: "list_dir",
          kind: "read",
          status: "completed",
        });
        return answer("Seen")(_message, fake);
      },
    });
    const session = await open(agy, { ephemeral: true, env: { HOME: dir } });
    expect(session.cwd).toBe(PROJECT);
    expect((await session.runTurn({ prompt: "Look around" })).text).toBe("Seen");
    await session.close();
    expect(readdirSync(join(root, "conversations"))).toEqual(["other.db"]);
    expect(existsSync(join(root, "brain", SESSION))).toBe(false);
    expect(existsSync(join(root, "annotations", `${SESSION}.pbtxt`))).toBe(false);
  });

  it("delete the files of the subagents the session launched, and theirs", async () => {
    const dir = home();
    const root = dataRoot(dir);
    mkdirSync(join(root, "conversations"), { recursive: true });
    for (const id of [SESSION, "child-1", "grandchild-1", "other"]) {
      mkdirSync(join(root, "brain", id), { recursive: true });
      writeFileSync(join(root, "conversations", `${id}.db`), "");
    }
    launched(root, SESSION, "child-1");
    launched(root, "child-1", "grandchild-1");
    const session = await open(fakeAgy(), { ephemeral: true, env: { HOME: dir } });
    await session.close();
    expect(readdirSync(join(root, "conversations"))).toEqual(["other.db"]);
    expect(readdirSync(join(root, "brain"))).toEqual(["other"]);
  });

  it("delete every subagent's files, however many the session launched", async () => {
    const dir = home();
    const root = dataRoot(dir);
    mkdirSync(join(root, "conversations"), { recursive: true });
    const children = Array.from({ length: 300 }, (_, index) => `child-${index}`);
    for (const id of [SESSION, ...children]) writeFileSync(join(root, "conversations", `${id}.db`), "");
    for (const child of children) launched(root, SESSION, child);
    const session = await open(fakeAgy(), { ephemeral: true, env: { HOME: dir } });
    await session.close();
    expect(readdirSync(join(root, "conversations"))).toEqual([]);
    // Hundreds of files take a busy disk a while.
  }, 30_000);

  it("keep a conversation their records name that shows no launch, or that is open elsewhere, and say so", async () => {
    const dir = home();
    const root = dataRoot(dir);
    mkdirSync(join(root, "conversations"), { recursive: true });
    for (const id of [SESSION, "unrelated", "busy"]) writeFileSync(join(root, "conversations", `${id}.db`), "");
    writeSubagent(root, SESSION, "unrelated");
    launched(root, SESSION, "busy");
    const release = await agySessions.reserve(agySessionKey(root, "busy"), "copy");
    const notes: string[] = [];
    const session = await open(fakeAgy(), {
      ephemeral: true,
      env: { HOME: dir },
      onDiagnostic: (note) => notes.push(note),
    });
    await session.close();
    release();
    expect(readdirSync(join(root, "conversations")).sort()).toEqual(["busy.db", "unrelated.db"]);
    expect(notes.filter((note) => note.includes("unrelated") || note.includes("busy"))).toHaveLength(2);
  });

  it("delete their files when agy exits by itself", async () => {
    const dir = home();
    const root = dataRoot(dir);
    mkdirSync(join(root, "conversations"), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    const agy = fakeAgy();
    await open(agy, { ephemeral: true, env: { HOME: dir } });
    agy.exit();
    await vi.waitFor(() => expect(readdirSync(join(root, "conversations"))).toEqual([]));
  });

  it("delete the session's files when opening fails after agy created it", async () => {
    const dir = home();
    const root = dataRoot(dir);
    mkdirSync(join(root, "conversations"), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    const agy = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option") return false;
        fake.fail(message.id, { code: -32603, message: "no" });
        return true;
      },
    });
    await expect(open(agy, { ephemeral: true, model: "claude-sonnet-4-6", env: { HOME: dir } })).rejects.toMatchObject({
      name: "AgyTurnError",
      kind: "provider_error",
      code: -32603,
    });
    expect(readdirSync(join(root, "conversations"))).toEqual([]);
  });

  it("cannot resume a session", async () => {
    await expect(open(fakeAgy(), { ephemeral: true, resumeSessionId: "s" })).rejects.toMatchObject({
      name: "AgyTurnError",
      kind: "invalid_request",
      code: "invalid_options",
    });
  });
});

describe("forked sessions", () => {
  /** agy's data folder with the source conversation, a subagent it launched, and the copy, whose records name that subagent too. */
  function sourceAndCopy() {
    const dir = home();
    const root = dataRoot(dir);
    mkdirSync(join(root, "conversations"), { recursive: true });
    for (const id of [SESSION, "child-1", FORK]) {
      mkdirSync(join(root, "brain", id), { recursive: true });
      writeFileSync(join(root, "conversations", `${id}.db`), "");
    }
    writeSubagent(root, SESSION, "child-1");
    writeSubagent(root, FORK, "child-1");
    return { env: { HOME: dir }, kept: () => readdirSync(join(root, "conversations")).sort() };
  }
  const SOURCE_FILES = [`${SESSION}.db`, "child-1.db"].sort();
  const ALL_FILES = [...SOURCE_FILES, `${FORK}.db`].sort();

  it("open a copy of the source, run on it, and delete only the copy's own files on close", async () => {
    const { env, kept } = sourceAndCopy();
    const agy = fakeAgy({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Blue." } }, FORK);
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { forkSessionId: SESSION, appendSystemPrompt: "Be brief.", env });
    expect(session.sessionId).toBe(FORK);
    expect(agy.requests.find(({ method }) => method === "session/fork")?.params).toMatchObject({
      sessionId: SESSION,
      cwd: PROJECT,
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: "Be brief." } } },
    });
    expect((await session.runTurn({ prompt: "Which colour?" })).text).toBe("Blue.");
    expect(agy.prompts()[0]?.params).toMatchObject({ sessionId: FORK });
    await session.close();
    expect(kept()).toEqual(SOURCE_FILES);
  });

  it("delete only the copy's own files when opening fails after agy made it", async () => {
    const { env, kept } = sourceAndCopy();
    const agy = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option") return false;
        fake.fail(message.id, { code: -32603, message: "no" });
        return true;
      },
    });
    await expect(open(agy, { forkSessionId: SESSION, model: "claude-sonnet-4-6", env })).rejects.toMatchObject({
      name: "AgyTurnError",
      kind: "provider_error",
      code: -32603,
    });
    expect(kept()).toEqual(SOURCE_FILES);
  });

  it("delete a copy agy names after the open was aborted", async () => {
    const { env, kept } = sourceAndCopy();
    const controller = new AbortController();
    const agy = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/fork") return false;
        void tick()
          .then(() => {
            controller.abort();
            return tick();
          })
          .then(() => fake.respond(message.id, { sessionId: FORK, configOptions: configOptions() }));
        return true;
      },
    });
    await expect(open(agy, { forkSessionId: SESSION, signal: controller.signal, env })).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(kept()).toEqual(SOURCE_FILES);
  });

  it.each([
    ["the source's own id", SESSION],
    ["the source's id in another case", SESSION.toUpperCase()],
    ["an id that is a path", "../other"],
    ["no string", 7],
    ["nothing", undefined],
  ])("refuse a copy named by %s, and delete nothing", async (_name, forkId) => {
    const { env, kept } = sourceAndCopy();
    await expect(open(fakeAgy({ forkId }), { forkSessionId: SESSION, env })).rejects.toBeInstanceOf(AgyTurnError);
    expect(kept()).toEqual(ALL_FILES);
  });

  it("need an agy that can fork", async () => {
    await expect(open(fakeAgy({ fork: false }), { forkSessionId: SESSION })).rejects.toMatchObject({
      kind: "unsupported",
      code: "fork_unsupported",
    });
  });

  it("cannot also resume or be isolated", async () => {
    for (const extra of [{ resumeSessionId: "s" }, { isolated: true }]) {
      await expect(open(fakeAgy(), { forkSessionId: SESSION, ...extra })).rejects.toMatchObject({
        name: "AgyTurnError",
        kind: "invalid_request",
        code: "invalid_options",
      });
    }
  });
});
