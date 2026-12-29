import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AbortError,
  AgyAuthError,
  AgyTurnError,
  createAgySession,
  ProviderTurnError,
  SteerRejectedError,
  TimeoutError,
  type AgyPermissionRequest,
  type BackgroundAgentInfo,
  type CreateAgySessionOptions,
} from "../src/index.js";
import type { AgyStepReader } from "../src/agy-outcome.js";
import { answer, configOptions, fakeAgy, FORK, SESSION, tick, type FakeAgy, type FakeAgyOptions } from "./helpers/fake-agy.js";
import { writeCancelNotice, writeFollowUpMessage, writeLaunchMessage, writeReport, writeSubagent } from "./helpers/agy-brain.js";
import type { RpcMessage } from "./helpers/fake-child.js";

const homes: string[] = [];
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-home-"));
  homes.push(dir);
  return dir;
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function open(agy: FakeAgy, options: Partial<CreateAgySessionOptions> = {}) {
  return createAgySession({
    cwd: "/tmp/project",
    spawnFn: agy.spawnFn,
    env: { HOME: home() },
    stepReader: null,
    replyQuietMs: 30,
    ...options,
  });
}

/** Moves the faked clock on a step at a time until `done`, giving the session real time between steps for the file reads it makes to see where its subagents stand. A fixed number of steps would run out on a slow disk before the reads finish; this waits for the outcome, up to 10 s of real time. */
async function advanceUntil(done: () => boolean, stepMs = 50): Promise<void> {
  await vi.waitFor(async () => {
    if (!done()) await vi.advanceTimersByTimeAsync(stepMs);
    expect(done()).toBe(true);
  }, { timeout: ADVANCE_UNTIL_MS, interval: 20 });
}

const ADVANCE_UNTIL_MS = 10_000;
/** The timeout of a test that calls `advanceUntil`: past its wait, so on a hang the helper gives up inside its own test, and doesn't run on into the next one, moving its clock. */
const ADVANCING_TEST_MS = ADVANCE_UNTIL_MS + 10_000;

function setup(options: FakeAgyOptions = {}) {
  return fakeAgy(options);
}

const methods = (agy: FakeAgy) => agy.requests.map((message) => message.method).filter(Boolean);

describe("opening an agy session", () => {
  it("initializes with protocol 2, signs in, and answers a turn with usage", async () => {
    const agy = setup({ onPrompt: answer("hello", 10051) });
    const session = await open(agy);
    const usage: unknown[] = [];
    const result = await session.runTurn({ prompt: "hi", onUsage: (snapshot) => usage.push(snapshot) });

    const initialize = agy.requests.find((message) => message.method === "initialize")!;
    expect(initialize).toMatchObject({
      jsonrpc: "2.0",
      params: {
        protocolVersion: 2,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { notices: {}, compaction: {} } },
        clientInfo: { name: "agent-cli-runner" },
      },
    });
    expect(methods(agy).slice(0, 3)).toEqual(["initialize", "authenticate", "session/new"]);
    expect(agy.requests.find((message) => message.method === "authenticate")?.params).toEqual({ methodId: "oauth-personal" });
    expect(result).toEqual({
      text: "hello",
      exitCode: 0,
      sessionId: SESSION,
      usage: {
        contextTokens: 10051, inputTokens: 10, cachedInputTokens: 3, outputTokens: 5,
        model: "gemini-3.8-flash", contextWindow: 1_048_576,
      },
    });
    expect(usage.at(-1)).toEqual(result.usage);
    await session.close();
    expect(session.closed).toBe(true);
    expect(methods(agy)).toContain("session/close");
  });

  it("turns agy's sign-in link into AgyAuthError and closes the process", async () => {
    const agy = setup({
      onRequest(message, fake) {
        if (message.method !== "authenticate") return false;
        fake.child.stdout.write("Open the following link to authenticate the ACP server: https://accounts.example/auth?x=1\n");
        return true;
      },
    });
    const error = await open(agy).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgyAuthError);
    expect(error).toBeInstanceOf(ProviderTurnError);
    expect(error).toMatchObject({ provider: "agy", kind: "auth_required", url: "https://accounts.example/auth?x=1" });
    expect(agy.child.kill).toHaveBeenCalled();
  });

  it("maps -32000 at startup to AgyAuthError", async () => {
    const agy = setup({
      onRequest(message, fake) {
        if (message.method !== "authenticate") return false;
        fake.fail(message.id, { code: -32000, message: "Authentication required" });
        return true;
      },
    });
    await expect(open(agy)).rejects.toMatchObject({ name: "AgyAuthError", code: -32000 });
  });

  it("maps agy's no-browser answer to authenticate to AgyAuthError, and keeps other internal errors as they are", async () => {
    const failWith = (error: { code: number; message: string }) => setup({
      onRequest(message, fake) {
        if (message.method !== "authenticate") return false;
        fake.fail(message.id, error);
        return true;
      },
    });
    const noBrowser = failWith({ code: -32603, message: "No browser is available here (SSH session). Run `agy` to sign in." });
    await expect(open(noBrowser)).rejects.toMatchObject({ name: "AgyAuthError", kind: "auth_required", code: -32603 });
    const other = failWith({ code: -32603, message: "Internal error" });
    await expect(open(other)).rejects.toMatchObject({ name: "AgyTurnError", code: -32603 });
  });

  it("refuses an agy older than 1.5.0", async () => {
    const agy = setup({ version: "1.4.9" });
    await expect(open(agy)).rejects.toMatchObject({ name: "AgyTurnError", kind: "unsupported", code: "unsupported_version" });
    expect(agy.child.kill).toHaveBeenCalled();
  });

  it("asks agy to give the model a server's tools directly, as it opens, resumes or forks, from the version that would hold them back", async () => {
    const mcpServers = [{ type: "http" as const, name: "host_app", url: "http://127.0.0.1:1/a" }, { type: "http" as const, name: "other", url: "http://127.0.0.1:1/b" }];
    const sent = async (version: string, options: Partial<CreateAgySessionOptions>) => {
      const agy = setup({ version });
      await (await open(agy, { mcpServers, ...options })).close();
      return agy.requests.find((message) => /^session\/(new|resume|fork)$/.test(message.method ?? ""))?.params?._meta;
    };
    const eagerMcpServers = ["host_app", "not one of them"];
    for (const how of [{}, { resumeSessionId: SESSION }, { forkSessionId: SESSION }]) {
      expect(await sent("1.5.26", { eagerMcpServers, ...how })).toEqual({ antigravity: { eagerMcpServers: ["host_app"] } });
    }
    expect(await sent("1.6.5", { eagerMcpServers, appendSystemPrompt: "Be brief." })).toEqual({ antigravity: { systemPrompt: { append: "Be brief." }, eagerMcpServers: ["host_app"] } });
    expect(await sent("1.6.5", {})).toBeUndefined();
    // It always gives them directly.
    expect(await sent("1.5.25", { eagerMcpServers })).toBeUndefined();
  });

  it("reports a direct call as any other of the server's tools, with agy's word on it as its summary", async () => {
    const setupCall = () => setup({
      version: "1.6.5",
      onPrompt: (message, fake) => {
        const tool = { toolCallId: "t1", name: "mcp_host_app_open_door", kind: "other", title: "Run mcp_host_app_open_door", rawInput: { door: "attic", toolSummary: "Open attic door" } };
        fake.update({ sessionUpdate: "tool_call", ...tool, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...tool, status: "completed", rawOutput: "opened" });
        answer("done")(message, fake);
      },
    });
    const used = async (servers: string[]) => {
      const mcpServers = servers.map((name) => ({ type: "http" as const, name, url: `http://127.0.0.1:1/${name}` }));
      const session = await open(setupCall(), { mcpServers, eagerMcpServers: ["host"] });
      const uses: unknown[] = [];
      const results: unknown[] = [];
      await session.runTurn({ prompt: "go", onToolUse: (use) => uses.push(use), onToolResult: (result) => results.push(result) });
      expect(results).toMatchObject([{ callId: "t1" }]);
      await session.close();
      return uses;
    };
    expect(await used(["host_app"])).toEqual([{ callId: "t1", name: "mcp__host_app__open_door", summary: "Open attic door", input: { door: "attic" } }]);
    expect(await used(["host"])).toMatchObject([{ name: "mcp__host__app_open_door" }]);
    // It could be either's, and a host may allow one server what it doesn't the other.
    expect(await used(["host", "host_app"])).toMatchObject([{ name: "mcp_host_app_open_door" }]);
  });

  it("sends the appended system prompt in _meta when agy offers it, and in the prompt otherwise", async () => {
    const withMeta = setup({ onPrompt: answer("ok") });
    const a = await open(withMeta, { appendSystemPrompt: "Be brief." });
    await a.runTurn({ prompt: "hi" });
    expect(withMeta.requests.find((message) => message.method === "session/new")?.params).toMatchObject({
      _meta: { antigravity: { systemPrompt: { append: "Be brief." } } },
    });
    expect(withMeta.prompts()[0]?.params?.prompt).toEqual([{ type: "text", text: "hi" }]);
    await a.close();

    const without = setup({ appendCapability: false, onPrompt: answer("ok") });
    const b = await open(without, { appendSystemPrompt: "Be brief." });
    await b.runTurn({ prompt: "hi" });
    expect(without.requests.find((message) => message.method === "session/new")?.params).not.toHaveProperty("_meta");
    expect(without.prompts()[0]?.params?.prompt).toEqual([{ type: "text", text: "Be brief.\n\nhi" }]);
    // A slash command only works at the start of the prompt.
    await b.runTurn({ prompt: "/plan tidy up" });
    await b.compact({ instructions: "keep notes" });
    expect(without.prompts().slice(1).map((message) => message.params?.prompt)).toEqual([
      [{ type: "text", text: "/plan tidy up" }],
      [{ type: "text", text: "/compact keep notes" }],
    ]);
    await b.close();
  });

  it("rejects a failed resume instead of opening a new session", async () => {
    const agy = setup({
      onRequest(message, fake) {
        if (message.method !== "session/resume") return false;
        fake.fail(message.id, { code: -32602, message: "Session not found" });
        return true;
      },
    });
    const error = await open(agy, { resumeSessionId: "gone-1" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgyTurnError);
    expect(error).toMatchObject({ code: -32602 });
    expect(methods(agy)).not.toContain("session/new");
    expect(agy.child.kill).toHaveBeenCalled();

    const signedOut = setup({
      onRequest(message, fake) {
        if (message.method !== "session/resume") return false;
        fake.fail(message.id, { code: -32000, message: "Authentication required" });
        return true;
      },
    });
    await expect(open(signedOut, { resumeSessionId: "s-1" })).rejects.toBeInstanceOf(AgyAuthError);
  });

  it("sends mcpServers in ACP's shape", async () => {
    const agy = setup();
    const session = await open(agy, {
      mcpServers: [
        { name: "x", command: "node", args: ["s.js"], env: { A: "1" } },
        { type: "http", name: "h", url: "https://mcp.example", headers: { Authorization: "Bearer t" } },
      ],
    });
    expect(agy.requests.find((message) => message.method === "session/new")?.params?.mcpServers).toEqual([
      { name: "x", command: "node", args: ["s.js"], env: [{ name: "A", value: "1" }] },
      { type: "http", name: "h", url: "https://mcp.example", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ]);
    await session.close();
  });
});

describe("model, effort and mode", () => {
  const setOptions = (agy: FakeAgy) => agy.requests
    .filter((message) => message.method === "session/set_config_option")
    .map((message) => [message.params?.configId, message.params?.value]);

  it("returns to the session's settings on a turn without overrides", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy, { mode: "default", model: "gemini-3.8-flash" });
    expect(setOptions(agy)).toEqual([]);
    await session.runTurn({ prompt: "one", mode: "auto", model: "claude-sonnet-4-6" });
    expect(setOptions(agy)).toEqual([["mode", "auto"], ["model", "claude-sonnet-4-6"]]);
    await session.runTurn({ prompt: "two" });
    expect(setOptions(agy).slice(2)).toEqual([["mode", "default"], ["model", "gemini-3.8-flash"]]);
    await session.close();
  });

  it("returns to agy's own settings when the session was opened without any", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "one", mode: "plan", effort: "low" });
    await session.runTurn({ prompt: "two", model: "claude-sonnet-4-6" });
    await session.runTurn({ prompt: "three" });
    expect(setOptions(agy)).toEqual([
      ["mode", "plan"], ["thought_level", "low"],
      ["mode", "default"], ["model", "claude-sonnet-4-6"],
      ["model", "gemini-3.8-flash"],
    ]);
    await session.close();
  });

  it("takes the model id default as the model agy opened with", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy, { model: "claude-sonnet-4-6" });
    await session.runTurn({ prompt: "x", model: "default" });
    expect(setOptions(agy)).toEqual([["model", "claude-sonnet-4-6"], ["model", "gemini-3.8-flash"]]);
    await session.close();
  });

  it("forgets a sent model once agy reports another one", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "x", model: "gemini-3.8-flash-high" });
    agy.update({ sessionUpdate: "config_option_update", configOptions: configOptions({ model: "claude-sonnet-4-6" }) });
    await tick();
    await session.runTurn({ prompt: "y", model: "gemini-3.8-flash-high" });
    expect(setOptions(agy)).toEqual([["model", "gemini-3.8-flash-high"], ["model", "gemini-3.8-flash-high"]]);
    await session.close();
  });

  it("starts the next turn only after an aborted turn's setting request answers", async () => {
    const held: RpcMessage[] = [];
    const agy = setup({
      onPrompt: answer("ok"),
      onRequest: (message) => {
        if (message.method !== "session/set_config_option" || held.length > 0) return false;
        held.push(message);
        return true;
      },
    });
    const session = await open(agy);
    const controller = new AbortController();
    const first = session.runTurn({ prompt: "x", model: "claude-sonnet-4-6", signal: controller.signal });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    controller.abort();
    await expect(first).rejects.toBeInstanceOf(AbortError);
    const second = session.runTurn({ prompt: "y" });
    await tick();
    agy.respond(held[0]!.id, { configOptions: configOptions({ model: "claude-sonnet-4-6" }) });
    expect((await second).text).toBe("ok");
    expect(agy.prompts()).toHaveLength(1);
    // The second turn put agy's own model back before it prompted.
    const order = agy.requests.filter((message) => message.method === "session/set_config_option" || message.method === "session/prompt")
      .map((message) => message.method === "session/prompt" ? "prompt" : message.params?.value);
    expect(order).toEqual(["claude-sonnet-4-6", "gemini-3.8-flash", "prompt"]);
    await session.close();
  });

  it("rejects an unlisted model, sends a legacy id as-is, and checks efforts", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy);
    await expect(session.runTurn({ prompt: "x", model: "nope" })).rejects.toMatchObject({
      name: "AgyTurnError", kind: "invalid_request", code: "model_unavailable",
    });
    await session.runTurn({ prompt: "x", model: "gemini-3.8-flash-high" });
    expect(setOptions(agy)).toContainEqual(["model", "gemini-3.8-flash-high"]);
    const error = await session.runTurn({ prompt: "x", effort: "max" }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: "invalid_request", code: "effort_unavailable" });
    expect((error as Error).message).toContain("low, medium, high");
    await session.runTurn({ prompt: "x", effort: "low" });
    expect(setOptions(agy)).toContainEqual(["thought_level", "low"]);
    await session.close();
  });

  it("ignores an effort for a model without thinking levels", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "x", model: "claude-sonnet-4-6", effort: "high" });
    expect(setOptions(agy)).toEqual([["model", "claude-sonnet-4-6"]]);
    await session.close();
  });

  it("rejects a mode agy does not offer", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy);
    await expect(session.runTurn({ prompt: "x", mode: "yolo" })).rejects.toMatchObject({ code: "mode_unavailable" });
    await session.close();
  });
});

describe("a turn's stream", () => {
  it("splits prose at tool calls and reports tools once", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me " } });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "look." } });
        const call = { toolCallId: "call_1", name: "run_command", kind: "execute", title: "false", rawInput: { CommandLine: "false" } };
        fake.update({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...call, status: "pending" });
        fake.update({ sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: { output: "", exit_code: 1 } });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It failed." } });
        fake.update({
          sessionUpdate: "plan",
          entries: [
            { content: "a", status: "completed" }, { content: "b", status: "pending" }, { content: "c", status: "pending" },
          ],
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    const deltas: string[] = [];
    const texts: string[] = [];
    const uses: unknown[] = [];
    const results: unknown[] = [];
    const result = await session.runTurn({
      prompt: "x",
      onAssistantTextDelta: (delta) => deltas.push(delta),
      onAssistantText: (text) => texts.push(text),
      onToolUse: (use) => uses.push(use),
      onToolResult: (toolResult) => results.push(toolResult),
    });
    expect(deltas.join("")).toBe("Let me look.It failed.");
    expect(texts).toEqual(["Let me look.", "It failed."]);
    expect(result.text).toBe("It failed.");
    expect(uses[0]).toEqual({ callId: "call_1", name: "Bash", summary: "false", input: { CommandLine: "false" } });
    expect(uses[1]).toMatchObject({ callId: `${SESSION}:plan`, name: "TodoWrite", summary: "1/3 steps completed" });
    expect(uses).toHaveLength(2);
    expect(results).toEqual([{ callId: "call_1", content: { output: "", exit_code: 1 }, isError: true, structured: { output: "", exit_code: 1 } }]);
    await session.close();
  });

  it("streams agent_thought_chunk to onThinkingDelta while keeping prose separate", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "planning" } });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    const thinking: string[] = [];
    const texts: string[] = [];
    const result = await session.runTurn({
      prompt: "x",
      onThinkingDelta: (delta) => thinking.push(delta),
      onAssistantText: (text) => texts.push(text),
    });
    expect(thinking).toEqual(["planning"]);
    expect(texts).toEqual(["Done."]);
    expect(result.text).toBe("Done.");
    await session.close();
  });

  it("sends images as base64 blocks, and refuses ones agy can't take", async () => {
    const dir = home();
    writeFileSync(join(dir, "a.png"), Buffer.from([1, 2, 3]));
    writeFileSync(join(dir, "a.tiff"), Buffer.from([1]));
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "see", imagePaths: [join(dir, "a.png")] });
    expect(agy.prompts()[0]?.params?.prompt).toEqual([
      { type: "text", text: "see" },
      { type: "image", mimeType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") },
    ]);
    await expect(session.runTurn({ prompt: "see", imagePaths: [join(dir, "a.tiff")] })).rejects.toMatchObject({ code: "unsupported_image" });
    mkdirSync(join(dir, "folder.png"));
    await expect(session.runTurn({ prompt: "see", imagePaths: [join(dir, "folder.png")] })).rejects.toMatchObject({ code: "unsupported_image" });
    expect(agy.prompts()).toHaveLength(1);
    await session.close();

    const blind = setup({ image: false, onPrompt: answer("ok") });
    const other = await open(blind);
    await expect(other.runTurn({ prompt: "see", imagePaths: [join(dir, "a.png")] })).rejects.toMatchObject({ code: "images_unsupported" });
    await other.close();
  });
});

