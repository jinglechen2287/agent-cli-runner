import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const started = vi.hoisted(() => ({
  claude: [] as Record<string, unknown>[],
  codex: [] as Record<string, unknown>[],
  agy: [] as Record<string, unknown>[],
  opencode: [] as Record<string, unknown>[],
  hermes: [] as Record<string, unknown>[],
  grok: [] as Record<string, unknown>[],
  /** What was run to delete Hermes's session. */
  hermesDeletes: [] as Record<string, unknown>[],
  cleaned: [] as string[],
}));

const HERMES_SESSION = vi.hoisted(() => `local-${"a".repeat(64)}`);

/** An agent that opens a session offering one model. */
const connection = vi.hoisted(() => (model: string, sessionId = "s1") => ({
  whenExited: Promise.resolve(),
  stop: async () => {},
  agent: { capabilities: {} },
  client: {
    close: () => {},
    request: async (method: string) =>
      method === "session/new"
        ? {
            sessionId,
            configOptions: [
              {
                id: "model",
                category: "model",
                type: "select",
                currentValue: model,
                options: [{ value: model, name: model }],
              },
            ],
          }
        : {},
  },
}));

vi.mock("../src/exec-cli.js", async (original) => ({
  ...(await original<typeof import("../src/exec-cli.js")>()),
  execCli: async (_command: string, args: readonly string[], options: Record<string, unknown>) => {
    if (args.includes("--help")) {
      started.claude.push(options);
      return { stdout: "  --model <model>  An alias (e.g. 'opus') or a model's full name\n", stderr: "", exitCode: 0 };
    }
    started.hermesDeletes.push(options);
    return { stdout: `Deleted session '${HERMES_SESSION}'.\n`, stderr: "", exitCode: 0 };
  },
}));

vi.mock("../src/codex/client.js", async (original) => ({
  ...(await original<typeof import("../src/codex/client.js")>()),
  withCodexAppServer: async (options: Record<string, unknown>, use: (client: unknown) => unknown) => {
    started.codex.push(options);
    return use({ request: async () => ({ data: [{ model: "gpt-live" }] }), close: () => {} });
  },
}));

vi.mock("../src/agy/client.js", async (original) => ({
  ...(await original<typeof import("../src/agy/client.js")>()),
  startAgyAcp: async (options: Record<string, unknown>) => {
    started.agy.push(options);
    return connection("gemini-live");
  },
}));

vi.mock("../src/opencode/client.js", async (original) => ({
  ...(await original<typeof import("../src/opencode/client.js")>()),
  startOpencodeAcp: async (options: Record<string, unknown>) => {
    started.opencode.push(options);
    return connection("opencode/live");
  },
}));

vi.mock("../src/hermes/client.js", async (original) => ({
  ...(await original<typeof import("../src/hermes/client.js")>()),
  startHermesAcp: async (options: Record<string, unknown>) => {
    started.hermes.push(options);
    return connection("openai:live", HERMES_SESSION);
  },
}));

vi.mock("../src/grok/client.js", async (original) => ({
  ...(await original<typeof import("../src/grok/client.js")>()),
  startGrokAcp: async (options: Record<string, unknown>) => {
    started.grok.push(options);
    return connection("grok-live");
  },
}));

vi.mock("../src/agy/files.js", async (original) => ({
  ...(await original<typeof import("../src/agy/files.js")>()),
  removeAgySessionFiles: async (root: string) => {
    started.cleaned.push(root);
  },
}));

const { createModelCatalogService } = await import("../src/model-catalog.js");

// A host with several accounts reads each one's models by giving discovery that account's environment.
describe("model discovery's environment", () => {
  beforeEach(() => {
    for (const calls of Object.values(started)) calls.length = 0;
  });

  it("starts Claude in the environment it is given, without its nesting guards", async () => {
    await createModelCatalogService({
      clis: { claude: { env: { CLAUDE_CONFIG_DIR: "/accounts/work", CLAUDECODE: "1" } } },
    }).getCatalog("claude", "/tmp");
    expect(started.claude.map(({ env }) => env)).toEqual([{ CLAUDE_CONFIG_DIR: "/accounts/work" }]);
  });

  it("starts Codex in the environment it is given", async () => {
    const env = { CODEX_HOME: "/accounts/work" };
    await createModelCatalogService({ clis: { codex: { env } } }).getCatalog("codex", "/tmp");
    expect(started.codex).toMatchObject([{ env }]);
  });

  it("starts agy in the environment it is given, and cleans up in that profile", async () => {
    const env = { GEMINI_HOME: resolve("/accounts/work") };
    await createModelCatalogService({ clis: { agy: { env } } }).getCatalog("agy", "/tmp");
    expect(started.agy).toMatchObject([{ env }]);
    expect(started.cleaned).toEqual([resolve("/accounts/work", "antigravity-cli")]);
  });

  it("starts OpenCode in the environment it is given", async () => {
    await createModelCatalogService({ clis: { opencode: { env: { XDG_DATA_HOME: "/accounts/work" } } } }).getCatalog(
      "opencode",
      "/tmp",
    );
    expect(started.opencode.map(({ env }) => env)).toEqual([{ XDG_DATA_HOME: "/accounts/work" }]);
  });

  it("starts Hermes in the environment it is given, and deletes its session there", async () => {
    const env = { HERMES_HOME: resolve("/accounts/work") };
    await createModelCatalogService({ clis: { hermes: { env, profile: "work" } } }).getCatalog("hermes", "/tmp");
    expect(started.hermes).toMatchObject([{ env, profile: "work" }]);
    expect(started.hermesDeletes.map((options) => options.env)).toEqual([env]);
  });

  it("starts Grok in the environment it is given", async () => {
    const env = { GROK_HOME: "/accounts/work" };
    await createModelCatalogService({ clis: { grok: { env } } }).getCatalog("grok", "/tmp");
    expect(started.grok.map((options) => options.env)).toEqual([env]);
  });

  it("runs in this process's environment otherwise", async () => {
    vi.stubEnv("DISCOVERY_MARK", "host");
    try {
      const service = createModelCatalogService({});
      for (const provider of ["claude", "codex", "agy", "opencode", "hermes", "grok"] as const)
        await service.getCatalog(provider, "/tmp");
      expect(started.codex[0]).not.toHaveProperty("env");
      expect(started.agy[0]).toMatchObject({ env: process.env });
      for (const provider of ["claude", "opencode", "hermes", "grok"] as const) {
        expect(started[provider], provider).toMatchObject([{ env: { DISCOVERY_MARK: "host" } }]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
