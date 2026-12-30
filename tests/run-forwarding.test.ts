import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_CAPABILITIES, type AgentProvider } from "../src/providers.js";
import type { AgentCallbacks, CommonRunOptions } from "../src/types.js";

const seen = vi.hoisted(() => ({ session: {} as Record<string, unknown>, turn: {} as Record<string, unknown> }));
const session = () => ({
  create: async (options: Record<string, unknown>) => {
    seen.session = options;
    return {
      runTurn: async (turn: Record<string, unknown>) => {
        seen.turn = turn;
        return { text: "", exitCode: 0 };
      },
      close: async () => {},
    };
  },
});
vi.mock("../src/claude/session.js", () => ({ createClaudeSession: session().create }));
vi.mock("../src/agy/session.js", () => ({ createAgySession: session().create }));
vi.mock("../src/opencode/session.js", () => ({ createOpencodeSession: session().create }));
vi.mock("../src/hermes/session.js", () => ({ createHermesSession: session().create }));
vi.mock("../src/grok/session.js", () => ({ createGrokSession: session().create }));
// A Codex run starts an app-server, and its turn opens the thread on it.
vi.mock("../src/codex/client.js", async (original) => ({
  ...(await original<typeof import("../src/codex/client.js")>()),
  openCodexAppServer: async (options: Record<string, unknown>) => {
    seen.session = options;
    return { client: {}, opened: undefined, stop: async () => {} };
  },
}));
vi.mock("../src/codex/turn.js", async (original) => ({
  ...(await original<typeof import("../src/codex/turn.js")>()),
  runCodexAppServerTurn: async (turn: Record<string, unknown>, { thread }: { thread: Record<string, unknown> }) => {
    seen.turn = turn;
    seen.session = { ...seen.session, ...thread };
    return { text: "", exitCode: 0 };
  },
}));

const { runClaude } = await import("../src/claude/one-shot.js");
const { runCodex } = await import("../src/codex/one-shot.js");
const { runAgy } = await import("../src/agy/one-shot.js");
const { runOpencode } = await import("../src/opencode/one-shot.js");
const { runHermes } = await import("../src/hermes/one-shot.js");
const { runGrok } = await import("../src/grok/one-shot.js");

/** Every callback: a new one fails the type check here until it is listed. */
const CALLBACKS: Record<keyof AgentCallbacks, true> = {
  onSessionId: true,
  onAssistantText: true,
  onAssistantTextDelta: true,
  onThinkingDelta: true,
  onThinkingStart: true,
  onThinkingEnd: true,
  onToolUse: true,
  onToolResult: true,
  onBackgroundAgentUpdate: true,
  onStderr: true,
  onUsage: true,
  onCompaction: true,
  onCompactionStart: true,
  onCompactionFailed: true,
  onMcpStatus: true,
  onMcpElicitation: true,
};

const runs: Array<[string, AgentProvider, (options: CommonRunOptions) => Promise<unknown>]> = [
  ["runClaude", "claude", runClaude],
  ["runCodex", "codex", runCodex],
  ["runAgy", "agy", runAgy],
  ["runOpencode", "opencode", runOpencode],
  ["runHermes", "hermes", runHermes],
  ["runGrok", "grok", runGrok],
];

describe.each(runs)("%s", (_name, provider, run) => {
  beforeEach(() => {
    seen.session = {};
    seen.turn = {};
  });

  it("hands the turn its prompt and every callback, and the session the rest", async () => {
    const callbacks = Object.fromEntries(Object.keys(CALLBACKS).map((name) => [name, () => {}]));
    const cwd = resolve("/tmp");
    const options = { ...callbacks, prompt: "go", cwd, executablePath: "/bin/cli", env: { A: "1" }, model: "m" };
    await run(options as CommonRunOptions);
    expect(seen.turn).toMatchObject({ ...callbacks, prompt: "go" });
    expect(seen.session).toMatchObject({ cwd, executablePath: "/bin/cli", env: { A: "1" }, model: "m" });
    expect(seen.session).not.toHaveProperty("prompt");
    expect(seen.session).not.toHaveProperty("onAssistantText");
  });

  it.runIf(PROVIDER_CAPABILITIES[provider].images)(
    "sends the images it was given, though the host changes its list while the session opens",
    async () => {
      const imagePaths = [resolve("/tmp/a.png")];
      const running = run({ prompt: "look", cwd: resolve("/tmp"), imagePaths } as CommonRunOptions);
      imagePaths[0] = resolve("/tmp/other.png");
      await running;
      expect(seen.turn.imagePaths).toEqual([resolve("/tmp/a.png")]);
    },
  );

  it.runIf(!PROVIDER_CAPABILITIES[provider].images)(
    "refuses images, which it can't send, before it opens a session",
    async () => {
      await expect(
        run({ prompt: "look", cwd: resolve("/tmp"), imagePaths: ["a.png"] } as CommonRunOptions),
      ).rejects.toMatchObject({ provider, kind: "invalid_request" });
      expect(seen.session).toEqual({});
    },
  );
});
