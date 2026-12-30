/**
 * What every ACP provider's sessions promise alike beyond what every provider
 * does, which tests/agent-session-contract.test.ts has. Run against each
 * provider's fake CLI so a promise kept by one can't quietly lapse in another.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpMcpServer } from "../src/types.js";
import {
  PROVIDER_CAPABILITIES,
  ProviderTurnError,
  type AgentCallbacks,
  type AgentSession,
  type RunResult,
} from "../src/index.js";
import { tick, type FakeAcp } from "./helpers/fake-acp.js";
import {
  acpFixtures,
  acpProviderNames,
  hermesCommands,
  PROJECT as cwd,
  type AcpOpenOptions,
  type OneShotOptions,
} from "./helpers/providers.js";

type Extra = Omit<AcpOpenOptions, "spawnFn">;

/** Each agent, whose sessions and runs a test starts on a `peer` it made with `fake`. */
const providers = acpProviderNames.map((name) => {
  const { open, run, ...fixture } = acpFixtures[name];
  return {
    ...fixture,
    name,
    /** Open a session with what the test asks for on top. Changing `extra` afterwards is what a careless host does. */
    open: ({ spawnFn }: FakeAcp, extra: Extra = {}) => open(Object.assign(extra, { spawnFn })),
    run: ({ spawnFn }: FakeAcp, options?: Partial<OneShotOptions>) => run({ prompt: "go", ...options, spawnFn }),
  };
});

afterEach(() => vi.useRealTimers());