describe("permission requests", () => {
  const OPTIONS = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Allow for this thread", kind: "allow_always" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];

  async function askDuringTurn(options: Partial<CreateAgySessionOptions>, toolCallId: string, onPermissionRequest?: (request: AgyPermissionRequest) => Promise<string>) {
    const agy = setup({
      onPrompt(message, fake) {
        fake.ask("p1", "session/request_permission", {
          sessionId: SESSION,
          toolCall: { toolCallId, name: "run_command", kind: "execute", title: "rm x", rawInput: { CommandLine: "rm x" } },
          options: OPTIONS,
        });
        setTimeout(() => fake.respond(message.id, { stopReason: "end_turn" }), 20);
      },
    });
    const session = await open(agy, options);
    await session.runTurn({ prompt: "x", ...(onPermissionRequest ? { onPermissionRequest } : {}) });
    await session.close();
    return agy.requests.find((message) => message.id === "p1" && message.method === undefined);
  }

  it("denies an approval and cancels a question when the host gave no callback", async () => {
    expect((await askDuringTurn({}, "call_1"))?.result).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect((await askDuringTurn({}, "interaction_1"))?.result).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("allows once, never always, when permissions are skipped", async () => {
    expect((await askDuringTurn({ dangerouslySkipPermissions: true }, "call_1"))?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
  });

  it("hands the request to the callback and sends its answer", async () => {
    const seen: AgyPermissionRequest[] = [];
    const reply = await askDuringTurn({}, "call_1", async (request) => {
      seen.push(request);
      return "always";
    });
    expect(reply?.result).toEqual({ outcome: { outcome: "selected", optionId: "always" } });
    expect(seen[0]).toMatchObject({ kind: "approval", toolCall: { callId: "call_1", name: "Bash", summary: "rm x" } });
    expect(seen[0]?.options.map((option) => option.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
  });

  it("cancels a pending request when the turn ends", async () => {
    const reply = await askDuringTurn({}, "call_1", () => new Promise<string>(() => {}));
    expect(reply?.result).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("steering", () => {
  it("sends a second prompt and settles after both answer", async () => {
    let first: RpcMessage | undefined;
    const agy = setup({
      onPrompt(message, fake) {
        if (!first) {
          first = message;
          return;
        }
        fake.respond(first.id, { stopReason: "end_turn" });
        answer("both done")(message, fake);
      },
    });
    const session = await open(agy);
    const turn = session.runTurn({ prompt: "start" });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    await session.steer({ prompt: "also this" });
    const result = await turn;
    expect(agy.prompts().map((message) => message.params?.prompt)).toEqual([
      [{ type: "text", text: "start" }],
      [{ type: "text", text: "also this" }],
    ]);
    expect(result.text).toBe("both done");
    await expect(session.steer({ prompt: "late" })).rejects.toBeInstanceOf(SteerRejectedError);
    await session.close();
  });

  it("takes each steer once the prompt before it answers, while the turn goes on", async () => {
    // As agy does: a new prompt ends the one running, steer or not, and the last one stays open for the rest of the turn.
    let running: RpcMessage | undefined;
    const agy = setup({
      onPrompt(message, fake) {
        if (running) fake.respond(running.id, { stopReason: "end_turn" });
        running = message;
      },
    });
    const session = await open(agy);
    const order: string[] = [];
    const turn = session.runTurn({ prompt: "start", onAssistantText: (text) => order.push(text) });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    for (const prompt of ["first", "second", "third"]) {
      void session.steer({ prompt }).then(() => order.push(`${prompt} taken`));
      await tick();
    }
    answer("all done")(running!, agy);
    await turn;
    expect(order).toEqual(["first taken", "second taken", "third taken", "all done"]);
    await session.close();
  });

  it("takes only the next steer when a prompt answers, so a later one can still be refused", async () => {
    const agy = setup({ onPrompt() {} });
    const session = await open(agy);
    const order: string[] = [];
    const turn = session.runTurn({ prompt: "start" });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    for (const prompt of ["first", "second", "third"]) {
      void session.steer({ prompt }).then(() => order.push(`${prompt} taken`), () => order.push(`${prompt} refused`));
    }
    const [start, first, second, third] = agy.prompts();
    agy.fail(first!.id, { code: -32603, message: "no" });
    await tick();
    agy.respond(start!.id, { stopReason: "end_turn" });
    await tick();
    expect(order).toEqual(["first refused", "second taken"]);
    agy.fail(third!.id, { code: -32603, message: "no" });
    await tick();
    expect(order).toEqual(["first refused", "second taken", "third refused"]);
    answer("done")(second!, agy);
    expect((await turn).text).toBe("done");
    await session.close();
  });
});

function stepReader(step: { index?: number; type: number; text?: string; reachedModel?: boolean } | undefined): AgyStepReader {
  return {
    lastIndex: () => 4,
    lastStepAfter: () => step && {
      ...(step.index !== undefined ? { index: step.index } : {}),
      type: step.type,
      payload: step.text === undefined ? null : new TextEncoder().encode(step.text),
      reachedModel: step.reachedModel ?? false,
    },
  };
}

function makeConversationDb(dir: string): void {
  mkdirSync(join(dir, ".gemini", "antigravity-cli", "conversations"), { recursive: true });
  writeFileSync(join(dir, ".gemini", "antigravity-cli", "conversations", `${SESSION}.db`), "");
}

describe("turn outcomes from agy's step log", () => {
  async function turnWith(
    step: Parameters<typeof stepReader>[0],
    stopReason = "end_turn",
    options: Partial<CreateAgySessionOptions> = {},
  ) {
    const dir = home();
    makeConversationDb(dir);
    const agy = setup({ onPrompt: (message, fake) => fake.respond(message.id, { stopReason }) });
    const session = await open(agy, { env: { HOME: dir }, stepReader: stepReader(step), outcomePollDelaysMs: [0, 0], ...options });
    const outcome = await session.runTurn({ prompt: "x" }).then((value) => ({ value }), (error: unknown) => ({ error }));
    return { session, outcome, agy };
  }

  it("rejects a rate limit as a retryable usage limit", async () => {
    const { session, outcome } = await turnWith({ type: 17, text: "RESOURCE_EXHAUSTED (code 429): Slow down. retryDelay:30s ]" });
    expect("error" in outcome && outcome.error).toMatchObject({
      name: "AgyTurnError", provider: "agy", kind: "usage_limit", retryable: true, code: "RESOURCE_EXHAUSTED",
    });
    expect(("error" in outcome && (outcome.error as AgyTurnError).resetAt)).toBeTruthy();
    expect(session.closed).toBe(false);
    expect(session.outcomeSource).toBe("steps-db");
    await session.close();
  });

  it("closes the session on a broken conversation", async () => {
    const { session, outcome } = await turnWith({ type: 17, text: "messages.2.content.0: Invalid `signature` in `thinking` block" });
    expect("error" in outcome && outcome.error).toMatchObject({ broken: true });
    await vi.waitFor(() => expect(session.closed).toBe(true));
  });

  it("retries once with continue on a post-model 404, advancing stepIndex from the 404 step", async () => {
    const dir = home();
    makeConversationDb(dir);
    const diagnostics: string[] = [];
    const seenAfter: number[] = [];
    let promptCount = 0;
    const agy = setup({
      onPrompt(message, fake) {
        promptCount += 1;
        if (promptCount === 1) {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n" } });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered answer" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const reader: AgyStepReader = {
      lastIndex: () => 950,
      lastStepAfter(_dbPath, index) {
        seenAfter.push(index);
        if (index < 961) {
          return {
            index: 961,
            type: 17,
            payload: new TextEncoder().encode("NOT_FOUND (code 404): Requested entity was not found."),
            reachedModel: true,
          };
        }
        return { index: 965, type: 15, payload: null, reachedModel: true };
      },
    };
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: reader,
      outcomePollDelaysMs: [0, 0],
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const result = await session.runTurn({ prompt: "fix it" });
    expect(result.text).toBe("Recovered answer");
    expect(agy.prompts().map((p) => p.params?.prompt)).toEqual([
      [{ type: "text", text: "fix it" }],
      [{ type: "text", text: "continue" }],
    ]);
    expect(seenAfter).toEqual([950, 961]);
    expect(diagnostics.some((line) => line.includes("404") && line.includes("continue"))).toBe(true);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("fails after a second 404 in the same turn without retrying again", async () => {
    const dir = home();
    makeConversationDb(dir);
    let idx = 961;
    const agy = setup({ onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }) });
    const reader: AgyStepReader = {
      lastIndex: () => 950,
      lastStepAfter(_dbPath, index) {
        if (index >= idx) idx += 1;
        return {
          index: idx,
          type: 17,
          payload: new TextEncoder().encode("NOT_FOUND (code 404): gone"),
          reachedModel: true,
        };
      },
    };
    const session = await open(agy, { env: { HOME: dir }, stepReader: reader, outcomePollDelaysMs: [0, 0] });
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({ kind: "provider_error", code: "NOT_FOUND", retryable: true });
    expect(agy.prompts()).toHaveLength(2);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("never retries a pre-model 404, or a 404 on compact, isolated, or ephemeral sessions", async () => {
    const pre = await turnWith({ index: 10, type: 17, text: "NOT_FOUND (code 404): bad model", reachedModel: false });
    expect("error" in pre.outcome && pre.outcome.error).toMatchObject({ kind: "provider_error", code: "NOT_FOUND", retryable: false });
    expect(pre.agy.prompts()).toHaveLength(1);
    await pre.session.close();

    const ephemeral = await turnWith(
      { index: 10, type: 17, text: "NOT_FOUND (code 404): gone", reachedModel: true },
      "end_turn",
      { ephemeral: true },
    );
    expect("error" in ephemeral.outcome && ephemeral.outcome.error).toMatchObject({ kind: "provider_error", code: "NOT_FOUND", retryable: true });
    expect(ephemeral.agy.prompts()).toHaveLength(1);
    await ephemeral.session.close();

    const dir = home();
    makeConversationDb(dir);
    const agyCompact = setup({ onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }) });
    const compactSession = await open(agyCompact, {
      env: { HOME: dir },
      stepReader: stepReader({ index: 10, type: 17, text: "NOT_FOUND (code 404): gone", reachedModel: true }),
      outcomePollDelaysMs: [0, 0],
    });
    await expect(compactSession.compact({})).rejects.toMatchObject({ kind: "provider_error", code: "NOT_FOUND" });
    expect(agyCompact.prompts()).toHaveLength(1);
    await compactSession.close();
  });

  it("rejects with usage_limit when a 404 retry hits quota exhaustion", async () => {
    const dir = home();
    makeConversationDb(dir);
    const agy = setup({ onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }) });
    const reader: AgyStepReader = {
      lastIndex: () => 950,
      lastStepAfter(_dbPath, index) {
        if (index < 961) {
          return { index: 961, type: 17, payload: new TextEncoder().encode("NOT_FOUND (code 404): gone"), reachedModel: true };
        }
        return {
          index: 962,
          type: 17,
          payload: new TextEncoder().encode(`RESOURCE_EXHAUSTED (code 429): Individual quota reached. {"quotaResetTimeStamp": "2026-12-02T22:29:39Z", "reason": "QUOTA_EXHAUSTED"}`),
          reachedModel: true,
        };
      },
    };
    const session = await open(agy, { env: { HOME: dir }, stepReader: reader, outcomePollDelaysMs: [0, 0] });
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-12-02T22:29:39Z",
    });
    expect(agy.prompts()).toHaveLength(2);
    await session.close();
  });

  it("polls SQLite when step 17 commits shortly after end_turn and catches the usage limit", async () => {
    const dir = home();
    makeConversationDb(dir);
    const diagnostics: string[] = [];
    let reads = 0;
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.\n" },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const reader: AgyStepReader = {
      lastIndex: () => 1340,
      lastStepAfter() {
        reads += 1;
        if (reads === 1) return { index: 1384, type: 132, payload: null, reachedModel: true };
        return {
          index: 1385,
          type: 17,
          payload: new TextEncoder().encode(`RESOURCE_EXHAUSTED (code 429): Individual quota reached. {"quotaResetTimeStamp": "2026-12-02T22:29:39Z", "reason": "QUOTA_EXHAUSTED"}`),
          reachedModel: true,
        };
      },
    };
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: reader,
      outcomePollDelaysMs: [1, 1],
      onDiagnostic: (message) => diagnostics.push(message),
    });
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-12-02T22:29:39Z",
    });
    expect(reads).toBe(2);
    expect(diagnostics.some((line) => line.includes("step 17") || line.includes("poll"))).toBe(true);
    await session.close();
  });

  it("falls back to the streamed warning banner when SQLite ends on an incomplete step without step 17", async () => {
    const dir = home();
    makeConversationDb(dir);
    const diagnostics: string[] = [];
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.\n" },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const stuckToolReader: AgyStepReader = {
      lastIndex: () => 1340,
      lastStepAfter: () => ({ index: 1384, type: 132, payload: null, reachedModel: true }),
    };
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: stuckToolReader,
      outcomePollDelaysMs: [0, 0],
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const error = await session.runTurn({ prompt: "x" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AgyTurnError);
    expect(error).toMatchObject({ kind: "usage_limit", code: "QUOTA_EXHAUSTED", retryable: true });
    expect((error as AgyTurnError).resetAt).toBeTruthy();
    expect(diagnostics.some((line) => line.includes("warning"))).toBe(true);
    await session.close();
  });

  it("does not reject a quoted warning line when SQLite has no corroborating step or error", async () => {
    const dir = home();
    makeConversationDb(dir);
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The log ended with:\n⚠ Individual quota reached. Resets in 2h46m19s." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const emptyReader: AgyStepReader = { lastIndex: () => undefined, lastStepAfter: () => undefined };
    const session = await open(agy, { env: { HOME: dir }, stepReader: emptyReader, outcomePollDelaysMs: [0, 0] });
    await expect(session.runTurn({ prompt: "show log" })).resolves.toMatchObject({
      exitCode: 0,
      text: "The log ended with:\n⚠ Individual quota reached. Resets in 2h46m19s.",
    });
    await session.close();
  });

  it("drops late chunks buffered during 404 outcome polling before sending continue", async () => {
    const dir = home();
    makeConversationDb(dir);
    let promptCount = 0;
    let reads = 0;
    const agy = setup({
      onPrompt(message, fake) {
        promptCount += 1;
        if (promptCount === 1) {
          fake.respond(message.id, { stopReason: "end_turn" });
          // Warning chunk arrives after end_turn while SQLite is polling.
          setTimeout(() => fake.update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): gone\n" },
          }), 2);
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered answer." } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const reader: AgyStepReader = {
      lastIndex: () => 10,
      lastStepAfter(_dbPath, index) {
        if (index < 12) {
          reads += 1;
          if (reads === 1) return { index: 11, type: 132, payload: null, reachedModel: true };
          return { index: 12, type: 17, payload: new TextEncoder().encode("NOT_FOUND (code 404): gone"), reachedModel: true };
        }
        return { index: 13, type: 15, payload: null, reachedModel: true };
      },
    };
    const session = await open(agy, { env: { HOME: dir }, stepReader: reader, outcomePollDelaysMs: [15, 15] });
    await expect(session.runTurn({ prompt: "go" })).resolves.toMatchObject({ text: "Recovered answer.", exitCode: 0 });
    await session.close();
  });

  it("does not reject a quoted warning line when stepReader is disabled (stop-reason mode)", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The log ended with:\n⚠ Individual quota reached. Resets in 2h46m19s." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { stepReader: null });
    await expect(session.runTurn({ prompt: "show log" })).resolves.toMatchObject({
      exitCode: 0,
      text: "The log ended with:\n⚠ Individual quota reached. Resets in 2h46m19s.",
    });
    await session.close();
  });

  it("does not falsely fail a clean step 15 turn whose prose ends with a quoted warning line", async () => {
    const dir = home();
    makeConversationDb(dir);
    let reads = 0;
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Here is the exact message from the log:\n⚠ Individual quota reached. Resets in 2h46m19s." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const reader: AgyStepReader = {
      lastIndex: () => 10,
      lastStepAfter() {
        reads += 1;
        return { index: 12, type: 15, payload: null, reachedModel: true };
      },
    };
    const session = await open(agy, { env: { HOME: dir }, stepReader: reader, outcomePollDelaysMs: [0, 0] });
    const result = await session.runTurn({ prompt: "show the log" });
    expect(result.exitCode).toBe(0);
    expect(result.text).toContain("Individual quota reached");
    expect(reads).toBeGreaterThanOrEqual(1);
    await session.close();
  });

  it("settles as aborted without retrying when cancelled during outcome polling", async () => {
    const dir = home();
    makeConversationDb(dir);
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): gone\n" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    let reads = 0;
    const controller = new AbortController();
    const reader: AgyStepReader = {
      lastIndex: () => 10,
      lastStepAfter() {
        reads += 1;
        if (reads === 1) {
          setTimeout(() => controller.abort(), 5);
          return { index: 11, type: 132, payload: null, reachedModel: true };
        }
        return { index: 12, type: 17, payload: new TextEncoder().encode("NOT_FOUND (code 404): gone"), reachedModel: true };
      },
    };
    const session = await open(agy, { env: { HOME: dir }, stepReader: reader, outcomePollDelaysMs: [50, 50] });
    await expect(session.runTurn({ prompt: "x", signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
    expect(agy.prompts()).toHaveLength(1);
    await session.close();
  });

  it("does not trigger inactivityTimeoutMs during internal outcome polling, even on late updates", async () => {
    const dir = home();
    makeConversationDb(dir);
    let reads = 0;
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
        fake.respond(message.id, { stopReason: "end_turn" });
        // A late usage_update arriving while polling must not rearm inactivity.
        setTimeout(() => fake.update({ sessionUpdate: "usage_update", used: 10, size: 1000 }), 5);
      },
    });
    const reader: AgyStepReader = {
      lastIndex: () => 10,
      lastStepAfter() {
        reads += 1;
        if (reads < 3) return { index: 11, type: 132, payload: null, reachedModel: true };
        return { index: 12, type: 15, payload: null, reachedModel: true };
      },
    };
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: reader,
      inactivityTimeoutMs: 25,
      outcomePollDelaysMs: [20, 20],
    });
    await expect(session.runTurn({ prompt: "x" })).resolves.toMatchObject({ text: "done", exitCode: 0 });
    expect(reads).toBe(3);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("discards failed 404 warning text and keeps appended system prompt on retry when appendCapability is false", async () => {
    const dir = home();
    makeConversationDb(dir);
    let promptCount = 0;
    const agy = setup({
      appendCapability: false,
      onPrompt(message, fake) {
        promptCount += 1;
        if (promptCount === 1) {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): gone\n" } });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        // Retry finishes without streaming new assistant text.
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const reader: AgyStepReader = {
      lastIndex: () => 950,
      lastStepAfter(_dbPath, index) {
        if (index < 961) {
          return { index: 961, type: 17, payload: new TextEncoder().encode("NOT_FOUND (code 404): gone"), reachedModel: true };
        }
        return { index: 962, type: 15, payload: null, reachedModel: true };
      },
    };
    const session = await open(agy, {
      env: { HOME: dir },
      appendSystemPrompt: "Be brief.",
      stepReader: reader,
      outcomePollDelaysMs: [0, 0],
    });
    const result = await session.runTurn({ prompt: "fix it" });
    expect(result.text).toBe("");
    expect(agy.prompts().map((p) => p.params?.prompt)).toEqual([
      [{ type: "text", text: "Be brief.\n\nfix it" }],
      [{ type: "text", text: "Be brief.\n\ncontinue" }],
    ]);
    await session.close();
  });

  it("detects a newly created step DB that appears shortly after first end_turn", async () => {
    const dir = home();
    let promptCount = 0;
    const agy = setup({
      onPrompt(message, fake) {
        promptCount += 1;
        if (promptCount === 1) {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): gone\n" } });
          fake.respond(message.id, { stopReason: "end_turn" });
          setTimeout(() => makeConversationDb(dir), 5);
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const reader: AgyStepReader = {
      lastIndex: () => -1,
      lastStepAfter(_dbPath, index) {
        if (index < 1) {
          return { index: 1, type: 17, payload: new TextEncoder().encode("NOT_FOUND (code 404): gone"), reachedModel: true };
        }
        return { index: 2, type: 15, payload: null, reachedModel: true };
      },
    };
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: reader,
      outcomePollDelaysMs: [10, 10, 10],
    });
    await expect(session.runTurn({ prompt: "start" })).resolves.toMatchObject({ text: "ok", exitCode: 0 });
    expect(agy.prompts()).toHaveLength(2);
    await session.close();
  });

  it("skips sending the retry prompt if onDiagnostic aborts the turn", async () => {
    const dir = home();
    makeConversationDb(dir);
    const controller = new AbortController();
    const agy = setup({ onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }) });
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: stepReader({ index: 961, type: 17, text: "NOT_FOUND (code 404): gone", reachedModel: true }),
      outcomePollDelaysMs: [0, 0],
      onDiagnostic: (message) => {
        if (message.includes("retrying once")) controller.abort();
      },
    });
    await expect(session.runTurn({ prompt: "x", signal: controller.signal })).rejects.toBeInstanceOf(AbortError);
    expect(agy.prompts()).toHaveLength(1);
    await session.close();
  });

  it("keeps step 15 when a subsequent poll returns undefined and allows warning fallback after step 101", async () => {
    const dir = home();
    makeConversationDb(dir);
    let reads = 0;
    const agyClean = setup({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Log line:\n⚠ Individual quota reached. Resets in 2h46m19s." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const flakyCleanReader: AgyStepReader = {
      lastIndex: () => 10,
      lastStepAfter() {
        reads += 1;
        return reads === 1 ? { index: 12, type: 15, payload: null, reachedModel: true } : undefined;
      },
    };
    const cleanSession = await open(agyClean, { env: { HOME: dir }, stepReader: flakyCleanReader, outcomePollDelaysMs: [0, 0] });
    await expect(cleanSession.runTurn({ prompt: "show log" })).resolves.toMatchObject({ exitCode: 0 });
    await cleanSession.close();

    // A recovered SQLite read error earlier in the turn must not override a clean step 15 ending.
    const dirRecovered = home();
    makeConversationDb(dirRecovered);
    let idxAttempts = 0;
    const agyRecovered = setup({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Quoted warning:\n⚠ Individual quota reached. Resets in 2h46m19s." },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const recoveredReader: AgyStepReader = {
      lastIndex() {
        idxAttempts += 1;
        return idxAttempts === 1 ? undefined : 10;
      },
      lastStepAfter: () => ({ index: 12, type: 15, payload: null, reachedModel: true }),
    };
    const recoveredSession = await open(agyRecovered, { env: { HOME: dirRecovered }, stepReader: recoveredReader, outcomePollDelaysMs: [0, 0] });
    await expect(recoveredSession.runTurn({ prompt: "show log" })).resolves.toMatchObject({ exitCode: 0 });
    expect(idxAttempts).toBe(2);
    await recoveredSession.close();

    const agySys = setup({
      onPrompt(message, fake) {
        fake.update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "\n⚠ Individual quota reached. Resets in 2h46m19s.\n" },
        });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const sysReader = stepReader({ index: 11, type: 101, reachedModel: true });
    const sysSession = await open(agySys, { env: { HOME: dir }, stepReader: sysReader, outcomePollDelaysMs: [0, 0] });
    await expect(sysSession.runTurn({ prompt: "x" })).rejects.toMatchObject({ kind: "usage_limit" });
    await sysSession.close();
  });

  it("preserves prior clean prose on a 404 retry that adds no new text, and skips retry when an indexless reader cannot refresh baseline", async () => {
    const dir = home();
    makeConversationDb(dir);
    let promptCount = 0;
    const agyProse = setup({
      onPrompt(message, fake) {
        promptCount += 1;
        if (promptCount === 1) {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished step 1.\n⚠ NOT_FOUND (code 404): gone\n" } });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const proseReader: AgyStepReader = {
      lastIndex: () => 950,
      lastStepAfter(_dbPath, index) {
        if (index < 961) {
          return { index: 961, type: 17, payload: new TextEncoder().encode("NOT_FOUND (code 404): gone"), reachedModel: true };
        }
        return { index: 962, type: 15, payload: null, reachedModel: true };
      },
    };
    const proseSession = await open(agyProse, { env: { HOME: dir }, stepReader: proseReader, outcomePollDelaysMs: [0, 0] });
    await expect(proseSession.runTurn({ prompt: "go" })).resolves.toMatchObject({ text: "Finished step 1.", exitCode: 0 });
    await proseSession.close();

    let indexReads = 0;
    const agyIndexless = setup({ onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }) });
    const indexlessReader: AgyStepReader = {
      lastIndex() {
        indexReads += 1;
        return indexReads === 1 ? 10 : undefined;
      },
      lastStepAfter: () => ({ type: 17, payload: new TextEncoder().encode("NOT_FOUND (code 404): gone"), reachedModel: true }),
    };
    const indexlessSession = await open(agyIndexless, { env: { HOME: dir }, stepReader: indexlessReader, outcomePollDelaysMs: [0, 0] });
    await expect(indexlessSession.runTurn({ prompt: "go" })).rejects.toMatchObject({ kind: "provider_error", code: "NOT_FOUND" });
    expect(agyIndexless.prompts()).toHaveLength(1);
    await indexlessSession.close();
  });

  it("falls back to the stop reason with no step reader", async () => {
    const agy = setup({ onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "refusal" }) });
    const session = await open(agy, { stepReader: null });
    expect(session.outcomeSource).toBe("stop-reason");
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({ kind: "usage_limit", retryable: true });
    await session.close();
    const clean = setup({ onPrompt: answer("fine") });
    const other = await open(clean, { stepReader: null });
    await expect(other.runTurn({ prompt: "x" })).resolves.toMatchObject({ text: "fine" });
    await other.close();
  });
});

describe("background work", () => {
  const subagentCall = (id: string, role: string) => ({
    toolCallId: id, name: "invoke_subagent", kind: "other", title: "Run invoke_subagent",
    rawInput: { Prompt: "work", Role: role, TypeName: "self" },
  });

  it("holds the turn until every subagent has reported", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        for (const [id, role] of [["call_fast", "Fast"], ["call_slow", "Slow"]] as const) {
          fake.update({ sessionUpdate: "tool_call", ...subagentCall(id, role), status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...subagentCall(id, role), status: "completed" });
        }
        writeSubagent(root, SESSION, "fast-1", { role: "Fast" });
        writeLaunchMessage(root, SESSION, "fast-1", "call_fast");
        writeSubagent(root, SESSION, "slow-1", { role: "Slow" });
        writeLaunchMessage(root, SESSION, "slow-1", "call_slow");
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STARTED" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir } });
    const updates: BackgroundAgentInfo[] = [];
    let settled = false;
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    await vi.waitFor(() => expect(updates.filter((info) => info.status === "running")).toHaveLength(2));
    await tick();
    expect(settled).toBe(false);

    writeReport(root, SESSION, "fast-1", "m1", "fast-done", "2026-11-20T22:04:22.957Z");
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FAST reported." } });
    agy.update({ sessionUpdate: "usage_update", used: 11692, size: 1_048_576 });
    await vi.waitFor(() => expect(updates.find((info) => info.id === "call_fast" && info.status === "completed")).toBeDefined());
    expect(updates.find((info) => info.id === "call_fast" && info.status === "completed")).toMatchObject({
      provider: "agy", parentToolCallId: "call_fast", description: "Fast", agentType: "self", summary: "fast-done",
    });
    await tick();
    expect(settled).toBe(false);

    writeReport(root, SESSION, "slow-1", "m2", "slow-done", "2026-11-20T22:04:46.759Z");
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SLOW reported." } });
    agy.update({ sessionUpdate: "usage_update", used: 11928, size: 1_048_576 });
    const result = await turn;
    expect(result.text).toBe("SLOW reported.");
    await session.close();
  });

  it("keeps two replies apart when the second starts before the first's quiet time is over", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        for (const [id, role] of [["call_a", "A"], ["call_b", "B"]] as const) {
          fake.update({ sessionUpdate: "tool_call", ...subagentCall(id, role), status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...subagentCall(id, role), status: "completed" });
        }
        for (const [child, call] of [["a-1", "call_a"], ["b-1", "call_b"]] as const) {
          writeSubagent(root, SESSION, child);
          writeLaunchMessage(root, SESSION, child, call);
        }
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir }, replyQuietMs: 200 });
    const texts: string[] = [];
    const updates: BackgroundAgentInfo[] = [];
    const turn = session.runTurn({ prompt: "go", onAssistantText: (text) => texts.push(text), onBackgroundAgentUpdate: (info) => updates.push(info) });
    await vi.waitFor(() => expect(updates.filter((info) => info.status === "running")).toHaveLength(2));
    await tick();
    writeReport(root, SESSION, "a-1", "m1", "a-done", "2026-11-20T22:04:22.957Z");
    writeReport(root, SESSION, "b-1", "m2", "b-done", "2026-11-20T22:04:23.957Z");
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "A reported." } });
    agy.update({ sessionUpdate: "usage_update", used: 100, size: 1_048_576 });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B reported." } });
    agy.update({ sessionUpdate: "usage_update", used: 120, size: 1_048_576 });
    expect((await turn).text).toBe("B reported.");
    expect(texts).toEqual(["A reported.", "B reported."]);
    await session.close();
  });

  it("reports a subagent done while agy's prompt is still running", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    let promptId: RpcMessage["id"] | undefined;
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Auditor"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Auditor"), status: "completed" });
        writeSubagent(root, SESSION, "child-1", { role: "Auditor" });
        writeLaunchMessage(root, SESSION, "child-1", "call_1");
      },
    });
    const session = await open(agy, { env: { HOME: dir } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const updates: BackgroundAgentInfo[] = [];
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    await vi.waitFor(() => expect(updates).toHaveLength(1));

    writeReport(root, SESSION, "child-1", "m1", "audit-done", "2026-11-20T22:04:22.957Z");
    await advanceUntil(() => updates.some((info) => info.status === "completed"));
    expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "completed", summary: "audit-done" });

    vi.useRealTimers();
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All audits are in." } });
    agy.respond(promptId!, { stopReason: "end_turn" });
    expect((await turn).text).toBe("All audits are in.");
    await session.close();
  }, ADVANCING_TEST_MS);

  /** Reading reports during the prompt must not change how the turn ends:
   * each case is something that went wrong when it did. */
  describe("with subagent reports read during the prompt", () => {
    const realTimeout = setTimeout;
    /** Real time for the session's file reads, with the clock faked. */
    const disk = () => new Promise<void>((resolve) => realTimeout(resolve, 40));
    const command = { toolCallId: "call_2", name: "run_command", kind: "execute", rawInput: { CommandLine: "sleep 8" } };

    it.each(["command hold", "late launch", "inactivity", "latest report"] as const)("%s", async (scenario) => {
      const dir = home();
      const root = join(dir, ".gemini", "antigravity-cli");
      const agentCall = subagentCall("call_1", "Worker");
      const launch = () => {
        writeSubagent(root, SESSION, "child-1");
        writeLaunchMessage(root, SESSION, "child-1", "call_1");
      };
      const agy = setup({
        onPrompt(message, fake) {
          fake.update({ sessionUpdate: "tool_call", ...agentCall, status: "in_progress" });
          if (scenario === "late launch") {
            fake.ask("approve", "session/request_permission", {
              sessionId: SESSION, toolCall: agentCall, options: [{ optionId: "allow", kind: "allow_once" }],
            });
            return;
          }
          fake.update({ sessionUpdate: "tool_call_update", ...agentCall, status: "completed" });
          launch();
          if (scenario === "command hold") {
            fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Starting work." } });
            fake.respond(message.id, { stopReason: "end_turn" });
          }
        },
      });
      const session = await open(agy, {
        env: { HOME: dir },
        ...(scenario === "command hold" ? { commandHoldMs: 100 } : {}),
        ...(scenario === "inactivity" ? { inactivityTimeoutMs: 1270 } : {}),
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const updates: BackgroundAgentInfo[] = [];
      let approve!: (answer: string) => void;
      const decision = new Promise<string>((resolve) => { approve = resolve; });
      const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info), onPermissionRequest: () => decision });
      const outcome = turn.catch((error: unknown) => error);
      try {
        await disk();
        expect(updates.map((info) => info.status)).toEqual(["running"]);
        if (scenario === "late launch") {
          // The launch waits on approval far past the time a lost subagent is given up on.
          for (let step = 0; step < 25; step++) {
            await vi.advanceTimersByTimeAsync(5_000);
            await disk();
          }
          approve("allow");
          await tick();
          launch();
          agy.update({ sessionUpdate: "tool_call_update", ...agentCall, status: "completed" });
          agy.respond(agy.prompts()[0]!.id, { stopReason: "end_turn" });
          await disk();
          writeReport(root, SESSION, "child-1", "m1", "done", "2026-11-20T22:04:22.957Z");
        } else if (scenario === "command hold") {
          // The prompt has answered: the turn holds once its files are read, and only agy's reply ends it.
          for (let wait = 0; wait < 8; wait++) await disk();
          writeReport(root, SESSION, "child-1", "m1", "done", "2026-11-20T22:04:22.957Z");
          await vi.advanceTimersByTimeAsync(5_000);
          await disk();
          await vi.advanceTimersByTimeAsync(120);
          await disk();
        } else {
          writeReport(root, SESSION, "child-1", "m1", "done", "2026-11-20T22:04:22.957Z");
          await advanceUntil(() => updates.some((info) => info.status === "completed"));
          // Past the inactivity limit after the report shows, with agy still working on it.
          await vi.advanceTimersByTimeAsync(1_500);
          await disk();
        }
        if (scenario === "command hold") {
          agy.update({ sessionUpdate: "tool_call_update", ...command, status: "completed", rawOutput: { output: "slept", exit_code: 0 } });
        }
        agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Follow-up after the report." } });
        agy.update({ sessionUpdate: "usage_update", used: 50, size: 1_048_576 });
        if (scenario === "latest report") {
          writeReport(root, SESSION, "child-1", "m2", "final results", "2026-11-20T22:05:22.957Z");
        }
        if (scenario === "inactivity" || scenario === "latest report") agy.respond(agy.prompts()[0]!.id, { stopReason: "end_turn" });
        await tick();
        await vi.advanceTimersByTimeAsync(40);
        await disk();
        expect(await outcome).toMatchObject({ text: "Follow-up after the report." });
        expect(updates.at(-1)).toMatchObject({ status: "completed", ...(scenario === "latest report" ? { summary: "final results" } : {}) });
      } finally {
        vi.useRealTimers();
        await session.close();
      }
    }, ADVANCING_TEST_MS);

    it("reports a kill that follows a report shown early", async () => {
      const dir = home();
      const root = join(dir, ".gemini", "antigravity-cli");
      let promptId: RpcMessage["id"] | undefined;
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Worker"), status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Worker"), status: "completed" });
          writeSubagent(root, SESSION, "child-1");
          writeLaunchMessage(root, SESSION, "child-1", "call_1");
        },
      });
      const session = await open(agy, { env: { HOME: dir } });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const updates: BackgroundAgentInfo[] = [];
      const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
      try {
        await vi.waitFor(() => expect(updates).toHaveLength(1));
        writeReport(root, SESSION, "child-1", "m1", "partial", "2026-11-20T22:04:22.957Z");
        await advanceUntil(() => updates.some((info) => info.status === "completed"));
        writeSubagent(root, SESSION, "child-1", { state: "SUBAGENT_STATE_KILLED" });
      } finally {
        vi.useRealTimers();
      }
      agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Stopped it." } });
      agy.respond(promptId!, { stopReason: "end_turn" });
      expect((await turn).text).toBe("Stopped it.");
      expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "interrupted" });
      await session.close();
    }, ADVANCING_TEST_MS);

    it("keeps a report shown early when the session closes before agy answers", async () => {
      const dir = home();
      const root = join(dir, ".gemini", "antigravity-cli");
      const agy = setup({
        onPrompt(_message, fake) {
          fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Worker"), status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Worker"), status: "completed" });
          writeSubagent(root, SESSION, "child-1");
          writeLaunchMessage(root, SESSION, "child-1", "call_1");
        },
      });
      const session = await open(agy, { env: { HOME: dir } });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const updates: BackgroundAgentInfo[] = [];
      const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
      try {
        await vi.waitFor(() => expect(updates).toHaveLength(1));
        writeReport(root, SESSION, "child-1", "m1", "all done", "2026-11-20T22:04:22.957Z");
        await advanceUntil(() => updates.some((info) => info.status === "completed"));
      } finally {
        vi.useRealTimers();
      }
      await session.close();
      await turn.catch(() => {});
      expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "completed", summary: "all done" });
    }, ADVANCING_TEST_MS);
  });

  it("resolves at once when the subagent had already reported", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Runner"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Runner"), status: "completed" });
        writeSubagent(root, SESSION, "child-1");
        writeLaunchMessage(root, SESSION, "child-1", "call_1");
        writeReport(root, SESSION, "child-1", "m1", "waited-done", "2026-11-20T22:07:00.000Z");
        answer("waited-done")(message, fake);
      },
    });
    const session = await open(agy, { env: { HOME: dir } });
    const updates: BackgroundAgentInfo[] = [];
    const result = await session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    expect(result.text).toBe("waited-done");
    expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "completed", summary: "waited-done" });
    await session.close();
  });

  it("settles after a subagent reports following a parent send_message", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Reviewer"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Reviewer"), status: "completed" });
        writeSubagent(root, SESSION, "child-1", { role: "Reviewer" });
        writeLaunchMessage(root, SESSION, "child-1", "call_1", "2026-12-22T00:00:57.000Z");
        writeFollowUpMessage(root, SESSION, "child-1", "call_msg", "2026-12-22T00:03:05.000Z");
        writeReport(root, SESSION, "child-1", "m1", "full review", "2026-12-22T00:08:06.000Z");
        answer("All reviews in.")(message, fake);
      },
    });
    const session = await open(agy, { env: { HOME: dir } });
    const updates: BackgroundAgentInfo[] = [];
    const result = await session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    expect(result.text).toBe("All reviews in.");
    expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "completed", summary: "full review" });
    await session.close();
  });

  it("reverts a completed preview back to running on send_message during the prompt", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    let promptId: RpcMessage["id"] | undefined;
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Worker"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Worker"), status: "completed" });
        writeSubagent(root, SESSION, "child-1");
        writeLaunchMessage(root, SESSION, "child-1", "call_1", "2026-12-22T00:00:57.000Z");
      },
    });
    const session = await open(agy, { env: { HOME: dir } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const updates: BackgroundAgentInfo[] = [];
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    try {
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      writeReport(root, SESSION, "child-1", "m1", "need file list", "2026-12-22T00:01:18.000Z");
      await advanceUntil(() => updates.some((info) => info.status === "completed"));
      const previewed = updates.at(-1)!;
      expect(previewed).toMatchObject({ id: "call_1", status: "completed", summary: "need file list" });

      writeFollowUpMessage(root, SESSION, "child-1", "call_msg", "2026-12-22T00:03:05.000Z");
      await advanceUntil(() => updates.at(-1)?.status === "running");
      const reverted = updates.at(-1)!;
      expect(reverted.status).toBe("running");
      expect(reverted.updatedAt).toBeGreaterThanOrEqual(previewed.updatedAt);
      expect(reverted.summary).toBeUndefined();
      expect(reverted.endedAt).toBeUndefined();

      writeReport(root, SESSION, "child-1", "m2", "final review", "2026-12-22T00:07:23.000Z");
    } finally {
      vi.useRealTimers();
    }
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    agy.respond(promptId!, { stopReason: "end_turn" });
    expect((await turn).text).toBe("Done.");
    expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "completed", summary: "final review" });
    await session.close();
  }, ADVANCING_TEST_MS);

  it("clears a stale completed preview on immediate end_turn after send_message and interrupts on close", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    let promptId: RpcMessage["id"] | undefined;
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Worker"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Worker"), status: "completed" });
        writeSubagent(root, SESSION, "child-1");
        writeLaunchMessage(root, SESSION, "child-1", "call_1", "2026-12-22T00:00:57.000Z");
      },
    });
    const session = await open(agy, { env: { HOME: dir } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const updates: BackgroundAgentInfo[] = [];
    let settled = false;
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    try {
      await vi.waitFor(() => expect(updates).toHaveLength(1));
      writeReport(root, SESSION, "child-1", "m1", "need file list", "2026-12-22T00:01:18.000Z");
      await advanceUntil(() => updates.some((info) => info.status === "completed"));
      const previewed = updates.at(-1)!;
      // send_message followed immediately by end_turn before the next 5s preview check.
      writeFollowUpMessage(root, SESSION, "child-1", "call_msg", "2026-12-22T00:03:05.000Z");
      agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Sent file list." } });
      agy.respond(promptId!, { stopReason: "end_turn" });
      await vi.waitFor(() => expect(updates.at(-1)?.status).toBe("running"));
      expect(updates.at(-1)!.updatedAt).toBeGreaterThanOrEqual(previewed.updatedAt);
      expect(settled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    await session.close();
    await turn.catch(() => {});
    expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "interrupted" });
    expect(updates.at(-1)?.summary).toBeUndefined();
  }, ADVANCING_TEST_MS);

  it("reopens a committed completed subagent during a hold when send_message wakes it", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        for (const [id, role] of [["call_a", "A"], ["call_b", "B"]] as const) {
          fake.update({ sessionUpdate: "tool_call", ...subagentCall(id, role), status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...subagentCall(id, role), status: "completed" });
        }
        writeSubagent(root, SESSION, "a-1", { role: "A" });
        writeLaunchMessage(root, SESSION, "a-1", "call_a", "2026-12-22T00:00:57.000Z");
        writeSubagent(root, SESSION, "b-1", { role: "B" });
        writeLaunchMessage(root, SESSION, "b-1", "call_b", "2026-12-22T00:00:57.000Z");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir }, replyQuietMs: 30 });
    const updates: BackgroundAgentInfo[] = [];
    let settled = false;
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    await vi.waitFor(() => expect(updates.filter((info) => info.status === "running")).toHaveLength(2));

    // A sends an early blocker; agy acknowledges it so A is committed completed while B still runs.
    writeReport(root, SESSION, "a-1", "m1", "need file list", "2026-12-22T00:01:18.000Z");
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on B." } });
    agy.update({ sessionUpdate: "usage_update", used: 100, size: 1_048_576 });
    await vi.waitFor(() => expect(updates.find((info) => info.id === "call_a" && info.status === "completed")).toBeDefined());
    expect(settled).toBe(false);

    // B finishes, and agy sends A a follow-up instead of ending the turn.
    writeReport(root, SESSION, "b-1", "m2", "b-done", "2026-12-22T00:02:00.000Z");
    writeFollowUpMessage(root, SESSION, "a-1", "call_msg", "2026-12-22T00:03:05.000Z");
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Sent file list to A." } });
    agy.update({ sessionUpdate: "usage_update", used: 120, size: 1_048_576 });
    const latestA = () => updates.filter((info) => info.id === "call_a").at(-1);
    await vi.waitFor(() => expect(latestA()).toMatchObject({ id: "call_a", status: "running" }));
    expect(latestA()?.summary).toBeUndefined();
    expect(latestA()?.endedAt).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(settled).toBe(false);

    // A finishes its follow-up and agy delivers the final answer.
    writeReport(root, SESSION, "a-1", "m3", "a-final", "2026-12-22T00:04:00.000Z");
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Both done." } });
    agy.update({ sessionUpdate: "usage_update", used: 150, size: 1_048_576 });
    expect((await turn).text).toBe("Both done.");
    expect(updates.filter((info) => info.id === "call_a").at(-1)).toMatchObject({
      status: "completed",
      summary: "a-final",
    });
    await session.close();
  });

  it("settles a held turn during the hold check when a subagent is canceled without parent output", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Worker"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Worker"), status: "completed" });
        writeSubagent(root, SESSION, "child-1");
        writeLaunchMessage(root, SESSION, "child-1", "call_1", "2026-12-22T00:00:57.000Z");
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started worker." } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const updates: BackgroundAgentInfo[] = [];
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    try {
      await vi.waitFor(() => expect(updates.some((info) => info.status === "running")).toBe(true));
      // Let promptsAnswered finish reading agy's files and enter the hold.
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
      writeCancelNotice(root, SESSION, "child-1", "cancel-1", "2026-12-22T00:01:10.000Z");
      await advanceUntil(() => updates.some((info) => info.status === "interrupted"), 5_000);
      expect((await turn).text).toBe("Started worker.");
      expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "interrupted" });
    } finally {
      vi.useRealTimers();
      await session.close();
      await turn.catch(() => {});
    }
  }, ADVANCING_TEST_MS);

  it("does not re-emit an unchanged killed subagent or reopen a completed one without a newer send_message", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        for (const [id, role] of [["call_a", "A"], ["call_b", "B"], ["call_k", "K"]] as const) {
          fake.update({ sessionUpdate: "tool_call", ...subagentCall(id, role), status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...subagentCall(id, role), status: "completed" });
        }
        writeSubagent(root, SESSION, "a-1", { role: "A" });
        writeLaunchMessage(root, SESSION, "a-1", "call_a", "2026-12-22T00:00:57.000Z");
        writeSubagent(root, SESSION, "b-1", { role: "B" });
        writeLaunchMessage(root, SESSION, "b-1", "call_b", "2026-12-22T00:00:57.000Z");
        writeSubagent(root, SESSION, "k-1", { role: "K", state: "SUBAGENT_STATE_KILLED" });
        writeLaunchMessage(root, SESSION, "k-1", "call_k", "2026-12-22T00:00:57.000Z");
        writeReport(root, SESSION, "a-1", "m1", "a-done", "2026-12-22T00:01:00.000Z");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir }, replyQuietMs: 30 });
    const updates: BackgroundAgentInfo[] = [];
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    await vi.waitFor(() => expect(updates.some((info) => info.id === "call_k" && info.status === "interrupted")).toBe(true));
    await vi.waitFor(() => expect(updates.some((info) => info.id === "call_a" && info.status === "completed")).toBe(true));
    const killedUpdatesBefore = updates.filter((info) => info.id === "call_k" && info.status === "interrupted");

    // Simulate A's report being evicted from the parent inbox cap without any send_message.
    rmSync(join(root, "brain", SESSION, ".system_generated", "messages", "m1.json"));
    // Trigger another refresh while B is still running.
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Still waiting on B." } });
    agy.update({ sessionUpdate: "usage_update", used: 100, size: 1_048_576 });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(updates.filter((info) => info.id === "call_k" && info.status === "interrupted")).toHaveLength(killedUpdatesBefore.length);
    expect(updates.filter((info) => info.id === "call_a").at(-1)?.status).toBe("completed");

    // Now B reports and the turn settles.
    writeReport(root, SESSION, "b-1", "m2", "b-done", "2026-12-22T00:02:00.000Z");
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    agy.update({ sessionUpdate: "usage_update", used: 120, size: 1_048_576 });
    expect((await turn).text).toBe("Done.");
    await session.close();
  });

  it("defers settling a held turn after a subagent is canceled until a pending question permission is answered", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "Worker"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "Worker"), status: "completed" });
        writeSubagent(root, SESSION, "child-1");
        writeLaunchMessage(root, SESSION, "child-1", "call_1", "2026-12-22T00:00:57.000Z");
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started worker." } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir }, replyQuietMs: 30 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const updates: BackgroundAgentInfo[] = [];
    let answerQuestion!: (choice: string) => void;
    let questionAsked = false;
    let settled = false;
    const turn = session.runTurn({
      prompt: "go",
      onBackgroundAgentUpdate: (info) => updates.push(info),
      onPermissionRequest: () => {
        questionAsked = true;
        return new Promise<string>((resolve) => { answerQuestion = resolve; });
      },
    });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    try {
      await vi.waitFor(() => expect(updates.some((info) => info.status === "running")).toBe(true));
      for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));

      // Ask a question during the hold, then cancel the subagent before it is answered.
      agy.ask("q1", "session/request_permission", {
        sessionId: SESSION,
        toolCall: { toolCallId: "interaction_1", name: "ask_user", kind: "other", title: "Proceed?" },
        options: [{ optionId: "yes", kind: "allow_once" }],
      });
      await vi.waitFor(() => expect(questionAsked).toBe(true));
      writeCancelNotice(root, SESSION, "child-1", "cancel-1", "2026-12-22T00:01:10.000Z");
      await advanceUntil(() => updates.some((info) => info.status === "interrupted"), 5_000);
      expect(settled).toBe(false);

      // Answering the question allows the turn to settle after the quiet window.
      answerQuestion("yes");
      await advanceUntil(() => settled);
      expect((await turn).text).toBe("Started worker.");
    } finally {
      vi.useRealTimers();
      await session.close();
      await turn.catch(() => {});
    }
  }, ADVANCING_TEST_MS);

  it("waits for a command that outlives the prompt, but not for a daemon", async () => {
    const command = { toolCallId: "call_c", name: "run_command", kind: "execute", title: "sleep 8", rawInput: { CommandLine: "sleep 8" } };
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    let settled = false;
    const turn = session.runTurn({ prompt: "go" });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    await tick();
    await tick();
    expect(settled).toBe(false);
    agy.update({ sessionUpdate: "tool_call_update", ...command, status: "completed", rawOutput: { output: "slept", exit_code: 0 } });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It slept." } });
    agy.update({ sessionUpdate: "usage_update", used: 50, size: 1_048_576 });
    expect((await turn).text).toBe("It slept.");
    await session.close();

    const daemon = { ...command, toolCallId: "call_d", rawInput: { CommandLine: "serve", IsDaemon: true } };
    const other = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...daemon, status: "in_progress" });
        answer("serving")(message, fake);
      },
    });
    const second = await open(other);
    expect((await second.runTurn({ prompt: "go" })).text).toBe("serving");
    await second.close();
  });

  it("stops waiting for a held command after commandHoldMs, ending with the reply it has", async () => {
    const command = { toolCallId: "call_c", name: "run_command", kind: "execute", title: "find ~", rawInput: { CommandLine: "find ~ -name x" } };
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Here is the plan." } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { commandHoldMs: 100 });
    let settled = false;
    const turn = session.runTurn({ prompt: "go" });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    await tick();
    await tick();
    expect(settled).toBe(false);
    expect((await turn).text).toBe("Here is the plan.");
    // The command ending later finds no turn open; the session carries on.
    agy.update({ sessionUpdate: "tool_call_update", ...command, status: "completed", rawOutput: { output: "found", exit_code: 0 } });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It found nothing." } });
    agy.update({ sessionUpdate: "usage_update", used: 50, size: 1_048_576 });
    await tick();
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("lets a reply that follows a held command finish, even past commandHoldMs", async () => {
    const command = { toolCallId: "call_c", name: "run_command", kind: "execute", title: "npm test", rawInput: { CommandLine: "npm test" } };
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { commandHoldMs: 120, replyQuietMs: 150 });
    const turn = session.runTurn({ prompt: "go" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    // The command ends just before the limit, and agy starts telling what it found.
    agy.update({ sessionUpdate: "tool_call_update", ...command, status: "completed", rawOutput: { output: "ok", exit_code: 0 } });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The command finished: " } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all 12 tests pass." } });
    agy.update({ sessionUpdate: "usage_update", used: 50, size: 1_048_576 });
    expect((await turn).text).toBe("The command finished: all 12 tests pass.");
    await session.close();
  });

  it("stops waiting for a held command whose output went quiet without a usage update", async () => {
    const command = { toolCallId: "call_c", name: "run_command", kind: "execute", title: "npm run watch", rawInput: { CommandLine: "npm run watch" } };
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Watching." } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { commandHoldMs: 50 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let ended = false;
      const turn = session.runTurn({ prompt: "go" });
      void turn.then(() => { ended = true; }, () => {});
      // agy has answered and the turn holds for the command, which takes real time to read.
      const settleBy = Date.now() + 200;
      while (Date.now() < settleBy) await new Promise((resolve) => setImmediate(resolve));
      // The command prints, and then nothing more comes: no usage update closes that reply.
      agy.update({ sessionUpdate: "tool_call_update", ...command, status: "in_progress", rawOutput: { output: "compiled" } });
      await vi.advanceTimersByTimeAsync(120_000);
      await advanceUntil(() => ended);
      expect((await turn).text).toBe("Watching.");
    } finally {
      vi.useRealTimers();
    }
    await session.close();
  }, ADVANCING_TEST_MS);

  it("refuses a commandHoldMs that isn't a positive number", async () => {
    const agy = setup();
    await expect(open(agy, { commandHoldMs: 0 })).rejects.toThrow(/commandHoldMs/);
  });

  it("keeps holding for a running subagent past commandHoldMs", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_slow", "Slow"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_slow", "Slow"), status: "completed" });
        writeSubagent(root, SESSION, "slow-1", { role: "Slow" });
        writeLaunchMessage(root, SESSION, "slow-1", "call_slow");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir }, commandHoldMs: 50 });
    let settled = false;
    const turn = session.runTurn({ prompt: "go" });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    void session.close();
    await turn.catch(() => {});
  });

  it("still stops waiting for a command that a subagent's report leaves running, after holding for the subagent", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_slow", "Slow"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_slow", "Slow"), status: "completed" });
        writeSubagent(root, SESSION, "slow-1", { role: "Slow" });
        writeLaunchMessage(root, SESSION, "slow-1", "call_slow");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir }, commandHoldMs: 50, replyQuietMs: 30 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await holdThenReport(session, agy, root);
    } finally {
      vi.useRealTimers();
    }
    await session.close();
  }, ADVANCING_TEST_MS);

  async function holdThenReport(session: Awaited<ReturnType<typeof open>>, agy: ReturnType<typeof setup>, root: string): Promise<void> {
    let running = false;
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => { if (info.status === "running") running = true; } });
    let ended = false;
    void turn.then(() => { ended = true; }, () => {});
    // The turn holds for the subagent once agy has answered and its files are read, which takes real time.
    const settleBy = Date.now() + 200;
    while (!running || Date.now() < settleBy) await new Promise((resolve) => setImmediate(resolve));
    // Past several hold limits with only the subagent running, the file reads between them given real time.
    for (let step = 0; step < 10; step++) {
      await vi.advanceTimersByTimeAsync(50);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(ended).toBe(false);
    // The subagent reports, and agy's answer to it starts a command it leaves running.
    writeReport(root, SESSION, "slow-1", "m1", "slow-done", "2026-11-20T22:04:46.759Z");
    const command = { toolCallId: "call_c", name: "run_command", kind: "execute", title: "npm test", rawInput: { CommandLine: "npm test" } };
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Slow is done; running the tests." } });
    agy.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
    agy.update({ sessionUpdate: "usage_update", used: 100, size: 1_048_576 });
    // A reply that leaves a command running counts as open for two minutes; past that, only the command holds the turn.
    await vi.advanceTimersByTimeAsync(120_000);
    await advanceUntil(() => ended);
    expect((await turn).text).toBe("Slow is done; running the tests.");
  }

  it("waits out a usage update in the middle of the reply that follows a held command", async () => {
    const command = { toolCallId: "call_c", name: "run_command", kind: "execute", title: "sleep 8", rawInput: { CommandLine: "sleep 8" } };
    const read = { toolCallId: "call_r", name: "view_file", kind: "read", title: "Read out.txt", rawInput: { AbsolutePath: "/tmp/project/out.txt" } };
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { replyQuietMs: 200 });
    const turn = session.runTurn({ prompt: "go" });
    await tick();
    await tick();
    agy.update({ sessionUpdate: "tool_call_update", ...command, status: "completed", rawOutput: { output: "slept", exit_code: 0 } });
    agy.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Let me read the output." } });
    agy.update({ sessionUpdate: "usage_update", used: 40, size: 1_048_576 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    agy.update({ sessionUpdate: "tool_call", ...read, status: "in_progress" });
    agy.update({ sessionUpdate: "tool_call_update", ...read, status: "completed", rawOutput: { content: "done" } });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It printed done." } });
    agy.update({ sessionUpdate: "usage_update", used: 60, size: 1_048_576 });
    expect((await turn).text).toBe("It printed done.");
    await session.close();
  });

  it("ends a hold on a held command at the reply's usage update while a daemon runs on", async () => {
    const command = { toolCallId: "call_c", name: "run_command", kind: "execute", title: "sleep 8", rawInput: { CommandLine: "sleep 8" } };
    const daemon = { ...command, toolCallId: "call_d", title: "serve", rawInput: { CommandLine: "serve", IsDaemon: true } };
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...daemon, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    const turn = session.runTurn({ prompt: "go" });
    await tick();
    await tick();
    agy.update({ sessionUpdate: "tool_call_update", ...command, status: "completed", rawOutput: { output: "slept", exit_code: 0 } });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It slept." } });
    agy.update({ sessionUpdate: "usage_update", used: 50, size: 1_048_576 });
    await vi.waitFor(async () => expect(await Promise.race([turn.then((result) => result.text), tick().then(() => "pending")])).toBe("It slept."));
    await session.close();
  });

  it("stops waiting for a subagent agy left no record of", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "R"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "R"), status: "completed" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STARTED" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    const updates: BackgroundAgentInfo[] = [];
    let settled = false;
    const turn = session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(settled).toBe(true));
    expect((await turn).text).toBe("STARTED");
    expect(updates.at(-1)).toMatchObject({ id: "call_1", status: "failed" });
    await session.close();
  });

  it("does not hold the turn for a subagent launch that failed", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "R"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "R"), status: "failed", rawOutput: { error: "launch refused" } });
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_2", "S"), status: "failed" });
        answer("could not start")(message, fake);
      },
    });
    const session = await open(agy);
    const updates: BackgroundAgentInfo[] = [];
    const result = await session.runTurn({ prompt: "go", onBackgroundAgentUpdate: (info) => updates.push(info) });
    expect(result.text).toBe("could not start");
    expect(updates.map((info) => [info.id, info.status])).toEqual([["call_1", "running"], ["call_1", "failed"]]);
    expect(updates.at(-1)?.endedAt).toBeDefined();
    await session.close();
  });

  it("aborts a turn held for a subagent without cancelling agy", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...subagentCall("call_1", "R"), status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...subagentCall("call_1", "R"), status: "completed" });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    const controller = new AbortController();
    const updates: BackgroundAgentInfo[] = [];
    const turn = session.runTurn({ prompt: "go", signal: controller.signal, onBackgroundAgentUpdate: (info) => updates.push(info) });
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    await tick();
    controller.abort();
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(methods(agy)).not.toContain("session/cancel");
    expect(updates.at(-1)?.status).toBe("running");
    await session.close();
  });
});

