import { describe, expect, it, vi } from "vitest";
import { AbortError, runClaude, TimeoutError, type ClaudeQueryFn } from "../src/index.js";
import { rest } from "./helpers/clock.js";
import { assistant, closingSession, EXECUTABLE, init, makeFakeQuery, result } from "./helpers/fake-claude.js";

describe("runClaude", () => {
  it("runs one turn in a fresh session and closes it", async () => {
    const fake = makeFakeQuery();
    const texts: string[] = [];
    const run = runClaude({
      prompt: "make it round",
      cwd: "/tmp/proj",
      executablePath: EXECUTABLE,
      newSessionId: "11111111-1111-4111-8111-111111111111",
      queryFn: fake.queryFn,
      onAssistantText: (text) => texts.push(text),
    });
    await fake.waitForPrompt(1);
    fake.emit(init());
    fake.emit(assistant("Done."));
    fake.emit(result("Done."));
    await expect(run).resolves.toEqual({
      text: "Done.",
      exitCode: 0,
      sessionId: "11111111-1111-4111-8111-111111111111",
    });
    expect(fake.prompts).toEqual(["make it round"]);
    expect(texts).toEqual(["Done."]);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("passes allowedTools and hooks through to the session", async () => {
    const fake = makeFakeQuery();
    const hooks = { PreToolUse: [{ hooks: [async () => ({})] }] };
    const run = runClaude({
      prompt: "x",
      cwd: "/tmp/proj",
      executablePath: EXECUTABLE,
      queryFn: fake.queryFn,
      tools: ["default"],
      allowedTools: ["Glob"],
      hooks,
    });
    fake.emit(result("ok"));
    await run;
    expect(fake.options()).toMatchObject({ allowedTools: ["Glob"], hooks });
  });

  it("passes strictMcpConfig through to the session", async () => {
    const fake = makeFakeQuery();
    const run = runClaude({
      prompt: "x",
      cwd: "/tmp/proj",
      executablePath: EXECUTABLE,
      queryFn: fake.queryFn,
      strictMcpConfig: true,
    });
    fake.emit(result("ok"));
    await run;
    expect(fake.options()).toMatchObject({ strictMcpConfig: true });
  });

  it("gives the session its MCP servers", async () => {
    const fake = makeFakeQuery();
    const mcpServers = { docs: { type: "http" as const, url: "http://localhost/mcp" } };
    const run = runClaude({
      prompt: "x",
      cwd: "/tmp/proj",
      executablePath: EXECUTABLE,
      queryFn: fake.queryFn,
      strictMcpConfig: true,
      mcpServers,
    });
    fake.emit(result("ok"));
    await run;
    expect(fake.options()).toMatchObject({ strictMcpConfig: true, mcpServers });
  });

  it("never starts a session for an already-aborted signal", async () => {
    const queryFn = vi.fn<ClaudeQueryFn>();
    const controller = new AbortController();
    controller.abort();
    await expect(
      runClaude({
        prompt: "x",
        cwd: "/tmp/proj",
        executablePath: EXECUTABLE,
        queryFn,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(AbortError);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it("closes the session after an aborted turn", async () => {
    const fake = makeFakeQuery();
    const controller = new AbortController();
    const run = runClaude({
      prompt: "x",
      cwd: "/tmp/proj",
      executablePath: EXECUTABLE,
      queryFn: fake.queryFn,
      signal: controller.signal,
    });
    await fake.waitForPrompt(1);
    controller.abort();
    fake.emit({ type: "result", subtype: "error_during_execution", is_error: true, errors: [] });
    await expect(run).rejects.toBeInstanceOf(AbortError);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it("never starts a session for a timeout it can't keep", async () => {
    const queryFn = vi.fn<ClaudeQueryFn>();
    await expect(
      runClaude({
        prompt: "x",
        cwd: "/tmp/proj",
        executablePath: EXECUTABLE,
        queryFn,
        timeoutMs: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    expect(queryFn).not.toHaveBeenCalled();
  });

  it.each([
    ["an abort", AbortError, (controller: AbortController) => controller.abort(), {}],
    ["its timeout", TimeoutError, () => {}, { timeoutMs: 10 }],
  ] as const)(
    "gives up at once on %s while the session it resumes is still closing",
    async (_name, reason, stop, limits) => {
      const old = await closingSession();
      const queryFn = vi.fn<ClaudeQueryFn>(makeFakeQuery().queryFn);
      const controller = new AbortController();
      const run = runClaude({
        prompt: "x",
        cwd: "/tmp/proj",
        executablePath: EXECUTABLE,
        resumeSessionId: old.sessionId,
        queryFn,
        signal: controller.signal,
        ...limits,
      });
      stop(controller);
      // The old CLI has yet to exit, and may take its time.
      await expect(run).rejects.toBeInstanceOf(reason);
      await old.exit();
      await rest();
      expect(queryFn).not.toHaveBeenCalled();
    },
  );
});
