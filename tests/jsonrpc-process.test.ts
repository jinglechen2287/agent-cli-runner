import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startJsonRpcProcess, type JsonRpcClient } from "../src/jsonrpc-process.js";
import { MissingCliError, TimeoutError } from "../src/errors.js";
import { SIGTERM_GRACE_MS } from "../src/process.js";
import { advance, fakeClock, playOut, rest, watch } from "./helpers/clock.js";
import { captureRequests, fakeSpawn, makeFakeChild, send, type FakeChild } from "./helpers/fake-child.js";

function start(child: FakeChild, options: { jsonrpcField?: boolean; requestTimeoutMs?: number } = {}) {
  return startJsonRpcProcess({
    cli: "agy",
    label: "agy acp",
    command: "agy",
    args: ["acp"],
    cwd: "/tmp",
    env: {},
    spawnFn: fakeSpawn(child),
    ...options,
  });
}

describe("a process that exits while something it started holds its pipes", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends the conversation once, with the exit code and what it still said", async () => {
    fakeClock();
    const child = makeFakeChild();
    const { client, whenExited } = start(child);
    const closed = vi.fn();
    client.onClose(closed);
    const turn = client.request("session/prompt", {}, null);
    const failed = expect(playOut(turn)).rejects.toMatchObject({
      name: "ProcessExitedError",
      exitCode: 4,
      message: expect.stringContaining("out of memory"),
    });
    child.exit(4);
    child.stderr.write("out of memory");
    await failed;
    await whenExited;
    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
    child.closePipes();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("still takes an answer that was in the pipe when it exited", async () => {
    const child = makeFakeChild();
    const sent = captureRequests(child, () => {});
    const request = start(child).client.request("initialize", {});
    await rest();
    child.exit(0);
    send(child, { id: sent[0]!.id, result: { ready: true } });
    await expect(request).resolves.toEqual({ ready: true });
    child.closePipes();
  });

  it("is stopped with what it started, and lets go of pipes that outlast that", async () => {
    fakeClock();
    const child = makeFakeChild();
    const { stop } = start(child);
    child.kill.mockImplementationOnce(() => child.exit(null, "SIGTERM"));
    const stopped = watch(stop());
    await advance(SIGTERM_GRACE_MS);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    await advance(SIGTERM_GRACE_MS);
    expect(stopped.settled).toBe(true);
    expect(child.stdout.destroyed && child.stderr.destroyed).toBe(true);
  });
});

describe("a conversation that has ended", () => {
  const lines = (...messages: unknown[]) => messages.map((message) => `${JSON.stringify(message)}\n`).join("");

  it("hands out nothing more of what it reads", async () => {
    const child = makeFakeChild();
    const { client } = start(child);
    const seen: string[] = [];
    client.onNotification((method) => {
      seen.push(method);
      client.close();
    });
    client.onServerRequest((request) => {
      seen.push(request.method);
    });
    client.onStdoutNonJson((line) => seen.push(line));
    child.stdout.write(`${lines({ method: "first" }, { method: "second" }, { id: 1, method: "ask" })}not JSON\n`);
    await rest();
    expect(seen).toEqual(["first"]);
  });

  it("hands out all that a process wrote before it exited", async () => {
    const child = makeFakeChild();
    const { client } = start(child);
    const seen: string[] = [];
    client.onNotification((method) => seen.push(method));
    client.onServerRequest((request) => {
      seen.push(request.method);
    });
    client.onClose(() => seen.push("closed"));
    child.exit(0);
    child.stdout.write(lines({ method: "first" }, { id: 1, method: "ask" }));
    child.stdout.write(JSON.stringify({ method: "last" }));
    await rest();
    child.closePipes();
    await rest();
    expect(seen).toEqual(["first", "ask", "last", "closed"]);
  });
});

describe("a handler that throws", () => {
  const broken = new Error("bad state");
  const fail = (): never => {
    throw broken;
  };

  it.each([
    ["a notification", (client: JsonRpcClient) => client.onNotification(fail), "stdout", '{"method":"note"}\n'],
    ["a line that is not JSON", (client: JsonRpcClient) => client.onStdoutNonJson(fail), "stdout", "hello\n"],
    ["stderr", (client: JsonRpcClient) => client.onStderr(fail), "stderr", "hello"],
  ] as const)("on %s ends the conversation and the process, and says why", async (_name, listen, pipe, text) => {
    const child = makeFakeChild({ exitOnKill: true });
    const { client, whenExited } = start(child);
    listen(client);
    const closed = vi.fn();
    client.onClose(closed);
    // A prompt has no timer: nothing else would ever end it.
    const prompt = expect(client.request("session/prompt", {}, null)).rejects.toMatchObject({
      name: "AgyTurnError",
      code: "internal_error",
      cause: broken,
    });
    child[pipe].write(text);
    await prompt;
    await whenExited;
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(closed.mock.calls).toEqual([[expect.objectContaining({ cause: broken })]]);
  });

  it("on the close leaves the others to hear of it", () => {
    const { client } = start(makeFakeChild());
    const closed = vi.fn();
    client.onClose(fail);
    client.onClose(closed);
    client.close();
    expect(closed).toHaveBeenCalledOnce();
  });
});

