import { resolve } from "node:path";
import type { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderTurnError, runCodex, type SpawnFn, type ToolResultInfo, type ToolUseInfo } from "../src/index.js";
import { advance, fakeClock, playOut, rest } from "./helpers/clock.js";
import { fakeSpawn, makeFakeChild, type FakeChild } from "./helpers/fake-child.js";

function readAll(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    stream.on("data", (chunk: Buffer | string) => {
      data += chunk.toString();
    });
    stream.on("end", () => resolve(data));
  });
}

function finish(child: FakeChild, code: number | null = 0): void {
  child.stdout.end();
  child.stderr.end();
  child.emit("close", code);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("runCodex isolated mode", () => {
  it("keeps isolated metadata requests on ephemeral read-only codex exec", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn(fakeSpawn(child));
    const stdin = readAll(child.stdin);
    const run = runCodex({
      prompt: "title this thread",
      cwd: "/tmp",
      isolated: true,
      model: "gpt-test",
      effort: "high",
      appendSystemPrompt: "Return a title",
      spawnFn,
    });

    const [command, args, options] = spawnFn.mock.calls[0]!;
    expect(command).toBe("codex");
    expect(args).toEqual(
      expect.arrayContaining([
        "exec",
        "--json",
        "--ephemeral",
        "--ignore-user-config",
        "--ignore-rules",
        "--sandbox",
        "read-only",
        "--model",
        "gpt-test",
        "-c",
        'developer_instructions="Return a title"',
        "-c",
        'model_reasoning_effort="high"',
      ]),
    );
    expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(options).toMatchObject({ cwd: resolve("/tmp") });

    child.stdout.write(
      `${JSON.stringify({
        type: "thread.started",
        thread_id: "ephemeral-thread",
      })}\n`,
    );
    child.stdout.write(
      `${JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", id: "message", text: "A short title" },
      })}\n`,
    );
    finish(child);

    await expect(run).resolves.toEqual({
      text: "A short title",
      exitCode: 0,
      sessionId: "ephemeral-thread",
    });
    await expect(stdin).resolves.toBe("title this thread");
  });

  it("sends images so that none of them takes the prompt's place", async () => {
    const child = makeFakeChild();
    const spawnFn = vi.fn(fakeSpawn(child));
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      imagePaths: [resolve("/tmp/a b.png"), "-c.png"],
      spawnFn,
    });
    finish(child);
    await run;
    expect(spawnFn.mock.calls[0]?.[1]).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--ephemeral",
      "--ignore-user-config",
      "--ignore-rules",
      "--sandbox",
      "read-only",
      `--image=${resolve("/tmp/a b.png")}`,
      `--image=${resolve("/tmp/-c.png")}`,
      "-",
    ]);
  });

  it("refuses an image whose path has a comma, which codex exec would split", async () => {
    const spawnFn = vi.fn(fakeSpawn(makeFakeChild()));
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", isolated: true, imagePaths: ["/tmp/a,b.png"], spawnFn }),
    ).rejects.toMatchObject({ name: "CodexTurnError", kind: "invalid_request" });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("reports isolated usage from the exec turn summary", async () => {
    const child = makeFakeChild();
    const onUsage = vi.fn();
    const run = runCodex({
      prompt: "title this thread",
      cwd: "/tmp",
      isolated: true,
      model: "gpt-5.2",
      spawnFn: fakeSpawn(child),
      onUsage,
    });

    child.stdout.write(
      `${JSON.stringify({
        type: "thread.started",
        thread_id: "ephemeral-thread",
      })}\n`,
    );
    child.stdout.write(
      `${JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", id: "message", text: "A short title" },
      })}\n`,
    );
    child.stdout.write(
      `${JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1_200, cached_input_tokens: 200, output_tokens: 40 },
      })}\n`,
    );
    finish(child);

    const expectedUsage = {
      contextTokens: 1_200,
      inputTokens: 1_000,
      cachedInputTokens: 200,
      outputTokens: 40,
      model: "gpt-5.2",
      contextWindow: 272_000,
    };
    await expect(run).resolves.toMatchObject({
      text: "A short title",
      usage: expectedUsage,
    });
    expect(onUsage).toHaveBeenCalledWith(expectedUsage);
  });

  it("propagates stderr and missing executable failures", async () => {
    const child = makeFakeChild();
    const onStderr = vi.fn();
    const run = runCodex({
      prompt: "x",
      cwd: process.cwd(),
      isolated: true,
      spawnFn: fakeSpawn(child),
      onStderr,
    });
    child.stderr.write("warning");
    const error = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    child.emit("error", error);

    await expect(run).rejects.toMatchObject({ name: "MissingCliError", cli: "codex" });
    expect(onStderr).toHaveBeenCalledWith("warning");
  });

  it("terminates an aborted isolated process", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    const controller = new AbortController();
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      signal: controller.signal,
      spawnFn: fakeSpawn(child),
    });

    controller.abort();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    vi.advanceTimersByTime(2_500);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    finish(child, -1);
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  });

  it("times out an isolated process", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      timeoutMs: 500,
      spawnFn: fakeSpawn(child),
    });

    vi.advanceTimersByTime(600);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    finish(child, null);
    await expect(run).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("counts the time it took to start the process", async () => {
    vi.useFakeTimers();
    const child = makeFakeChild();
    const spawnFn: SpawnFn = (...args) => {
      vi.setSystemTime(Date.now() + 400);
      return fakeSpawn(child)(...args);
    };
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, timeoutMs: 500, spawnFn });

    vi.advanceTimersByTime(100);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    finish(child, null);
    await expect(run).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it.each<[string, string, (controller: AbortController) => void]>([
    ["its time ran out", "TimeoutError", () => void vi.setSystemTime(Date.now() + 600)],
    ["it was aborted", "AbortError", (controller) => controller.abort()],
  ])("only stops the process when %s while that started", async (_name, error, meanwhile) => {
    fakeClock();
    const child = makeFakeChild();
    const controller = new AbortController();
    /** What the process hears, in order. */
    const heard: string[] = [];
    child.kill.mockImplementation((signal: string) => heard.push(signal));
    child.stdin.on("data", (chunk: Buffer) => heard.push(chunk.toString()));
    const spawnFn: SpawnFn = (...args) => {
      meanwhile(controller);
      return fakeSpawn(child)(...args);
    };
    const outcome = expect(
      runCodex({ prompt: "x", cwd: "/tmp", isolated: true, timeoutMs: 500, signal: controller.signal, spawnFn }),
    ).rejects.toMatchObject({ name: error });
    await rest();
    finish(child, null);
    await outcome;
    expect(heard).toEqual(["SIGTERM"]);
  });
});

