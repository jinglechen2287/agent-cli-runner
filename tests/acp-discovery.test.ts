import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionRegistry, sessionKey } from "../src/session-registry.js";
import {
  discoverAcpModels,
  openThrowaway,
  readThrowawaySession,
  type ReadThrowawaySessionOptions,
  type ThrowawaySession,
} from "../src/acp/discovery.js";
import { sessionFolder } from "../src/acp/lifecycle.js";
import { listAgyModels } from "../src/agy/models.js";
import { listGrokModels } from "../src/grok/models.js";
import { listHermesModels } from "../src/hermes/models.js";
import { JsonRpcError, type JsonRpcClient } from "../src/jsonrpc-process.js";
import { listOpencodeModels } from "../src/opencode/models.js";
import type { SpawnFn } from "../src/types.js";
import { fakeClock, playOut } from "./helpers/clock.js";
import type { FakeAcp } from "./helpers/fake-acp.js";
import { fakeAgy } from "./helpers/fake-agy.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import { fakeGrok, SESSION as GROK_SESSION } from "./helpers/fake-grok.js";
import { fakeHermes, SESSION as HERMES_SESSION } from "./helpers/fake-hermes.js";
import { fakeOpencode } from "./helpers/fake-opencode.js";

// The clock waits for files.
vi.mock("node:fs/promises", async (original) => (await import("./helpers/file-work.js")).watchFiles(await original()));

// So a test can hear a folder being removed.
vi.mock("../src/acp/lifecycle.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/acp/lifecycle.js")>();
  return { ...real, sessionFolder: vi.fn(real.sessionFolder) };
});
const { sessionFolder: makeFolder } =
  await vi.importActual<typeof import("../src/acp/lifecycle.js")>("../src/acp/lifecycle.js");

const cwd = resolve("/tmp/project");

afterEach(() => {
  vi.useRealTimers();
});

const options = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "opencode/big-pickle",
    options: [{ value: "opencode/big-pickle", name: "Big Pickle" }, { value: "opencode/flash" }, { name: "no value" }],
  },
  { id: "effort", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
];

describe("discoverAcpModels", () => {
  function client(failFor?: string): JsonRpcClient {
    return {
      request: vi.fn(async (_method: string, params?: Record<string, unknown>) => {
        if (params?.value === failFor) throw new JsonRpcError("switch failed", { code: -32602 });
        const efforts = params?.value === "opencode/big-pickle" ? [] : [{ value: "low" }, { value: "max" }];
        return {
          configOptions: [
            { id: "model", category: "model", currentValue: params?.value, options: options[0]!.options },
            ...(efforts.length
              ? [{ id: "effort", category: "thought_level", currentValue: "low", options: efforts }]
              : []),
          ],
        };
      }),
    } as unknown as JsonRpcClient;
  }

  it("selects each model in turn to read its efforts", async () => {
    expect(await discoverAcpModels(client(), "s1", options, { fail: (m) => new Error(m) })).toEqual([
      { id: "opencode/big-pickle", label: "Big Pickle", efforts: [], isCurrent: true },
      {
        id: "opencode/flash",
        label: "opencode/flash",
        efforts: ["low", "max"],
        defaultEffort: "low",
        isCurrent: false,
      },
    ]);
  });

  it("throws on a failed switch unless told to list that model with its efforts unknown", async () => {
    await expect(
      discoverAcpModels(client("opencode/flash"), "s1", options, { fail: (m) => new Error(m) }),
    ).rejects.toThrow("switch failed");
    const models = await discoverAcpModels(client("opencode/flash"), "s1", options, {
      fail: (m) => new Error(m),
      skipFailedModels: true,
    });
    expect(models[1]).toEqual({
      id: "opencode/flash",
      label: "opencode/flash",
      efforts: [],
      effortsKnown: false,
      isCurrent: false,
    });
  });

  it("does not know the efforts of a model whose switch reports no options", async () => {
    const silent = { request: vi.fn(async () => ({})) } as unknown as JsonRpcClient;
    const models = await discoverAcpModels(silent, "s1", options, { fail: (m) => new Error(m) });
    expect(models.map((model) => model.effortsKnown)).toEqual([false, false]);
  });

  it("does not know the efforts of a model that the agent answers for with another one selected", async () => {
    const stuck = { request: vi.fn(async () => ({ configOptions: options })) } as unknown as JsonRpcClient;
    const models = await discoverAcpModels(stuck, "s1", options, { fail: (m) => new Error(m) });
    expect(models).toEqual([
      {
        id: "opencode/big-pickle",
        label: "Big Pickle",
        isCurrent: true,
        efforts: ["low", "high"],
        defaultEffort: "high",
      },
      { id: "opencode/flash", label: "opencode/flash", isCurrent: false, efforts: [], effortsKnown: false },
    ]);
  });

  it("fails on a request that never reached the agent, even when skipping refused models", async () => {
    const closed = {
      request: vi.fn(async () => {
        throw new Error("opencode acp is closed");
      }),
    } as unknown as JsonRpcClient;
    await expect(
      discoverAcpModels(closed, "s1", options, { fail: (m) => new Error(m), skipFailedModels: true }),
    ).rejects.toThrow("is closed");
  });

  it("fails when the session offers no model option", async () => {
    await expect(discoverAcpModels(client(), "s1", [], { fail: (m) => new Error(m) })).rejects.toThrow(
      "no model option",
    );
  });
});