describe("opening with an abort signal", () => {
  it("gives up during session/new when the signal aborts", async () => {
    const agy = setup({ onRequest: (message) => message.method === "session/new" });
    const controller = new AbortController();
    const opening = open(agy, { signal: controller.signal });
    await vi.waitFor(() => expect(methods(agy)).toContain("session/new"));
    controller.abort();
    await expect(opening).rejects.toBeInstanceOf(AbortError);
    expect(agy.child.kill).toHaveBeenCalled();
  });
});

describe("output with no turn open", () => {
  it("goes to onContinuation's handlers, and ends at the reply's usage update", async () => {
    const agy = setup({ onPrompt: answer("first") });
    const ended: Array<{ text: string | undefined }> = [];
    const texts: string[] = [];
    const session = await open(agy, {
      onContinuation: () => ({
        onAssistantText: (text) => texts.push(text),
        onEnd: ({ result }) => ended.push({ text: result?.text }),
      }),
    });
    await session.runTurn({ prompt: "x" });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Daemon finished." } });
    agy.update({ sessionUpdate: "usage_update", used: 200, size: 1_048_576 });
    await vi.waitFor(() => expect(ended).toEqual([{ text: "Daemon finished." }]));
    expect(texts).toEqual(["Daemon finished."]);
    await session.close();
  });

  it("hands its text over when a new turn takes over, and refuses a turn started from its onEnd", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const ended: Array<{ text: string | undefined }> = [];
    let fromOnEnd: Promise<unknown> | undefined;
    const session = await open(agy, {
      onContinuation: () => ({
        onEnd: ({ result }) => {
          ended.push({ text: result?.text });
          fromOnEnd = session.runTurn({ prompt: "from onEnd" });
          fromOnEnd.catch(() => {});
        },
      }),
    });
    await session.runTurn({ prompt: "x" });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Late words." } });
    await tick();
    expect((await session.runTurn({ prompt: "next" })).text).toBe("ok");
    expect(ended).toEqual([{ text: "Late words." }]);
    await expect(fromOnEnd).rejects.toThrow("already has an active turn");
    await session.close();
  });

  it("is dropped, and permission requests cancelled, without onContinuation", async () => {
    const agy = setup({ onPrompt: answer("first") });
    const session = await open(agy);
    const texts: string[] = [];
    await session.runTurn({ prompt: "x", onAssistantText: (text) => texts.push(text) });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } });
    agy.ask("p9", "session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "call_9", name: "run_command" },
      options: [{ optionId: "deny", kind: "reject_once" }, { optionId: "allow", kind: "allow_once" }],
    });
    await vi.waitFor(() => expect(agy.requests.find((message) => message.id === "p9" && !message.method)).toBeDefined());
    expect(agy.requests.find((message) => message.id === "p9" && !message.method)?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(texts).toEqual(["first"]);
    await session.close();
  });
});

