import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AbortError,
  AgyAuthError,
  AgyTurnError,
  ProviderTurnError,
  SteerRejectedError,
  TimeoutError,
  type AgyPermissionRequest,
  type CreateAgySessionOptions,
} from "../src/index.js";
import { command, home, methods, open, prompted } from "./helpers/agy-session.js";
import { advance, fakeClock, rest } from "./helpers/clock.js";
import { answer, configOptions, fakeAgy, SESSION, tick, type FakeAgy } from "./helpers/fake-agy.js";
import { promptText } from "./helpers/fake-acp.js";
import type { RpcMessage } from "./helpers/fake-child.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

describe("opening an agy session", () => {
  it("initializes with protocol 2, signs in, and answers a turn with usage", async () => {
    const agy = fakeAgy({ onPrompt: answer("hello", 10051) });
    const session = await open(agy);
    const usage: unknown[] = [];
    const result = await session.runTurn({ prompt: "hi", onUsage: (snapshot) => usage.push(snapshot) });

    const initialize = agy.requests.find((message) => message.method === "initialize")!;
    expect(initialize).toMatchObject({
      jsonrpc: "2.0",
      params: {
        protocolVersion: 2,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        },
        clientInfo: { name: "agent-cli-runner" },
      },
    });
    expect(methods(agy).slice(0, 3)).toEqual(["initialize", "authenticate", "session/new"]);
    expect(agy.requests.find((message) => message.method === "authenticate")?.params).toEqual({
      methodId: "oauth-personal",
    });
    expect(result).toEqual({
      text: "hello",
      exitCode: 0,
      sessionId: SESSION,
      usage: {
        contextTokens: 10051,
        inputTokens: 10,
        cachedInputTokens: 3,
        outputTokens: 5,
        model: "gemini-3.8-flash",
        contextWindow: 1_048_576,
      },
    });
    expect(usage.at(-1)).toEqual(result.usage);
    await session.close();
    expect(session.closed).toBe(true);
    expect(methods(agy)).toContain("session/close");
  });

  it("turns agy's sign-in link into AgyAuthError and closes the process", async () => {
    const agy = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "authenticate") return false;
        fake.child.stdout.write(
          "Open the following link to authenticate the ACP server: https://accounts.example/auth?x=1\n",
        );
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
    const agy = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "authenticate") return false;
        fake.fail(message.id, { code: -32000, message: "Authentication required" });
        return true;
      },
    });
    await expect(open(agy)).rejects.toMatchObject({ name: "AgyAuthError", code: -32000 });
  });

  it("maps agy's no-browser answer to authenticate to AgyAuthError, and keeps other internal errors as they are", async () => {
    const failWith = (error: { code: number; message: string }) =>
      fakeAgy({
        onRequest(message, fake) {
          if (message.method !== "authenticate") return false;
          fake.fail(message.id, error);
          return true;
        },
      });
    const noBrowser = failWith({
      code: -32603,
      message: "No browser is available here (SSH session). Run `agy` to sign in.",
    });
    await expect(open(noBrowser)).rejects.toMatchObject({ name: "AgyAuthError", kind: "auth_required", code: -32603 });
    const other = failWith({ code: -32603, message: "Internal error" });
    await expect(open(other)).rejects.toMatchObject({ name: "AgyTurnError", code: -32603 });
  });

  it("refuses an agy older than 1.5.0", async () => {
    const agy = fakeAgy({ version: "1.4.9" });
    await expect(open(agy)).rejects.toMatchObject({
      name: "AgyTurnError",
      kind: "unsupported",
      code: "unsupported_version",
    });
    expect(agy.child.kill).toHaveBeenCalled();
  });

  it("asks agy to give the model a server's tools directly, as it opens, resumes or forks, from the version that would hold them back", async () => {
    const mcpServers = [
      { type: "http" as const, name: "host_app", url: "http://127.0.0.1:1/a" },
      { type: "http" as const, name: "other", url: "http://127.0.0.1:1/b" },
    ];
    const sent = async (version: string, options: Partial<CreateAgySessionOptions>) => {
      const agy = fakeAgy({ version });
      await (await open(agy, { mcpServers, ...options })).close();
      return agy.requests.find((message) => /^session\/(new|resume|fork)$/.test(message.method ?? ""))?.params?._meta;
    };
    const eagerMcpServers = ["host_app", "not one of them"];
    for (const how of [{}, { resumeSessionId: SESSION }, { forkSessionId: SESSION }]) {
      expect(await sent("1.5.26", { eagerMcpServers, ...how })).toEqual({
        antigravity: { eagerMcpServers: ["host_app"] },
      });
    }
    expect(await sent("1.6.5", { eagerMcpServers, appendSystemPrompt: "Be brief." })).toEqual({
      antigravity: { systemPrompt: { append: "Be brief." }, eagerMcpServers: ["host_app"] },
    });
    expect(await sent("1.6.5", {})).toBeUndefined();
    // It always gives them directly.
    expect(await sent("1.5.25", { eagerMcpServers })).toBeUndefined();
  });

  it("reports a direct call as any other of the server's tools, with agy's word on it as its summary", async () => {
    const setupCall = () =>
      fakeAgy({
        version: "1.6.5",
        onPrompt: (message, fake) => {
          const tool = {
            toolCallId: "t1",
            name: "mcp_host_app_open_door",
            kind: "other",
            title: "Run mcp_host_app_open_door",
            rawInput: { door: "attic", toolSummary: "Open attic door" },
          };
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
      await session.runTurn({
        prompt: "go",
        onToolUse: (use) => uses.push(use),
        onToolResult: (result) => results.push(result),
      });
      expect(results).toMatchObject([{ callId: "t1" }]);
      await session.close();
      return uses;
    };
    expect(await used(["host_app"])).toEqual([
      { callId: "t1", name: "mcp__host_app__open_door", summary: "Open attic door", input: { door: "attic" } },
    ]);
    expect(await used(["host"])).toMatchObject([{ name: "mcp__host__app_open_door" }]);
    // It could be either's, and a host may allow one server what it doesn't the other.
    expect(await used(["host", "host_app"])).toMatchObject([{ name: "mcp_host_app_open_door" }]);
  });

  it("sends the appended system prompt in _meta when agy offers it, and in the prompt otherwise", async () => {
    const withMeta = fakeAgy({ onPrompt: answer("ok") });
    const a = await open(withMeta, { appendSystemPrompt: "Be brief." });
    await a.runTurn({ prompt: "hi" });
    expect(withMeta.requests.find((message) => message.method === "session/new")?.params).toMatchObject({
      _meta: { antigravity: { systemPrompt: { append: "Be brief." } } },
    });
    expect(withMeta.prompts()[0]?.params?.prompt).toEqual([{ type: "text", text: "hi" }]);
    await a.close();

    const without = fakeAgy({ appendCapability: false, onPrompt: answer("ok") });
    const b = await open(without, { appendSystemPrompt: "Be brief." });
    await b.runTurn({ prompt: "hi" });
    expect(without.requests.find((message) => message.method === "session/new")?.params).not.toHaveProperty("_meta");
    expect(without.prompts()[0]?.params?.prompt).toEqual([{ type: "text", text: "Be brief.\n\nhi" }]);
    // A slash command only works at the start of the prompt.
    await b.runTurn({ prompt: "/plan tidy up" });
    await b.compact({ instructions: "keep notes" });
    expect(
      without
        .prompts()
        .slice(1)
        .map((message) => message.params?.prompt),
    ).toEqual([[{ type: "text", text: "/plan tidy up" }], [{ type: "text", text: "/compact keep notes" }]]);
    await b.close();
  });

  it("rejects a failed resume instead of opening a new session", async () => {
    const agy = fakeAgy({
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

    const signedOut = fakeAgy({
      onRequest(message, fake) {
        if (message.method !== "session/resume") return false;
        fake.fail(message.id, { code: -32000, message: "Authentication required" });
        return true;
      },
    });
    await expect(open(signedOut, { resumeSessionId: "s-1" })).rejects.toBeInstanceOf(AgyAuthError);
  });

  it("sends mcpServers in ACP's shape", async () => {
    const agy = fakeAgy();
    await open(agy, {
      mcpServers: [
        { name: "x", command: "node", args: ["s.js"], env: { A: "1" } },
        { type: "http", name: "h", url: "https://mcp.example", headers: { Authorization: "Bearer t" } },
      ],
    });
    expect(agy.requests.find((message) => message.method === "session/new")?.params?.mcpServers).toEqual([
      { name: "x", command: "node", args: ["s.js"], env: [{ name: "A", value: "1" }] },
      { type: "http", name: "h", url: "https://mcp.example", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ]);
  });
});

describe("model, effort and mode", () => {
  const setOptions = (agy: FakeAgy) =>
    agy.requests
      .filter((message) => message.method === "session/set_config_option")
      .map((message) => [message.params?.configId, message.params?.value]);

  it("returns to the session's settings on a turn without overrides", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy, { mode: "default", model: "gemini-3.8-flash" });
    expect(setOptions(agy)).toEqual([]);
    await session.runTurn({ prompt: "one", mode: "auto", model: "claude-sonnet-4-6" });
    expect(setOptions(agy).slice(0, 2)).toEqual([
      ["mode", "auto"],
      ["model", "claude-sonnet-4-6"],
    ]);
    await session.runTurn({ prompt: "two" });
    expect(setOptions(agy).slice(2)).toEqual([
      ["mode", "default"],
      ["model", "gemini-3.8-flash"],
    ]);
  });

  it("puts a turn's settings back before the session closes, for whoever resumes it", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy, { mode: "default" });
    await session.runTurn({ prompt: "one", mode: "auto" });
    await session.close();
    expect(setOptions(agy)).toEqual([
      ["mode", "auto"],
      ["mode", "default"],
    ]);
  });

  it("returns to agy's own settings when the session was opened without any", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "one", mode: "plan", effort: "low" });
    await session.runTurn({ prompt: "two", model: "claude-sonnet-4-6" });
    await session.runTurn({ prompt: "three" });
    expect(setOptions(agy)).toEqual([
      ["mode", "plan"],
      ["thought_level", "low"],
      ["mode", "default"],
      ["thought_level", "high"],
      ["model", "claude-sonnet-4-6"],
      ["model", "gemini-3.8-flash"],
    ]);
  });

  it("takes the model id default as the model agy opened with", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy, { model: "claude-sonnet-4-6" });
    await session.runTurn({ prompt: "x", model: "default" });
    expect(setOptions(agy).slice(0, 2)).toEqual([
      ["model", "claude-sonnet-4-6"],
      ["model", "gemini-3.8-flash"],
    ]);
  });

  it("forgets a sent model once agy reports another one", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy, { model: "gemini-3.8-flash-high" });
    agy.update({ sessionUpdate: "config_option_update", configOptions: configOptions({ model: "claude-sonnet-4-6" }) });
    await tick();
    await session.runTurn({ prompt: "y" });
    expect(setOptions(agy)).toEqual([
      ["model", "gemini-3.8-flash-high"],
      ["model", "gemini-3.8-flash-high"],
    ]);
  });

  it("starts the next turn only after an aborted turn's setting request answers", async () => {
    const held: RpcMessage[] = [];
    const agy = fakeAgy({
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
    const order = agy.requests
      .filter((message) => message.method === "session/set_config_option" || message.method === "session/prompt")
      .map((message) => (message.method === "session/prompt" ? "prompt" : message.params?.value));
    expect(order).toEqual(["claude-sonnet-4-6", "gemini-3.8-flash", "prompt"]);
  });

  it("rejects an unlisted model, sends a legacy id as-is, and checks efforts", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy);
    await expect(session.runTurn({ prompt: "x", model: "nope" })).rejects.toMatchObject({
      name: "AgyTurnError",
      kind: "invalid_request",
      code: "model_unavailable",
    });
    await session.runTurn({ prompt: "x", model: "gemini-3.8-flash-high" });
    expect(setOptions(agy)).toContainEqual(["model", "gemini-3.8-flash-high"]);
    const error = await session.runTurn({ prompt: "x", effort: "max" }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: "invalid_request", code: "effort_unavailable" });
    expect((error as Error).message).toContain("low, medium, high");
    await session.runTurn({ prompt: "x", effort: "low" });
    expect(setOptions(agy)).toContainEqual(["thought_level", "low"]);
  });

  it("ignores an effort for a model without thinking levels", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "x", model: "claude-sonnet-4-6", effort: "high" });
    expect(setOptions(agy)[0]).toEqual(["model", "claude-sonnet-4-6"]);
    expect(setOptions(agy)).not.toContainEqual(["thought_level", "high"]);
  });

  it("rejects a mode agy does not offer", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy);
    await expect(session.runTurn({ prompt: "x", mode: "yolo" })).rejects.toMatchObject({ code: "mode_unavailable" });
  });
});

