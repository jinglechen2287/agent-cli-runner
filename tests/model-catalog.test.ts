import { describe, expect, it } from "vitest";
import {
  collectCodexModels,
  createModelCatalogService,
  parseClaudeCliHelp,
  type CodexModelDescriptor,
  type ModelCatalog,
  type ModelCatalogDeps,
} from "../src/model-catalog.js";
import { AbortError } from "../src/errors.js";
import { listHermesModels } from "../src/hermes/models.js";
import type { HermesExec } from "../src/hermes/options.js";
import { fakeHermes, SESSION as HERMES_SESSION } from "./helpers/fake-hermes.js";

describe("model catalog", () => {
  it("uses moving Claude aliases and allows custom model names", async () => {
    const service = createModelCatalogService(
      { clis: { codex: { path: "/bin/codex" }, claude: { path: "/bin/claude" } }, defaultEffort: "high" },
      {
        getClaudeCapabilities: async () => ({
          aliases: ["fable", "opus", "sonnet"],
          efforts: ["low", "medium", "high", "xhigh", "max"],
        }),
      },
    );
    const catalog = await service.getCatalog("claude", "/tmp");

    expect(catalog.source).toBe("claude-cli");
    expect(catalog.supportsCustomModel).toBe(true);
    expect(catalog.models.map((model) => model.id)).toContain("default");
    expect(catalog.models.map((model) => model.id)).toContain("fable");
    expect(catalog.models.map((model) => model.id)).toContain("opus");
    expect(catalog.models.find((model) => model.id === "default")?.defaultEffort).toBe("high");
    expect(service.validateSelection(catalog, { model: "default" })).toEqual({
      model: "default",
      effort: "high",
      serviceTier: null,
    });
    expect(service.validateSelection(catalog, { model: null, effort: "high" })).toEqual({
      model: null,
      effort: "high",
      serviceTier: null,
    });
    expect(service.validateSelection(catalog, { model: "private-gateway-model", effort: "high" })).toEqual({
      model: "private-gateway-model",
      effort: "high",
      serviceTier: null,
    });
  });

  it("resolves no default effort when the host sets no policy", async () => {
    const service = createModelCatalogService(
      {},
      {
        getClaudeCapabilities: async () => ({
          aliases: ["fable", "opus"],
          efforts: ["low", "medium", "high"],
        }),
      },
    );
    const catalog = await service.getCatalog("claude", "/tmp");

    expect(catalog.models.find((model) => model.id === "default")?.defaultEffort).toBeNull();
    // No policy and no requested effort: the selection omits effort so the
    // CLI/config default applies.
    expect(service.validateSelection(catalog, { model: "default" })).toEqual({
      model: "default",
      effort: null,
      serviceTier: null,
    });
  });

  it("parses model aliases and effort levels from the installed Claude CLI help", () => {
    expect(
      parseClaudeCliHelp(`
  --effort <level>  Effort level for the current session
                    (low, medium, high, xhigh, max)
  --model <model>   Model for the current session. Provide an alias for the latest
                    model (e.g. 'fable', 'opus', or 'sonnet') or a
                    model's full name (e.g. 'claude-fable-5').
  --verbose         More output
    `),
    ).toEqual({
      aliases: ["fable", "opus", "sonnet"],
      efforts: ["low", "medium", "high", "xhigh", "max"],
    });
  });

  it("falls back to stable Claude aliases when CLI discovery is unavailable", async () => {
    const service = createModelCatalogService(
      { clis: { codex: { path: "/bin/codex" }, claude: { path: "/missing/claude" } } },
      {
        getClaudeCapabilities: async () => {
          throw new Error("missing CLI");
        },
      },
    );

    const catalog = await service.getCatalog("claude", "/tmp");

    expect(catalog.source).toBe("claude-fallback");
    expect(catalog.discoveryError).toBe("missing CLI");
    expect(catalog.models.map((model) => model.id)).toEqual(["default", "opus", "sonnet", "haiku"]);
  });

  it("maps Codex's live model and reasoning metadata", async () => {
    const discovered: CodexModelDescriptor[] = [
      {
        model: "gpt-live",
        displayName: "GPT Live",
        description: "Current account model",
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        serviceTiers: [
          {
            id: "priority",
            name: "Fast",
            description: "1.5x speed, increased usage",
          },
        ],
      },
    ];
    const service = createModelCatalogService(
      { clis: { codex: { path: "/bin/codex" } }, defaultEffort: "high" },
      { listCodexModels: async () => discovered },
    );
    const catalog = await service.getCatalog("codex", "/tmp");

    expect(catalog.source).toBe("codex-app-server");
    expect(catalog.models).toEqual([
      {
        id: "gpt-live",
        label: "GPT Live",
        description: "Current account model",
        efforts: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        serviceTiers: [
          {
            id: "priority",
            name: "Fast",
            description: "1.5x speed, increased usage",
          },
        ],
        defaultEffort: "high",
        isDefault: true,
      },
    ]);
    expect(service.validateSelection(catalog, { model: null })).toEqual({
      model: null,
      effort: "high",
      serviceTier: null,
    });
    expect(
      service.validateSelection(catalog, {
        model: "gpt-live",
        effort: "high",
        serviceTier: "priority",
      }),
    ).toEqual({
      model: "gpt-live",
      effort: "high",
      serviceTier: "priority",
    });
    expect(() =>
      service.validateSelection(catalog, {
        model: "gpt-live",
        effort: "xhigh",
      }),
    ).toThrow("does not support effort");
    expect(() =>
      service.validateSelection(catalog, {
        model: "gpt-live",
        effort: "high",
        serviceTier: "flex",
      }),
    ).toThrow("does not support service tier");
  });

  it("advertises the provider default effort when the host sets no policy", async () => {
    const service = createModelCatalogService(
      {},
      {
        listCodexModels: async () => [
          {
            model: "gpt-live",
            isDefault: true,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          },
        ],
      },
    );
    const catalog = await service.getCatalog("codex", "/tmp");

    expect(catalog.models[0]?.defaultEffort).toBe("low");
    expect(service.validateSelection(catalog, { model: null })).toEqual({
      model: null,
      effort: "low",
      serviceTier: null,
    });
  });

  it("normalizes whitespace in model IDs returned by Codex", async () => {
    const service = createModelCatalogService(
      { clis: { codex: { path: "/bin/codex", model: "gpt-live" } } },
      { listCodexModels: async () => [{ model: "  gpt-live  ", displayName: " GPT Live " }] },
    );

    const catalog = await service.getCatalog("codex", "/tmp");

    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]).toMatchObject({ id: "gpt-live", label: "GPT Live", isDefault: true });
  });

  it("treats the configured model as the single default when it matches a discovered model", async () => {
    const service = createModelCatalogService(
      { clis: { codex: { path: "/bin/codex", model: "gpt-override" } } },
      {
        listCodexModels: async () => [
          { model: "gpt-account-default", isDefault: true },
          { model: "gpt-override", isDefault: false },
        ],
      },
    );

    const catalog = await service.getCatalog("codex", "/tmp");

    expect(catalog.models.filter((model) => model.isDefault).map((model) => model.id)).toEqual(["gpt-override"]);
  });

  /** A catalog read from what `model/list` answers. */
  const codexCatalogFrom = (reply: unknown, codexModel?: string) =>
    createModelCatalogService(
      { clis: { codex: codexModel ? { model: codexModel } : {} } },
      { listCodexModels: () => collectCodexModels(async () => reply) },
    ).getCatalog("codex", "/tmp");

  it("keeps what is valid in Codex's model list and drops the rest", async () => {
    const tier = { id: "priority", name: "Fast", description: "1.5x speed" };
    const catalog = await codexCatalogFrom({
      data: [
        null,
        "gpt-text",
        { model: null },
        { model: " " },
        {
          model: "gpt-valid",
          displayName: 7,
          description: null,
          defaultReasoningEffort: {},
          supportedReasoningEfforts: [null, { reasoningEffort: 1 }, { reasoningEffort: "low" }],
          serviceTiers: [null, { id: 3 }, tier],
        },
        { model: "gpt-unsaid", supportedReasoningEfforts: [null], serviceTiers: "fast" },
      ],
      nextCursor: 5,
    });
    expect(catalog.models).toEqual([
      {
        id: "gpt-valid",
        label: "gpt-valid",
        efforts: [{ id: "low", label: "Low" }],
        serviceTiers: [tier],
        defaultEffort: null,
        isDefault: false,
      },
      expect.objectContaining({ id: "gpt-unsaid", efforts: [], effortsKnown: false, serviceTiers: [] }),
    ]);
  });

  it.each([null, "nope", {}, { data: null }])("treats a model list of %j as a failed discovery", async (reply) => {
    await expect(codexCatalogFrom(reply)).rejects.toMatchObject({ name: "CodexTurnError", kind: "provider_error" });
    await expect(codexCatalogFrom(reply, "gpt-configured")).resolves.toMatchObject({
      source: "codex-config",
      models: [{ id: "gpt-configured", isDefault: true }],
    });
  });

  it("reads every page of Codex's model list", async () => {
    const pages: Record<string, unknown> = {
      first: { data: [{ model: "one" }], nextCursor: "second" },
      second: { data: [{ model: "two" }], nextCursor: "third" },
      third: { data: [{ model: "three" }], nextCursor: null },
    };
    const models = await collectCodexModels(async (cursor) => pages[cursor ?? "first"]);
    expect(models.map(({ model }) => model)).toEqual(["one", "two", "three"]);
  });

  it.each([
    ["repeats a page", () => "same", 2],
    ["never ends", (request: number) => `page-${request}`, 50],
  ])("treats a Codex model list that %s as a failed discovery", async (_name, nextCursor, limit) => {
    const listing = (count: { requests: number }) => () =>
      collectCodexModels(async () => {
        count.requests += 1;
        return { data: [{ model: "gpt-listed" }], nextCursor: nextCursor(count.requests) };
      });
    const count = { requests: 0 };
    await expect(listing(count)()).rejects.toThrow();
    expect(count.requests).toBe(limit);
    const service = createModelCatalogService(
      { clis: { codex: { model: "gpt-configured" } } },
      { listCodexModels: listing({ requests: 0 }) },
    );
    await expect(service.getCatalog("codex", "/tmp")).resolves.toMatchObject({
      source: "codex-config",
      models: [{ id: "gpt-configured" }],
    });
  });

  it("falls back to the configured model when live Codex discovery is unavailable", async () => {
    const service = createModelCatalogService(
      {
        clis: { codex: { path: "/missing/codex", model: "gpt-configured" } },
        defaultEffort: "high",
        configuredModelDescription: "Configured with CODEX_MODEL",
      },
      {
        listCodexModels: async () => {
          throw new Error("missing CLI");
        },
      },
    );

    const catalog = await service.getCatalog("codex", "/tmp");

    expect(catalog.source).toBe("codex-config");
    expect(catalog.discoveryError).toBe("missing CLI");
    expect(catalog.models).toEqual([
      expect.objectContaining({
        id: "gpt-configured",
        description: "Configured with CODEX_MODEL",
        defaultEffort: "high",
        efforts: [{ id: "high", label: "High" }],
        isDefault: true,
      }),
    ]);
  });

  it("keeps the configured-model fallback permissive when the host sets no policy", async () => {
    const service = createModelCatalogService(
      { clis: { codex: { model: "gpt-configured" } } },
      {
        listCodexModels: async () => {
          throw new Error("missing CLI");
        },
      },
    );

    const catalog = await service.getCatalog("codex", "/tmp");

    expect(catalog.models).toEqual([
      expect.objectContaining({
        id: "gpt-configured",
        description: "Configured model",
        defaultEffort: null,
        efforts: [],
      }),
    ]);
    // The effort domain is unknown here — any requested effort passes
    // through rather than being rejected against an empty list.
    expect(service.validateSelection(catalog, { model: "gpt-configured", effort: "xhigh" })).toEqual({
      model: "gpt-configured",
      effort: "xhigh",
      serviceTier: null,
    });
  });

  it("takes any effort for a configured model, whose efforts nobody reported, even with a host default", async () => {
    const failing = async () => {
      throw new Error("missing CLI");
    };
    const service = createModelCatalogService(
      { clis: { codex: { model: "gpt-configured" }, opencode: { model: "opencode/x" } }, defaultEffort: "high" },
      { listCodexModels: failing, listOpencodeModels: failing },
    );
    for (const [provider, model] of [
      ["codex", "gpt-configured"],
      ["opencode", "opencode/x"],
    ] as const) {
      const catalog = await service.getCatalog(provider, "/tmp");
      expect(catalog.models[0]?.effortsKnown).toBe(false);
      expect(service.validateSelection(catalog, { model })).toMatchObject({ effort: "high" });
      expect(service.validateSelection(catalog, { model, effort: "low" })).toMatchObject({ effort: "low" });
    }
  });

  it("tells a Codex model with no efforts from one whose efforts Codex left out", async () => {
    const service = createModelCatalogService(
      { defaultEffort: "high" },
      {
        listCodexModels: async () => [{ model: "none", supportedReasoningEfforts: [] }, { model: "unsaid" }],
      },
    );
    const catalog = await service.getCatalog("codex", "/tmp");
    expect(service.validateSelection(catalog, { model: "none" })).toMatchObject({ effort: null });
    expect(() => service.validateSelection(catalog, { model: "none", effort: "low" })).toThrow(
      "does not support effort",
    );
    expect(service.validateSelection(catalog, { model: "unsaid", effort: "low" })).toMatchObject({ effort: "low" });
  });

  it("checks a selection against Claude's fallback efforts only for Claude", () => {
    const service = createModelCatalogService();
    const catalog = (provider: "claude" | "codex" | "hermes") =>
      ({
        provider,
        source: "claude-fallback",
        fetchedAt: "",
        supportsCustomModel: true,
        models: [],
      }) as const satisfies ModelCatalog;
    expect(() => service.validateSelection(catalog("claude"), { model: "private", effort: "ultra" })).toThrow(
      "does not support effort",
    );
    for (const provider of ["codex", "hermes"] as const) {
      expect(service.validateSelection(catalog(provider), { model: "private", effort: "ultra" })).toMatchObject({
        effort: "ultra",
      });
    }
  });
});