describe("runCodex isolated robustness", () => {
  it("does not fail the run for a transient error event once the turn completes", async () => {
    const child = makeFakeChild();
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      spawnFn: fakeSpawn(child),
    });

    child.stdout.write(
      `${JSON.stringify({
        type: "error",
        message: "stream disconnected; retrying...",
      })}\n`,
    );
    child.stdout.write(
      `${JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", id: "message", text: "Recovered fine" },
      })}\n`,
    );
    child.stdout.write(
      `${JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 100, output_tokens: 5 },
      })}\n`,
    );
    finish(child);

    await expect(run).resolves.toMatchObject({ text: "Recovered fine", exitCode: 0 });
  });

  it("still rejects when the error is not followed by a completed turn", async () => {
    const child = makeFakeChild();
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      spawnFn: fakeSpawn(child),
    });

    child.stdout.write(
      `${JSON.stringify({
        type: "error",
        message: "stream closed",
      })}\n`,
    );
    finish(child, 1);

    await expect(run).rejects.toMatchObject({
      name: "CodexTurnError",
      message: "Codex error: stream closed",
      exitCode: 1,
      provider: "codex",
      kind: "provider_error",
      retryable: false,
    });
    await expect(run).rejects.toBeInstanceOf(ProviderTurnError);
  });

  it.each([
    [
      "the failure that ended the turn over errors that Codex got over",
      [
        { type: "error", message: "stream disconnected; retrying..." },
        { type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } },
        { type: "error", message: "shutting down" },
      ],
      { kind: "auth_required", message: "Codex error: unexpected status 401 Unauthorized" },
    ],
    [
      "the last error when Codex never says how the turn ended",
      [
        { type: "error", message: "stream disconnected; retrying..." },
        { type: "error", message: "You've hit your usage limit." },
      ],
      { kind: "usage_limit" },
    ],
  ])("rejects with %s", async (_what, events, expected) => {
    const child = makeFakeChild();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child) });
    for (const event of events) child.stdout.write(`${JSON.stringify(event)}\n`);
    finish(child, 1);
    await expect(run).rejects.toMatchObject({ name: "CodexTurnError", ...expected });
  });

  it.each(["null", "3", '"text"', "[]"])("ignores a line of JSON that is no event: %s", async (line) => {
    const child = makeFakeChild();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child) });
    child.stdout.write(`${line}\n`);
    child.stdout.write(
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", id: "m", text: "Title" } })}\n`,
    );
    finish(child);
    await expect(run).resolves.toMatchObject({ text: "Title" });
  });

  it("rejects a run whose process failed without saying why", async () => {
    const child = makeFakeChild();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child) });
    finish(child, 3);
    await expect(run).rejects.toMatchObject({ name: "CodexTurnError", code: "process_exited", exitCode: 3 });
  });

  it("answers with the last message that has any words", async () => {
    const child = makeFakeChild();
    const onAssistantText = vi.fn();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child), onAssistantText });
    for (const text of ["Title", " \n"]) {
      child.stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } })}\n`);
    }
    finish(child);
    await expect(run).resolves.toMatchObject({ text: "Title" });
    expect(onAssistantText.mock.calls).toEqual([["Title"]]);
  });

  it("contains a throwing host callback and still settles the run", async () => {
    const child = makeFakeChild();
    const onAssistantText = vi.fn(() => {
      throw new Error("host bug");
    });
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      spawnFn: fakeSpawn(child),
      onAssistantText,
    });

    child.stdout.write(
      `${JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", id: "message", text: "A short title" },
      })}\n`,
    );
    finish(child);

    await expect(run).resolves.toMatchObject({ text: "A short title" });
    expect(onAssistantText).toHaveBeenCalledTimes(1);
  });

  it("normalizes exec tool items with the shared app-server rules", async () => {
    const child = makeFakeChild();
    const onToolUse = vi.fn();
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      spawnFn: fakeSpawn(child),
      onToolUse,
    });

    child.stdout.write(
      `${JSON.stringify({
        type: "item.started",
        item: { type: "command_execution", id: "cmd-1", command: "ls -la" },
      })}\n`,
    );
    child.stdout.write(
      `${JSON.stringify({
        type: "item.completed",
        item: {
          type: "file_change",
          id: "edit-1",
          changes: [{ path: "src/a.ts", kind: "update" }],
          status: "completed",
        },
      })}\n`,
    );
    child.stdout.write(
      `${JSON.stringify({
        type: "item.completed",
        item: {
          type: "todo_list",
          id: "todo-1",
          items: [
            { text: "Read files", status: "inProgress" },
            { text: "Write summary", completed: true },
          ],
        },
      })}\n`,
    );
    finish(child);
    await run;

    expect(onToolUse).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: "cmd-1",
        name: "Bash",
        summary: "ls -la",
      }),
    );
    expect(onToolUse).toHaveBeenCalledWith(
      expect.objectContaining({ callId: "edit-1", name: "Edit", filePaths: ["src/a.ts"] }),
    );
    // camelCase statuses normalize to snake_case exactly like the app-server
    // plan path, so hosts can match "in_progress" on either provider surface.
    expect(onToolUse).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: "todo-1",
        name: "TodoWrite",
        summary: "1/2 steps completed",
        planItems: [
          { text: "Read files", status: "in_progress" },
          { text: "Write summary", status: "completed" },
        ],
      }),
    );
  });

  it.each([
    ["You've hit your usage limit.", { kind: "usage_limit", retryable: true }],
    ["unexpected status 401 Unauthorized", { kind: "auth_required", retryable: false }],
  ])("says what a failure is about: %s", async (message, expected) => {
    const child = makeFakeChild();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child) });
    child.stdout.write(`${JSON.stringify({ type: "turn.failed", error: { message } })}\n`);
    finish(child, 1);
    await expect(run).rejects.toMatchObject({ name: "CodexTurnError", exitCode: 1, ...expected });
  });

  it("marks a failed command's result as an error", async () => {
    const child = makeFakeChild();
    const onToolResult = vi.fn();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child), onToolResult });
    for (const item of [
      { type: "command_execution", id: "ok", command: "true", exit_code: 0, status: "completed" },
      { type: "command_execution", id: "exited", command: "false", exit_code: 1, status: "completed" },
      { type: "file_change", id: "unapplied", changes: [], status: "failed" },
    ])
      child.stdout.write(`${JSON.stringify({ type: "item.completed", item })}\n`);
    finish(child);
    await run;
    expect(onToolResult.mock.calls.map(([{ callId, isError }]) => [callId, isError])).toEqual([
      ["ok", undefined],
      ["exited", true],
      ["unapplied", true],
    ]);
  });

  describe("the plan of a run", () => {
    const planOf = async (events: Array<[type: string, item: Record<string, unknown>]>) => {
      const child = makeFakeChild();
      const uses: ToolUseInfo[] = [];
      const onToolResult = vi.fn();
      const run = runCodex({
        prompt: "x",
        cwd: "/tmp",
        isolated: true,
        spawnFn: fakeSpawn(child),
        onToolUse: (use) => uses.push(use),
        onToolResult,
      });
      for (const [type, item] of events)
        child.stdout.write(`${JSON.stringify({ type, item: { type: "todo_list", ...item } })}\n`);
      finish(child);
      await run;
      return { uses, onToolResult };
    };
    const items = (...completed: boolean[]) =>
      completed.map((done, index) => ({ text: `Step ${index + 1}`, completed: done }));

    it.each([
      ["an id", { id: "todo-1" }],
      ["no id", {}],
    ])("is told again under one id as it changes, and not as it is repeated, with %s", async (_name, id) => {
      const { uses, onToolResult } = await planOf([
        ["item.started", { ...id, items: items(false, false) }],
        ["item.started", { ...id, items: items(false, false) }],
        // As the turn goes on.
        ["item.updated", { ...id, items: items(true, false) }],
        ["item.updated", { ...id, items: items(true, false) }],
        ["item.completed", { ...id, items: items(true, true) }],
      ]);
      expect(uses.map(({ name, planItems }) => [name, planItems?.map(({ status }) => status)])).toEqual([
        ["TodoWrite", ["pending", "pending"]],
        ["TodoWrite", ["completed", "pending"]],
        ["TodoWrite", ["completed", "completed"]],
      ]);
      expect(new Set(uses.map(({ callId }) => callId)).size).toBe(1);
      // A plan has no end of its own, as on the app-server.
      expect(onToolResult).not.toHaveBeenCalled();
    });
  });

  it("reports a call once whose start alone has an id", async () => {
    const child = makeFakeChild();
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      spawnFn: fakeSpawn(child),
      onToolUse,
      onToolResult,
    });
    const command = { type: "command_execution", command: "ls" };
    child.stdout.write(`${JSON.stringify({ type: "item.started", item: { ...command, id: "cmd-1" } })}\n`);
    child.stdout.write(`${JSON.stringify({ type: "item.completed", item: command })}\n`);
    finish(child);
    await run;
    expect(onToolUse.mock.calls).toMatchObject([[{ callId: "cmd-1" }]]);
    expect(onToolResult.mock.calls).toMatchObject([[{ callId: "cmd-1" }]]);
  });

  it("reports a replayed call and its result once", async () => {
    const child = makeFakeChild();
    const onToolUse = vi.fn();
    const onToolResult = vi.fn();
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      spawnFn: fakeSpawn(child),
      onToolUse,
      onToolResult,
    });
    const item = { type: "command_execution", id: "cmd-1", command: "ls", exit_code: 0, status: "completed" };
    for (let replay = 0; replay < 2; replay += 1) {
      for (const type of ["item.started", "item.completed"]) child.stdout.write(`${JSON.stringify({ type, item })}\n`);
    }
    finish(child);
    await run;
    expect(onToolUse).toHaveBeenCalledTimes(1);
    expect(onToolResult).toHaveBeenCalledTimes(1);
  });

  it("reports calls that have no id apart, each with its result", async () => {
    const child = makeFakeChild();
    const uses: ToolUseInfo[] = [];
    const results: ToolResultInfo[] = [];
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      spawnFn: fakeSpawn(child),
      onToolUse: (use) => uses.push(use),
      onToolResult: (result) => results.push(result),
    });
    const write = (type: string, command: string) =>
      child.stdout.write(`${JSON.stringify({ type, item: { type: "command_execution", command } })}\n`);
    write("item.started", "ls");
    write("item.completed", "pwd");
    write("item.completed", "ls");
    write("item.completed", "date");
    finish(child);
    await run;
    expect(uses.map(({ summary }) => summary)).toEqual(["ls", "pwd", "date"]);
    const [ls, pwd, date] = uses.map(({ callId }) => callId);
    expect(new Set([ls, pwd, date]).size).toBe(3);
    expect(results.map(({ callId }) => callId)).toEqual([pwd, ls, date]);
  });

  it("pairs edits that have no id by their files, though their summaries are alike", async () => {
    const child = makeFakeChild();
    const uses: ToolUseInfo[] = [];
    const results: ToolResultInfo[] = [];
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      spawnFn: fakeSpawn(child),
      onToolUse: (use) => uses.push(use),
      onToolResult: (result) => results.push(result),
    });
    const write = (type: string, paths: string[]) =>
      child.stdout.write(
        `${JSON.stringify({ type, item: { type: "file_change", changes: paths.map((path) => ({ path, kind: "update" })) } })}\n`,
      );
    write("item.started", ["a.ts", "b.ts"]);
    write("item.started", ["c.ts", "d.ts"]);
    write("item.completed", ["c.ts", "d.ts"]);
    write("item.completed", ["a.ts", "b.ts"]);
    finish(child);
    await run;
    const [ab, cd] = uses.map(({ callId }) => callId);
    expect(results.map(({ callId }) => callId)).toEqual([cd, ab]);
  });

  it("tells the host the session's id once", async () => {
    const child = makeFakeChild();
    const onSessionId = vi.fn();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child), onSessionId });
    for (const threadId of ["thread-1", "thread-1"]) {
      child.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: threadId })}\n`);
    }
    finish(child);
    await expect(run).resolves.toMatchObject({ sessionId: "thread-1" });
    expect(onSessionId.mock.calls).toEqual([["thread-1"]]);
  });

  it("spawns nothing for a signal that has already fired", async () => {
    const spawnFn = vi.fn(fakeSpawn(makeFakeChild()));
    await expect(
      runCodex({ prompt: "x", cwd: "/tmp", isolated: true, signal: AbortSignal.abort(), spawnFn }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("names a working folder that is not there", async () => {
    const child = makeFakeChild();
    const run = runCodex({ prompt: "x", cwd: "/no/such/folder", isolated: true, spawnFn: fakeSpawn(child) });
    child.emit("error", Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }));
    await expect(run).rejects.toMatchObject({ name: "MissingFolderError", cwd: resolve("/no/such/folder") });
  });

  it("answers once the process has exited, though what it started holds its output open", async () => {
    fakeClock();
    const child = makeFakeChild();
    const run = runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child) });
    child.stdout.write(
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done" } })}\n`,
    );
    child.exit(0);
    await expect(playOut(run)).resolves.toMatchObject({ text: "Done", exitCode: 0 });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each([
    ["an abort", { abort: true }, "AbortError"],
    ["the timeout", { timeoutMs: 500 }, "TimeoutError"],
  ] as const)("settles after %s even when the process never closes", async (_name, how, name) => {
    fakeClock();
    const child = makeFakeChild();
    const controller = new AbortController();
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      signal: controller.signal,
      spawnFn: fakeSpawn(child),
      ...("timeoutMs" in how ? { timeoutMs: how.timeoutMs } : {}),
    });
    if ("abort" in how) controller.abort();
    await expect(playOut(run)).rejects.toMatchObject({ name });
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  });

  it.each([
    ["an abort", { abort: true }, "AbortError"],
    ["the timeout", { timeoutMs: 500 }, "TimeoutError"],
  ] as const)("tells the host nothing more after %s, whatever the process still writes", async (_name, how, name) => {
    fakeClock();
    const child = makeFakeChild();
    const controller = new AbortController();
    const told: string[] = [];
    const run = runCodex({
      prompt: "x",
      cwd: "/tmp",
      isolated: true,
      signal: controller.signal,
      spawnFn: fakeSpawn(child),
      ...("timeoutMs" in how ? { timeoutMs: how.timeoutMs } : {}),
      onAssistantText: (text) => {
        told.push(text);
        if ("abort" in how) controller.abort();
      },
      onStderr: (chunk) => told.push(chunk),
    });
    const outcome = expect(run).rejects.toMatchObject({ name });
    const say = (text: string) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } });
    child.stdout.write(`${say("Before")}\n`);
    await advance(500);
    child.stdout.write(`${say("After")}\n${say("Without a line end")}`);
    child.stderr.write("warning");
    await rest();
    finish(child, null);
    await outcome;
    expect(told).toEqual(["Before"]);
  });
});

it("keeps the abort as an isolated run's reason though its output breaks as it stops", async () => {
  const child = makeFakeChild();
  const controller = new AbortController();
  const outcome = expect(
    runCodex({ prompt: "x", cwd: "/tmp", isolated: true, spawnFn: fakeSpawn(child), signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  child.stdout.emit("error", new Error("read EIO"));
  child.exit(null, "SIGTERM");
  child.closePipes();
  await outcome;
});
