import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createHermesSession } from "../src/hermes/session.js";
import type { HermesExec } from "../src/hermes/options.js";
import type { SpawnFn } from "../src/types.js";
import { answer, FORK, fakeHermes, promptText, SESSION, slashReply } from "./helpers/fake-hermes.js";
import { deleter, fleet, open } from "./helpers/hermes-session.js";

describe("Hermes forks, ephemeral and isolated sessions", () => {
  it("opens a side fork with session/fork and deletes it by its exact id on close", async () => {
    const { calls, exec } = deleter();
    const hermes = fakeHermes({ onPrompt: answer("ok") });
    const session = await open(hermes, { forkSessionId: SESSION, exec, profile: "work" });
    expect(session.sessionId).toBe(FORK);
    expect(hermes.method("session/fork")[0]?.params).toMatchObject({ sessionId: SESSION });
    await session.close();
    expect(calls).toEqual([["-p", "work", "sessions", "delete", FORK, "--yes"]]);
  });

  it("keeps a session it resumed, even when an empty forkSessionId comes along", async () => {
    const { calls, exec } = deleter();
    const session = await open(fakeHermes(), { resumeSessionId: SESSION, forkSessionId: "", exec });
    await session.close();
    expect(calls).toEqual([]);
  });

  it("refuses a fork answered with its source's id, and leaves the source alone", async () => {
    const { calls, exec } = deleter();
    const hermes = fakeHermes({
      onRequest: (message, fake) => {
        if (message.method !== "session/fork") return false;
        fake.respond(message.id, { sessionId: SESSION });
        return true;
      },
    });
    await expect(open(hermes, { forkSessionId: SESSION, exec })).rejects.toMatchObject({ code: "fork_failed" });
    expect(calls).toEqual([]);
  });

  it("refuses MCP servers whose names read the same to Hermes", async () => {
    await expect(
      open(fakeHermes(), {
        mcpServers: [
          { type: "http", name: "docs-api", url: "http://a" },
          { type: "http", name: "docs_api", url: "http://b" },
        ],
      }),
    ).rejects.toMatchObject({ code: "invalid_options" });
  });

  it("deletes with the same Hermes it opened with, a relative path resolved against cwd", async () => {
    const seen: string[] = [];
    const { spawnFn } = fleet();
    const spawnWithPath: SpawnFn = (command, args, spawnOptions) => {
      seen.push(command);
      return spawnFn(command, args, spawnOptions);
    };
    const session = await createHermesSession({
      cwd: "/tmp/project",
      spawnFn: spawnWithPath,
      env: {},
      executablePath: "./bin/hermes",
      ephemeral: true,
      exec: deleter().exec,
    });
    await session.close();
    expect(seen[0]).toBe(resolve("/tmp/project", "bin/hermes"));
  });

  it("deletes an ephemeral session on close, and refuses one that would resume", async () => {
    const { calls, exec } = deleter();
    const hermes = fakeHermes();
    const session = await open(hermes, { ephemeral: true, exec });
    await session.close();
    expect(calls).toEqual([["sessions", "delete", SESSION, "--yes"]]);
    await expect(open(fakeHermes(), { ephemeral: true, resumeSessionId: SESSION })).rejects.toMatchObject({
      code: "invalid_options",
    });
  });

  it("reports a delete Hermes refused to onDiagnostic without throwing", async () => {
    const notes: string[] = [];
    const exec: HermesExec = async () => ({ stdout: "Cannot delete session 'x': boom\n", stderr: "", exitCode: 1 });
    const session = await open(fakeHermes(), { ephemeral: true, exec, onDiagnostic: (message) => notes.push(message) });
    await session.close();
    expect(notes[0]).toContain(SESSION);
  });

  it("needs a profile for an isolated run, and refuses one whose profile offers tools", async () => {
    await expect(open(fakeHermes(), { isolated: true })).rejects.toMatchObject({ code: "isolated_unsupported" });
    const { calls, exec } = deleter();
    const hermes = fakeHermes({ onPrompt: slashReply("Available tools (1):\n  terminal: terminal\n") });
    await expect(open(hermes, { isolated: true, profile: "bare", exec })).rejects.toMatchObject({
      code: "isolated_unsupported",
    });
    expect(calls).toEqual([["-p", "bare", "sessions", "delete", SESSION, "--yes"]]);
  });

  it("runs an isolated turn on a tool-free profile and fails it on any tool call", async () => {
    const { exec } = deleter();
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        if (promptText(message) === "/tools") {
          slashReply("No tools available.\n")(message, fake);
          return;
        }
        fake.update({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "terminal: ls" });
      },
    });
    const session = await open(hermes, { isolated: true, profile: "bare", exec });
    expect(session.cwd).toContain("agent-cli-runner-hermes-");
    await expect(session.runTurn({ prompt: "go" })).rejects.toMatchObject({ code: "tool_used" });
  });
});
