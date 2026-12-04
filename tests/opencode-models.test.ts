import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createModelCatalogService } from "../src/model-catalog.js";
import { listOpencodeModels } from "../src/opencode-models.js";
import { fakeOpencode, SESSION } from "./helpers/fake-opencode.js";

describe("listOpencodeModels", () => {
  it("reads each model's efforts from a throwaway session, then deletes it", async () => {
    const opencode = fakeOpencode();
    const models = await listOpencodeModels("opencode", "/tmp/project", { spawnFn: opencode.spawnFn });
    expect(models).toEqual([
      { id: "opencode/big-pickle", label: "OpenCode / Big Pickle", efforts: [], isCurrent: true },
      {
        id: "opencode/deepseek-v4.1-flash-free",
        label: "OpenCode / DeepSeek V4.1 Flash Free",
        efforts: ["low", "high", "max", "default"],
        defaultEffort: "default",
        isCurrent: false,
      },
    ]);
    expect(opencode.method("session/new")[0]?.params).toEqual({ cwd: resolve("/tmp/project"), mcpServers: [] });
    expect(opencode.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION });
    expect(opencode.child.kill).toHaveBeenCalled();
  });

  it("lists a model OpenCode won't switch to without efforts", async () => {
    const opencode = fakeOpencode({
      onRequest(message, fake) {
        if (message.method !== "session/set_config_option" || message.params?.value !== "opencode/deepseek-v4.1-flash-free") return false;
        fake.fail(message.id, { code: -32602, message: "Invalid model" });
        return true;
      },
    });
    const models = await listOpencodeModels("opencode", "/tmp/project", { spawnFn: opencode.spawnFn });
    expect(models[1]).toMatchObject({ id: "opencode/deepseek-v4.1-flash-free", efforts: [] });
  });

  it("fails rather than listing part of the catalog when OpenCode goes away, and still deletes its session", async () => {
    const spawned: ReturnType<typeof fakeOpencode>[] = [];
    const spawnFn = (() => {
      const first = spawned.length === 0;
      const opencode = fakeOpencode({
        onRequest(message, fake) {
          if (!first || message.method !== "session/set_config_option") return false;
          fake.exit();
          return true;
        },
      });
      spawned.push(opencode);
      return opencode.child;
    }) as never;
    await expect(listOpencodeModels("opencode", "/tmp/project", { spawnFn })).rejects.toThrow("exited");
    await vi.waitFor(() => expect(spawned[1]?.method("session/delete")[0]?.params).toEqual({ sessionId: SESSION }));
  });
});

describe("OpenCode model catalog", () => {
  it("offers OpenCode's choice as the default, then every model", async () => {
    const service = createModelCatalogService({ opencodePath: "/bin/opencode", defaultEffort: "high" }, {
      listOpencodeModels: async (path, cwd) => {
        expect([path, cwd]).toEqual(["/bin/opencode", "/tmp"]);
        return [
          { id: "opencode/big-pickle", label: "OpenCode / Big Pickle", efforts: [], isCurrent: true },
          { id: "opencode/flash", label: "Flash", efforts: ["low", "high"], defaultEffort: "low", isCurrent: false },
        ];
      },
    });
    const catalog = await service.getCatalog("opencode", "/tmp");
    expect(catalog).toMatchObject({ provider: "opencode", source: "opencode-acp", supportsCustomModel: false });
    expect(catalog.models.map((model) => [model.id, model.label, model.defaultEffort])).toEqual([
      ["default", "Default (OpenCode / Big Pickle)", null],
      ["opencode/big-pickle", "OpenCode / Big Pickle", null],
      ["opencode/flash", "Flash", "high"],
    ]);
    expect(catalog.models[0]?.description).toBe("Keep the model OpenCode selects for this account");
  });

  it("falls back to the configured model when discovery fails or lists nothing", async () => {
    const failing = createModelCatalogService({ opencodeModel: "opencode/big-pickle" }, {
      listOpencodeModels: async () => { throw new Error("opencode not found"); },
    });
    expect((await failing.getCatalog("opencode", "/tmp")).source).toBe("opencode-config");
    const empty = createModelCatalogService({ opencodeModel: "opencode/big-pickle" }, { listOpencodeModels: async () => [] });
    const catalog = await empty.getCatalog("opencode", "/tmp");
    expect(catalog.models.map((model) => model.id)).toEqual(["opencode/big-pickle"]);
    const bare = createModelCatalogService({}, { listOpencodeModels: async () => { throw new Error("opencode not found"); } });
    await expect(bare.getCatalog("opencode", "/tmp")).rejects.toThrow("not found");
    const none = createModelCatalogService({}, { listOpencodeModels: async () => [] });
    await expect(none.getCatalog("opencode", "/tmp")).rejects.toThrow("no models");
  });
});
