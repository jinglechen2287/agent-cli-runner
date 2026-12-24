import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const started = vi.hoisted(() => ({ codex: [] as Record<string, unknown>[], agy: [] as Record<string, unknown>[], cleaned: [] as string[] }));

vi.mock("../src/codex-client.js", async (original) => ({
  ...await original<typeof import("../src/codex-client.js")>(),
  createCodexAppServerClient: async (options: Record<string, unknown>) => {
    started.codex.push(options);
    return { request: async () => ({ data: [{ model: "gpt-live" }] }), close: () => {} };
  },
}));

vi.mock("../src/agy-client.js", async (original) => ({
  ...await original<typeof import("../src/agy-client.js")>(),
  startAgyAcp: async (options: Record<string, unknown>) => {
    started.agy.push(options);
    return {
      whenExited: Promise.resolve(),
      client: {
        close: () => {},
        request: async (method: string) => method === "session/new"
          ? { sessionId: "s1", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "gemini-live", options: [{ value: "gemini-live", name: "Gemini Live" }] }] }
          : {},
      },
    };
  },
}));

vi.mock("../src/agy-session.js", async (original) => ({
  ...await original<typeof import("../src/agy-session.js")>(),
  removeAgySessionFiles: async (root: string) => { started.cleaned.push(root); },
}));

const { createModelCatalogService } = await import("../src/model-catalog.js");

// A host with several accounts reads each one's models by giving discovery that account's environment.
describe("model discovery's environment", () => {
  beforeEach(() => {
    started.codex.length = started.agy.length = started.cleaned.length = 0;
  });

  it("starts Codex in the environment it is given", async () => {
    const env = { CODEX_HOME: "/accounts/work" };
    await createModelCatalogService({ codexEnv: env }).getCatalog("codex", "/tmp");
    expect(started.codex).toMatchObject([{ env }]);
  });

  it("starts agy in the environment it is given, and cleans up in that profile", async () => {
    const env = { GEMINI_HOME: "/accounts/work" };
    await createModelCatalogService({ agyEnv: env }).getCatalog("agy", "/tmp");
    expect(started.agy).toMatchObject([{ env }]);
    expect(started.cleaned).toEqual([join("/accounts/work", "antigravity-cli")]);
  });

  it("runs in this process's environment otherwise", async () => {
    const service = createModelCatalogService({});
    await service.getCatalog("codex", "/tmp");
    await service.getCatalog("agy", "/tmp");
    expect(started.codex[0]).not.toHaveProperty("env");
    expect(started.agy[0]).toMatchObject({ env: process.env });
  });
});