describe("model catalog custom-model selection", () => {
  it("inherits the host default effort for a custom model with no saved effort", async () => {
    const service = createModelCatalogService(
      { defaultEffort: "high" },
      {
        getClaudeCapabilities: async () => ({
          aliases: ["fable", "opus"],
          efforts: ["low", "medium", "high"],
        }),
      },
    );
    const catalog = await service.getCatalog("claude", "/tmp");

    // A model id outside the catalog must still send the effort the UI
    // advertises as the default, not silently drop it.
    expect(service.validateSelection(catalog, { model: "claude-opus-4-5" })).toEqual({
      model: "claude-opus-4-5",
      effort: "high",
      serviceTier: null,
    });
  });
});

describe("agy model catalog", () => {
  const discovered = [
    {
      id: "gemini-3.8-flash",
      label: "Gemini 3.8 Flash",
      efforts: ["low", "medium", "high"],
      defaultEffort: "high",
      isCurrent: true,
    },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6 (Thinking)", efforts: [], isCurrent: false },
  ];

  it("lists a default entry first, then every model with its thinking levels", async () => {
    const service = createModelCatalogService(
      { clis: { agy: { path: "/bin/agy" } } },
      {
        listAgyModels: async (listing) => {
          expect(listing).toEqual({ executablePath: "/bin/agy", cwd: "/tmp" });
          return discovered;
        },
      },
    );
    const catalog = await service.getCatalog("agy", "/tmp");
    expect(catalog).toMatchObject({ provider: "agy", source: "agy-acp", supportsCustomModel: false });
    expect(
      catalog.models.map((model) => [
        model.id,
        model.isDefault,
        model.efforts.map((effort) => effort.id),
        model.defaultEffort,
      ]),
    ).toEqual([
      ["default", true, ["low", "medium", "high"], "high"],
      ["gemini-3.8-flash", false, ["low", "medium", "high"], "high"],
      ["claude-sonnet-4-6", false, [], null],
    ]);
    expect(catalog.models[0]?.label).toContain("Gemini 3.8 Flash");
    expect(service.validateSelection(catalog, { model: "default" })).toEqual({
      model: "default",
      effort: "high",
      serviceTier: null,
    });
    expect(() => service.validateSelection(catalog, { model: "nope" })).toThrow();
  });

  it("discovers in the data folders it is given", async () => {
    const seen: unknown[] = [];
    const service = createModelCatalogService(
      { clis: { agy: { appDataDir: "merlo", geminiDir: "/g" } } },
      {
        listAgyModels: async ({ appDataDir, geminiDir }) => {
          seen.push({ appDataDir, geminiDir });
          return discovered;
        },
      },
    );
    await service.getCatalog("agy", "/tmp");
    expect(seen).toEqual([{ appDataDir: "merlo", geminiDir: "/g" }]);
  });

  it("advertises the host's default effort when the model offers it", async () => {
    const service = createModelCatalogService({ defaultEffort: "low" }, { listAgyModels: async () => discovered });
    const catalog = await service.getCatalog("agy", "/tmp");
    expect(catalog.models.find((model) => model.id === "gemini-3.8-flash")?.defaultEffort).toBe("low");
    expect(catalog.models.find((model) => model.id === "claude-sonnet-4-6")?.defaultEffort).toBeNull();
  });

  it("labels the default entry plainly when agy names no current model, and drops an unlisted default effort", async () => {
    const service = createModelCatalogService(
      { defaultEffort: "max" },
      {
        listAgyModels: async () => [{ ...discovered[0]!, isCurrent: false, defaultEffort: "max" }, discovered[1]!],
      },
    );
    const catalog = await service.getCatalog("agy", "/tmp");
    expect(catalog.models[0]).toMatchObject({ id: "default", label: "Default", efforts: [], defaultEffort: null });
    expect(catalog.models.find((model) => model.id === "gemini-3.8-flash")?.defaultEffort).toBeNull();
  });

  it("accepts a legacy id whose family is listed, as the session does", async () => {
    const service = createModelCatalogService({}, { listAgyModels: async () => discovered });
    const catalog = await service.getCatalog("agy", "/tmp");
    expect(service.validateSelection(catalog, { model: "gemini-3.8-flash-high" })).toEqual({
      model: "gemini-3.8-flash-high",
      effort: "high",
      serviceTier: null,
    });
    expect(() => service.validateSelection(catalog, { model: "gemini-3.8" })).toThrow();
    expect(() => service.validateSelection(catalog, { model: "default-x" })).toThrow();
  });

  it("takes a legacy id's effort from the id, not from its family's default", async () => {
    const flash = { ...discovered[0]!, isCurrent: false, defaultEffort: "low", efforts: ["low", "high"] };
    const service = createModelCatalogService(
      {},
      {
        listAgyModels: async () => [flash, { ...flash, id: `${flash.id}-lite` }],
      },
    );
    const catalog = await service.getCatalog("agy", "/tmp");
    const effortOf = (model: string) => service.validateSelection(catalog, { model }).effort;
    expect(effortOf(`${flash.id}-high`)).toBe("high");
    expect(effortOf(`${flash.id}-lite-high`)).toBe("high");
    expect(effortOf(`${flash.id}-preview`)).toBeNull();
    expect(effortOf(flash.id)).toBe("low");
    expect(service.validateSelection(catalog, { model: `${flash.id}-high`, effort: "low" }).effort).toBe("low");
  });

  it("falls back to the configured model, or rethrows without one", async () => {
    const failing = async () => {
      throw new Error("agy needs you to sign in");
    };
    const configured = createModelCatalogService(
      { clis: { agy: { model: "gemini-3.8-flash" } } },
      { listAgyModels: failing },
    );
    const catalog = await configured.getCatalog("agy", "/tmp");
    expect(catalog.source).toBe("agy-config");
    expect(catalog.discoveryError).toBe("agy needs you to sign in");
    expect(catalog.models.map((model) => [model.id, model.isDefault])).toEqual([["gemini-3.8-flash", true]]);
    const bare = createModelCatalogService({}, { listAgyModels: failing });
    await expect(bare.getCatalog("agy", "/tmp")).rejects.toThrow("sign in");
  });
});

