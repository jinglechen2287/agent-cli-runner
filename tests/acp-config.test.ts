import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acpMcpServers,
  discoverAcpModels,
  findOption,
  imageBlock,
  parseConfigOptions,
} from "../src/acp-config.js";
import type { JsonRpcClient } from "../src/jsonrpc-process.js";

const options = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "opencode/big-pickle",
    options: [{ value: "opencode/big-pickle", name: "Big Pickle" }, { value: "opencode/flash" }, { name: "no value" }],
  },
  { id: "effort", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
  { id: "mode", category: "mode", currentValue: "build", options: [{ value: "build" }, { value: "plan" }] },
  { category: "junk" },
];

describe("config options", () => {
  it("parses select options and their values", () => {
    expect(parseConfigOptions(options)).toEqual([
      {
        id: "model",
        category: "model",
        currentValue: "opencode/big-pickle",
        values: [{ value: "opencode/big-pickle", name: "Big Pickle" }, { value: "opencode/flash" }],
      },
      { id: "effort", category: "thought_level", currentValue: "high", values: [{ value: "low" }, { value: "high" }] },
      { id: "mode", category: "mode", currentValue: "build", values: [{ value: "build" }, { value: "plan" }] },
    ]);
    expect(parseConfigOptions("nope")).toBeUndefined();
  });

  it("flattens a select's grouped values", () => {
    const grouped = [{
      id: "model",
      category: "model",
      currentValue: "a/one",
      options: [
        { group: "a", name: "Provider A", options: [{ value: "a/one", name: "One" }] },
        { group: "b", name: "Provider B", options: [{ value: "b/two" }] },
      ],
    }];
    expect(parseConfigOptions(grouped)?.[0]?.values).toEqual([{ value: "a/one", name: "One" }, { value: "b/two" }]);
  });

  it("finds an option by category, then by id", () => {
    const parsed = parseConfigOptions(options)!;
    expect(findOption(parsed, "thought_level")?.id).toBe("effort");
    expect(findOption(parsed, "mode")?.id).toBe("mode");
    expect(findOption(parsed, "missing")).toBeUndefined();
  });
});

describe("acpMcpServers", () => {
  it("writes env and headers as name/value pairs", () => {
    expect(acpMcpServers([
      { name: "local", command: "node", args: ["s.js"], env: { A: "1" } },
      { type: "http", name: "remote", url: "https://x", headers: { Authorization: "Bearer t" } },
    ])).toEqual([
      { name: "local", command: "node", args: ["s.js"], env: [{ name: "A", value: "1" }] },
      { type: "http", name: "remote", url: "https://x", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ]);
  });
});

describe("imageBlock", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("reads a png as a base64 image block and refuses other types", async () => {
    dir = await mkdtemp(join(tmpdir(), "acp-config-"));
    const png = join(dir, "a.png");
    await writeFile(png, Buffer.from([1, 2, 3]));
    const fail = (message: string, code: string) => Object.assign(new Error(message), { code });
    expect(await imageBlock(png, fail)).toEqual({ type: "image", mimeType: "image/png", data: "AQID" });
    await expect(imageBlock(join(dir, "a.gif"), fail)).rejects.toMatchObject({ code: "unsupported_image" });
  });
});

describe("discoverAcpModels", () => {
  function client(failFor?: string): JsonRpcClient {
    return {
      request: vi.fn(async (_method: string, params?: Record<string, unknown>) => {
        if (params?.value === failFor) throw Object.assign(new Error("switch failed"), { code: -32602 });
        const efforts = params?.value === "opencode/big-pickle" ? [] : [{ value: "low" }, { value: "max" }];
        return {
          configOptions: [
            { id: "model", category: "model", currentValue: params?.value, options: options[0]!.options },
            ...(efforts.length ? [{ id: "effort", category: "thought_level", currentValue: "low", options: efforts }] : []),
          ],
        };
      }),
    } as unknown as JsonRpcClient;
  }

  it("selects each model in turn to read its efforts", async () => {
    expect(await discoverAcpModels(client(), "s1", options, { fail: (m) => new Error(m) })).toEqual([
      { id: "opencode/big-pickle", label: "Big Pickle", efforts: [], isCurrent: true },
      { id: "opencode/flash", label: "opencode/flash", efforts: ["low", "max"], defaultEffort: "low", isCurrent: false },
    ]);
  });

  it("throws on a failed switch unless told to list that model without efforts", async () => {
    await expect(discoverAcpModels(client("opencode/flash"), "s1", options, { fail: (m) => new Error(m) }))
      .rejects.toThrow("switch failed");
    const models = await discoverAcpModels(client("opencode/flash"), "s1", options, {
      fail: (m) => new Error(m),
      skipFailedModels: true,
    });
    expect(models[1]).toEqual({ id: "opencode/flash", label: "opencode/flash", efforts: [], isCurrent: false });
  });

  it("fails on a request that never reached the agent, even when skipping refused models", async () => {
    const closed = {
      request: vi.fn(async () => { throw new Error("opencode acp is closed"); }),
    } as unknown as JsonRpcClient;
    await expect(discoverAcpModels(closed, "s1", options, { fail: (m) => new Error(m), skipFailedModels: true }))
      .rejects.toThrow("is closed");
  });

  it("fails when the session offers no model option", async () => {
    await expect(discoverAcpModels(client(), "s1", [], { fail: (m) => new Error(m) })).rejects.toThrow("no model option");
  });
});
