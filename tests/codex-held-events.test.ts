/** What Codex may send before it is known whose it is, which is held only up to a limit. */
import { describe, expect, it, vi } from "vitest";
import { createCodexAppServerClient } from "../src/index.js";
import { createCodexSessionMcp } from "../src/codex/session-mcp.js";
import type { CodexTurnEvent } from "../src/codex/stream.js";
import { createCodexTurnGate } from "../src/codex/turn-gate.js";
import type { RunningCodexTurn } from "../src/codex/turn.js";
import { fakeCodex, THREAD, tick } from "./helpers/fake-codex.js";

describe("the events held until a turn's start is acknowledged", () => {
  const delta = (text: string): CodexTurnEvent => ({
    method: "item/agentMessage/delta",
    threadId: THREAD,
    turnId: "turn-1",
    delta: text,
  });
  const gateWith = (held: { maxEntries: number; maxSize: number }) => {
    const gate = createCodexTurnGate({ threadId: THREAD, previousTurnIds: undefined, held });
    const [deliver, fail] = [vi.fn(), vi.fn()];
    gate.listen({ deliver, fail });
    gate.startSent();
    return { gate, deliver, fail };
  };

  it.each([
    ["many", "x", { maxEntries: 3, maxSize: 10_000 }],
    ["large", "x".repeat(1_000), { maxEntries: 100, maxSize: 4_000 }],
  ])("fail the turn when they are too %s", (_name, text, held) => {
    const { gate, deliver, fail } = gateWith(held);
    for (let count = 0; count < 3; count += 1) gate.receive(delta(text));
    expect(fail).not.toHaveBeenCalled();
    gate.receive(delta(text));
    expect(fail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "CodexTurnError" }));
    gate.acknowledged("turn-1");
    gate.replay();
    expect(deliver).not.toHaveBeenCalled();
  });
});

describe("the MCP status that comes before the thread's id", () => {
  /** The first snapshot a turn gets, after `script` has sent status. */
  async function snapshotAfter(
    script: (status: (name: string, state: string, extra?: Record<string, unknown>) => void) => void,
    limits?: { maxEntries: number; maxSize: number },
  ): Promise<unknown> {
    const codex = fakeCodex();
    const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
    const mcp = createCodexSessionMcp(client, limits);
    script((name, state, extra) =>
      codex.notify("mcpServer/startupStatus/updated", { threadId: THREAD, name, status: state, ...extra }),
    );
    await tick();
    mcp.threadOpened(THREAD);
    const onMcpStatus = vi.fn();
    mcp.turnRunning({ callbacks: { onMcpStatus } } as unknown as RunningCodexTurn);
    client.close();
    return onMcpStatus.mock.lastCall?.[0];
  }

  it("takes no more room for a server that goes on reporting", async () => {
    await expect(
      snapshotAfter(
        (status) => {
          for (const state of ["starting", "ready", "failed"]) {
            for (const name of ["a", "b"]) status(name, state, { error: "x".repeat(1_000) });
          }
          status("a", "ready");
          status("b", "something new");
        },
        { maxEntries: 2, maxSize: 4_000 },
      ),
    ).resolves.toEqual([
      { name: "a", status: "connected" },
      { name: "b", status: "failed", error: "x".repeat(1_000) },
    ]);
  });

  it("keeps the last word on a server, whether or not Codex names the thread", async () => {
    await expect(
      snapshotAfter((status) => {
        status("a", "starting");
        status("b", "starting", { threadId: null });
        status("a", "ready", { threadId: null });
        status("b", "ready");
        status("a", "failed", { threadId: "someone-else" });
      }),
    ).resolves.toEqual([
      { name: "a", status: "connected" },
      { name: "b", status: "connected" },
    ]);
  });

  it("lets go of the oldest servers when there are too many", async () => {
    await expect(
      snapshotAfter(
        (status) => {
          for (const name of ["a", "b", "c"]) status(name, "ready");
        },
        { maxEntries: 2, maxSize: 4_000 },
      ),
    ).resolves.toEqual([
      { name: "b", status: "connected" },
      { name: "c", status: "connected" },
    ]);
  });
});
