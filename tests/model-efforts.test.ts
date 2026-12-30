import { describe, expect, it } from "vitest";
import { createModelCatalogService, type ModelCatalogDeps } from "../src/index.js";

/** Which efforts each CLI says its models take, and what a host's own default does to them. */
describe("a host's default effort", () => {
  const codex = (model: object): ModelCatalogDeps => ({
    listCodexModels: async () => [{ model: "gpt-live", isDefault: true, ...model }],
  });
  const claude = (efforts: string[]): ModelCatalogDeps => ({
    getClaudeCapabilities: async () => ({ aliases: ["opus"], efforts }),
  });
  const efforts = (...names: string[]) => names.map((reasoningEffort) => ({ reasoningEffort }));

  it.each([
    [
      "codex",
      codex({ supportedReasoningEfforts: efforts("low", "medium"), defaultReasoningEffort: "medium" }),
      "medium",
    ],
    ["codex", codex({ supportedReasoningEfforts: efforts("low", "medium") }), null],
    ["claude", claude(["low", "medium"]), null],
  ] as const)("gives way to the CLI's on %s when the model doesn't take it", async (provider, deps, expected) => {
    const service = createModelCatalogService({ defaultEffort: "max" }, deps);
    const catalog = await service.getCatalog(provider, "/tmp");
    for (const model of catalog.models) {
      expect(model.efforts.map(({ id }) => id)).toEqual(["low", "medium"]);
      expect(model.defaultEffort).toBe(expected);
      expect(service.validateSelection(catalog, { model: model.id })).toMatchObject({ effort: expected });
      expect(() => service.validateSelection(catalog, { model: model.id, effort: "max" })).toThrow();
    }
    expect(service.validateSelection(catalog, { model: null })).toMatchObject({ effort: expected });
  });

  it("holds for a custom Claude model only when Claude Code takes it", async () => {
    const chosen = async (defaultEffort: string) => {
      const service = createModelCatalogService({ defaultEffort }, claude(["low", "medium"]));
      return service.validateSelection(await service.getCatalog("claude", "/tmp"), { model: "claude-custom" }).effort;
    };
    expect(await chosen("medium")).toBe("medium");
    expect(await chosen("max")).toBeNull();
  });

  it.each([
    ["codex", codex({ defaultReasoningEffort: "medium" })],
    ["claude", { getClaudeCapabilities: () => Promise.reject(new Error("no CLI")) }],
  ] as const)("stands on %s when the CLI didn't say what the model takes", async (provider, deps) => {
    const service = createModelCatalogService({ defaultEffort: "ultra" }, deps);
    const catalog = await service.getCatalog(provider, "/tmp");
    expect(service.validateSelection(catalog, { model: null })).toMatchObject({ effort: "ultra" });
  });
});