describe("abort and timeout", () => {
  it("honours an abort fired from onSessionId", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy);
    const controller = new AbortController();
    await expect(session.runTurn({ prompt: "x", signal: controller.signal, onSessionId: () => controller.abort() }))
      .rejects.toBeInstanceOf(AbortError);
    await session.runTurn({ prompt: "next" });
    expect(agy.prompts().map((message) => (message.params?.prompt as Array<{ text: string }>)[0]!.text)).toEqual(["next"]);
    await session.close();
  });

  it("cancels the prompt and keeps the session usable when agy answers", async () => {
    const agy = setup({
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        const prompt = fake.prompts().at(-1)!;
        fake.respond(prompt.id, { stopReason: "cancelled" });
        return true;
      },
      onPrompt(message, fake) {
        if (fake.prompts().length > 1) answer("again")(message, fake);
      },
    });
    const session = await open(agy);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "long", signal: controller.signal });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    controller.abort();
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    expect(session.closed).toBe(false);
    expect((await session.runTurn({ prompt: "next" })).text).toBe("again");
    await session.close();
  });

  it("closes the session when agy doesn't answer the cancel in time", async () => {
    const agy = setup();
    const session = await open(agy, { interruptGraceMs: 20 });
    const closes: Error[] = [];
    session.onClose((error) => closes.push(error));
    const turn = session.runTurn({ prompt: "long", timeoutMs: 10 });
    await expect(turn).rejects.toBeInstanceOf(TimeoutError);
    await vi.waitFor(() => expect(session.closed).toBe(true));
    expect(methods(agy)).toContain("session/cancel");
    expect(agy.child.kill).toHaveBeenCalled();
    expect(closes).toHaveLength(1);
  });

  it("fails a silent turn only when an inactivity timeout was asked for", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const agy = setup();
    const quiet = await open(agy);
    let settled = false;
    void quiet.runTurn({ prompt: "x" }).then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(settled).toBe(false);
    await quiet.close().catch(() => {});

    const other = setup();
    const watched = await open(other, { inactivityTimeoutMs: 60_000 });
    const turn = watched.runTurn({ prompt: "x" });
    const rejected = expect(turn).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(60_001);
    await rejected;
    await vi.waitFor(() => expect(watched.closed).toBe(true));
  });

  it("lets a quiet continuation end on its own rather than time out the session", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const agy = setup({ onPrompt: answer("first") });
    const ended: Array<{ text: string | undefined; error: string | undefined }> = [];
    const session = await open(agy, {
      inactivityTimeoutMs: 60_000,
      onContinuation: () => ({ onEnd: ({ result, error }) => ended.push({ text: result?.text, error: error?.name }) }),
    });
    await session.runTurn({ prompt: "x" });
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Daemon done." } });
    await vi.advanceTimersByTimeAsync(130_000);
    await vi.waitFor(() => expect(ended).toEqual([{ text: "Daemon done.", error: undefined }]));
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("does not time out while a permission request is pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const agy = setup({
      onPrompt(_message, fake) {
        fake.ask("p1", "session/request_permission", {
          sessionId: SESSION,
          toolCall: { toolCallId: "call_1", name: "run_command" },
          options: [{ optionId: "deny", kind: "reject_once" }],
        });
      },
    });
    const session = await open(agy, { inactivityTimeoutMs: 60_000 });
    let settled = false;
    let asked = false;
    void session.runTurn({ prompt: "x", onPermissionRequest: () => { asked = true; return new Promise<string>(() => {}); } })
      .then(() => { settled = true; }, () => { settled = true; });
    await vi.waitFor(() => expect(asked).toBe(true));
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(settled).toBe(false);
    await session.close().catch(() => {});
  });
});