describe("a turn's stream", () => {
  it("splits prose at tool calls and reports tools once", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        fake.say("Let me ");
        fake.say("look.");
        const call = {
          toolCallId: "call_1",
          name: "run_command",
          kind: "execute",
          title: "false",
          rawInput: { CommandLine: "false" },
        };
        fake.update({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
        fake.update({ sessionUpdate: "tool_call_update", ...call, status: "pending" });
        fake.update({
          sessionUpdate: "tool_call_update",
          ...call,
          status: "completed",
          rawOutput: { output: "", exit_code: 1 },
        });
        fake.say("It failed.");
        fake.update({
          sessionUpdate: "plan",
          entries: [
            { content: "a", status: "completed" },
            { content: "b", status: "pending" },
            { content: "c", status: "pending" },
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
    expect(results).toEqual([
      {
        callId: "call_1",
        content: { output: "", exit_code: 1 },
        isError: true,
        structured: { output: "", exit_code: 1 },
      },
    ]);
  });

  it("streams agent_thought_chunk to onThinkingDelta while keeping prose separate", async () => {
    const agy = fakeAgy({
      onPrompt(message, fake) {
        fake.think("planning");
        fake.say("Done.");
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
  });

  it("sends images as base64 blocks, and refuses ones agy can't take", async () => {
    const dir = home();
    writeFileSync(join(dir, "a.png"), Buffer.from([1, 2, 3]));
    writeFileSync(join(dir, "a.tiff"), Buffer.from([1]));
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy);
    await session.runTurn({ prompt: "see", imagePaths: [join(dir, "a.png")] });
    expect(agy.prompts()[0]?.params?.prompt).toEqual([
      { type: "text", text: "see" },
      { type: "image", mimeType: "image/png", data: Buffer.from([1, 2, 3]).toString("base64") },
    ]);
    await expect(session.runTurn({ prompt: "see", imagePaths: [join(dir, "a.tiff")] })).rejects.toMatchObject({
      code: "unsupported_image",
    });
    mkdirSync(join(dir, "folder.png"));
    await expect(session.runTurn({ prompt: "see", imagePaths: [join(dir, "folder.png")] })).rejects.toMatchObject({
      code: "unsupported_image",
    });
    expect(agy.prompts()).toHaveLength(1);
    await session.close();

    const blind = fakeAgy({ image: false, onPrompt: answer("ok") });
    const other = await open(blind);
    await expect(other.runTurn({ prompt: "see", imagePaths: [join(dir, "a.png")] })).rejects.toMatchObject({
      code: "images_unsupported",
    });
  });
});

describe("permission requests", () => {
  const OPTIONS = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Allow for this thread", kind: "allow_always" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];

  /** What agy hears back when it asks during a turn, which ends right after. */
  async function answerTo(
    toolCallId: string,
    options: Partial<CreateAgySessionOptions>,
    onPermissionRequest?: (request: AgyPermissionRequest) => Promise<string>,
  ) {
    const { agy, turn } = await prompted({
      ...options,
      turn: onPermissionRequest ? { onPermissionRequest } : {},
      script: {
        onPrompt: (_message, fake) =>
          fake.ask("p1", "session/request_permission", {
            sessionId: SESSION,
            toolCall: { ...command(toolCallId, "rm x"), rawInput: { CommandLine: "rm x" } },
            options: OPTIONS,
          }),
      },
    });
    agy.endPrompt();
    await turn.promise;
    await rest();
    return agy.reply("p1")?.result;
  }

  it("denies an approval when the host gave no callback", async () => {
    expect(await answerTo("call_1", {})).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
  });

  it("cancels a question when the host gave no callback", async () => {
    expect(await answerTo("interaction_1", {})).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("allows once, never always, when permissions are skipped", async () => {
    expect(await answerTo("call_1", { dangerouslySkipPermissions: true })).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });
  });

  it("hands the request to the callback and sends its answer", async () => {
    const seen: AgyPermissionRequest[] = [];
    const reply = await answerTo("call_1", {}, async (request) => {
      seen.push(request);
      return "always";
    });
    expect(reply).toEqual({ outcome: { outcome: "selected", optionId: "always" } });
    expect(seen[0]).toMatchObject({ kind: "approval", toolCall: { callId: "call_1", name: "Bash", summary: "rm x" } });
    expect(seen[0]?.options.map((option) => option.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
  });

  it("cancels a pending request when the turn ends", async () => {
    expect(await answerTo("call_1", {}, () => new Promise<string>(() => {}))).toEqual({
      outcome: { outcome: "cancelled" },
    });
  });
});

describe("steering", () => {
  it("sends a second prompt and settles after both answer", async () => {
    let first: RpcMessage | undefined;
    const agy = fakeAgy({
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
  });

  it("takes each steer once the prompt before it answers, while the turn goes on", async () => {
    // As agy does: a new prompt ends the one running, steer or not, and the last one stays open for the rest of the turn.
    let running: RpcMessage | undefined;
    const agy = fakeAgy({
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
  });

  it.each(["end_turn", "cancelled"])(
    "fails the turn when agy fails a steer it had taken, though the prompt before it ended with %s",
    async (stopReason) => {
      const agy = fakeAgy({ onPrompt() {} });
      const session = await open(agy);
      const turn = session.runTurn({ prompt: "start" });
      turn.catch(() => {});
      await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
      const steered = session.steer({ prompt: "also this" });
      const [start, steer] = agy.prompts();
      agy.respond(start!.id, { stopReason });
      await steered;
      agy.fail(steer!.id, { code: -32603, message: "model overloaded" });
      await expect(turn).rejects.toMatchObject({ name: "AgyTurnError", message: "model overloaded" });
    },
  );

  it("takes only the next steer when a prompt answers, so a later one can still be refused", async () => {
    const agy = fakeAgy({ onPrompt() {} });
    const session = await open(agy);
    const order: string[] = [];
    const turn = session.runTurn({ prompt: "start" });
    await vi.waitFor(() => expect(agy.prompts()).toHaveLength(1));
    for (const prompt of ["first", "second", "third"]) {
      void session.steer({ prompt }).then(
        () => order.push(`${prompt} taken`),
        () => order.push(`${prompt} refused`),
      );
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
  });
});

describe("opening with an abort signal", () => {
  it("gives up during session/new when the signal aborts", async () => {
    const agy = fakeAgy({ onRequest: (message) => message.method === "session/new" });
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
    const agy = fakeAgy({ onPrompt: answer("first") });
    const ended: Array<{ text: string | undefined }> = [];
    const texts: string[] = [];
    const session = await open(agy, {
      onContinuation: () => ({
        onAssistantText: (text) => texts.push(text),
        onEnd: ({ result }) => ended.push({ text: result?.text }),
      }),
    });
    await session.runTurn({ prompt: "x" });
    agy.say("Daemon finished.");
    agy.measure(200);
    await vi.waitFor(() => expect(ended).toEqual([{ text: "Daemon finished." }]));
    expect(texts).toEqual(["Daemon finished."]);
  });

  it("hands its text over when a new turn takes over, and refuses a turn started from its onEnd", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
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
    agy.say("Late words.");
    await tick();
    expect((await session.runTurn({ prompt: "next" })).text).toBe("ok");
    expect(ended).toEqual([{ text: "Late words." }]);
    await expect(fromOnEnd).rejects.toThrow("already has an active turn");
  });

  it("is not what agy still sends of a cancelled prompt", async () => {
    const started = vi.fn(() => ({}));
    const agy = fakeAgy();
    const session = await open(agy, { onContinuation: started });
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    const { id } = await agy.received("session/prompt");
    controller.abort();
    agy.respond(id, { stopReason: "cancelled" });
    await expect(turn).rejects.toBeInstanceOf(AbortError);
    agy.say("still going", "m1");
    await tick();
    expect(started).not.toHaveBeenCalled();
    await session.close();
  });

  it("is dropped, and permission requests cancelled, without onContinuation", async () => {
    const agy = fakeAgy({ onPrompt: answer("first") });
    const session = await open(agy);
    const texts: string[] = [];
    await session.runTurn({ prompt: "x", onAssistantText: (text) => texts.push(text) });
    agy.say("late");
    agy.ask("p9", "session/request_permission", {
      sessionId: SESSION,
      toolCall: { toolCallId: "call_9", name: "run_command" },
      options: [
        { optionId: "deny", kind: "reject_once" },
        { optionId: "allow", kind: "allow_once" },
      ],
    });
    await vi.waitFor(() =>
      expect(agy.requests.find((message) => message.id === "p9" && !message.method)).toBeDefined(),
    );
    expect(agy.requests.find((message) => message.id === "p9" && !message.method)?.result).toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(texts).toEqual(["first"]);
  });
});

describe("abort and timeout", () => {
  it("honours an abort fired from onSessionId", async () => {
    const agy = fakeAgy({ onPrompt: answer("ok") });
    const session = await open(agy);
    const controller = new AbortController();
    await expect(
      session.runTurn({ prompt: "x", signal: controller.signal, onSessionId: () => controller.abort() }),
    ).rejects.toBeInstanceOf(AbortError);
    await session.runTurn({ prompt: "next" });
    expect(agy.prompts().map((message) => promptText(message))).toEqual(["next"]);
  });

  it("cancels the prompt and keeps the session usable when agy answers", async () => {
    const agy = fakeAgy({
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
  });

  it("closes the session when agy doesn't answer the cancel in time", async () => {
    fakeClock();
    const { agy, session, turn } = await prompted({ interruptGraceMs: 20, turn: { timeoutMs: 10 } });
    const closes: Error[] = [];
    session.onClose((error) => closes.push(error));
    await advance(10);
    expect(methods(agy)).toContain("session/cancel");
    expect(session.closed).toBe(false);
    await advance(20);
    await expect(turn.promise).rejects.toBeInstanceOf(TimeoutError);
    expect(session.closed).toBe(true);
    expect(agy.child.kill).toHaveBeenCalled();
    expect(closes).toHaveLength(1);
  });

  it("lets a turn stay silent when no inactivity timeout was asked for", async () => {
    fakeClock();
    const { turn } = await prompted();
    await advance(20 * 60_000);
    expect(turn.settled).toBe(false);
  });

  it("fails a silent turn, and closes the session, after inactivityTimeoutMs", async () => {
    fakeClock();
    const { session, turn } = await prompted({ inactivityTimeoutMs: 60_000 });
    await advance(59_999);
    expect(turn.settled).toBe(false);
    await advance(1);
    await expect(turn.promise).rejects.toBeInstanceOf(TimeoutError);
    expect(session.closed).toBe(true);
  });

  it("lets a quiet continuation end on its own rather than time out the session", async () => {
    fakeClock();
    const agy = fakeAgy({ onPrompt: answer("first") });
    const ended: Array<{ text: string | undefined; error: string | undefined }> = [];
    const session = await open(agy, {
      inactivityTimeoutMs: 60_000,
      onContinuation: () => ({ onEnd: ({ result, error }) => ended.push({ text: result?.text, error: error?.name }) }),
    });
    await session.runTurn({ prompt: "x" });
    agy.say("Daemon done.");
    await advance(130_000);
    expect(ended).toEqual([{ text: "Daemon done.", error: undefined }]);
    expect(session.closed).toBe(false);
  });

  it("does not time out while a permission request is pending", async () => {
    fakeClock();
    let asked = false;
    const { turn } = await prompted({
      inactivityTimeoutMs: 60_000,
      turn: {
        onPermissionRequest: () => {
          asked = true;
          return new Promise<string>(() => {});
        },
      },
      script: {
        onPrompt: (_message, fake) =>
          fake.ask("p1", "session/request_permission", {
            sessionId: SESSION,
            toolCall: { toolCallId: "call_1", name: "run_command" },
            options: [{ optionId: "deny", kind: "reject_once" }],
          }),
      },
    });
    expect(asked).toBe(true);
    await advance(5 * 60_000);
    expect(turn.settled).toBe(false);
  });
});

describe("process exit", () => {
  it("rejects the running turn with the stderr tail and fires onClose", async () => {
    const agy = fakeAgy();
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
