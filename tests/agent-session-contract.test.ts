/**
 * What `AgentSession` promises on every provider, Claude and Codex included.
 * What ACP providers have in common beyond it is in session-contract.test.ts.
 */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  PROVIDER_CAPABILITIES,
  ProviderTurnError,
  type AgentProvider,
  type AgentSession,
  type AgentTurnOptions,
  type BackgroundAgentInfo,
  type ProviderCapabilities,
  type ToolUseInfo,
} from "../src/index.js";
import type { AgentCallbacks, SpawnFn } from "../src/types.js";
import { fakeClock, playOut, rest } from "./helpers/clock.js";
import { tick } from "./helpers/fake-acp.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { EXECUTABLE } from "./helpers/fake-claude.js";
import { providerFixtures, providerNames, type OpenOptions, type ProviderCli } from "./helpers/providers.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

/** Set, it is thrown as the runner notes a tool call: a failure of the
 * library's own, on a message that every provider's CLI can send. */
const fault = vi.hoisted((): { now?: Error } => ({}));
vi.mock("../src/tool-calls.js", async (original) => {
  const { createToolCallLedger, ...others } = await original<typeof import("../src/tool-calls.js")>();
  return {
    ...others,
    createToolCallLedger() {
      const ledger = createToolCallLedger();
      return {
        ...ledger,
        use(id: string | undefined) {
          if (fault.now) throw fault.now;
          return ledger.use(id);
        },
      };
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  delete fault.now;
});

/** A session, and the CLI under it. */
async function setup(
  provider: AgentProvider,
  options: Omit<Partial<OpenOptions>, "spawnFn"> = {},
): Promise<ProviderCli & { session: AgentSession }> {
  const fixture = providerFixtures[provider];
  const cli = fixture.cli();
  return { ...cli, session: await fixture.open({ ...cli.options, ...options }) };
}

/** What not every provider's turn takes, with the capability that says so. */
const optionalTurnOptions = [
  ["imagePaths", "images", { imagePaths: ["shot.png"] }],
  ["model", "turnSettings", { model: "some-model" }],
  ["effort", "turnSettings", { effort: "high" }],
] as const satisfies ReadonlyArray<readonly [string, keyof ProviderCapabilities, Partial<AgentTurnOptions>]>;

/** Options that a provider must not leave out without a word, since they say what
 * the agent may do, whose conversation it has or what it costs: a value
 * of each, and the providers whose sessions and turns take it. Written down here
 * and not read from the source, which would agree with itself. */
const boundaryOptions: ReadonlyArray<
  readonly [name: string, value: unknown, sessions: readonly AgentProvider[], turns: readonly AgentProvider[]]
> = [
  ["isolated", true, ["claude", "agy", "opencode", "hermes"], []],
  ["ephemeral", true, ["agy", "opencode", "hermes"], []],
  ["forkSessionId", "0199aaaa-1111-7222-8333-444444444444", ["claude", "agy", "opencode", "hermes"], []],
  ["appendSystemPrompt", "Never delete files.", ["claude", "codex", "agy", "opencode", "grok"], []],
  ["mcpServers", [{ name: "docs", command: "docs-mcp" }], ["claude", "agy", "opencode", "hermes", "grok"], []],
  ["permissionMode", "plan", ["claude", "opencode"], []],
  ["mode", "plan", ["agy", "opencode", "hermes"], ["agy", "opencode", "hermes"]],
  ["sandboxPolicy", { type: "readOnly" }, [], ["codex"]],
  ["tools", ["Read"], ["claude"], []],
  // No tools at all.
  ["tools", [], ["claude"], []],
  ["disallowedTools", ["Bash"], ["claude"], []],
  ["allowedTools", ["Read"], ["claude"], []],
  ["dangerouslySkipPermissions", true, ["agy", "hermes"], []],
  ["dangerouslyBypassApprovalsAndSandbox", true, ["codex"], []],
  ["eagerMcpServers", ["docs"], ["agy"], []],
  ["hooks", { PreToolUse: [{ hooks: [] }] }, ["claude"], []],
  ["serviceTier", "fast", ["hermes"], ["codex", "hermes"]],
  ["config", { model_verbosity: "low" }, ["codex", "opencode"], []],
  ["settings", { permissions: { deny: ["Bash"] } }, ["claude"], []],
  ["settingSources", ["project"], ["claude"], []],
  // None of the user's settings.
  ["settingSources", [], ["claude"], []],
  ["strictMcpConfig", true, ["claude"], []],
  ["newSessionId", "0199aaaa-1111-7222-8333-444444444444", ["claude"], []],
  [
    "resumeSessionId",
    "0199aaaa-1111-7222-8333-444444444444",
    ["claude", "codex", "agy", "opencode", "hermes", "grok"],
    [],
  ],
  ["developerInstructions", "Never delete files.", [], []],
  ["reasoningEffort", "high", [], []],
  ["effort", "high", ["claude", "agy", "opencode", "hermes", "grok"], ["codex", "agy", "opencode", "hermes"]],
  [
    "model",
    "some-model",
    ["claude", "codex", "agy", "opencode", "hermes", "grok"],
    ["codex", "agy", "opencode", "hermes"],
  ],
  ["turnCwd", "/tmp/worktree", [], ["codex"]],
  ["forkConfig", { mcp_servers: {} }, [], []],
  ["profile", "work", ["hermes"], []],
  ["geminiDir", "/tmp/gemini", ["agy"], []],
  ["appDataDir", "other", ["agy"], []],
  ["authMethod", "gemini-api-key", ["agy"], []],
  // A CLI that runs already, with an account, permissions or a conversation of its own.
  ["process", { closed: false }, ["agy"], []],
  ["appServerClient", { closed: false }, [], []],
  ["appServerSession", { closed: false }, [], []],
];

/** Whether a prompt has an image: it names one by its path, or carries its bytes. */
const carries = (prompt: string, path: string, bytes: string): boolean =>
  [JSON.stringify(path).slice(1, -1), Buffer.from(bytes).toString("base64")].some((form) => prompt.includes(form));

/** Waits until the CLI has been sent a prompt. Fails when the turn ends first, or nothing comes. */
async function sent(prompts: () => number, turn?: Promise<unknown>): Promise<void> {
  let ended: string | undefined;
  turn?.then(
    () => {
      ended = "it resolved";
    },
    (error: unknown) => {
      ended = String(error);
    },
  );
  await vi.waitFor(
    () => {
      if (prompts() === 0)
        throw new Error(`the CLI was sent no prompt${ended ? `, and the turn ended: ${ended}` : ""}`);
    },
    { interval: 1 },
  );
}

/** Every callback, each of which notes its name in `told`. */
function noteCallbacks(told: string[]): AgentCallbacks {
  const note = (name: string) => () => void told.push(name);
  return {
    onSessionId: note("onSessionId"),
    onAssistantText: note("onAssistantText"),
    onAssistantTextDelta: note("onAssistantTextDelta"),
    onThinkingDelta: note("onThinkingDelta"),
    onThinkingStart: note("onThinkingStart"),
    onThinkingEnd: note("onThinkingEnd"),
    onToolUse: note("onToolUse"),
    onToolResult: note("onToolResult"),
    onBackgroundAgentUpdate: note("onBackgroundAgentUpdate"),
    onStderr: note("onStderr"),
    onUsage: note("onUsage"),
    onCompaction: note("onCompaction"),
    onCompactionStart: note("onCompactionStart"),
    onCompactionFailed: note("onCompactionFailed"),
    onMcpStatus: note("onMcpStatus"),
  } satisfies Record<Exclude<keyof AgentCallbacks, "onMcpElicitation">, () => void>;
}

describe.each(providerNames)("a %s session", (provider) => {
  const fixture = providerFixtures[provider];

  it("runs a turn and answers with its text and the session's id", async () => {
    const { session, prompts, answer } = await setup(provider);
    const turn = session.runTurn({ prompt: "go" });
    await sent(prompts, turn);
    answer("Done.");
    await expect(turn).resolves.toMatchObject({ text: "Done.", exitCode: 0, sessionId: session.sessionId });
    await session.close();
  });

  it.each(boundaryOptions.filter(([, , sessions]) => !sessions.includes(provider)))(
    "is refused with %s %j, which it would run without, before the CLI starts",
    async (name, value) => {
      const { options } = fixture.cli();
      const spawnFn = vi.fn(options.spawnFn);
      await expect(fixture.open({ ...options, spawnFn, [name]: value })).rejects.toMatchObject({
        provider,
        kind: "invalid_request",
        code: "option_unsupported",
      });
      expect(spawnFn).not.toHaveBeenCalled();
    },
  );

  it.each(boundaryOptions.filter(([, , , turns]) => !turns.includes(provider)))(
    "refuses a turn with %s %j, which it would run without, and takes the next",
    async (name, value) => {
      const { session, prompts, answer } = await setup(provider);
      const refused: AgentTurnOptions = { prompt: "go", ...{ [name]: value } };
      await expect(session.runTurn(refused)).rejects.toMatchObject({
        provider,
        kind: "invalid_request",
        code: "option_unsupported",
      });
      expect(prompts()).toBe(0);
      const turn = session.runTurn({ prompt: "go" });
      await sent(prompts, turn);
      answer("Done.");
      await expect(turn).resolves.toMatchObject({ text: "Done." });
      await session.close();
    },
  );

  it.runIf(provider !== "codex")("is refused with MCP servers in the shape that other providers take", async () => {
    const { options } = fixture.cli();
    const spawnFn = vi.fn(options.spawnFn);
    const docs = { command: "docs-mcp" };
    const mcpServers = provider === "claude" ? [{ name: "docs", ...docs }] : { docs };
    await expect(fixture.open({ ...options, spawnFn, ...{ mcpServers } })).rejects.toMatchObject({
      provider,
      kind: "invalid_request",
    });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it.runIf(PROVIDER_CAPABILITIES[provider].compaction)(
    "refuses to compact with what a turn or a session takes, before the CLI hears of it",
    async () => {
      const { session, heard } = await setup(provider);
      const before = JSON.stringify(heard());
      const others: object[] = [
        { model: "some-model" },
        { effort: "high" },
        { reasoningEffort: "high" },
        { imagePaths: ["shot.png"] },
        { mode: "plan" },
        { serviceTier: "fast" },
        { serviceTier: null },
        { hooks: { Stop: [] } },
      ];
      for (const option of others) {
        await expect(session.compact!({ ...option })).rejects.toMatchObject({ provider, code: "option_unsupported" });
      }
      expect(JSON.stringify(heard())).toBe(before);
      await session.close();
    },
  );

  it.each([null, "", "100", Number.NaN])("refuses %j as a turn's time limit", async (timeoutMs) => {
    const { session, prompts } = await setup(provider);
    await expect(session.runTurn({ prompt: "go", ...({ timeoutMs } as object) })).rejects.toMatchObject({
      provider,
      kind: "invalid_request",
    });
    expect(prompts()).toBe(0);
    await session.close();
  });

  it.each([{}, [], null, false])("takes %j as no MCP servers", async (mcpServers) => {
    const { session } = await setup(provider, { mcpServers } as object);
    await session.close();
  });

  it("takes empty values of them for none, but for the list of tools", async () => {
    const empty: object = {
      isolated: false,
      ephemeral: false,
      forkSessionId: "",
      appendSystemPrompt: "",
      mode: "",
      serviceTier: "",
      resumeSessionId: "",
      mcpServers: [],
      disallowedTools: [],
      hooks: {},
    };
    const { session, prompts, answer } = await setup(provider, empty);
    const turn = session.runTurn({ prompt: "go", ...empty });
    await sent(prompts, turn);
    answer("Done.");
    await expect(turn).resolves.toMatchObject({ text: "Done." });
    await session.close();
  });

  it("goes on with a saved one, under its id", async () => {
    const { session, prompts, answer } = await setup(provider, { resumeSessionId: fixture.savedSession });
    expect(session.sessionId).toBe(fixture.savedSession);
    const turn = session.runTurn({ prompt: "go" });
    await sent(prompts, turn);
    answer("Done.");
    await expect(turn).resolves.toMatchObject({ text: "Done.", sessionId: fixture.savedSession });
    await session.close();
  });

  it("can be left out for a single turn, which answers alike", async () => {
    const cli = fixture.cli();
    const ids: string[] = [];
    const run = fixture.run({ ...cli.options, prompt: "go", onSessionId: (id) => ids.push(id) });
    await sent(cli.prompts, run);
    cli.answer("Done.");
    const { sessionId, ...answered } = await run;
    expect(answered).toMatchObject({ text: "Done.", exitCode: 0 });
    expect(ids).toEqual([sessionId]);
  });

  it("looks at a single turn's limits before its other options, as a session does", async () => {
    const { options } = fixture.cli();
    // The first of them is refused as the run splits its options, the second as it opens its session.
    const refused: object = {
      ...(PROVIDER_CAPABILITIES[provider].images ? {} : { imagePaths: ["shot.png"] }),
      ...(provider === "claude" ? {} : { hooks: { Stop: [] } }),
    };
    const run = (limits: Partial<AgentTurnOptions>) => fixture.run({ ...options, ...refused, ...limits, prompt: "go" });
    await expect(run({ timeoutMs: 0 })).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(run({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    await expect(run({ timeoutMs: 60_000 })).rejects.toMatchObject({ provider, code: "option_unsupported" });
  });

  it("reports a message as it was written, and answers with it trimmed", async () => {
    const { session, prompts, answer } = await setup(provider);
    const messages: string[] = [];
    const turn = session.runTurn({ prompt: "go", onAssistantText: (text) => messages.push(text) });
    await sent(prompts, turn);
    answer("\n  Done. \n");
    await expect(turn).resolves.toMatchObject({ text: "Done." });
    expect(messages).toEqual(["\n  Done. \n"]);
    await session.close();
  });

  it("says that it is busy or closed in a way a host can tell apart", async () => {
    const { session, prompts, answer } = await setup(provider);
    const turn = session.runTurn({ prompt: "one" });
    await expect(session.runTurn({ prompt: "two" })).rejects.toMatchObject({ name: "SessionStateError", code: "busy" });
    await sent(prompts, turn);
    answer("Done.");
    await turn;
    await session.close();
    expect(session.closed).toBe(true);
    await expect(session.runTurn({ prompt: "three" })).rejects.toMatchObject({
      name: "SessionStateError",
      code: "closed",
    });
  });

  it.each([Number.POSITIVE_INFINITY, Number.NaN, -1, 2_147_483_648])(
    "refuses a timeoutMs of %s without starting a turn",
    async (timeoutMs) => {
      const { session, prompts } = await setup(provider);
      await expect(session.runTurn({ prompt: "go", timeoutMs })).rejects.toMatchObject({
        provider,
        kind: "invalid_request",
      });
      expect(prompts()).toBe(0);
      await session.close();
    },
  );

  it("starts nothing for a turn whose signal has already fired", async () => {
    const { session, prompts } = await setup(provider);
    await expect(session.runTurn({ prompt: "go", signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(prompts()).toBe(0);
    await session.close();
  });

  it("refuses a turn or compaction with no time at all, and takes the next turn", async () => {
    const { session, prompts, answer } = await setup(provider);
    await expect(session.runTurn({ prompt: "go", timeoutMs: 0 })).rejects.toMatchObject({ name: "TimeoutError" });
    if (session.compact)
      await expect(session.compact({ timeoutMs: 0 })).rejects.toMatchObject({ name: "TimeoutError" });
    await tick();
    expect(prompts()).toBe(0);
    expect(session.closed).toBe(false);
    const turn = session.runTurn({ prompt: "go" });
    await sent(prompts, turn);
    answer("Done.");
    await expect(turn).resolves.toMatchObject({ text: "Done." });
    await session.close();
  });

  it.each<[string, () => Partial<AgentTurnOptions>]>([
    ["no time", () => ({ timeoutMs: 0 })],
    ["a time limit below zero", () => ({ timeoutMs: -1 })],
    ["a signal that has fired", () => ({ signal: AbortSignal.abort() })],
  ])("takes a turn right behind one it refuses for %s", async (_name, refused) => {
    const { session, prompts, answer } = await setup(provider);
    const first = expect(session.runTurn({ prompt: "one", ...refused() })).rejects.toBeInstanceOf(Error);
    const turn = session.runTurn({ prompt: "two" });
    await sent(prompts, turn);
    answer("Done.");
    await expect(turn).resolves.toMatchObject({ text: "Done." });
    await first;
    await session.close();
  });

  it("counts a turn's timeout from its start, whatever else the host's record holds", async () => {
    const { session, prompts, answer } = await setup(provider);
    const record = { prompt: "go", timeoutMs: 60_000, startedAt: 1 };
    const turn = session.runTurn(record);
    await sent(prompts, turn);
    answer("Done.");
    await expect(turn).resolves.toMatchObject({ text: "Done." });
    await session.close();
  });

  it("keeps the reason a turn was stopped when the CLI exits instead of answering", async () => {
    const { session, prompts, exit } = await setup(provider);
    const controller = new AbortController();
    const outcome = expect(session.runTurn({ prompt: "go", signal: controller.signal }))
      .rejects // Hermes's gateway may go on with the turn, so there the outcome is what counts.
      .toMatchObject(provider === "hermes" ? { code: "turn_outcome_unknown" } : { name: "AbortError" });
    await sent(prompts);
    await tick();
    controller.abort();
    exit();
    await outcome;
    await session.close();
  });

  it("keeps the reason a turn was stopped when the host then closes the session", async () => {
    const { session, prompts } = await setup(provider);
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    const outcome = expect(turn).rejects.toMatchObject({ name: "AbortError" });
    await sent(prompts, turn);
    await tick();
    controller.abort();
    await session.close();
    await outcome;
  });

  it.runIf(PROVIDER_CAPABILITIES[provider].multiTurn)("closes after a stop the CLI never confirms", async () => {
    const { session, prompts } = await setup(provider);
    fakeClock();
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal });
    const outcome = turn.catch((error: unknown) => error);
    await sent(prompts, turn);
    await rest();
    controller.abort();
    expect(await playOut(outcome))
      // Hermes's gateway may go on with the turn, so there the outcome is what counts.
      .toMatchObject(provider === "hermes" ? { code: "cancel_unconfirmed" } : { name: "AbortError" });
    expect(session.closed).toBe(true);
    await session.close();
  });

  it("runs the turn it was given, whatever the host then does to the options", async () => {
    const { session, prompts, lastPrompt, answer } = await setup(provider);
    const folder = await mkdtemp(join(tmpdir(), "contract-images-"));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const [first, second] = [join(folder, "first.png"), join(folder, "second.png")];
    await writeFile(first, "the first image");
    await writeFile(second, "the second image");

    const { images } = PROVIDER_CAPABILITIES[provider];
    const imagePaths = [first];
    const options = { prompt: "the first prompt", ...(images ? { imagePaths } : {}) };
    const turn = session.runTurn(options);
    options.prompt = "the second prompt";
    imagePaths[0] = second;
    await sent(prompts, turn);
    expect(lastPrompt()).toContain("the first prompt");
    expect({
      first: carries(lastPrompt(), first, "the first image"),
      second: carries(lastPrompt(), second, "the second image"),
    }).toEqual({ first: images, second: false });
    answer("Done.");
    await turn;
    await session.close();
  });

  it.runIf(PROVIDER_CAPABILITIES[provider].images)(
    "reads a relative image path from the session's folder",
    async () => {
      const folder = await mkdtemp(join(tmpdir(), "contract-images-"));
      onTestFinished(() => rm(folder, { recursive: true, force: true }));
      await writeFile(join(folder, "shot.png"), "the image");
      const { session, prompts, lastPrompt, answer } = await setup(provider, { cwd: folder });
      const turn = session.runTurn({ prompt: "go", imagePaths: ["shot.png"] });
      await sent(prompts, turn);
      expect(carries(lastPrompt(), join(folder, "shot.png"), "the image")).toBe(true);
      answer("Done.");
      await turn;
      await session.close();
    },
  );

  it.runIf(PROVIDER_CAPABILITIES[provider].turnSettings)("runs a turn on a model and effort of its own", async () => {
    const { session, prompts, heard, answer } = await setup(provider);
    const settings = fixture.turnSettings!;
    const turn = session.runTurn({ prompt: "go", ...settings });
    await sent(prompts, turn);
    for (const value of Object.values(settings)) expect(JSON.stringify(heard())).toContain(JSON.stringify(value));
    answer("Done.");
    await expect(turn).resolves.toMatchObject({ text: "Done." });
    await session.close();
  });

  it.each(optionalTurnOptions.filter(([, capability]) => !PROVIDER_CAPABILITIES[provider][capability]))(
    "refuses a turn's %s, for want of %s",
    async (_name, _capability, option) => {
      const { session, prompts, answer } = await setup(provider);
      onTestFinished(() => session.close());
      await expect(session.runTurn({ prompt: "go", ...option })).rejects.toMatchObject({
        provider,
        kind: "invalid_request",
      });
      expect(prompts()).toBe(0);
      // Nothing of that turn is left behind.
      const turn = session.runTurn({ prompt: "go" });
      await sent(prompts, turn);
      answer("Done.");
      await expect(turn).resolves.toMatchObject({ text: "Done." });
      await session.close();
    },
  );

  it("answers with the usage the CLI reported, whatever the host does to the snapshots", async () => {
    const { session, prompts, measure, answer } = await setup(provider);
    const told: number[] = [];
    const turn = session.runTurn({
      prompt: "go",
      onUsage(usage) {
        told.push(usage.contextTokens);
        usage.contextTokens = 1;
      },
    });
    await sent(prompts, turn);
    await tick();
    measure(100);
    await vi.waitFor(() => expect(told).toEqual([100]), { interval: 1 });
    answer("Done.");
    expect((await turn).usage).toMatchObject({ contextTokens: 100 });
    expect(new Set(told)).toEqual(new Set([100]));
    await session.close();
  });

  it.runIf(PROVIDER_CAPABILITIES[provider].permissionCallback)(
    "asks about a tool call with its own input, whatever the host does to what it was given",
    async () => {
      const { session, prompts, askForTool } = await setup(provider);
      onTestFinished(() => session.close());
      const input = { command: "ls", env: { MODE: "all" } };
      const told: unknown[] = [];
      /** Notes the input, and then takes it apart. */
      const redact = ({ input: given = {} }: ToolUseInfo): void => {
        told.push(structuredClone(given));
        given.command = "[redacted]";
        Object.assign(given.env as object, { MODE: "[redacted]" });
      };
      const turn = session.runTurn({
        prompt: "go",
        onToolUse: redact,
        async onPermissionRequest({ toolCall }) {
          redact(toolCall);
          return "yes";
        },
      });
      turn.catch(() => {});
      await sent(prompts, turn);
      await tick();
      askForTool!(input);
      await vi.waitFor(() => expect(told).toHaveLength(3), { interval: 1 });
      expect(told).toEqual([input, input, input]);
    },
  );

  // Claude reports a call's result in a message of its own.
  it.runIf(provider !== "claude")(
    "reports a call's result as the CLI gave it, whatever the host does to the input",
    async () => {
      const results: string[] = [];
      for (const change of [
        () => {},
        (input: object) => Object.assign(input, { aggregatedOutput: "[redacted]", rawOutput: "[redacted]" }),
      ]) {
        const { session, prompts, severalAtOnce } = await setup(provider);
        onTestFinished(() => session.close());
        const turn = session.runTurn({
          prompt: "go",
          onToolUse: ({ input = {} }) => void change(input),
          onToolResult: ({ content }) => results.push(JSON.stringify(content)),
        });
        const settled = turn.catch(() => {});
        await sent(prompts, turn);
        await tick();
        severalAtOnce();
        await vi.waitFor(() => expect(results.length).toBeGreaterThan(0), { interval: 1 });
        await rest();
        await session.close();
        await settled;
      }
      expect(results).toHaveLength(2);
      expect(results[1]).toBe(results[0]);
    },
  );

  it("reports how a subagent ended, whatever the host does to the snapshots", async (context) => {
    const { session, prompts, subagent } = await setup(provider);
    if (!subagent) return context.skip();
    const told: BackgroundAgentInfo[] = [];
    const turn = session.runTurn({
      prompt: "go",
      onBackgroundAgentUpdate(info) {
        told.push({ ...info });
        Object.assign(info, { status: "failed", description: "Something else" });
      },
    });
    const settled = turn.catch(() => {});
    await sent(prompts, turn);
    await tick();
    subagent("running");
    await vi.waitFor(() => expect(told.at(-1)).toMatchObject({ status: "running" }), { interval: 1 });
    const { description } = told.at(-1)!;
    subagent("completed");
    await vi.waitFor(() => expect(told.at(-1)).toMatchObject({ status: "completed", description }), { interval: 1 });
    await session.close();
    await settled;
  });

  it.runIf(PROVIDER_CAPABILITIES[provider].compaction)(
    "takes instructions for a compaction as PROVIDER_CAPABILITIES says",
    async () => {
      const { session, prompts, lastPrompt, answer } = await setup(provider);
      const compaction = session.compact!({ instructions: "keep the file names" });
      if (PROVIDER_CAPABILITIES[provider].compactionFocus) {
        const settled = compaction.catch(() => {});
        await sent(prompts, compaction);
        expect(lastPrompt()).toContain("keep the file names");
        await session.close();
        await settled;
        return;
      }
      await expect(compaction).rejects.toMatchObject({ provider, kind: "invalid_request" });
      const turn = session.runTurn({ prompt: "go" });
      await sent(prompts, turn);
      answer("Done.");
      await expect(turn).resolves.toMatchObject({ text: "Done." });
      await session.close();
    },
  );

  it.runIf(PROVIDER_CAPABILITIES[provider].compaction)(
    "answers a compaction with no text, whatever the CLI says of it",
    async () => {
      const { session, heard, answer } = await setup(provider);
      const compaction = session.compact!();
      await vi.waitFor(() => expect(JSON.stringify(heard())).toMatch(/\/compact|\/compress/), { interval: 1 });
      await tick();
      answer("Compacted the conversation.");
      await expect(compaction).resolves.toMatchObject({ text: "", exitCode: 0 });
      await session.close();
    },
  );

  it("refuses a turn or compaction for being busy or closed first, then for its limits, then for its options", async () => {
    const { session, prompts, answer } = await setup(provider);
    const wrong = {
      timeoutMs: 0,
      forkSessionId: "0199aaaa-1111-7222-8333-444444444444",
      imagePaths: ["shot.png"],
      model: "some-model",
    };
    const starts: Array<(options: object) => Promise<unknown>> = [
      (options) => session.runTurn({ prompt: "go", ...options }),
    ];
    if (session.compact) starts.push((options) => session.compact!(options));
    for (const start of starts) {
      await expect(start(wrong)).rejects.toMatchObject({ name: "TimeoutError" });
      await expect(start({ ...wrong, timeoutMs: 60_000 })).rejects.toMatchObject({ code: "option_unsupported" });
    }
    const turn = session.runTurn({ prompt: "go" });
    for (const start of starts)
      await expect(start(wrong)).rejects.toMatchObject({ name: "SessionStateError", code: "busy" });
    await sent(prompts, turn);
    answer("Done.");
    await turn;
    await session.close();
    for (const start of starts)
      await expect(start(wrong)).rejects.toMatchObject({ name: "SessionStateError", code: "closed" });
  });

  it("fails the turn and tells onClose once when the CLI goes away", async () => {
    const { session, prompts, exit } = await setup(provider);
    let closes = 0;
    session.onClose(() => {
      closes += 1;
    });
    const turn = session.runTurn({ prompt: "go" });
    const outcome = expect(turn).rejects.toMatchObject({ provider, retryable: false });
    const typed = expect(turn).rejects.toBeInstanceOf(ProviderTurnError);
    await sent(prompts, turn);
    exit();
    await outcome;
    await typed;
    await session.close();
    expect(closes).toBe(1);
    session.onClose(() => {
      closes += 1;
    });
    expect(closes).toBe(2);
  });

  it.each([
    [408, "provider_error", true],
    [500, "provider_error", true],
    [503, "provider_error", true],
    [529, "provider_error", true],
    [404, "provider_error", false],
    [401, "auth_required", false],
    [429, "usage_limit", true],
  ])("reads the HTTP status %i of a failed turn as every provider does", async (status, kind, retryable) => {
    const { session, prompts, failWith } = await setup(provider);
    const turn = session.runTurn({ prompt: "go" });
    const failure = turn.catch((error: unknown) => error);
    await sent(prompts, turn);
    failWith(status);
    expect(await failure).toBeInstanceOf(ProviderTurnError);
    expect(await failure).toMatchObject({ provider, kind, retryable });
    await session.close();
  });

  it("says that the runner itself failed, not the CLI, and closes the session", async () => {
    const { session, prompts, severalAtOnce } = await setup(provider);
    const reasons: Error[] = [];
    session.onClose((error) => reasons.push(error));
    const outcome = session.runTurn({ prompt: "go" }).catch((error: unknown) => error);
    await sent(prompts);
    await tick();
    fault.now = new Error("bad state");
    severalAtOnce();
    const failure = await outcome;
    expect(failure).toBeInstanceOf(ProviderTurnError);
    // Hermes's gateway may go on with the turn, so there the outcome is what counts.
    expect(failure).toMatchObject({
      provider,
      code: provider === "hermes" ? "turn_outcome_unknown" : "internal_error",
      cause: fault.now,
    });
    // What a host needs to look at the turn again.
    if (provider === "hermes") expect(failure).toMatchObject({ sessionId: session.sessionId });
    expect(reasons).toEqual([expect.objectContaining({ provider, code: "internal_error", cause: fault.now })]);
    expect(session.closed).toBe(true);
    await expect(session.runTurn({ prompt: "more" })).rejects.toMatchObject({
      name: "SessionStateError",
      code: "closed",
    });
    await session.close();
  });

  it("rejects the running turn with the error onClose hears when the host closes the session", async () => {
    const { session, prompts } = await setup(provider);
    let reason: Error | undefined;
    session.onClose((error) => {
      reason = error;
    });
    const outcome = session.runTurn({ prompt: "go" }).catch((error: unknown) => error);
    await sent(prompts);
    await session.close();
    expect(reason).toBeInstanceOf(ProviderTurnError);
    expect(reason).toMatchObject({ provider, code: "session_closed" });
    expect(await outcome).toBe(reason);
  });

  it("tells the host nothing more of a turn once it has settled", async () => {
    const { session, prompts, begin, answer } = await setup(provider);
    const told: string[] = [];
    const turn = session.runTurn({ prompt: "go", ...noteCallbacks(told) });
    const outcome = expect(turn).rejects.toMatchObject({ code: "session_closed" });
    await sent(prompts, turn);
    begin("I am");
    await vi.waitFor(() => expect(told).toContain("onAssistantTextDelta"), { interval: 1 });
    const closing = session.close();
    // The close has ended the turn, though its promise has yet to say so.
    const toldInTime = [...told];
    await outcome;
    answer("Done.");
    await rest();
    await closing;
    expect(told).toEqual(toldInTime);
  });

  it("tells a turn nothing more once one of its callbacks has closed the session", async () => {
    const { session, prompts, severalAtOnce, answer } = await setup(provider);
    const told: string[] = [];
    let closing: Promise<void> | undefined;
    const close = (name: string) => () => {
      told.push(name);
      closing ??= session.close();
    };
    const turn = session.runTurn({
      prompt: "go",
      onAssistantText: close("text"),
      onToolUse: close("use"),
      onToolResult: close("result"),
      onUsage: close("usage"),
    });
    const outcome = expect(turn).rejects.toMatchObject({ code: "session_closed" });
    await sent(prompts, turn);
    await tick();
    severalAtOnce();
    await outcome;
    answer("Done.");
    await closing;
    expect(told).toHaveLength(1);
  });

  it.runIf(PROVIDER_CAPABILITIES[provider].compaction)(
    "refuses to compact when it is busy or closed, whatever the options say",
    async () => {
      const { session, prompts, answer } = await setup(provider);
      const options = { instructions: "keep the file names", timeoutMs: Number.NaN, signal: AbortSignal.abort() };
      const turn = session.runTurn({ prompt: "go" });
      await expect(session.compact!(options)).rejects.toMatchObject({ name: "SessionStateError", code: "busy" });
      await sent(prompts, turn);
      answer("Done.");
      await turn;
      await session.close();
      await expect(session.compact!(options)).rejects.toMatchObject({ name: "SessionStateError", code: "closed" });
    },
  );

  it("takes a blank executablePath, model and effort as none, for the session and for a turn", async () => {
    const folder = await mkdtemp(join(tmpdir(), "contract-path-"));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    // Claude's CLI is looked for before it is started.
    const program = join(folder, process.platform === "win32" ? "claude.cmd" : "claude");
    await writeFile(program, "");
    await chmod(program, 0o755);
    const env = { HOME: folder, PATH: [folder, "/bin"].join(delimiter) };
    /** What the CLI is started with and sent, up to its first prompt. */
    const heardWith = async (
      session: Pick<OpenOptions, "executablePath" | "model" | "effort">,
      own: Pick<AgentTurnOptions, "model" | "effort">,
    ) => {
      const cli = fixture.cli();
      const started: unknown[] = [];
      const spawnFn: SpawnFn = (command, args, options) => {
        started.push([command, args]);
        return cli.options.spawnFn(command, args, options);
      };
      const opened = await fixture.open({ ...cli.options, spawnFn, env, ...session });
      onTestFinished(() => opened.close());
      const turn = opened.runTurn({ prompt: "go", ...own });
      await sent(cli.prompts, turn);
      const heard = { started, sent: structuredClone(cli.heard()) };
      cli.answer("Done.");
      await turn;
      await opened.close();
      return heard;
    };
    const blank = { model: "", effort: "" };
    const none = await heardWith(provider === "claude" ? { executablePath: "claude" } : {}, {});
    expect(await heardWith({ executablePath: "", ...blank }, {})).toEqual(none);
    expect(await heardWith({ executablePath: "", ...blank }, blank)).toEqual(none);
  });

  it("starts nothing for an open that was aborted beforehand", async () => {
    const spawnFn = vi.fn(fakeSpawn(makeFakeChild({ exitOnKill: true })));
    await expect(fixture.open({ spawnFn, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("tells a turn its session's id though the CLI says nothing more", async () => {
    const { session, prompts } = await setup(provider);
    const ids: string[] = [];
    const controller = new AbortController();
    const turn = session.runTurn({ prompt: "go", signal: controller.signal, onSessionId: (id) => ids.push(id) });
    turn.catch(() => {});
    await sent(prompts, turn);
    expect(ids).toEqual([session.sessionId]);
    await session.close();
  });

  it("says why it is closed to a turn that comes after the CLI has gone", async () => {
    const { session, exit } = await setup(provider);
    let reason: Error | undefined;
    session.onClose((error) => {
      reason = error;
    });
    exit();
    await vi.waitFor(() => expect(reason).toBeDefined());
    const refused = await session.runTurn({ prompt: "go" }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ name: "SessionStateError", code: "closed" });
    expect((refused as Error).cause).toBe(reason);
  });

  it("tells onClose how the CLI exited by itself", async () => {
    const { session, exit } = await setup(provider);
    let reason: Error | undefined;
    session.onClose((error) => {
      reason = error;
    });
    exit();
    await expect.poll(() => reason).toBeInstanceOf(ProviderTurnError);
    expect(reason).toMatchObject({ provider, code: "process_exited", exitCode: 1 });
    await session.close();
  });

  it("says that the CLI exited while starting, whatever it wrote to stderr", async () => {
    // These words also describe a usage limit or a sign-in.
    const start = fixture.failStart("Error: quota exceeded, or the API key is invalid\n", 7);
    await expect(start).rejects.toBeInstanceOf(ProviderTurnError);
    await expect(start).rejects.toMatchObject({ provider, code: "process_exited", exitCode: 7 });
  });

  it("offers steering and compaction as PROVIDER_CAPABILITIES says", async () => {
    const { session } = await setup(provider);
    expect({ steering: session.steer !== undefined, compaction: session.compact !== undefined }).toEqual({
      steering: PROVIDER_CAPABILITIES[provider].steering,
      compaction: PROVIDER_CAPABILITIES[provider].compaction,
    });
    await session.close();
  });
});

describe.each(providerNames)("a working folder that isn't there", (provider) => {
  const missing = join(tmpdir(), "agent-cli-runner-no-such-folder");
  /** What Node does for a missing folder and a missing program alike. */
  const spawnFn: SpawnFn = () => {
    throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
  };
  it.each([
    ["given in full", EXECUTABLE],
    ["named from that folder", "./bin/cli"],
  ])(`is named as such by ${provider}, not taken for a missing CLI %s`, async (_name, executablePath) => {
    const open = async () => {
      const session = await providerFixtures[provider].open({ cwd: missing, spawnFn, executablePath });
      // Claude's CLI may start with the session, and its failure is the first turn's then.
      return session.runTurn({ prompt: "go" });
    };
    await expect(open()).rejects.toMatchObject({ name: "MissingFolderError", cwd: missing });
  });
});