describe("compaction", () => {
  it("sends /compact with instructions and reports the drop", async () => {
    let used = 15997;
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text.startsWith("/compact")) used = 10213;
        answer("compacted prose", used)(message, fake);
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    const events: string[] = [];
    const result = await session.compact({
      instructions: "keep API notes",
      onCompactionStart: (info) => events.push(`start:${info.trigger}:${agy.prompts().length}`),
      onCompaction: (info) => { compactions.push(info); events.push("done"); },
    });
    expect(agy.prompts().at(-1)?.params?.prompt).toEqual([{ type: "text", text: "/compact keep API notes" }]);
    expect(result.text).toBe("");
    expect(compactions).toEqual([{ trigger: "manual", preTokens: 15997, postTokens: 10213 }]);
    // Started as /compact went out, after the warm-up prompt.
    expect(events).toEqual(["start:manual:1", "done"]);
    await session.close();
  });

  // agy 1.5 sends no compaction event, and its one size reading in a /compact
  // run still counts the history the summary replaced: 298,437 before, 298,747
  // during, 38,759 on the next prompt in a real session.
  it("finishes a /compact whose only reading counts the replaced history, and reports no size for it", async () => {
    let used: number | undefined = 298_437;
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text.startsWith("/compact")) used = 298_747;
        else if (text === "after") used = undefined;
        else if (text === "measured") used = 38_759;
        if (used === undefined) {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        answer("ok", used)(message, fake);
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const events: string[] = [];
    const result = await session.compact({
      onUsage: (usage) => events.push(`usage:${usage.contextTokens}`),
      onCompaction: (info) => events.push(`done:${JSON.stringify(info)}`),
    });
    expect(events).toEqual([`done:${JSON.stringify({ trigger: "manual", preTokens: 298_437 })}`]);
    expect(result.usage).toBeUndefined();

    // Nothing measured since: no size, rather than the one the summary replaced.
    const next: number[] = [];
    const unmeasured = await session.runTurn({ prompt: "after", onUsage: (usage) => next.push(usage.contextTokens) });
    expect(unmeasured.usage).toBeUndefined();
    expect(next).toEqual([]);

    const measured = await session.runTurn({ prompt: "measured" });
    expect(measured.usage?.contextTokens).toBe(38_759);
    await session.close();
  });

  it("keeps the size from before a /compact that fails", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text.startsWith("/compact")) {
          fake.update({ sessionUpdate: "usage_update", used: 2_000, size: 1_048_576 });
          fake.respond(message.id, { stopReason: "cancelled" });
          return;
        }
        if (text === "after") {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
          fake.respond(message.id, { stopReason: "end_turn" });
          return;
        }
        answer("ok", 1_500)(message, fake);
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    await expect(session.compact({})).rejects.toBeInstanceOf(Error);
    const after = await session.runTurn({ prompt: "after" });
    expect(after.usage?.contextTokens).toBe(1_500);
    await session.close();
  });

  it("keeps a /compact's reading taken after agy says the compaction completed", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "compaction_update", status: "completed" });
        fake.update({ sessionUpdate: "usage_update", used: 400, size: 1_000 });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    // Resumed: nothing measured before the /compact to compare with.
    const session = await open(agy);
    await vi.waitFor(() => expect(methods(agy)).toContain("session/new"));
    await tick();
    const sizes: number[] = [];
    const result = await session.compact({ onUsage: (usage) => sizes.push(usage.contextTokens) });
    expect(result.usage?.contextTokens).toBe(400);
    expect(sizes.at(-1)).toBe(400);
    await session.close();
  });

  it("reports no compaction when agy turns /compact away with a quota warning", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text === "warm up") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        if (text.startsWith("/compact")) {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m19s.\n" } });
          fake.update({ sessionUpdate: "usage_update", used: 1_600, size: 1_048_576 });
        } else {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        }
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    await session.compact({ onCompaction: (info) => compactions.push(info) }).catch(() => {});
    expect(compactions).toEqual([]);
    // The history is as it was, and so is its size.
    const turn = await session.runTurn({ prompt: "next" });
    expect(turn.usage?.contextTokens).toBe(1_500);
    await session.close();
  });

  it("fails a /compact, keeping the old size, when agy says the compaction failed", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text === "warm up") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        if (text.startsWith("/compact")) {
          fake.update({ sessionUpdate: "compaction_update", status: "failed" });
          fake.update({ sessionUpdate: "usage_update", used: 900, size: 1_048_576 });
        } else {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        }
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    await expect(session.compact({ onCompaction: (info) => compactions.push(info) })).rejects.toBeInstanceOf(AgyTurnError);
    expect(compactions).toEqual([]);
    expect((await session.runTurn({ prompt: "next" })).usage?.contextTokens).toBe(1_500);
    await session.close();
  });

  it("fails a /compact agy turned away with a quota warning as a usage limit", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (!text.startsWith("/compact")) {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 117h54m49s.\n" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    await expect(session.compact({})).rejects.toMatchObject({ name: "AgyTurnError", kind: "usage_limit" });
    await session.close();
  });

  it("reports no size from a /compact agy turned away, even a smaller one", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text !== "/compact") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Resets in 2h46m19s.\n" } });
        fake.update({ sessionUpdate: "usage_update", used: 900, size: 1_048_576 });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const sizes: number[] = [];
    const result = await session.compact({ onUsage: (usage) => sizes.push(usage.contextTokens) }).catch(() => undefined);
    expect(result?.usage).toBeUndefined();
    expect(sizes).toEqual([]);
    await session.close();
  });

  it("trusts the step log over a quota warning in a /compact's text", async () => {
    const dir = home();
    makeConversationDb(dir);
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (!text.startsWith("/compact")) {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Resets in 2h46m19s.\n" } });
        fake.update({ sessionUpdate: "usage_update", used: 900, size: 1_048_576 });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir }, stepReader: stepReader({ type: 15, reachedModel: true }), outcomePollDelaysMs: [0, 0] });
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    const result = await session.compact({ onCompaction: (info) => compactions.push(info) });
    expect(compactions).toEqual([{ trigger: "manual", preTokens: 1_500, postTokens: 900 }]);
    expect(result.usage?.contextTokens).toBe(900);
    await session.close();
  });

  it("reports no compaction for a quota warning the step log could not confirm or deny", async () => {
    const dir = home();
    makeConversationDb(dir);
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (!text.startsWith("/compact")) {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Resets in 2h46m19s.\n" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { env: { HOME: dir }, stepReader: stepReader(undefined), outcomePollDelaysMs: [0, 0] });
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    await session.compact({ onCompaction: (info) => compactions.push(info) }).catch(() => {});
    expect(compactions).toEqual([]);
    await session.close();
  });

  it("keeps a /compact's replies apart while it holds their sizes back", async () => {
    const dir = home();
    makeConversationDb(dir);
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (!text.startsWith("/compact")) {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first message" } });
          fake.update({ sessionUpdate: "usage_update", used: 900, size: 1_048_576 });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second message" } });
          fake.update({ sessionUpdate: "usage_update", used: 901, size: 1_048_576 });
        }, 5);
      },
    });
    // No step yet: the outcome check polls, and the replies land meanwhile.
    const session = await open(agy, { env: { HOME: dir }, stepReader: stepReader(undefined), outcomePollDelaysMs: [20, 20] });
    await session.runTurn({ prompt: "warm up" });
    const texts: string[] = [];
    await session.compact({ onAssistantText: (text) => texts.push(text) });
    expect(texts).toEqual(["first message", "second message"]);
    await session.close();
  });

  it("keeps a reading taken after agy says the compaction completed, though the /compact then fails", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text.startsWith("/compact")) {
          fake.update({ sessionUpdate: "compaction_update", status: "completed" });
          fake.update({ sessionUpdate: "usage_update", used: 400, size: 1_000 });
          fake.respond(message.id, { stopReason: "cancelled" });
          return;
        }
        if (text === "warm up") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    await expect(session.compact({})).rejects.toBeInstanceOf(Error);
    const after = await session.runTurn({ prompt: "after" });
    expect(after.usage?.contextTokens).toBe(400);
    await session.close();
  });

  it("keeps the token counts a turn's response carries when nothing has measured the context", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        fake.respond(message.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 } });
      },
    });
    const session = await open(agy);
    const result = await session.runTurn({ prompt: "hi" });
    expect(result.usage).toMatchObject({ inputTokens: 10, cachedInputTokens: 3, outputTokens: 5 });
    await session.close();
  });

  it("reports no usage after a /compact until agy measures again, though a turn's response carries counts", async () => {
    let measure = false;
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text === "warm up") {
          answer("ok", 1_500)(message, fake);
          return;
        }
        if (text === "measured") measure = true;
        if (measure) fake.update({ sessionUpdate: "usage_update", used: 40_000, size: 1_048_576 });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        fake.respond(message.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 } });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    await session.compact({});
    expect((await session.runTurn({ prompt: "after" })).usage).toBeUndefined();
    expect((await session.runTurn({ prompt: "measured" })).usage).toMatchObject({ contextTokens: 40_000, inputTokens: 10 });
    await session.close();
  });

  it("reports no usage, rather than an empty context, from a turn agy compacted and measured nothing after", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text === "warm up") {
          answer("ok", 900)(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "usage_update", used: 1_600, size: 1_048_576 });
        fake.update({ sessionUpdate: "compaction_update", status: "completed" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        fake.respond(message.id, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 3 } });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const sizes: number[] = [];
    const result = await session.runTurn({ prompt: "long", onUsage: (usage) => sizes.push(usage.contextTokens) });
    expect(result.usage).toBeUndefined();
    expect(sizes).toEqual([1_600]);
    await session.close();
  });

  it("drops the size measured before a compaction agy reports in a turn", async () => {
    const agy = setup({
      onPrompt(message, fake) {
        const text = (message.params?.prompt as Array<{ text: string }>)[0]!.text;
        if (text === "warm up") {
          answer("ok", 900)(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "compaction_update", status: "completed" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const compactions: unknown[] = [];
    const result = await session.runTurn({ prompt: "long", onCompaction: (info) => compactions.push(info) });
    expect(compactions).toEqual([{ trigger: "auto" }]);
    expect(result.usage).toBeUndefined();
    await session.close();
  });

  it("goes straight to the next turn when onCompactionStart aborts", async () => {
    const agy = setup({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "warm up" });
    const controller = new AbortController();
    await expect(session.compact({ signal: controller.signal, onCompactionStart: () => controller.abort() }))
      .rejects.toBeInstanceOf(AbortError);
    await session.runTurn({ prompt: "next" });
    expect(agy.prompts().map((message) => (message.params?.prompt as Array<{ text: string }>)[0]!.text)).toEqual(["warm up", "next"]);
    await session.close();
  });

  // A /compact right after the session opens or resumes, as after a restart,
  // can beat agy's announcement of its commands.
  it("waits for agy to announce its commands before deciding it can't compact", async () => {
    const agy = setup({ holdCommands: true, onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }) });
    const session = await open(agy);
    await vi.waitFor(() => expect(methods(agy)).toContain("session/new"));
    const compacted = session.compact({});
    await tick();
    agy.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] });
    await expect(compacted).resolves.toMatchObject({ exitCode: 0 });
    expect(agy.prompts().at(-1)?.params?.prompt).toEqual([{ type: "text", text: "/compact" }]);
    await session.close();
  });

  it("counts a reading from before /compact goes out as the size before it", async () => {
    const agy = setup({ holdCommands: true, onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }) });
    const session = await open(agy);
    await vi.waitFor(() => expect(methods(agy)).toContain("session/new"));
    const compactions: unknown[] = [];
    const compacted = session.compact({ onCompaction: (info) => compactions.push(info) });
    agy.update({ sessionUpdate: "usage_update", used: 1_200, size: 1_048_576 });
    await tick();
    agy.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] });
    const result = await compacted;
    expect(compactions).toEqual([{ trigger: "manual", preTokens: 1_200 }]);
    expect(result.usage).toBeUndefined();
    await session.close();
  });

  it("keeps a reading from before /compact goes out, though the /compact then times out", async () => {
    const agy = setup({
      holdCommands: true,
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy);
    await vi.waitFor(() => expect(methods(agy)).toContain("session/new"));
    const compacted = session.compact({ timeoutMs: 50 });
    agy.update({ sessionUpdate: "usage_update", used: 1_200, size: 1_048_576 });
    await expect(compacted).rejects.toBeInstanceOf(TimeoutError);
    expect((await session.runTurn({ prompt: "next" })).usage?.contextTokens).toBe(1_200);
    await session.close();
  });

  it("keeps a /compact's deadline, and a close, while it waits for agy's commands", async () => {
    const agy = setup({ holdCommands: true, onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "end_turn" }) });
    const session = await open(agy);
    await vi.waitFor(() => expect(methods(agy)).toContain("session/new"));
    await expect(session.compact({ timeoutMs: 25 })).rejects.toBeInstanceOf(TimeoutError);
    agy.update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] });
    await tick();
    expect(agy.prompts()).toEqual([]);
    await session.close();

    const other = setup({ holdCommands: true });
    const closing = await open(other);
    await vi.waitFor(() => expect(methods(other)).toContain("session/new"));
    const started = Date.now();
    const compacted = closing.compact({}).then(() => "resolved", () => "rejected");
    await tick();
    await closing.close();
    expect(await compacted).toBe("rejected");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("is refused when agy offers no compact command", async () => {
    const agy = setup({ commands: ["plan"] });
    const session = await open(agy);
    await vi.waitFor(() => expect(methods(agy)).toContain("session/new"));
    await tick();
    await expect(session.compact({})).rejects.toMatchObject({ kind: "unsupported", code: "compaction_unsupported" });
    await session.close();
  });
});

describe("isolated runs", () => {
  it("runs in a fresh temp cwd in default mode and leaves nothing behind", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    for (const sub of ["conversations", "annotations", join("brain", SESSION)]) mkdirSync(join(root, sub), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    writeFileSync(join(root, "annotations", `${SESSION}.pbtxt`), "");
    writeFileSync(join(root, "conversations", "other.db"), "");
    mkdirSync(join(dir, ".gemini", "config"), { recursive: true });
    writeFileSync(join(dir, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { x: { command: "x" } } }));
    const agy = setup({ onPrompt: answer("A title") });
    const session = await open(agy, { isolated: true, env: { HOME: dir } });
    const cwd = session.cwd;
    expect(cwd).not.toBe("/tmp/project");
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
    const root = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(join(root, "conversations"), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    const agy = setup({
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option") return false;
        fake.fail(message.id, { code: -32603, message: "no" });
        return true;
      },
    });
    await expect(open(agy, { isolated: true, model: "claude-sonnet-4-6", env: { HOME: dir } })).rejects.toThrow();
    expect(readdirSync(join(root, "conversations"))).toEqual([]);
  });

  it("fails on any tool call and cancels agy", async () => {
    const agy = setup({
      onPrompt(_message, fake) {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_1", name: "list_dir", kind: "read", status: "in_progress" });
      },
    });
    const session = await open(agy, { isolated: true });
    await expect(session.runTurn({ prompt: "x" })).rejects.toMatchObject({ name: "AgyTurnError", code: "tool_used" });
    expect(methods(agy)).toContain("session/cancel");
    await session.close();
  });

  it("cannot be combined with resume, MCP servers, a mode or skipped permissions", async () => {
    for (const extra of [
      { resumeSessionId: "s" },
      { mcpServers: [{ name: "x", command: "x" }] },
      { mode: "plan" },
      { dangerouslySkipPermissions: true },
    ]) {
      await expect(open(setup(), { isolated: true, ...extra })).rejects.toThrow();
    }
  });
});