describe("startJsonRpcProcess", () => {
  it("adds the jsonrpc field only when asked", async () => {
    const withField = makeFakeChild();
    const sent = captureRequests(withField, (message) => send(withField, { id: message.id, result: {} }));
    await start(withField, { jsonrpcField: true }).client.request("initialize", {});
    expect(sent[0]).toMatchObject({ jsonrpc: "2.0", id: 1, method: "initialize" });

    const without = makeFakeChild();
    const plain = captureRequests(without, (message) => send(without, { id: message.id, result: {} }));
    await start(without).client.request("initialize", {});
    expect(plain[0]).not.toHaveProperty("jsonrpc");
  });

  it("rejects params that can't be sent, and leaves no timer behind", async () => {
    vi.useFakeTimers();
    try {
      const { client } = start(makeFakeChild());
      await expect(client.request("session/new", { size: 1n })).rejects.toBeInstanceOf(TypeError);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says how the process died when its input breaks first", async () => {
    const child = makeFakeChild();
    const { client } = start(child);
    const request = client.request("initialize", {});
    child.stdin.emit("error", new Error("write EPIPE"));
    child.stderr.write("bad flag");
    setImmediate(() => child.emit("close", 3));
    await expect(request).rejects.toMatchObject({
      name: "ProcessExitedError",
      exitCode: 3,
      message: expect.stringContaining("bad flag"),
    });
  });

  it("stops a process whose input broke and that does not exit by itself", async () => {
    fakeClock();
    try {
      const child = makeFakeChild({ exitOnKill: true });
      const { client, whenExited } = start(child);
      const outcome = expect(client.request("initialize", {})).rejects.toThrow("write EPIPE");
      child.stdin.emit("error", new Error("write EPIPE"));
      await playOut(whenExited);
      await outcome;
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits no longer for a process whose input broke once that is gone", async () => {
    fakeClock();
    try {
      const child = makeFakeChild();
      const { whenExited } = start(child);
      child.stdin.emit("error", new Error("write EPIPE"));
      child.stdin.emit("error", new Error("write after it broke"));
      child.exit(3);
      child.closePipes();
      await whenExited;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a request with a null timeout open past the default timeout", async () => {
    vi.useFakeTimers();
    try {
      const child = makeFakeChild();
      const sent = captureRequests(child, () => {});
      const { client } = start(child, { requestTimeoutMs: 50 });
      const open = client.request("session/prompt", {}, null);
      const timed = expect(client.request("other", {})).rejects.toBeInstanceOf(TimeoutError);
      await vi.advanceTimersByTimeAsync(10_000);
      await timed;
      send(child, { id: sent[0]!.id, result: { stopReason: "end_turn" } });
      await expect(open).resolves.toEqual({ stopReason: "end_turn" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands non-JSON stdout lines to their handlers", async () => {
    const child = makeFakeChild();
    const { client } = start(child);
    const lines: string[] = [];
    client.onStdoutNonJson((line) => lines.push(line));
    child.stdout.write("Open the following link to authenticate: https://example.test\n");
    child.stdout.write(`${JSON.stringify({ method: "note", params: {} })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toEqual(["Open the following link to authenticate: https://example.test"]);
  });

  it("answers server requests that carry string ids", async () => {
    const child = makeFakeChild();
    const sent = captureRequests(child, () => {});
    const { client } = start(child, { jsonrpcField: true });
    client.onServerRequest(async (request) => ({ echoed: request.id }));
    send(child, { id: "7", method: "session/request_permission", params: {} });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ jsonrpc: "2.0", id: "7", result: { echoed: "7" } });
  });

  it("names the CLI in a missing-binary error", () => {
    const enoent = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
    expect(() =>
      startJsonRpcProcess({
        cli: "agy",
        label: "agy acp",
        command: "agy",
        args: ["acp"],
        cwd: tmpdir(),
        env: {},
        spawnFn: () => {
          throw enoent;
        },
      }),
    ).toThrow(MissingCliError);
  });
});