describe("readThrowawaySession", () => {
  /** What was done to the session and its folder, in order. */
  let steps: string[];
  beforeEach(() => {
    steps = [];
    vi.mocked(sessionFolder).mockImplementation(async (...given) => {
      const folder = await makeFolder(...given);
      if (given[1] === undefined) return folder;
      return {
        ...folder,
        remove: () => {
          steps.push("remove folder");
          return folder.remove();
        },
      };
    });
  });

  /** A session whose client only knows whether it was closed. */
  function session(close = async () => {}) {
    let lost!: (error: Error) => void;
    const closed = new Promise<never>((_resolve, reject) => {
      lost = reject;
    });
    closed.catch(() => {});
    const opened: ThrowawaySession = {
      sessionId: "s1",
      opened: {},
      client: { close: () => lost(new Error("closed")) } as unknown as JsonRpcClient,
      close: () => {
        steps.push("stop");
        return close();
      },
    };
    return { opened, closed };
  }

  const registry = createSessionRegistry((id) => new Error(`${id} is busy`));
  const key = (sessionId: string) => sessionKey(sessionId, [cwd]);
  type Saved = NonNullable<ReadThrowawaySessionOptions<ThrowawaySession, string>["saved"]>;
  const saved = (remove: Saved["remove"], when: Saved["while"] = "stopped"): Saved => ({
    label: "Agent",
    registry,
    key,
    while: when,
    remove,
  });

  const read = (overrides: Partial<ReadThrowawaySessionOptions<ThrowawaySession, string>>) =>
    readThrowawaySession({
      cwd,
      executablePath: "cli",
      tempPrefix: "throwaway-",
      timeoutMs: 60_000,
      open: async () => session().opened,
      read: async () => "models",
      closeSession: async () => {
        steps.push("before");
      },
      saved: saved(async () => {
        steps.push("after");
      }),
      toError: (error) => error as Error,
      timedOut: (cause) => Object.assign(new Error("too slow", { cause }), { code: "timeout" }),
      ...overrides,
    });
  const CLEANED_UP = ["before", "stop", "after", "remove folder"];

  it("opens in a temp folder of its own, found from the caller's, and leaves nothing behind", async () => {
    const { opened } = session();
    const closeSession = vi.fn(async () => {});
    let started: { cwd: string; executablePath: string } | undefined;
    const answer = await read({
      executablePath: "./bin/cli",
      closeSession,
      open: async (start) => {
        started = start;
        expect(existsSync(start.cwd)).toBe(true);
        return opened;
      },
    });
    expect(answer).toBe("models");
    expect(started?.executablePath).toBe(resolve(cwd, "bin/cli"));
    expect(dirname(started!.cwd)).toBe(resolve(tmpdir()));
    expect(basename(started!.cwd)).toMatch(/^throwaway-/);
    expect(existsSync(started!.cwd)).toBe(false);
    expect(closeSession).toHaveBeenCalledWith(opened);
  });

  it("cleans up in order, each step once", async () => {
    await read({});
    expect(steps).toEqual(CLEANED_UP);
  });

  it("takes every step after a read that fails, and keeps its error when they fail too", async () => {
    const failing = (step: string) => async () => {
      steps.push(step);
      throw new Error(`${step} failed`);
    };
    await expect(
      read({
        open: async () =>
          session(async () => {
            throw new Error("stop failed");
          }).opened,
        read: async () => {
          throw new Error("no model option");
        },
        closeSession: failing("before"),
        saved: saved(failing("after")),
      }),
    ).rejects.toThrow("no model option");
    expect(steps).toEqual(CLEANED_UP);
  });

  it.each(["running", "stopped"] as const)("deletes what the agent saved while the agent is %s", async (when) => {
    await read({
      saved: saved(async () => {
        steps.push("delete");
      }, when),
    });
    expect(steps).toEqual(
      when === "running"
        ? ["before", "delete", "stop", "remove folder"]
        : ["before", "stop", "delete", "remove folder"],
    );
  });

  it("holds its conversation until it is deleted, and lets go of it then", async () => {
    let held = false;
    await read({
      read: async () => {
        held = registry.busy(key("s1"));
        return "models";
      },
    });
    expect(held).toBe(true);
    expect(registry.busy(key("s1"))).toBe(false);
  });

  it("keeps a conversation that another session has open", async () => {
    const heard: string[] = [];
    const letGo = registry.register(key("s1"), { busy: () => false });
    await expect(read({ diagnose: (message) => heard.push(message) })).resolves.toBe("models");
    letGo();
    expect(steps).toEqual(["before", "stop", "remove folder"]);
    expect(heard).toEqual([expect.stringContaining("s1")]);
  });

  it("answers what it read though the process could not be stopped", async () => {
    await expect(
      read({
        open: async () =>
          session(async () => {
            throw new Error("stop failed");
          }).opened,
      }),
    ).resolves.toBe("models");
    expect(steps).toEqual(CLEANED_UP);
  });

  it("stops the process once and then removes the folder when opening fails", async () => {
    const connection = {
      client: { close: () => {} } as unknown as JsonRpcClient,
      agent: {},
      whenExited: Promise.resolve(),
      stop: async () => {
        steps.push("stop");
      },
    };
    await expect(
      read({
        open: (start) =>
          openThrowaway(
            start,
            async () => connection,
            async () => {
              throw new Error("no session");
            },
          ),
      }),
    ).rejects.toThrow("no session");
    expect(steps).toEqual(["stop", "remove folder"]);
  });

  it("ends in the provider's timeout when a read outlasts the deadline, then cleans up", async () => {
    fakeClock();
    const { opened, closed } = session();
    await expect(playOut(read({ open: async () => opened, read: () => closed }))).rejects.toMatchObject({
      code: "timeout",
    });
    expect(steps).toEqual(CLEANED_UP);
  });

  it("answers an abort with an AbortError", async () => {
    const controller = new AbortController();
    const { opened, closed } = session();
    await expect(
      read({
        signal: controller.signal,
        open: async () => opened,
        read: () => {
          controller.abort();
          return closed;
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(steps).toEqual(CLEANED_UP);
  });

  it("cleans up after a session whose id arrived just before the abort", async () => {
    const controller = new AbortController();
    const connection = {
      client: { close: () => {} } as unknown as JsonRpcClient,
      agent: {},
      whenExited: Promise.resolve(),
      stop: async () => {
        steps.push("stop");
      },
    };
    await expect(
      read({
        signal: controller.signal,
        open: (start) =>
          openThrowaway(
            start,
            async () => connection,
            async () => {
              controller.abort();
              return { sessionId: "s1", opened: {} };
            },
          ),
        saved: saved(async ({ sessionId }) => {
          steps.push(`delete ${sessionId}`);
        }),
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(steps).toEqual(["before", "stop", "delete s1", "remove folder"]);
  });

  it("does nothing at all for a signal that has fired already", async () => {
    const open = vi.fn(async () => session().opened);
    await expect(read({ signal: AbortSignal.abort(), open })).rejects.toMatchObject({ name: "AbortError" });
    expect(steps).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("listing an ACP provider's models", () => {
  type Hang = (message: RpcMessage) => boolean;
  const env = { HOME: join(tmpdir(), "acp-discovery-no-home") };
  const deleted = async () => ({ stdout: `Deleted session '${HERMES_SESSION}'.\n`, stderr: "", exitCode: 0 });
  const providers: Array<[string, (onRequest: Hang) => FakeAcp, (spawnFn: SpawnFn) => Promise<unknown>]> = [
    ["agy", (onRequest) => fakeAgy({ onRequest }), (spawnFn) => listAgyModels({ cwd, spawnFn, env })],
    ["opencode", (onRequest) => fakeOpencode({ onRequest }), (spawnFn) => listOpencodeModels({ cwd, spawnFn, env })],
    [
      "hermes",
      (onRequest) => fakeHermes({ onRequest }),
      (spawnFn) => listHermesModels({ cwd, spawnFn, env, exec: deleted }),
    ],
    ["grok", (onRequest) => fakeGrok({ onRequest }), (spawnFn) => listGrokModels({ cwd, spawnFn, env })],
  ];

  it.each(providers)("ends in a typed timeout when %s never starts", async (provider, fake, list) => {
    fakeClock();
    const agent = fake((message) => message.method === "initialize");
    await expect(playOut(list(agent.spawnFn))).rejects.toMatchObject({ provider, code: "timeout" });
    expect(agent.child.kill).toHaveBeenCalled();
  });

  it.each(providers)("ends in a typed timeout when %s never opens the session", async (provider, fake, list) => {
    fakeClock();
    const agent = fake((message) => message.method === "session/new");
    await expect(playOut(list(agent.spawnFn))).rejects.toMatchObject({ provider, code: "timeout" });
    expect(agent.child.kill).toHaveBeenCalled();
  });

  it("closes the session of an agent that can't delete one", async () => {
    const agy = fakeAgy();
    await listAgyModels({ cwd, spawnFn: agy.spawnFn, env });
    expect(agy.method("session/close")).toHaveLength(1);
    const opencode = fakeOpencode({ without: ["delete"] });
    await listOpencodeModels({ cwd, spawnFn: opencode.spawnFn, env });
    expect(opencode.method("session/close")).toHaveLength(1);
  });

  it("bounds a Grok whose every model takes its time", async () => {
    fakeClock();
    const choices = Array.from({ length: 50 }, (_, index) => ({ value: `m${index}` }));
    const grok = fakeGrok({
      onRequest({ method, id }, self) {
        if (method === "session/new") {
          self.respond(id, {
            sessionId: GROK_SESSION,
            configOptions: [{ id: "model", currentValue: "m0", options: choices }],
          });
          return true;
        }
        if (method !== "session/set_config_option") return false;
        setTimeout(() => self.respond(id, { configOptions: [] }), 20_000);
        return true;
      },
    });
    await expect(playOut(listGrokModels({ cwd, env, spawnFn: grok.spawnFn }))).rejects.toMatchObject({
      provider: "grok",
      code: "timeout",
    });
    expect(grok.method("session/set_config_option").length).toBeLessThan(10);
  });
});