describe("ephemeral sessions", () => {
  it("keep their cwd and tools, and delete the session's files on close", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    for (const sub of ["conversations", "annotations", join("brain", SESSION)]) mkdirSync(join(root, sub), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    writeFileSync(join(root, "annotations", `${SESSION}.pbtxt`), "");
    writeFileSync(join(root, "conversations", "other.db"), "");
    const agy = setup({
      onPrompt(_message, fake) {
        fake.update({ sessionUpdate: "tool_call", toolCallId: "call_1", name: "list_dir", kind: "read", status: "completed" });
        return answer("Seen")(_message, fake);
      },
    });
    const session = await open(agy, { ephemeral: true, env: { HOME: dir } });
    expect(session.cwd).toBe("/tmp/project");
    expect((await session.runTurn({ prompt: "Look around" })).text).toBe("Seen");
    await session.close();
    expect(readdirSync(join(root, "conversations"))).toEqual(["other.db"]);
    expect(existsSync(join(root, "brain", SESSION))).toBe(false);
    expect(existsSync(join(root, "annotations", `${SESSION}.pbtxt`))).toBe(false);
  });

  it("delete the files of the subagents the session launched, and theirs", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(join(root, "conversations"), { recursive: true });
    for (const id of [SESSION, "child-1", "grandchild-1", "other"]) {
      mkdirSync(join(root, "brain", id), { recursive: true });
      writeFileSync(join(root, "conversations", `${id}.db`), "");
    }
    writeSubagent(root, SESSION, "child-1");
    writeSubagent(root, "child-1", "grandchild-1");
    const session = await open(setup(), { ephemeral: true, env: { HOME: dir } });
    await session.close();
    expect(readdirSync(join(root, "conversations"))).toEqual(["other.db"]);
    expect(readdirSync(join(root, "brain"))).toEqual(["other"]);
  });

  it("delete every subagent's files, however many the session launched", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(join(root, "conversations"), { recursive: true });
    const children = Array.from({ length: 300 }, (_, index) => `child-${index}`);
    for (const id of [SESSION, ...children]) writeFileSync(join(root, "conversations", `${id}.db`), "");
    for (const child of children) writeSubagent(root, SESSION, child);
    const session = await open(setup(), { ephemeral: true, env: { HOME: dir } });
    await session.close();
    expect(readdirSync(join(root, "conversations"))).toEqual([]);
  });

  it("delete the session's files when opening fails after agy created it", async () => {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(join(root, "conversations"), { recursive: true });
    writeFileSync(join(root, "conversations", `${SESSION}.db`), "");
    const agy = setup({
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option") return false;
        fake.fail(message.id, { code: -32603, message: "no" });
        return true;
      },
    });
    await expect(open(agy, { ephemeral: true, model: "claude-sonnet-4-6", env: { HOME: dir } })).rejects.toThrow();
    expect(readdirSync(join(root, "conversations"))).toEqual([]);
  });

  it("cannot resume a session", async () => {
    await expect(open(setup(), { ephemeral: true, resumeSessionId: "s" })).rejects.toThrow();
  });
});

describe("forked sessions", () => {
  /** agy's data folder with the source conversation, a subagent it launched, and the copy, whose records name that subagent too. */
  function sourceAndCopy() {
    const dir = home();
    const root = join(dir, ".gemini", "antigravity-cli");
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
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Blue." } }, FORK);
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(agy, { forkSessionId: SESSION, appendSystemPrompt: "Be brief.", env });
    expect(session.sessionId).toBe(FORK);
    expect(agy.requests.find(({ method }) => method === "session/fork")?.params).toMatchObject({
      sessionId: SESSION, cwd: "/tmp/project", mcpServers: [], _meta: { antigravity: { systemPrompt: { append: "Be brief." } } },
    });
    expect((await session.runTurn({ prompt: "Which colour?" })).text).toBe("Blue.");
    expect(agy.prompts()[0]?.params).toMatchObject({ sessionId: FORK });
    await session.close();
    expect(kept()).toEqual(SOURCE_FILES);
  });

  it("delete only the copy's own files when opening fails after agy made it", async () => {
    const { env, kept } = sourceAndCopy();
    const agy = setup({
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option") return false;
        fake.fail(message.id, { code: -32603, message: "no" });
        return true;
      },
    });
    await expect(open(agy, { forkSessionId: SESSION, model: "claude-sonnet-4-6", env })).rejects.toThrow();
    expect(kept()).toEqual(SOURCE_FILES);
  });

  it("delete a copy agy names after the open was aborted", async () => {
    const { env, kept } = sourceAndCopy();
    const controller = new AbortController();
    const agy = setup({
      onRequest(message, fake) {
        if (message.method !== "session/fork") return false;
        setTimeout(() => controller.abort(), 5);
        setTimeout(() => fake.respond(message.id, { sessionId: FORK, configOptions: configOptions() }), 20);
        return true;
      },
    });
    await expect(open(agy, { forkSessionId: SESSION, signal: controller.signal, env })).rejects.toBeInstanceOf(AbortError);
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
    await expect(open(setup({ forkId }), { forkSessionId: SESSION, env })).rejects.toBeInstanceOf(AgyTurnError);
    expect(kept()).toEqual(ALL_FILES);
  });

  it("need an agy that can fork", async () => {
    await expect(open(setup({ fork: false }), { forkSessionId: SESSION })).rejects.toMatchObject({ kind: "unsupported", code: "fork_unsupported" });
  });

  it("cannot also resume, be isolated or be ephemeral", async () => {
    for (const extra of [{ resumeSessionId: "s" }, { isolated: true }, { ephemeral: true }]) {
      await expect(open(setup(), { forkSessionId: SESSION, ...extra })).rejects.toThrow();
    }
  });
});

describe("process exit", () => {
  it("rejects the running turn with the stderr tail and fires onClose", async () => {
    const agy = setup();
    const session = await open(agy);
    const closes: Error[] = [];
    session.onClose((error) => closes.push(error));
    const turn = session.runTurn({ prompt: "x" });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    agy.child.stderr.write("panic: agy crashed\n");
    await tick();
    agy.child.emit("close", 2);
    await expect(turn).rejects.toThrow("panic: agy crashed");
    expect(closes).toHaveLength(1);
    expect(session.closed).toBe(true);
  });
});