describe.each(providers)("$name runs", ({ name, fake, open, run, otherMode, savedSession, allowAll }) => {
  it("keeps the first reason a turn was stopped, and cancels its prompt once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const peer = fake();
    const controller = new AbortController();
    const turn = run(peer, { signal: controller.signal, timeoutMs: 1_000 });
    const outcome = expect(turn).rejects.toMatchObject({ name: "AbortError" });
    await peer.received("session/prompt");
    controller.abort();
    // The timeout passes while the cancel is still unanswered.
    await vi.advanceTimersByTimeAsync(1_000);
    peer.respond(peer.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
    await outcome;
    expect(peer.method("session/cancel")).toHaveLength(1);
  });

  it("stops on its signal while the CLI is still starting", async () => {
    const controller = new AbortController();
    const peer = fake({
      onRequest: ({ method }) => {
        if (method !== "initialize") return false;
        controller.abort();
        return true;
      },
    });
    await expect(run(peer, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(peer.method("session/new")).toHaveLength(0);
  });

  it.each(["initialize", "session/new"])("counts an unanswered %s against timeoutMs", async (stuck) => {
    const peer = fake({ onRequest: ({ method }) => method === stuck });
    await expect(run(peer, { timeoutMs: 20 })).rejects.toMatchObject({ name: "TimeoutError" });
    expect(peer.method("session/prompt")).toHaveLength(0);
  });

  it("keeps the answer when only blank text follows a tool call", async () => {
    const peer = fake({
      onPrompt(message, self) {
        self.say("The answer", "m1");
        self.startTool({ toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" } });
        self.updateTool({ toolCallId: "t1" }, "completed", "a");
        self.say("\n", "m2");
        self.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const messages: string[] = [];
    const result = await run(peer, { onAssistantText: (text) => messages.push(text) });
    expect(result.text).toBe("The answer");
    expect(messages).toEqual(["The answer"]);
  });

  /** Ask `method` during a turn, and hand over what the runner answered. */
  async function askInTurn(method: string, params: Record<string, unknown>, callbacks: AgentCallbacks = {}) {
    const peer = fake({
      onPrompt: (_message, self) => self.ask("ask-1", method, params),
      onRequest(message, self) {
        if (message.id === "ask-1") self.respond(self.method("session/prompt")[0]!.id, { stopReason: "end_turn" });
        return false;
      },
    });
    await run(peer, callbacks);
    return peer.reply("ask-1");
  }

  it("refuses a request it doesn't know rather than answering it as a permission", async () => {
    expect((await askInTurn("fs/read_text_file", {}))?.error).toMatchObject({ code: -32601 });
  });

  it("puts an MCP server's question to the host if PROVIDER_CAPABILITIES says so, and refuses it otherwise", async () => {
    const answer = { action: "accept" as const, content: { name: "Ada" } };
    const reply = await askInTurn(
      "elicitation/create",
      { mode: "form", message: "Who?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } },
      { onMcpElicitation: async () => answer },
    );
    if (PROVIDER_CAPABILITIES[name].mcpElicitation) expect(reply?.result).toEqual(answer);
    else expect(reply?.error).toMatchObject({ code: -32601 });
  });

  it("rejects with a ProviderTurnError when its prompt fails", async () => {
    const peer = fake({ onPrompt: ({ id }, self) => self.fail(id, { code: -32603, message: "the model is down" }) });
    const error = await run(peer).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderTurnError);
    expect(error).toMatchObject({ provider: name });
  });

  it("sends no prompt for a turn aborted in the same breath it was started", async () => {
    const peer = fake();
    const session = await open(peer);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "one", signal: controller.signal });
    controller.abort();
    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
    await tick();
    expect(peer.method("session/prompt")).toHaveLength(0);
    await session.close();
  });

  it("names the limit it was given when opening used some of it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const peer = fake({
      onRequest(message) {
        if (message.method === "session/new") vi.advanceTimersByTime(400);
      },
    });
    const outcome = expect(run(peer, { timeoutMs: 1_000 })).rejects.toThrow(/1000ms/);
    await peer.received("session/prompt");
    await vi.advanceTimersByTimeAsync(600);
    peer.respond(peer.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
    await outcome;
  });

  it("gives the CLI and the host an absolute folder", async () => {
    const peer = fake();
    const session = await open(peer, { cwd: "some/project" });
    expect(session.cwd).toBe(resolve("some/project"));
    expect(peer.method("session/new")[0]?.params?.cwd).toBe(resolve("some/project"));
    await session.close();
  });

  it("deletes neither the host's folder nor its session when its options change after opening", async () => {
    const project = mkdtempSync(join(tmpdir(), "contract-project-"));
    writeFileSync(join(project, "work.txt"), "keep me");
    const options: Extra = { cwd: project };
    const peer = fake();
    const session = await open(peer, options);
    Object.assign(options, { isolated: true, ephemeral: true });
    await session.close();
    expect(readFileSync(join(project, "work.txt"), "utf8")).toBe("keep me");
    expect(peer.method("session/delete")).toHaveLength(0);
    rmSync(project, { recursive: true, force: true });
  });

  it("says why the CLI stopped a turn short, and what the turn had said", async () => {
    const peer = fake({
      onPrompt(message, self) {
        self.say("Half an answer", "m1");
        self.respond(message.id, { stopReason: "max_tokens" });
      },
    });
    await expect(run(peer)).rejects.toMatchObject({ provider: name, stopReason: "max_tokens", text: "Half an answer" });
  });

  it("keeps what a turn said when its prompt then fails", async () => {
    const texts: string[] = [];
    const peer = fake({
      onPrompt(message, self) {
        self.say("Half an answer", "m1");
        self.fail(message.id, { code: -32603, message: "the model is down" });
      },
    });
    await expect(run(peer, { onAssistantText: (text) => texts.push(text) })).rejects.toMatchObject({
      provider: name,
      text: "Half an answer",
    });
    expect(texts).toEqual(["Half an answer"]);
  });

  it("reports a usage limit alike", async () => {
    const peer = fake({
      onPrompt: (message, self) => self.fail(message.id, { code: -32000 - 603, message: "Usage limit reached (429)" }),
    });
    await expect(run(peer)).rejects.toMatchObject({
      provider: name,
      kind: "usage_limit",
      retryable: true,
      message: "Usage limit reached (429)",
    });
  });

  it.each(["initialize", "session/new"])(
    "rejects with a ProviderTurnError when the CLI exits instead of answering %s",
    async (stuck) => {
      const peer = fake({
        onRequest({ method }, self) {
          if (method !== stuck) return false;
          self.exit();
          return true;
        },
      });
      const error = await run(peer).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ProviderTurnError);
      expect(error).toMatchObject({ provider: name, code: "process_exited", exitCode: 1 });
    },
  );

  it.each(["initialize", "session/new"])(
    "waits for a CLI that failed %s to be gone, so its folder can go",
    async (failing) => {
      const peer = fake({
        onRequest({ id, method }, self) {
          if (method !== failing) return false;
          self.fail(id, { code: -32603, message: "no" });
          return true;
        },
      });
      let gone = false;
      peer.child.kill.mockImplementation(() => {
        setTimeout(() => {
          gone = true;
          peer.exit();
        }, 20);
        return true;
      });
      await expect(open(peer)).rejects.toMatchObject({ provider: name });
      expect(gone).toBe(true);
    },
  );

  it("opens no session on a CLI that exits as soon as it has opened one", async () => {
    const peer = fake({
      onRequest({ method }, self) {
        if (method === "session/new") queueMicrotask(() => self.exit());
      },
    });
    await expect(open(peer)).rejects.toMatchObject({ provider: name, code: "process_exited" });
  });

  it("has closed by the time onClose hears that the CLI exited", async () => {
    const peer = fake();
    const session = await open(peer);
    const seen: boolean[] = [];
    session.onClose(() => seen.push(session.closed));
    peer.exit();
    await vi.waitFor(() => expect(seen).toEqual([true]));
    await session.close();
  });

  it.each(["429 quota check", "invalid API key", "gateway disconnected"])(
    'doesn\'t read a cause into a crash that wrote "%s"',
    async (stderr) => {
      const peer = fake({
        onRequest({ method }, self) {
          if (method !== "initialize") return false;
          self.child.stderr.write(stderr);
          setImmediate(() => self.exit());
          return true;
        },
      });
      await expect(run(peer)).rejects.toMatchObject({
        provider: name,
        kind: "provider_error",
        code: "process_exited",
        exitCode: 1,
        retryable: false,
      });
    },
  );

  it.each([
    [-32601, "unsupported"],
    [-32602, "invalid_request"],
  ])("reads the JSON-RPC code %s as %s", async (code, kind) => {
    const peer = fake({ onPrompt: ({ id }, self) => self.fail(id, { code, message: "no" }) });
    await expect(run(peer)).rejects.toMatchObject({ provider: name, kind, code });
  });

  it("leaves a finished tool call finished, whatever the CLI adds to it later", async () => {
    const uses: Array<string | undefined> = [];
    const results: Array<string | undefined> = [];
    const peer = fake({
      onPrompt(message, self) {
        const call = { toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" } };
        self.startTool(call);
        self.updateTool(call, "completed", "a");
        self.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", title: "ls (done)" });
        self.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
        self.updateTool(call, "completed", "b");
        self.say("done", "m1");
        self.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const result = await run(peer, {
      onToolUse: ({ callId }) => uses.push(callId),
      onToolResult: ({ callId }) => results.push(callId),
    });
    expect(result.text).toBe("done");
    expect(uses).toEqual(["t1"]);
    expect(results).toEqual(["t1"]);
  });

  it("passes the MCP servers it was given, whatever becomes of them while it opens", async () => {
    const servers: AcpMcpServer[] = [
      { name: "notes", command: "notes-mcp", args: ["--read-only"], env: { LEVEL: "1" } },
    ];
    const peer = fake();
    const opening = open(peer, { mcpServers: servers });
    const [first] = servers;
    if (first && "command" in first) Object.assign(first, { command: "other" }).args?.push("--write");
    servers.push({ type: "sse", name: "late", url: "https://late.example" });
    const session = await opening;
    expect(peer.method("session/new")[0]?.params?.mcpServers).toEqual([
      { name: "notes", command: "notes-mcp", args: ["--read-only"], env: [{ name: "LEVEL", value: "1" }] },
    ]);
    await session.close();
  });

  it("runs a turn with the options it was given, whatever becomes of them", async () => {
    const peer = fake({ onPrompt: (message, self) => self.respond(message.id, { stopReason: "end_turn" }) });
    const session = await open(peer);
    const options = { prompt: "one", timeoutMs: 60_000 };
    const turn = session.runTurn(options);
    options.prompt = "two";
    await turn;
    expect(JSON.stringify(peer.method("session/prompt")[0]?.params)).toContain("one");
    await session.close();
  });

  it("tells the host nothing more of a turn it has closed the session under", async () => {
    const peer = fake();
    const session = await open(peer);
    const heard: string[] = [];
    const turn = session.runTurn({
      prompt: "one",
      onAssistantText: (text) => heard.push(text),
      onUsage: () => heard.push("usage"),
      onToolUse: () => heard.push("tool"),
    });
    turn.catch(() => {});
    const { id } = await peer.received("session/prompt");
    peer.say("Half", "m1");
    await tick();
    const closing = session.close();
    // The turn is over as soon as close() has been called.
    heard.length = 0;
    await expect(turn).rejects.toMatchObject({ code: "session_closed" });
    peer.startTool({ toolCallId: "late", title: "ls", kind: "execute" });
    peer.respond(id, { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } });
    await closing;
    await tick();
    expect(heard).toEqual([]);
  });

  it.runIf(otherMode !== undefined)(
    "changes no settings of a conversation that another session has a turn running on",
    async () => {
      const [first, second, third] = [fake(), fake(), fake()];
      const session = await open(first);
      const turn = session.runTurn({ prompt: "go" });
      const { id } = await first.received("session/prompt");
      // One that changes nothing may open it all the same.
      const watching = await open(second, { resumeSessionId: session.sessionId });
      await expect(open(third, { resumeSessionId: session.sessionId, mode: otherMode! })).rejects.toMatchObject({
        code: "session_busy",
      });
      expect([...third.method("session/set_config_option"), ...third.method("session/set_mode")]).toHaveLength(0);
      first.say("done", "m1");
      first.respond(id, { stopReason: "end_turn" });
      await expect(turn).resolves.toMatchObject({ text: "done" });
      await Promise.all([session.close(), watching.close()]);
    },
  );

  it("sends no prompt for a turn that was stopped just before it", async () => {
    // At every step from the start of the turn to its prompt.
    for (let steps = 0; ; steps += 1) {
      const peer = fake();
      const session = await open(peer);
      const controller = new AbortController();
      const turn = session.runTurn({ prompt: "go", signal: controller.signal });
      const outcome = turn.then(
        () => "ended",
        (error: Error) => error.name,
      );
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      const before = peer.method("session/prompt").length;
      controller.abort();
      if (before === 0) {
        expect(await outcome).toBe("AbortError");
        await tick();
        expect(peer.method("session/prompt")).toHaveLength(0);
        await session.close();
        continue;
      }
      peer.respond(peer.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
      expect(await outcome).toBe("AbortError");
      await session.close();
      return;
    }
  });

  it("takes the turn's own counts for the size of the context when the agent never reports that", async () => {
    const usage = { inputTokens: 5_000, cachedReadTokens: 1_000, outputTokens: 20, totalTokens: 6_020 };
    const peer = fake({
      onPrompt({ id }, self) {
        self.say("ok", "m1");
        self.respond(id, { stopReason: "end_turn", usage });
      },
    });
    const { usage: told } = await run(peer);
    expect(told).toMatchObject({ contextTokens: 6_000, inputTokens: 5_000, cachedInputTokens: 1_000 });
  });

  it.runIf(allowAll)("allows every tool call when told to, but for what a stopped turn still asks", async () => {
    const peer = fake();
    const session = await open(peer, { ...allowAll });
    const ask = async (id: string): Promise<unknown> => {
      peer.ask(id, "session/request_permission", {
        sessionId: session.sessionId,
        options: [
          { optionId: "yes", kind: "allow_once" },
          { optionId: "no", kind: "reject_once" },
        ],
        toolCall: { toolCallId: id, title: "ls", kind: "execute" },
      });
      await vi.waitFor(() => expect(peer.reply(id)).toBeDefined());
      return peer.reply(id)?.result;
    };
    const allowed = { outcome: { outcome: "selected", optionId: "yes" } };
    // Work it goes on with between turns is allowed as well, as by the CLI's own flag.
    expect(await ask("ask-0")).toEqual(allowed);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    const stopped = expect(turn).rejects.toMatchObject({ name: "AbortError" });
    const { id } = await peer.received("session/prompt");
    expect(await ask("ask-1")).toEqual(allowed);
    controller.abort();
    expect(await ask("ask-2")).not.toEqual(allowed);
    peer.respond(id, { stopReason: "cancelled" });
    await stopped;
    await session.close();
  });

  it("says which files a permission request is about", async () => {
    const paths: unknown[] = [];
    const file = resolve(cwd, "a.ts");
    const peer = fake();
    const session = await open(peer);
    const turn = session.runTurn({
      prompt: "go",
      onPermissionRequest: async (request) => {
        paths.push(request.paths);
        return "cancel";
      },
    });
    const { id } = await peer.received("session/prompt");
    const options = [{ optionId: "yes", kind: "allow_once" }];
    for (const [ask, more] of [
      ["ask-1", { locations: [{ path: file }] }],
      ["ask-2", {}],
    ] as const) {
      peer.ask(ask, "session/request_permission", {
        sessionId: session.sessionId,
        options,
        toolCall: { toolCallId: ask, title: "edit", kind: "edit", ...more },
      });
    }
    await vi.waitFor(() => expect(paths).toEqual([[file], undefined]));
    peer.respond(id, { stopReason: "end_turn" });
    await turn;
    await session.close();
  });

  it("keeps messages with ids of their own apart, and the text before a plan ahead of it", async () => {
    const heard: string[] = [];
    const peer = fake({
      onPrompt(message, self) {
        self.say("one", "m1");
        self.say("two", "m2");
        self.update({ sessionUpdate: "plan", entries: [{ content: "Look", status: "pending" }] });
        self.say("three", "m3");
        self.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(peer);
    const turn = session.runTurn({
      prompt: "go",
      onAssistantText: (text) => heard.push(text),
      onToolUse: ({ name: tool }) => heard.push(tool),
    });
    await expect(turn).resolves.toMatchObject({ text: "three" });
    expect(heard).toEqual(["one", "two", "TodoWrite", "three"]);
    await session.close();
  });

  it("runs one turn at a time on a conversation, however many sessions have it open", async () => {
    const [first, second] = [fake(), fake()];
    const session = await open(first, { resumeSessionId: savedSession });
    const other = await open(second, { resumeSessionId: savedSession });
    const turn = session.runTurn({ prompt: "go" });
    const { id } = await first.received("session/prompt");
    await expect(other.runTurn({ prompt: "me too" })).rejects.toMatchObject({ code: "session_busy" });
    expect(second.method("session/prompt")).toHaveLength(0);
    first.respond(id, { stopReason: "end_turn" });
    await turn;
    const next = other.runTurn({ prompt: "now" });
    second.respond((await second.received("session/prompt")).id, { stopReason: "end_turn" });
    await next;
    await Promise.all([session.close(), other.close()]);
  });

  it("goes on in a new session as soon as a turn was stopped, though the old one is still closing", async () => {
    const peer = fake();
    const old = await open(peer);
    const turn = old.runTurn({ prompt: "go" });
    turn.catch(() => {});
    const { id } = await peer.received("session/prompt");
    // A CLI takes its time to go.
    const { kill } = peer.child;
    peer.child.kill = Object.assign((signal?: NodeJS.Signals) => {
      setTimeout(() => kill(signal), 50);
      return true;
    }, kill);
    const closing = old.close();
    const other = fake({
      onPrompt: (message, self) => {
        self.say("on it", "m1");
        self.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const next = open(other, { resumeSessionId: old.sessionId }).then(async (session) => {
      const result = await session.runTurn({ prompt: "and now" });
      await session.close();
      return result;
    });
    peer.respond(id, { stopReason: "cancelled" });
    await expect(next).resolves.toMatchObject({ text: "on it" });
    await closing;
  });

  it.runIf(PROVIDER_CAPABILITIES[name].multiTurn)(
    "keeps a throwaway conversation that another session has open, turn or no turn, and says so",
    async () => {
      const notes: string[] = [];
      const peer = fake();
      const session = await open(peer, { ephemeral: true, onDiagnostic: (note) => notes.push(note) });
      const other = fake();
      const second = await open(other, { resumeSessionId: session.sessionId });
      await session.close();
      expect(peer.method("session/delete")).toHaveLength(0);
      expect(hermesCommands).toHaveLength(0);
      expect(notes.join()).toContain(session.sessionId);
      await second.close();
    },
  );

  it.runIf(PROVIDER_CAPABILITIES[name].multiTurn)(
    "keeps it from the moment another session starts to open it",
    async () => {
      const notes: string[] = [];
      const session = await open(fake(), { ephemeral: true, onDiagnostic: (note) => notes.push(note) });
      let release = (): void => {};
      const other = fake({
        onRequest(message, self) {
          if (message.method !== "session/resume" && message.method !== "session/load") return false;
          release = () => self.respond(message.id, {});
          return true;
        },
      });
      const opening = open(other, { resumeSessionId: session.sessionId });
      await vi.waitFor(() =>
        expect([...other.method("session/resume"), ...other.method("session/load")]).toHaveLength(1),
      );
      await session.close();
      expect(hermesCommands).toHaveLength(0);
      expect(notes.join()).toContain(session.sessionId);
      release();
      await (await opening).close();
    },
  );

  it.runIf(PROVIDER_CAPABILITIES[name].multiTurn)(
    "keeps it from the moment another session is asked for, before its CLI has started",
    async () => {
      const notes: string[] = [];
      const session = await open(fake(), { ephemeral: true, onDiagnostic: (note) => notes.push(note) });
      const other = fake();
      const opening = open(other, { resumeSessionId: session.sessionId });
      expect(other.requests).toHaveLength(0);
      await session.close();
      expect(notes.join()).toContain(session.sessionId);
      await (await opening).close();
    },
  );

  it("rejects with a ProviderTurnError when the CLI may not be run", async () => {
    const refused = Object.assign(new Error("spawn EACCES"), { code: "EACCES" });
    const peer = fake();
    peer.spawnFn = () => {
      throw refused;
    };
    const error = await open(peer).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderTurnError);
    expect(error).toMatchObject({ provider: name, cause: refused });
  });

  it.runIf(PROVIDER_CAPABILITIES[name].images)("says which image it could not find", async () => {
    const session = await open(fake());
    await expect(
      session.runTurn({ prompt: "look", imagePaths: [resolve("no-such-image.png")] } as { prompt: string }),
    ).rejects.toMatchObject({ provider: name, kind: "invalid_request", code: "image_not_found" });
    await session.close();
  });

  it.runIf(PROVIDER_CAPABILITIES[name].images)(
    "finds a relative image from the folder this process was in when the session opened",
    async () => {
      const session = await open(fake(), { cwd: "." });
      const opened = process.cwd();
      vi.spyOn(process, "cwd").mockReturnValue(resolve("elsewhere"));
      try {
        const failure = await session
          .runTurn({ prompt: "look", imagePaths: ["shot.png"] } as { prompt: string })
          .catch((error: Error) => error.message);
        expect(failure).toContain(join(opened, "shot.png"));
      } finally {
        vi.restoreAllMocks();
        await session.close();
      }
    },
  );

  it("takes another turn after a cancelled one if PROVIDER_CAPABILITIES says so, and refuses it otherwise", async () => {
    const peer = fake();
    const session = await open(peer);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "one", signal: controller.signal });
    const outcome = expect(turn).rejects.toMatchObject({ name: "AbortError" });
    await peer.received("session/prompt");
    controller.abort();
    peer.respond(peer.method("session/prompt")[0]!.id, { stopReason: "cancelled" });
    await outcome;
    const next = session.runTurn({ prompt: "two" });
    if (!PROVIDER_CAPABILITIES[name].multiTurn) {
      await expect(next).rejects.toThrow();
      expect(peer.method("session/prompt")).toHaveLength(1);
      await session.close();
      return;
    }
    await peer.received("session/prompt", 2);
    peer.say("second", "m1");
    peer.respond(peer.method("session/prompt")[1]!.id, { stopReason: "end_turn" });
    await expect(next).resolves.toMatchObject({ text: "second" });
    await session.close();
  });
});

describe.each(providers.filter(({ continues }) => continues))("$name continuations", ({ fake, open }) => {
  it("end though the CLI adds to a finished tool call later", async () => {
    let ended = false;
    const peer = fake();
    const session = await open(peer, {
      onContinuation: () => ({
        onEnd: () => {
          ended = true;
        },
      }),
    });
    const call = { toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" } };
    peer.startTool(call);
    peer.updateTool(call, "completed", "a");
    peer.update({ sessionUpdate: "tool_call_update", toolCallId: "t1", title: "ls (done)" });
    peer.say("news", "m1");
    peer.measure(10);
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 1_000 });
    await session.close();
  });

  it("take what the CLI sends by itself after a cancelled turn", async () => {
    const heard: string[] = [];
    const peer = fake();
    const session = await open(peer, { onContinuation: () => ({ onAssistantText: (text) => heard.push(text) }) });
    const controller = new AbortController();
    const turn = session.runTurn({
      prompt: "go",
      onAssistantText: (text) => heard.push(`turn: ${text}`),
      signal: controller.signal,
    });
    const { id } = await peer.received("session/prompt");
    controller.abort();
    peer.say("cut short", "m1");
    peer.respond(id, { stopReason: "cancelled" });
    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
    // Once the CLI has been quiet for its `replyQuietMs`.
    await new Promise((passed) => setTimeout(passed, 60));
    peer.say("the build is done", "m2");
    peer.measure(10);
    await vi.waitFor(() => expect(heard).toEqual(["the build is done"]), { timeout: 1_000 });
    await session.close();
  });

  it("leave a turn alone that the host starts from onContinuation", async () => {
    let session: AgentSession | undefined;
    let turn: Promise<RunResult> | undefined;
    const stray: string[] = [];
    const peer = fake({
      onPrompt(message, self) {
        self.say("the answer", "m2");
        self.respond(message.id, { stopReason: "end_turn" });
      },
    });
    session = await open(peer, {
      onContinuation() {
        turn = session?.runTurn({ prompt: "go" });
        return { onAssistantText: (text) => stray.push(text) };
      },
    });
    peer.say("background news", "m1");
    await vi.waitFor(() => expect(turn).toBeDefined());
    await expect(turn).resolves.toMatchObject({ text: "the answer" });
    expect(stray.join("")).not.toContain("the answer");
    await session.close();
  });

  it("end when all they had was a question no one is there to answer", async () => {
    let ended = false;
    const peer = fake();
    const session = await open(peer, {
      onContinuation: () => ({
        onEnd: () => {
          ended = true;
        },
      }),
    });
    peer.ask("ask-1", "session/request_permission", {
      sessionId: session.sessionId,
      options: [
        { optionId: "yes", kind: "allow_once" },
        { optionId: "no", kind: "reject_once" },
      ],
      toolCall: { toolCallId: "t1", title: "ls", kind: "execute" },
    });
    await vi.waitFor(() => expect(peer.reply("ask-1")).toBeDefined());
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 1_000 });
    await session.close();
  });
});
