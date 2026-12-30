/** Several threads of one app-server, whose events all their turns hear. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCodexAppServerClient, runCodex, type AgentCallbacks, type CodexAppServerClient } from "../src/index.js";
import { rest, watch } from "./helpers/clock.js";
import { fakeCodex, turnInfo, type FakeCodex } from "./helpers/fake-codex.js";

const decode = vi.hoisted(() => ({ calls: [] as string[], broken: undefined as Error | undefined }));

vi.mock("../src/codex/stream.js", async (original) => {
  const stream = await original<typeof import("../src/codex/stream.js")>();
  return {
    ...stream,
    decodeCodexTurnEvent(method: string, params: unknown) {
      decode.calls.push(method);
      if (decode.broken && method === "item/completed") throw decode.broken;
      return stream.decodeCodexTurnEvent(method, params);
    },
  };
});

const clients: CodexAppServerClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  decode.calls = [];
  decode.broken = undefined;
});

/** A turn on each of `threadIds`, all of them running, and what says something of one. */
async function running(threadIds: string[], callbacks: AgentCallbacks = {}) {
  const codex: FakeCodex = fakeCodex();
  const client = await createCodexAppServerClient({ cwd: "/tmp", spawnFn: codex.spawnFn });
  clients.push(client);
  const turns = threadIds.map((threadId) => {
    const deltas: string[] = [];
    const run = watch(
      runCodex({
        prompt: "x",
        cwd: "/tmp",
        resumeSessionId: threadId,
        appServerClient: client,
        onAssistantTextDelta: (delta) => deltas.push(delta),
        ...callbacks,
      }),
    );
    return { threadId, deltas, run };
  });
  await codex.received("turn/start", threadIds.length);
  await rest();
  const turnId = (threadId: string) =>
    `turn-${codex.method("turn/start").findIndex(({ params }) => params?.threadId === threadId) + 1}`;
  return {
    codex,
    client,
    turns,
    tell: (threadId: string, method: string, params: Record<string, unknown>) =>
      codex.notify(method, { threadId, turnId: turnId(threadId), ...params }),
    end: (threadId: string) => codex.notify("turn/completed", { threadId, turn: turnInfo(turnId(threadId)) }),
  };
}

const message = (text: string) => ({ item: { type: "agentMessage", id: "m", text } });

describe("turns on several threads of one app-server", () => {
  it("read each event once between them, and each takes its own in order", async () => {
    const threadIds = ["a", "b", "c", "d"];
    const { turns, tell, end } = await running(threadIds);
    decode.calls = [];
    for (const part of ["1", "2"])
      for (const id of threadIds) tell(id, "item/agentMessage/delta", { delta: `${id}${part}` });
    for (const id of threadIds) tell(id, "item/completed", message(`I am ${id}`));
    for (const id of threadIds) end(id);
    for (const { threadId, deltas, run } of turns) {
      await expect(run.promise).resolves.toMatchObject({ sessionId: threadId, text: `I am ${threadId}` });
      expect(deltas).toEqual([`${threadId}1`, `${threadId}2`]);
    }
    expect(decode.calls).toHaveLength(4 * threadIds.length);
  });

  it("go on when one of them is over, and start again once all are", async () => {
    const { codex, client, turns, tell, end } = await running(["a", "b"]);
    end("a");
    await turns[0]!.run.promise;
    tell("b", "item/completed", message("still here"));
    end("b");
    await expect(turns[1]!.run.promise).resolves.toMatchObject({ text: "still here" });
    decode.calls = [];
    codex.notify("item/started", { threadId: "a" });
    await rest();
    expect(decode.calls).toEqual([]);
    const again = watch(runCodex({ prompt: "x", cwd: "/tmp", resumeSessionId: "a", appServerClient: client }));
    await codex.received("turn/start", 3);
    await rest();
    codex.reply("again");
    await expect(again.promise).resolves.toMatchObject({ text: "again" });
  });

  it("don't tell what the app-server writes to stderr, which its client does", async () => {
    const onStderr = vi.fn();
    const heard: string[] = [];
    const { codex, client, turns, end } = await running(["a", "b"], { onStderr });
    client.onStderr((chunk) => heard.push(chunk));
    codex.child.stderr.write("one of them went wrong\n");
    await rest();
    for (const { threadId, run } of turns) {
      end(threadId);
      await run.promise;
    }
    expect(onStderr).not.toHaveBeenCalled();
    expect(heard.join("")).toBe("one of them went wrong\n");
  });

  it("all end when the runner fails to read an event, since any of them may have missed one", async () => {
    const { codex, client, turns, tell } = await running(["a", "b"]);
    decode.broken = new Error("bad decoder");
    tell("a", "item/completed", message("x"));
    for (const { run } of turns)
      await expect(run.promise).rejects.toMatchObject({ code: "internal_error", cause: decode.broken });
    expect(codex.child.kill).not.toHaveBeenCalled();
    await expect(client.request("turn/interrupt", {})).resolves.toEqual({});
  });
});