describe("pre-answer command hold", () => {
  const execCmd = (id: string, command = "jest --watch") => ({
    toolCallId: id,
    name: "run_command",
    kind: "execute",
    title: command,
    rawInput: { CommandLine: command, IsDaemon: false },
  });

  const subagent = (id: string, role = "Worker") => ({
    toolCallId: id,
    name: "invoke_subagent",
    kind: "other",
    title: "Run invoke_subagent",
    rawInput: { Role: role, TypeName: "research" },
  });

  it("releases a prompt blocked on a backgrounded command after commandHoldMs, with stepReader and with stepReader: null", async () => {
    for (const withDb of [true, false]) {
      const dir = home();
      if (withDb) makeConversationDb(dir);
      const command = execCmd("call_bg", "pnpm exec jest");
      let promptId: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All checks passed." } });
          fake.update({ sessionUpdate: "usage_update", used: 300_000, size: 1_048_576 });
          // agy 1.5.25 does not answer session/prompt while command is running.
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...command, status: "failed" });
          fake.respond(promptId, {
            stopReason: "cancelled",
            usage: { inputTokens: 100, outputTokens: 25, cachedReadTokens: 80, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 215 },
          });
          return true;
        },
      });
      const diagnostics: string[] = [];
      const texts: string[] = [];
      const reader: AgyStepReader | null = withDb
        ? {
            lastIndex: () => 10,
            lastStepAfter: () => ({ index: 12, type: 15, payload: null, reachedModel: true }),
          }
        : null;
      const session = await open(agy, {
        env: { HOME: dir },
        stepReader: reader,
        commandHoldMs: 50,
        onDiagnostic: (msg) => diagnostics.push(msg),
      });
      const result = await session.runTurn({
        prompt: "run tests",
        onAssistantText: (text) => texts.push(text),
      });
      expect(result).toMatchObject({
        text: "All checks passed.",
        exitCode: 0,
        sessionId: SESSION,
        usage: { contextTokens: 300_000, inputTokens: 100, outputTokens: 25, cachedInputTokens: 80 },
      });
      expect(texts).toEqual(["All checks passed."]);
      expect(methods(agy)).toContain("session/cancel");
      expect(diagnostics.some((msg) => msg.includes("commandHoldMs"))).toBe(true);
      expect(session.closed).toBe(false);
      await session.close();
    }
  });

  it("filters late and duplicate post-cancel tool_call_update events without suppressing unrelated idle continuations", async () => {
    const cmd1 = execCmd("call_t1", "sleep 60");
    const cmd2 = execCmd("call_t2", "sleep 60");
    let currentPromptId: RpcMessage["id"];
    let turnNum = 0;
    const agy = setup({
      onPrompt(message, fake) {
        turnNum += 1;
        currentPromptId = message.id;
        if (turnNum === 1) {
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ALPHA" } });
          fake.update({ sessionUpdate: "usage_update", used: 12_000, size: 1_048_576 });
        } else {
          fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "BETA" } });
          fake.update({ sessionUpdate: "usage_update", used: 13_000, size: 1_048_576 });
          // Duplicate late update for Turn 1's cancelled tool arrives while Turn 2's hold is armed.
          setTimeout(() => {
            fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
          }, 15);
        }
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        if (turnNum === 1) {
          // Respond first, then send the terminal tool_call_update AFTER acknowledgment.
          fake.respond(currentPromptId, { stopReason: "cancelled" });
          setTimeout(() => {
            fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
          }, 5);
        } else {
          fake.update({ sessionUpdate: "tool_call_update", ...cmd2, status: "failed" });
          fake.respond(currentPromptId, { stopReason: "cancelled" });
        }
        return true;
      },
    });
    const continuations: string[] = [];
    let continuationStarts = 0;
    const session = await open(agy, {
      commandHoldMs: 50,
      onContinuation: () => {
        continuationStarts += 1;
        return {
          onAssistantText: (text) => continuations.push(text),
        };
      },
    });

    const r1 = await session.runTurn({ prompt: "first" });
    expect(r1.text).toBe("ALPHA");
    // Wait past the late terminal update from Turn 1 — it must NOT trigger a continuation.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(continuationStarts).toBe(0);
    expect(continuations).toEqual([]);

    // An unrelated idle continuation after a forced-release turn still works.
    agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Idle notice." } });
    agy.update({ sessionUpdate: "usage_update", used: 12_100, size: 1_048_576 });
    await vi.waitFor(() => expect(continuations).toEqual(["Idle notice."]));
    expect(continuationStarts).toBe(1);

    // Turn 2 must not see Turn 1's duplicate tool_call_update or have its hold disarmed by it.
    const t2Uses: Array<string | undefined> = [];
    const t2Results: Array<string | undefined> = [];
    const r2 = await session.runTurn({
      prompt: "second",
      onToolUse: (u) => t2Uses.push(u.callId),
      onToolResult: (r) => t2Results.push(r.callId),
    });
    expect(r2.text).toBe("BETA");
    expect(t2Uses).toEqual(["call_t2"]);
    expect(t2Results).toEqual(["call_t2"]);
    await session.close();
  });

  it("still releases when one of three open commands completes without a new model reply", async () => {
    const c1 = execCmd("call_1", "jest a");
    const c2 = execCmd("call_2", "jest b");
    const c3 = execCmd("call_3", "jest c");
    let promptId: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...c1, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call", ...c2, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call", ...c3, status: "in_progress" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Committed." } });
        fake.update({ sessionUpdate: "usage_update", used: 50_000, size: 1_048_576 });
        setTimeout(() => {
          fake.update({ sessionUpdate: "tool_call_update", ...c1, status: "completed", rawOutput: { exit_code: 0 } });
        }, 15);
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.update({ sessionUpdate: "tool_call_update", ...c2, status: "failed" });
        fake.update({ sessionUpdate: "tool_call_update", ...c3, status: "failed" });
        fake.respond(promptId, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(agy, { commandHoldMs: 50 });
    const result = await session.runTurn({ prompt: "go" });
    expect(result.text).toBe("Committed.");
    expect(methods(agy)).toContain("session/cancel");
    await session.close();
  });

  it("does not let noisy in_progress updates from a held command reset the hold forever", async () => {
    const command = execCmd("call_noisy", "npm run watch");
    let promptId: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...command, status: "in_progress" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
        fake.update({ sessionUpdate: "usage_update", used: 20_000, size: 1_048_576 });
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.update({ sessionUpdate: "tool_call_update", ...command, status: "failed" });
        fake.respond(promptId, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(agy, { commandHoldMs: 60 });
    const turn = session.runTurn({ prompt: "go" });
    const noise = setInterval(() => {
      agy.update({ sessionUpdate: "tool_call_update", ...command, status: "in_progress", rawOutput: { output: "tick" } });
    }, 15);
    try {
      expect((await turn).text).toBe("Done.");
    } finally {
      clearInterval(noise);
      await session.close();
    }
  });

  it("does not cancel foreground commands, empty replies, stale preambles, MCP tools, daemons, or schedules", async () => {
    const cases: Array<{
      name: string;
      emit: (fake: FakeAgy) => void;
    }> = [
      {
        name: "foreground command after preamble",
        emit(fake) {
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Running build now." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...execCmd("call_fg", "xcodebuild"), status: "in_progress" });
        },
      },
      {
        name: "empty reply (thought + usage_update only)",
        emit(fake) {
          fake.update({ sessionUpdate: "tool_call", ...execCmd("call_bg"), status: "in_progress" });
          fake.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
      },
      {
        name: "open MCP tool alongside leaked execute",
        emit(fake) {
          fake.update({ sessionUpdate: "tool_call", ...execCmd("call_bg"), status: "in_progress" });
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_mcp",
            name: "mcp_merlo_wait_for_task",
            kind: "other",
            title: "Run mcp_merlo_wait_for_task",
            status: "in_progress",
            _meta: { is_mcp_tool_call: true },
          });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
      },
      {
        name: "open daemon alongside leaked execute",
        emit(fake) {
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_daemon",
            name: "run_command",
            kind: "execute",
            title: "bun run dev",
            rawInput: { CommandLine: "bun run dev", IsDaemon: true },
            status: "in_progress",
          });
          fake.update({ sessionUpdate: "tool_call", ...execCmd("call_bg"), status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ready." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
      },
      {
        name: "open schedule alongside leaked execute",
        emit(fake) {
          fake.update({
            sessionUpdate: "tool_call",
            toolCallId: "call_sched",
            name: "schedule",
            kind: "other",
            title: "Run schedule",
            status: "in_progress",
          });
          fake.update({ sessionUpdate: "tool_call", ...execCmd("call_bg"), status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Scheduled." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
      },
    ];

    for (const scenario of cases) {
      const agy = setup({ onPrompt: (_m, fake) => scenario.emit(fake) });
      const session = await open(agy, { commandHoldMs: 30 });
      let settled = false;
      const turn = session.runTurn({ prompt: scenario.name });
      void turn.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(settled, scenario.name).toBe(false);
      expect(methods(agy), scenario.name).not.toContain("session/cancel");
      await session.close();
      await turn.catch(() => {});
    }
  });

  it("defers pre-answer release when stepReader reports missing, tool-call (132), or system (101) step, and invalidates on mid-await activity", async () => {
    for (const step of [
      undefined,
      { index: 11, type: 132, payload: null, reachedModel: true },
      { index: 11, type: 101, payload: null, reachedModel: true },
    ]) {
      const dir = home();
      makeConversationDb(dir);
      const agy = setup({
        onPrompt(_m, fake) {
          fake.update({ sessionUpdate: "tool_call", ...execCmd("call_bg"), status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Maybe done." } });
          fake.update({ sessionUpdate: "usage_update", used: 5000, size: 1_048_576 });
        },
      });
      const reader: AgyStepReader = {
        lastIndex: () => 10,
        lastStepAfter: () => step,
      };
      const session = await open(agy, { env: { HOME: dir }, stepReader: reader, commandHoldMs: 30 });
      let settled = false;
      const turn = session.runTurn({ prompt: "go" });
      void turn.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(settled).toBe(false);
      expect(methods(agy)).not.toContain("session/cancel");
      await session.close();
      await turn.catch(() => {});
    }

    // Activity arriving while stepReader check runs invalidates the release.
    const dir = home();
    makeConversationDb(dir);
    let promptId: RpcMessage["id"];
    let checks = 0;
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...execCmd("call_bg"), status: "in_progress" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Part 1." } });
        fake.update({ sessionUpdate: "usage_update", used: 5000, size: 1_048_576 });
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.respond(promptId, { stopReason: "cancelled" });
        return true;
      },
    });
    const reader: AgyStepReader = {
      lastIndex: () => 10,
      lastStepAfter() {
        checks += 1;
        if (checks === 1) {
          // New model thought arrives synchronously during the first check before cancel can fire.
          agy.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Wait, more work." } });
        }
        return { index: 12, type: 15, payload: null, reachedModel: true };
      },
    };
    const session = await open(agy, { env: { HOME: dir }, stepReader: reader, commandHoldMs: 30 });
    let settled = false;
    const turn = session.runTurn({ prompt: "go" });
    void turn.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(checks).toBe(1);
    expect(settled).toBe(false);
    expect(methods(agy)).not.toContain("session/cancel");
    await session.close();
    await turn.catch(() => {});
  });

  it("defers while a subagent is running and releases once it reports, with or without onBackgroundAgentUpdate", async () => {
    for (const withListener of [true, false]) {
      const dir = home();
      const root = join(dir, ".gemini", "antigravity-cli");
      const cmd = execCmd("call_bg");
      let promptId: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...subagent("call_sub", "Helper"), status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...subagent("call_sub", "Helper"), status: "completed" });
          writeSubagent(root, SESSION, "child-1", { role: "Helper" });
          writeLaunchMessage(root, SESSION, "child-1", "call_sub");
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Launched." } });
          fake.update({ sessionUpdate: "usage_update", used: 8000, size: 1_048_576 });
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd, status: "failed" });
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { env: { HOME: dir }, commandHoldMs: 40 });
      let settled = false;
      const updates: BackgroundAgentInfo[] = [];
      const turn = session.runTurn({
        prompt: "go",
        ...(withListener ? { onBackgroundAgentUpdate: (info) => updates.push(info) } : {}),
      });
      void turn.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      // Subagent reports completion while parent prompt stays blocked on cmd.
      writeReport(root, SESSION, "child-1", "m1", "helper finished", "2026-12-06T17:10:00.000Z");
      expect((await turn).text).toBe("Launched.");
      if (withListener) expect(updates.at(-1)?.status).toBe("completed");
      await session.close();
    }
  });

  it("handles steer, abort, step-17 errors, pre-release RPC failures, and 404 retry past interruptGraceMs", async () => {
    // 1. Steer disarms the hold and stale preamble after steer does not trigger hold.
    {
      const cmd = execCmd("call_bg");
      let p1!: RpcMessage["id"];
      let p2!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          if (!p1) {
            p1 = message.id;
            fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First reply." } });
            fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          } else {
            p2 = message.id;
            // After steer, only a usage_update arrives without fresh assistant text.
            fake.update({ sessionUpdate: "usage_update", used: 1100, size: 1_048_576 });
          }
        },
      });
      const session = await open(agy, { commandHoldMs: 60 });
      let settled = false;
      const turn = session.runTurn({ prompt: "go" });
      void turn.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const steer = session.steer({ prompt: "keep working" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);
      expect(methods(agy)).not.toContain("session/cancel");
      agy.update({ sessionUpdate: "tool_call_update", ...cmd, status: "completed", rawOutput: { exit_code: 0 } });
      agy.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "finishing" } });
      agy.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Steered done." } });
      agy.respond(p1, { stopReason: "end_turn" });
      agy.respond(p2, { stopReason: "end_turn" });
      await steer;
      expect((await turn).text).toBe("Steered done.");
      await session.close();
    }

    // 2. Steer during commandHoldRelease rejects; user abort during cancel window rejects with AbortError.
    {
      const cmd = execCmd("call_bg");
      let promptId!: RpcMessage["id"];
      let cancelled = false;
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
        onRequest(message) {
          if (message.method === "session/cancel") {
            cancelled = true;
            return true;
          }
          return false;
        },
      });
      const controller = new AbortController();
      const session = await open(agy, { commandHoldMs: 30, interruptGraceMs: 200 });
      const turn = session.runTurn({ prompt: "go", signal: controller.signal });
      await vi.waitFor(() => expect(cancelled).toBe(true));
      await expect(session.steer({ prompt: "too late" })).rejects.toBeInstanceOf(SteerRejectedError);
      controller.abort();
      agy.respond(promptId, { stopReason: "cancelled" });
      await expect(turn).rejects.toBeInstanceOf(AbortError);
      await session.close();
    }

    // 3. Cancel acknowledgment clears commandHoldGraceTimer so a 404 retry outlasting interruptGraceMs succeeds cleanly.
    {
      const dir = home();
      makeConversationDb(dir);
      const cmd = execCmd("call_bg");
      let promptCount = 0;
      let p1!: RpcMessage["id"];
      let p2!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptCount += 1;
          if (promptCount === 1) {
            p1 = message.id;
            fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial." } });
            fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          } else {
            p2 = message.id;
            // Retry takes longer than interruptGraceMs (40ms).
            setTimeout(() => {
              fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered." } });
              fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
              fake.respond(p2, { stopReason: "end_turn" });
            }, 90);
          }
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd, status: "failed" });
          fake.respond(p1, { stopReason: "cancelled" });
          return true;
        },
      });
      let stepCalls = 0;
      const reader: AgyStepReader = {
        lastIndex: () => 10,
        lastStepAfter() {
          stepCalls += 1;
          if (stepCalls <= 2) {
            return {
              index: 12,
              type: 17,
              payload: new TextEncoder().encode("Error 404, Message: edge gone, Status: NOT_FOUND"),
              reachedModel: true,
            };
          }
          return { index: 14, type: 15, payload: null, reachedModel: true };
        },
      };
      const session = await open(agy, { env: { HOME: dir }, stepReader: reader, commandHoldMs: 30, interruptGraceMs: 40 });
      const result = await session.runTurn({ prompt: "go" });
      expect(result.text).toBe("Recovered.");
      expect(promptCount).toBe(2);
      expect(session.closed).toBe(false);
      await session.close();
    }

    // 4. Step 17 quota error while background command is open still rejects with AgyTurnError.
    {
      const dir = home();
      makeConversationDb(dir);
      const cmd = execCmd("call_bg");
      let promptId!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Third-party quota reached." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd, status: "failed" });
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const reader: AgyStepReader = {
        lastIndex: () => 10,
        lastStepAfter: () => ({
          index: 12,
          type: 17,
          payload: new TextEncoder().encode("Error 429, Message: quota hit, Status: RESOURCE_EXHAUSTED reason:QUOTA_EXHAUSTED"),
          reachedModel: true,
        }),
      };
      const session = await open(agy, { env: { HOME: dir }, stepReader: reader, commandHoldMs: 30 });
      await expect(session.runTurn({ prompt: "go" })).rejects.toMatchObject({ name: "AgyTurnError", kind: "usage_limit" });
      await session.close();
    }

    // 5. Pre-release RPC failure is preserved and not swallowed as cancellation.
    {
      const cmd = execCmd("call_bg");
      const agy = setup({
        onPrompt(message, fake) {
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          setTimeout(() => fake.fail(message.id, { code: -32603, message: "boom" }), 10);
        },
      });
      const session = await open(agy, { commandHoldMs: 80 });
      await expect(session.runTurn({ prompt: "go" })).rejects.toMatchObject({ name: "AgyTurnError", message: "boom" });
      await session.close();
    }
  });

  it("settles with the flushed reply and closes the session if agy ignores session/cancel, while still honoring timeoutMs during fallback", async () => {
    // 1. Wedged agy ignores session/cancel -> grace fallback settles cleanly and closes session.
    {
      const cmd = execCmd("call_wedged");
      const diagnostics: string[] = [];
      const agy = setup({
        onPrompt(_m, fake) {
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final answer." } });
          fake.update({ sessionUpdate: "usage_update", used: 9000, size: 1_048_576 });
        },
      });
      const session = await open(agy, {
        commandHoldMs: 30,
        interruptGraceMs: 40,
        onDiagnostic: (msg) => diagnostics.push(msg),
      });
      const result = await session.runTurn({ prompt: "go" });
      expect(result.text).toBe("Final answer.");
      expect(result.exitCode).toBe(0);
      await vi.waitFor(() => expect(session.closed).toBe(true));
      expect(diagnostics.some((msg) => msg.includes("closing session"))).toBe(true);
    }

    // 2. User timeout during grace fallback's outcomeError polling rejects with TimeoutError instead of resolving as success.
    {
      const dir = home();
      makeConversationDb(dir);
      const cmd = execCmd("call_wedged2");
      const agy = setup({
        onPrompt(_m, fake) {
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final answer." } });
          fake.update({ sessionUpdate: "usage_update", used: 9000, size: 1_048_576 });
        },
      });
      let reads = 0;
      let fallbackPollStarted!: () => void;
      const fallbackPolling = new Promise<void>((resolve) => { fallbackPollStarted = resolve; });
      const reader: AgyStepReader = {
        lastIndex: () => 10,
        lastStepAfter() {
          reads += 1;
          // First read (pre-cancel check) returns step 15; fallback outcomeError poll gets step 132 so it polls slowly.
          if (reads === 1) return { index: 12, type: 15, payload: null, reachedModel: true };
          fallbackPollStarted();
          return { index: 12, type: 132, payload: null, reachedModel: true };
        },
      };
      const controller = new AbortController();
      const session = await open(agy, {
        env: { HOME: dir },
        stepReader: reader,
        commandHoldMs: 25,
        interruptGraceMs: 25,
        outcomePollDelaysMs: [150, 150],
      });
      const turn = session.runTurn({ prompt: "go", signal: controller.signal });
      await fallbackPolling;
      expect(reads).toBeGreaterThanOrEqual(2);
      controller.abort();
      await expect(turn).rejects.toBeInstanceOf(AbortError);
      await session.close();
    }
  });

  it("handles review edge cases: non-cancel RPC errors after cancel, steer dropping to 1, non-command tool finishing, prior-turn daemon, mid-lookup permission, repeated usage, stale tool cleanup, and retiring on closeAfter", async () => {
    // 1. Non-cancellation RPC error (AgyAuthError) after session/cancel is preserved.
    {
      const cmd = execCmd("call_auth");
      let promptId!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.fail(promptId, { code: -32000, message: "Authentication required" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 30 });
      await expect(session.runTurn({ prompt: "go" })).rejects.toBeInstanceOf(AgyAuthError);
      await session.close();
    }

    // 2. Steered reply + usage arrives while outstanding===2, then original prompt answers -> hold arms and releases.
    {
      const cmd = execCmd("call_steer");
      let p1!: RpcMessage["id"];
      let p2!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          if (!p1) {
            p1 = message.id;
            fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          } else {
            p2 = message.id;
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Steered reply." } });
            fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
            // Original prompt answers after steered usage arrived, dropping outstanding from 2 to 1.
            setTimeout(() => fake.respond(p1, { stopReason: "end_turn" }), 10);
          }
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd, status: "failed" });
          fake.respond(p2, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 40 });
      const turn = session.runTurn({ prompt: "first" });
      await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
      const steer = session.steer({ prompt: "second" });
      await steer;
      expect((await turn).text).toBe("Steered reply.");
      await session.close();
    }

    // 3. Last non-command tool finishes after final text + usage -> hold arms and releases.
    {
      const cmd = execCmd("call_bg");
      const read = { toolCallId: "call_read", name: "read_file", kind: "read", title: "Read x" };
      let promptId!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call", ...read, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
          fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
          setTimeout(() => fake.update({ sessionUpdate: "tool_call_update", ...read, status: "completed", rawOutput: { content: "ok" } }), 15);
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd, status: "failed" });
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 40 });
      expect((await session.runTurn({ prompt: "go" })).text).toBe("Done.");
      await session.close();
    }

    // 4. Daemon left open from Turn 1 prevents Turn 2 from sending session/cancel.
    {
      const daemon = {
        toolCallId: "call_d1",
        name: "run_command",
        kind: "execute",
        title: "bun run dev",
        rawInput: { CommandLine: "bun run dev", IsDaemon: true },
      };
      const cmd2 = execCmd("call_bg2");
      let turnNum = 0;
      const agy = setup({
        onPrompt(message, fake) {
          turnNum += 1;
          if (turnNum === 1) {
            fake.update({ sessionUpdate: "tool_call", ...daemon, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Server started." } });
            fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
            fake.respond(message.id, { stopReason: "end_turn" });
          } else {
            fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 2 reply." } });
            fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
          }
        },
      });
      const session = await open(agy, { commandHoldMs: 30 });
      expect((await session.runTurn({ prompt: "start dev" })).text).toBe("Server started.");
      let settled = false;
      const turn2 = session.runTurn({ prompt: "run test" });
      void turn2.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(settled).toBe(false);
      expect(methods(agy)).not.toContain("session/cancel");
      await session.close();
      await turn2.catch(() => {});
    }

    // 5. Permission arriving during step lookup defers cancel and re-arms hold once answered.
    {
      const dir = home();
      makeConversationDb(dir);
      const cmd = execCmd("call_bg_perm");
      let promptId!: RpcMessage["id"];
      let stepReads = 0;
      let answerPerm!: (answer: string) => void;
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Ready." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd, status: "failed" });
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const reader: AgyStepReader = {
        lastIndex: () => 10,
        lastStepAfter() {
          stepReads += 1;
          if (stepReads === 1) {
            agy.ask("perm-1", "session/request_permission", {
              sessionId: SESSION,
              toolCall: { toolCallId: "interaction_1", name: "ask_question" },
              options: [{ optionId: "ok", kind: "allow_once" }],
            });
          }
          return { index: 12, type: 15, payload: null, reachedModel: true };
        },
      };
      const session = await open(agy, { env: { HOME: dir }, stepReader: reader, commandHoldMs: 35 });
      let settled = false;
      const turn = session.runTurn({
        prompt: "go",
        onPermissionRequest: () => new Promise<string>((resolve) => { answerPerm = resolve; }),
      });
      void turn.then(() => { settled = true; }, () => { settled = true; });
      await vi.waitFor(() => expect(answerPerm).toBeDefined());
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(settled).toBe(false);
      expect(methods(agy)).not.toContain("session/cancel");
      answerPerm("ok");
      expect((await turn).text).toBe("Ready.");
      await session.close();
    }

    // 6. Repeated usage_update ticks do not reset an already-armed hold.
    {
      const cmd = execCmd("call_usage");
      let promptId!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd, status: "failed" });
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 60 });
      const turn = session.runTurn({ prompt: "go" });
      const usageTicks = setInterval(() => {
        agy.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
      }, 20);
      try {
        expect((await turn).text).toBe("Finished.");
      } finally {
        clearInterval(usageTicks);
        await session.close();
      }
    }

    // 7. Cancel ack before terminal update removes released ID from live state so 404 retry does not re-cancel.
    {
      const dir = home();
      makeConversationDb(dir);
      const cmd = execCmd("call_stale");
      let promptCount = 0;
      let p1!: RpcMessage["id"];
      let p2!: RpcMessage["id"];
      let cancels = 0;
      const agy = setup({
        onPrompt(message, fake) {
          promptCount += 1;
          if (promptCount === 1) {
            p1 = message.id;
            fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial." } });
            fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          } else {
            p2 = message.id;
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Retry prose." } });
            fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
            setTimeout(() => fake.respond(p2, { stopReason: "end_turn" }), 80);
          }
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          cancels += 1;
          // Acknowledge WITHOUT sending tool_call_update(failed) first.
          fake.respond(p1, { stopReason: "cancelled" });
          return true;
        },
      });
      let reads = 0;
      const reader: AgyStepReader = {
        lastIndex: () => 10,
        lastStepAfter() {
          reads += 1;
          if (reads <= 2) {
            return { index: 12, type: 17, payload: new TextEncoder().encode("Error 404, Message: edge gone, Status: NOT_FOUND"), reachedModel: true };
          }
          return { index: 14, type: 15, payload: null, reachedModel: true };
        },
      };
      const session = await open(agy, { env: { HOME: dir }, stepReader: reader, commandHoldMs: 30 });
      expect((await session.runTurn({ prompt: "go" })).text).toBe("Retry prose.");
      expect(cancels).toBe(1);
      await session.close();
    }

    // 8. Grace-expiry closeAfter blocks a follow-up runTurn started from onUsage before close() completes.
    {
      const cmd = execCmd("call_retire");
      const agy = setup({
        onPrompt(_m, fake) {
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
      });
      const session = await open(agy, { commandHoldMs: 25, interruptGraceMs: 25 });
      let secondTurnError: unknown;
      let usageCalls = 0;
      const result = await session.runTurn({
        prompt: "go",
        onUsage() {
          usageCalls += 1;
          // Second onUsage comes from finish() right before close().
          if (usageCalls === 2) {
            void session.runTurn({ prompt: "too late" }).catch((err: unknown) => { secondTurnError = err; });
          }
        },
      });
      expect(result.text).toBe("Final.");
      await vi.waitFor(() => expect(secondTurnError).toBeInstanceOf(Error));
      expect((secondTurnError as Error).message).toMatch(/closed/);
      await vi.waitFor(() => expect(session.closed).toBe(true));
    }

    // 9. Prior-turn subagent protects Turn 2 from session-wide cancel; idle daemon completion unblocks Turn 2; cross-turn command completion preserves Turn 2's hold; failed-to-cancel RPC error is preserved; abort during grace fallback closes wedged session.
    {
      // 9a. Idle daemon completion between turns does not block Turn 2.
      const daemon = { toolCallId: "call_idle_d", name: "run_command", kind: "execute", title: "dev", rawInput: { CommandLine: "dev", IsDaemon: true } };
      const cmd2 = execCmd("call_t2_bg");
      let turnNum = 0;
      let p2!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          turnNum += 1;
          if (turnNum === 1) {
            fake.update({ sessionUpdate: "tool_call", ...daemon, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Up." } });
            fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
            fake.respond(message.id, { stopReason: "end_turn" });
          } else {
            p2 = message.id;
            fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "T2." } });
            fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
          }
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd2, status: "failed" });
          fake.respond(p2, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 30 });
      expect((await session.runTurn({ prompt: "t1" })).text).toBe("Up.");
      // Daemon exits while idle (no onContinuation installed).
      agy.update({ sessionUpdate: "tool_call_update", ...daemon, status: "completed", rawOutput: { exit_code: 0 } });
      await tick();
      expect((await session.runTurn({ prompt: "t2" })).text).toBe("T2.");
      await session.close();
    }
    {
      // 9b. Cross-turn command completion does not disarm Turn 2's pre-answer hold.
      const cmd1 = execCmd("call_c1");
      const cmd2 = execCmd("call_c2");
      let turnNum = 0;
      let p2!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          turnNum += 1;
          if (turnNum === 1) {
            fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started 1" } });
            fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
            fake.respond(message.id, { stopReason: "end_turn" });
          } else {
            p2 = message.id;
            fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started 2" } });
            fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
            setTimeout(() => fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "completed" }), 10);
          }
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.respond(p2, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 30 });
      expect((await session.runTurn({ prompt: "t1" })).text).toBe("Started 1");
      expect((await session.runTurn({ prompt: "t2" })).text).toBe("Started 2");
      await session.close();
    }
    {
      // 9c. -32603 "failed to cancel command" is preserved as an error, not treated as cancel ack.
      const cmd = execCmd("call_err");
      let promptId!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.fail(promptId, { code: -32603, message: "failed to cancel command" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 30 });
      await expect(session.runTurn({ prompt: "go" })).rejects.toMatchObject({ name: "AgyTurnError", message: "failed to cancel command" });
      await session.close();
    }
    {
      // 9d. Prior-turn running subagent blocks Turn 2 from sending session-wide cancel.
      const dir = home();
      const root = join(dir, ".gemini", "antigravity-cli");
      const cmd2 = execCmd("call_bg_sub");
      let turnNum = 0;
      const agy = setup({
        onPrompt(message, fake) {
          turnNum += 1;
          if (turnNum === 1) {
            fake.update({ sessionUpdate: "tool_call", ...subagent("call_prev_sub", "Prev"), status: "in_progress" });
            fake.update({ sessionUpdate: "tool_call_update", ...subagent("call_prev_sub", "Prev"), status: "completed" });
            writeSubagent(root, SESSION, "prev-child", { role: "Prev" });
            writeLaunchMessage(root, SESSION, "prev-child", "call_prev_sub");
            fake.respond(message.id, { stopReason: "end_turn" });
          } else {
            fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 2." } });
            fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
          }
        },
      });
      const session = await open(agy, { env: { HOME: dir }, commandHoldMs: 30 });
      await expect(session.runTurn({ prompt: "t1", timeoutMs: 20 })).rejects.toBeInstanceOf(TimeoutError);
      let settled = false;
      const t2 = session.runTurn({ prompt: "t2" });
      void t2.then(() => { settled = true; }, () => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(settled).toBe(false);
      expect(methods(agy)).not.toContain("session/cancel");
      await session.close();
      await t2.catch(() => {});
    }
  });
});