describe("Hermes model catalog", () => {
  const deleted: HermesExec = async () => ({
    stdout: `Deleted session '${HERMES_SESSION}'.\n`,
    stderr: "",
    exitCode: 0,
  });

  it("reads the models of a session's config without switching, tiers on the current model only", async () => {
    const hermes = fakeHermes({ config: { effort: "low" } });
    const models = await listHermesModels({ cwd: "/tmp", env: {}, spawnFn: hermes.spawnFn, exec: deleted });
    expect(hermes.method("session/set_config_option")).toEqual([]);
    expect(models).toEqual([
      {
        id: "openai-codex:gpt-5.5",
        label: "ChatGPT or Codex Subscription · gpt-5.5",
        efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
        defaultEffort: "low",
        serviceTiers: ["normal", "fast", "auto", "cold"],
        isCurrent: true,
      },
      {
        id: "anthropic:claude-haiku-5-5",
        label: "Anthropic · claude-haiku-5-5",
        efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
        isCurrent: false,
      },
    ]);
  });

  it("still takes custom models when only the configured model is known", async () => {
    const service = createModelCatalogService(
      { clis: { hermes: { model: "openai-codex:gpt-5.5" } } },
      { listHermesModels: async () => [] },
    );
    const catalog = await service.getCatalog("hermes", "/tmp");
    expect(catalog).toMatchObject({ source: "hermes-config", supportsCustomModel: true });
    expect(service.validateSelection(catalog, { model: "anthropic:claude-haiku-5-5" })).toMatchObject({
      model: "anthropic:claude-haiku-5-5",
    });
  });

  it("accepts fast on the current model, rejects it on another, and takes custom models", async () => {
    const seen: unknown[] = [];
    const service = createModelCatalogService(
      { clis: { hermes: { path: "/bin/hermes", profile: "work" } } },
      {
        listHermesModels: async (listing) => {
          seen.push(listing);
          return listHermesModels({ cwd: listing.cwd, env: {}, spawnFn: fakeHermes().spawnFn, exec: deleted });
        },
      },
    );
    const catalog = await service.getCatalog("hermes", "/tmp");
    expect(seen).toEqual([{ executablePath: "/bin/hermes", cwd: "/tmp", profile: "work" }]);
    expect(catalog).toMatchObject({ provider: "hermes", source: "hermes-acp", supportsCustomModel: true });
    expect(service.validateSelection(catalog, { model: "openai-codex:gpt-5.5", serviceTier: "fast" })).toMatchObject({
      model: "openai-codex:gpt-5.5",
      serviceTier: "fast",
    });
    expect(() =>
      service.validateSelection(catalog, { model: "anthropic:claude-haiku-5-5", serviceTier: "fast" }),
    ).toThrow();
  });

  it("falls back to the configured model when Hermes lists nothing, and fails without one", async () => {
    const empty = createModelCatalogService(
      { clis: { hermes: { model: "openai-codex:gpt-5.5" } } },
      { listHermesModels: async () => [] },
    );
    expect((await empty.getCatalog("hermes", "/tmp")).source).toBe("hermes-config");
    const none = createModelCatalogService({}, { listHermesModels: async () => [] });
    await expect(none.getCatalog("hermes", "/tmp")).rejects.toThrow("Hermes offered no models");
  });
});

describe("a blank path to a CLI", () => {
  it.each(["", "  "])("is the CLI on PATH: %j", async (blank) => {
    const asked: Array<string | undefined> = [];
    const list = async ({ executablePath }: { executablePath?: string }): Promise<never[]> => {
      asked.push(executablePath);
      return [];
    };
    const service = createModelCatalogService(
      {
        clis: {
          claude: { path: blank },
          codex: { path: blank },
          agy: { path: blank },
          opencode: { path: blank, model: "own" },
          hermes: { path: blank, model: "own" },
          grok: { path: blank, model: "own" },
        },
      },
      {
        getClaudeCapabilities: async (path) => {
          asked.push(path);
          return { aliases: [], efforts: [] };
        },
        listCodexModels: async (executablePath) => list({ executablePath }),
        listAgyModels: list,
        listOpencodeModels: list,
        listHermesModels: list,
        listGrokModels: list,
      },
    );
    const names = ["claude", "codex", "agy", "opencode", "hermes", "grok"] as const;
    for (const provider of names) await service.getCatalog(provider, "/tmp");
    expect(asked).toEqual(names);
  });
});

describe("stopping a catalog", () => {
  const model = { id: "live", label: "Live", efforts: [], isCurrent: true };
  /** Readers that answer once `ready` settles, or stop at their signal, noting each signal. */
  const readers = (ready: Promise<void>, signals: Array<AbortSignal | undefined>): ModelCatalogDeps => {
    const read = async <T>(answer: T, signal: AbortSignal | undefined): Promise<T> => {
      signals.push(signal);
      await new Promise<void>((resolve, reject) => {
        void ready.then(resolve);
        signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
      return answer;
    };
    return {
      getClaudeCapabilities: (_path, _cwd, _env, signal) => read({ aliases: ["opus"], efforts: [] }, signal),
      listCodexModels: (_path, _cwd, _env, signal) => read([{ model: "live" }], signal),
      listAgyModels: ({ signal }) => read([model], signal),
      listOpencodeModels: ({ signal }) => read([model], signal),
      listHermesModels: ({ signal }) => read([model], signal),
      listGrokModels: ({ signal }) => read([model], signal),
    };
  };
  const never = new Promise<void>(() => {});
  const own = { model: "own" };
  const configured = { clis: { codex: own, agy: own, opencode: own, hermes: own, grok: own } };
  const providers = ["claude", "codex", "agy", "opencode", "hermes", "grok"] as const;

  it.each(providers)(
    "stops reading %s's models and rejects, whatever stands in for a failed list",
    async (provider) => {
      const signals: Array<AbortSignal | undefined> = [];
      const controller = new AbortController();
      const catalog = createModelCatalogService(configured, readers(never, signals)).getCatalog(provider, "/tmp", {
        signal: controller.signal,
      });
      controller.abort();
      await expect(catalog).rejects.toBeInstanceOf(AbortError);
      expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
    },
  );

  it.each(providers)("starts nothing for %s when it is stopped already", async (provider) => {
    const signals: Array<AbortSignal | undefined> = [];
    const service = createModelCatalogService(configured, readers(never, signals));
    await expect(service.getCatalog(provider, "/tmp", { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(
      AbortError,
    );
    expect(signals).toEqual([]);
  });

  it("leaves another call for the same models running", async () => {
    let answer = (): void => {};
    const ready = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const service = createModelCatalogService({}, readers(ready, []));
    const controller = new AbortController();
    const stopped = service.getCatalog("agy", "/tmp", { signal: controller.signal });
    const kept = service.getCatalog("agy", "/tmp");
    controller.abort();
    await expect(stopped).rejects.toBeInstanceOf(AbortError);
    answer();
    expect((await kept).models.map(({ id }) => id)).toEqual(["default", "live"]);
  });

  it.each(providers)("rejects at once when a host's own %s reader doesn't hear the signal", async (provider) => {
    const controller = new AbortController();
    const deaf = () => new Promise<never>(() => {});
    const service = createModelCatalogService(configured, {
      getClaudeCapabilities: deaf,
      listCodexModels: deaf,
      listAgyModels: deaf,
      listOpencodeModels: deaf,
      listHermesModels: deaf,
      listGrokModels: deaf,
    });
    const catalog = service.getCatalog(provider, "/tmp", { signal: controller.signal });
    controller.abort();
    await expect(catalog).rejects.toBeInstanceOf(AbortError);
  });
});

describe("a catalog configured by CLI", () => {
  it("reads each CLI with its own options", async () => {
    const seen: Record<string, unknown> = {};
    const service = createModelCatalogService(
      {
        clis: {
          codex: { path: "/bin/codex", model: "gpt-own" },
          agy: { env: { FROM: "clis" }, model: "gemini-own", appDataDir: "data", geminiDir: "/gemini" },
          hermes: { path: " ", profile: "work" },
        },
      },
      {
        listCodexModels: async (path, _cwd, env) => {
          seen.codex = { path, env };
          return [];
        },
        listAgyModels: async (listing) => {
          seen.agy = listing;
          return [];
        },
        listHermesModels: async (listing) => {
          seen.hermes = listing;
          return [{ id: "one", label: "One", efforts: [], isCurrent: true }];
        },
      },
    );
    expect((await service.getCatalog("codex", "/tmp")).models.map(({ id }) => id)).toEqual(["gpt-own"]);
    expect((await service.getCatalog("agy", "/tmp")).models.map(({ id }) => id)).toEqual(["gemini-own"]);
    await service.getCatalog("hermes", "/tmp");
    expect(seen).toEqual({
      codex: { path: "/bin/codex" },
      agy: { cwd: "/tmp", executablePath: "agy", env: { FROM: "clis" }, appDataDir: "data", geminiDir: "/gemini" },
      hermes: { cwd: "/tmp", executablePath: "hermes", profile: "work" },
    });
  });
});