describe("abandoned command hold", () => {
  const execCmd = (id: string, command = "jest --watch") => ({
    toolCallId: id,
    name: "run_command",
    kind: "execute",
    title: command,
    rawInput: { CommandLine: command, IsDaemon: false },
  });
  const readTool = (id: string, path = "/x/a.ts") => ({
    toolCallId: id,
    name: "read_file",
    kind: "read",
    title: `Read ${path}`,
    locations: [{ path }],
  });
  const manageTask = (id: string, action: string) => ({
    toolCallId: id,
    name: "manage_task",
    kind: "other",
    title: "Run manage_task",
    rawInput: { Action: action },
  });
  const scheduleTool = (id: string) => ({
    toolCallId: id,
    name: "schedule",
    kind: "other",
    title: "Run schedule",
  });

  it("refuses non-positive abandonedCommandHoldMs or abandonedCommandHoldMs without commandHoldMs", async () => {
    const agy = setup({});
    await expect(open(agy, { commandHoldMs: 100, abandonedCommandHoldMs: 0 })).rejects.toThrow(/abandonedCommandHoldMs/);
    await expect(open(agy, { commandHoldMs: 100, abandonedCommandHoldMs: -5 })).rejects.toThrow(/abandonedCommandHoldMs/);
    await expect(open(agy, { commandHoldMs: 100, abandonedCommandHoldMs: Number.NaN })).rejects.toThrow(/abandonedCommandHoldMs/);
    await expect(open(agy, { abandonedCommandHoldMs: 25 })).rejects.toThrow(/commandHoldMs/);
  });

  it("releases a pre-answer abandoned command after abandonedCommandHoldMs when a later round runs tools", async () => {
    for (const boundary of ["usage_update", "agent_thought_chunk"] as const) {
      const cmd1 = execCmd("call_hung", "pnpm test");
      const later = readTool("call_read", "/x/b.ts");
      let promptId!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          if (boundary === "usage_update") {
            fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          } else {
            fake.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Moving on." } });
          }
          fake.update({ sessionUpdate: "tool_call", ...later, status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...later, status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } });
          fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const diagnostics: string[] = [];
      const session = await open(agy, {
        commandHoldMs: 400,
        abandonedCommandHoldMs: 30,
        onDiagnostic: (msg) => diagnostics.push(msg),
      });
      const startedAt = Date.now();
      const result = await session.runTurn({ prompt: "fix it" });
      const elapsed = Date.now() - startedAt;
      expect(result.text).toBe("All done.");
      expect(elapsed).toBeLessThan(250);
      expect(diagnostics.some((msg) => msg.includes("abandonedCommandHoldMs"))).toBe(true);
      await session.close();
    }
  });

  it("keeps waiting full commandHoldMs when no later tool round ran after the backgrounded command", async () => {
    const cmd1 = execCmd("call_wait", "pnpm build");
    let promptId!: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on the build." } });
        fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
        fake.respond(promptId, { stopReason: "cancelled" });
        return true;
      },
    });
    const diagnostics: string[] = [];
    const session = await open(agy, {
      commandHoldMs: 140,
      abandonedCommandHoldMs: 25,
      onDiagnostic: (msg) => diagnostics.push(msg),
    });
    let settled = false;
    const turn = session.runTurn({ prompt: "build" });
    void turn.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(settled).toBe(false);
    expect(methods(agy)).not.toContain("session/cancel");
    expect((await turn).text).toBe("Waiting on the build.");
    expect(diagnostics.some((msg) => msg.includes("releasing prompt after commandHoldMs"))).toBe(true);
    await session.close();
  });

  it("does not supersede a command when two parallel siblings complete in the same batch or a plan updates", async () => {
    const cmd1 = execCmd("call_parallel", "pnpm test");
    const readA = readTool("call_read_a", "/x/a.ts");
    const readB = readTool("call_read_b", "/x/b.ts");
    let promptId!: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call", ...readA, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...readA, status: "completed" });
        fake.update({ sessionUpdate: "tool_call", ...readB, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...readB, status: "completed" });
        fake.update({ sessionUpdate: "plan", entries: [{ content: "Run tests", status: "in_progress", priority: "high" }] });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on tests." } });
        fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.respond(promptId, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(agy, { commandHoldMs: 140, abandonedCommandHoldMs: 25 });
    let settled = false;
    const turn = session.runTurn({ prompt: "test" });
    void turn.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(settled).toBe(false);
    expect((await turn).text).toBe("Waiting on tests.");
    await session.close();
  });

  it("does not supersede an active command when manage_task checks status or kills another task", async () => {
    for (const action of ["status", "kill"] as const) {
      const cmdA = execCmd("call_build_a", "pnpm build");
      const cmdB = execCmd("call_stale_b", "sleep 60");
      const ctrl = manageTask("call_manage", action);
      let promptId!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmdA, status: "in_progress" });
          if (action === "kill") {
            fake.update({ sessionUpdate: "tool_call", ...cmdB, status: "in_progress" });
          }
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...ctrl, status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...ctrl, status: "completed" });
          if (action === "kill") {
            fake.update({ sessionUpdate: "tool_call_update", ...cmdB, status: "failed" });
          }
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on build A." } });
          fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 140, abandonedCommandHoldMs: 25 });
      let settled = false;
      const turn = session.runTurn({ prompt: "build" });
      void turn.then(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 65));
      expect(settled).toBe(false);
      expect((await turn).text).toBe("Waiting on build A.");
      await session.close();
    }
  });

  it("does not treat a late update from a prior turn's command as a new tool round", async () => {
    const cmd1 = execCmd("call_turn1", "sleep 60");
    const cmd2 = execCmd("call_turn2", "pnpm build");
    let turnNum = 0;
    let p2!: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        turnNum += 1;
        if (turnNum === 1) {
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 1." } });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.respond(message.id, { stopReason: "end_turn" });
        } else {
          p2 = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
          // Turn 1's still-open command finishes during Turn 2 after a round boundary.
          fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on turn 2 build." } });
          fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
        }
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.respond(p2, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(agy, { commandHoldMs: 140, abandonedCommandHoldMs: 25 });
    expect((await session.runTurn({ prompt: "t1" })).text).toBe("Turn 1.");
    let settled = false;
    const t2 = session.runTurn({ prompt: "t2" });
    void t2.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(settled).toBe(false);
    expect((await t2).text).toBe("Waiting on turn 2 build.");
    await session.close();
  });

  it("marks an earlier command superseded even when a later tool sends request_permission before tool_call", async () => {
    const cmd1 = execCmd("call_old", "pnpm test");
    const later = readTool("call_perm_first", "/x/c.ts");
    let promptId!: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
        fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        fake.ask("p1", "session/request_permission", {
          sessionId: SESSION,
          toolCall: { ...later, status: "pending" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        });
        setTimeout(() => {
          fake.update({ sessionUpdate: "tool_call", ...later, status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...later, status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done after permission." } });
          fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
        }, 10);
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
        fake.respond(promptId, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(agy, {
      dangerouslySkipPermissions: true,
      commandHoldMs: 400,
      abandonedCommandHoldMs: 30,
    });
    const startedAt = Date.now();
    const result = await session.runTurn({ prompt: "go" });
    expect(result.text).toBe("Done after permission.");
    expect(Date.now() - startedAt).toBeLessThan(250);
    await session.close();
  });

  it("waits full commandHoldMs while a fresh command runs alongside an abandoned one, then releases quickly once the fresh command finishes and agy replies", async () => {
    const cmd1 = execCmd("call_old_bg", "sleep 60");
    const cmd2 = execCmd("call_new_bg", "pnpm build");
    let promptId!: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
        fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on cmd2." } });
        fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
        setTimeout(() => {
          fake.update({ sessionUpdate: "tool_call_update", ...cmd2, status: "completed" });
          fake.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Build done." } });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "cmd2 finished." } });
          fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
        }, 70);
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
        fake.respond(promptId, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(agy, { commandHoldMs: 400, abandonedCommandHoldMs: 25 });
    const startedAt = Date.now();
    const result = await session.runTurn({ prompt: "build" });
    const elapsed = Date.now() - startedAt;
    expect(result.text).toBe("cmd2 finished.");
    expect(elapsed).toBeGreaterThanOrEqual(70);
    expect(elapsed).toBeLessThan(260);
    await session.close();
  });

  it("uses abandonedCommandHoldMs after end_turn for a superseded command, while an open schedule still holds for commandHoldMs", async () => {
    {
      const cmd1 = execCmd("call_abandoned_post", "sleep 60");
      const later = readTool("call_read_post", "/x/d.ts");
      const agy = setup({
        onPrompt(message, fake) {
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...later, status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...later, status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Post-answer done." } });
          fake.respond(message.id, { stopReason: "end_turn" });
        },
      });
      const session = await open(agy, { commandHoldMs: 400, abandonedCommandHoldMs: 30 });
      const startedAt = Date.now();
      expect((await session.runTurn({ prompt: "go" })).text).toBe("Post-answer done.");
      expect(Date.now() - startedAt).toBeLessThan(250);
      await session.close();
    }
    {
      const cmd1 = execCmd("call_with_sched", "sleep 60");
      const sched = scheduleTool("call_sched");
      const agy = setup({
        onPrompt(message, fake) {
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...sched, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Scheduled." } });
          fake.respond(message.id, { stopReason: "end_turn" });
        },
      });
      const session = await open(agy, { commandHoldMs: 140, abandonedCommandHoldMs: 25 });
      let settled = false;
      const turn = session.runTurn({ prompt: "schedule" });
      void turn.then(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 65));
      expect(settled).toBe(false);
      expect((await turn).text).toBe("Scheduled.");
      await session.close();
    }
  });

  it("handles a steer while a command runs: text-only keeps full hold, new tool marks the command superseded", async () => {
    for (const runToolOnSteer of [false, true]) {
      const cmd1 = execCmd("call_steered", "pnpm test");
      const later = readTool("call_after_steer", "/x/e.ts");
      let p1!: RpcMessage["id"];
      let p2!: RpcMessage["id"];
      let count = 0;
      const agy = setup({
        onPrompt(message, fake) {
          count += 1;
          if (count === 1) {
            p1 = message.id;
            fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          } else {
            p2 = message.id;
            fake.respond(p1, { stopReason: "cancelled" });
            if (runToolOnSteer) {
              fake.update({ sessionUpdate: "tool_call", ...later, status: "in_progress" });
              fake.update({ sessionUpdate: "tool_call_update", ...later, status: "completed" });
            }
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Steer reply." } });
            fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
          }
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.respond(p2, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 250, abandonedCommandHoldMs: 25 });
      let settled = false;
      const turn = session.runTurn({ prompt: "start" });
      void turn.then(() => { settled = true; });
      await vi.waitFor(() => expect(count).toBe(1));
      await session.steer({ prompt: "check something" });
      if (runToolOnSteer) {
        const startedAt = Date.now();
        expect((await turn).text).toBe("Steer reply.");
        expect(Date.now() - startedAt).toBeLessThan(180);
      } else {
        await new Promise((resolve) => setTimeout(resolve, 75));
        expect(settled).toBe(false);
        expect((await turn).text).toBe("Steer reply.");
      }
      await session.close();
    }
  });

  it("keeps a superseded command marked across a 404 retry and releases in abandonedCommandHoldMs", async () => {
    const dir = home();
    makeConversationDb(dir);
    const cmd1 = execCmd("call_404_bg", "sleep 60");
    const later = readTool("call_404_read", "/x/f.ts");
    let count = 0;
    let p2!: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        count += 1;
        if (count === 1) {
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...later, status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...later, status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n" } });
          fake.respond(message.id, { stopReason: "end_turn" });
        } else {
          p2 = message.id;
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Recovered." } });
          fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
        }
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
        fake.respond(p2, { stopReason: "cancelled" });
        return true;
      },
    });
    let stepCalls = 0;
    const reader: AgyStepReader = {
      lastIndex: () => 10,
      lastStepAfter: () => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return { index: 12, type: 17, payload: new TextEncoder().encode("NOT_FOUND (code 404): Requested entity was not found."), reachedModel: true };
        }
        return { index: 14, type: 15, payload: null, reachedModel: true };
      },
    };
    const session = await open(agy, {
      env: { HOME: dir },
      stepReader: reader,
      commandHoldMs: 400,
      abandonedCommandHoldMs: 30,
    });
    const startedAt = Date.now();
    const result = await session.runTurn({ prompt: "go" });
    expect(count).toBe(2);
    expect(result.text).toBe("Recovered.");
    expect(Date.now() - startedAt).toBeLessThan(260);
    await session.close();
  });

  it("does not supersede a command when a later schedule opens and completes before the command finishes", async () => {
    const cmd1 = execCmd("call_sched_wait", "pnpm build");
    const sched = scheduleTool("call_sched_poll");
    const check = manageTask("call_sched_check", "status");
    let promptId!: RpcMessage["id"];
    const agy = setup({
      onPrompt(message, fake) {
        promptId = message.id;
        fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
        fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
        fake.update({ sessionUpdate: "tool_call", ...sched, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...sched, status: "completed" });
        fake.update({ sessionUpdate: "usage_update", used: 1200, size: 1_048_576 });
        fake.update({ sessionUpdate: "tool_call", ...check, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...check, status: "completed" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Still building." } });
        fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
      },
      onRequest(message, fake) {
        if (message.method !== "session/cancel") return false;
        fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
        fake.respond(promptId, { stopReason: "cancelled" });
        return true;
      },
    });
    const session = await open(agy, { commandHoldMs: 140, abandonedCommandHoldMs: 25 });
    let settled = false;
    const turn = session.runTurn({ prompt: "build" });
    void turn.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(settled).toBe(false);
    expect((await turn).text).toBe("Still building.");
    await session.close();
  });

  it("recalculates a post-end_turn hold when open commands change in either direction", async () => {
    {
      // Fresh command finishes beside an abandoned one -> hold shortens to abandonedCommandHoldMs.
      const cmd1 = execCmd("call_post_old", "sleep 60");
      const cmd2 = execCmd("call_post_fresh", "pnpm build");
      const agy = setup({
        onPrompt(message, fake) {
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started build." } });
          fake.respond(message.id, { stopReason: "end_turn" });
          setTimeout(() => {
            fake.update({ sessionUpdate: "tool_call_update", ...cmd2, status: "completed" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build finished." } });
            fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
          }, 30);
        },
      });
      const session = await open(agy, { commandHoldMs: 400, abandonedCommandHoldMs: 30, replyQuietMs: 20 });
      const startedAt = Date.now();
      const result = await session.runTurn({ prompt: "build" });
      expect(result.text).toBe("Build finished.");
      expect(Date.now() - startedAt).toBeLessThan(220);
      await session.close();
    }
    {
      // Fresh command starts during an abandoned post-end_turn hold -> hold lengthens instead of ending at abandonedCommandHoldMs.
      const cmd1 = execCmd("call_post_abandoned", "sleep 60");
      const later = readTool("call_post_read", "/x/g.ts");
      const cmd2 = execCmd("call_post_new", "pnpm test");
      const agy = setup({
        onPrompt(message, fake) {
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...later, status: "in_progress" });
          fake.update({ sessionUpdate: "tool_call_update", ...later, status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
          fake.respond(message.id, { stopReason: "end_turn" });
          setTimeout(() => {
            fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
            fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
          }, 15);
          setTimeout(() => {
            fake.update({ sessionUpdate: "tool_call_update", ...cmd2, status: "completed" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fresh command done." } });
            fake.update({ sessionUpdate: "usage_update", used: 1800, size: 1_048_576 });
          }, 100);
        },
      });
      const session = await open(agy, { commandHoldMs: 400, abandonedCommandHoldMs: 40, replyQuietMs: 10 });
      let settled = false;
      const turn = session.runTurn({ prompt: "go" });
      void turn.then(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(settled).toBe(false);
      expect((await turn).text).toBe("Fresh command done.");
      await session.close();
    }
  });

  it("keeps a held turn open past commandHoldMs when a follow-up reply runs a command and sends usage_update", async () => {
    const cmdA = execCmd("call_hold_a", "sleep 1");
    const cmdB = execCmd("call_hold_b", "npm test");
    const agy = setup({
      onPrompt(message, fake) {
        fake.update({ sessionUpdate: "tool_call", ...cmdA, status: "in_progress" });
        fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started A." } });
        fake.respond(message.id, { stopReason: "end_turn" });
        setTimeout(() => {
          fake.update({ sessionUpdate: "tool_call_update", ...cmdA, status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Running B." } });
          fake.update({ sessionUpdate: "tool_call", ...cmdB, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1200, size: 1_048_576 });
        }, 25);
        setTimeout(() => {
          fake.update({ sessionUpdate: "tool_call_update", ...cmdB, status: "completed" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B passed." } });
          fake.update({ sessionUpdate: "usage_update", used: 1600, size: 1_048_576 });
        }, 120);
      },
    });
    const session = await open(agy, { commandHoldMs: 80, replyQuietMs: 15 });
    expect((await session.runTurn({ prompt: "go" })).text).toBe("B passed.");
    await session.close();
  });

  it("recalculates a pre-answer hold when a prior-turn command joins passively or a fresh command finishes passively", async () => {
    {
      // Prior-turn command X emits an in_progress update during Turn 2's abandoned hold -> lengthens to commandHoldMs.
      const cmdX = execCmd("call_pre_x", "sleep 60");
      const cmdY = execCmd("call_pre_y", "pnpm test");
      const later = readTool("call_pre_read", "/x/h.ts");
      let turnNum = 0;
      let p2!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          turnNum += 1;
          if (turnNum === 1) {
            fake.update({ sessionUpdate: "tool_call", ...cmdX, status: "in_progress" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 1." } });
            fake.respond(message.id, { stopReason: "end_turn" });
          } else {
            p2 = message.id;
            fake.update({ sessionUpdate: "tool_call", ...cmdY, status: "in_progress" });
            fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
            fake.update({ sessionUpdate: "tool_call", ...later, status: "in_progress" });
            fake.update({ sessionUpdate: "tool_call_update", ...later, status: "completed" });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Turn 2 done." } });
            fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
            setTimeout(() => {
              fake.update({ sessionUpdate: "tool_call_update", ...cmdX, status: "in_progress", rawOutput: { output: "still running" } });
            }, 10);
          }
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.respond(p2, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 160, abandonedCommandHoldMs: 30 });
      expect((await session.runTurn({ prompt: "t1" })).text).toBe("Turn 1.");
      let settled = false;
      const t2 = session.runTurn({ prompt: "t2" });
      void t2.then(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(settled).toBe(false);
      expect((await t2).text).toBe("Turn 2 done.");
      await session.close();
    }
    {
      // Fresh command finishes passively beside an abandoned one -> shortens to abandonedCommandHoldMs.
      const cmd1 = execCmd("call_pre_old", "sleep 60");
      const cmd2 = execCmd("call_pre_fresh", "pnpm build");
      let promptId!: RpcMessage["id"];
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting." } });
          fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
          setTimeout(() => {
            fake.update({ sessionUpdate: "tool_call_update", ...cmd2, status: "completed" });
          }, 20);
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 400, abandonedCommandHoldMs: 30 });
      const startedAt = Date.now();
      expect((await session.runTurn({ prompt: "build" })).text).toBe("Waiting.");
      expect(Date.now() - startedAt).toBeLessThan(220);
      await session.close();
    }
    {
      // Fresh command finishes after more than abandonedCommandHoldMs has elapsed -> abandoned hold restarts from zero so agy still has time to reply.
      const cmd1 = execCmd("call_pre_old_gap", "sleep 60");
      const cmd2 = execCmd("call_pre_fresh_gap", "pnpm build");
      let promptId!: RpcMessage["id"];
      let cancelledBeforeReply = false;
      let replied = false;
      const agy = setup({
        onPrompt(message, fake) {
          promptId = message.id;
          fake.update({ sessionUpdate: "tool_call", ...cmd1, status: "in_progress" });
          fake.update({ sessionUpdate: "usage_update", used: 1000, size: 1_048_576 });
          fake.update({ sessionUpdate: "tool_call", ...cmd2, status: "in_progress" });
          fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on build." } });
          fake.update({ sessionUpdate: "usage_update", used: 1500, size: 1_048_576 });
          setTimeout(() => {
            fake.update({ sessionUpdate: "tool_call_update", ...cmd2, status: "completed" });
          }, 70);
          setTimeout(() => {
            replied = true;
            fake.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Build completed." } });
            fake.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Build succeeded." } });
            fake.update({ sessionUpdate: "usage_update", used: 2000, size: 1_048_576 });
          }, 95);
        },
        onRequest(message, fake) {
          if (message.method !== "session/cancel") return false;
          if (!replied) cancelledBeforeReply = true;
          fake.update({ sessionUpdate: "tool_call_update", ...cmd1, status: "failed" });
          fake.respond(promptId, { stopReason: "cancelled" });
          return true;
        },
      });
      const session = await open(agy, { commandHoldMs: 400, abandonedCommandHoldMs: 45 });
      const result = await session.runTurn({ prompt: "build" });
      expect(cancelledBeforeReply).toBe(false);
      expect(result.text).toBe("Build succeeded.");
      await session.close();
    }
  });
});



