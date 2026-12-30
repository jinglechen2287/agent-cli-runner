/** What an ACP session keeps of the updates that come before its id is known. */
import { describe, expect, it, vi } from "vitest";
import { createAcpSession, type AcpSessionHandlers } from "../src/acp/session.js";
import type { AcpRun } from "../src/acp/run.js";
import { AgyTurnError } from "../src/errors.js";
import { startJsonRpcProcess } from "../src/jsonrpc-process.js";
import { fakeSpawn, makeFakeChild, send } from "./helpers/fake-child.js";
import { rest } from "./helpers/clock.js";

const OWN = "session-1";

/** Opens a session once the agent has sent `count` updates, each of the session
 * that `of` names. Answers the numbers of those the provider got. */
async function openAfter(
  count: number,
  {
    of = () => OWN,
    text = "",
    ...limits
  }: {
    of?: (index: number) => string;
    text?: string;
    earlyLimits?: { maxEntries: number; maxSize: number };
  } = {},
): Promise<unknown[]> {
  const child = makeFakeChild({ exitOnKill: true });
  const { client, stop } = startJsonRpcProcess({
    cli: "agy",
    label: "agy acp",
    command: "agy",
    args: [],
    cwd: "/tmp",
    env: {},
    spawnFn: fakeSpawn(child),
  });
  const update = vi.fn<AcpSessionHandlers<AcpRun>["update"]>();
  const { session } = createAcpSession(
    {
      provider: "agy",
      label: "agy",
      client,
      source: { kind: "new" },
      own: {},
      interruptGraceMs: 10,
      toError: (error) => (error instanceof Error ? error : new Error(String(error))),
      fail: (message, options) => new AgyTurnError(message, options),
      diagnose: () => {},
      ...limits,
    },
    () => ({ handlers: { update, shutdown: { putAway: stop } } }),
  );
  await session.open(async () => {
    for (let index = 0; index < count; index += 1) {
      send(child, {
        method: "session/update",
        params: { sessionId: of(index), update: { sessionUpdate: "note", index, text } },
      });
    }
    await rest();
    return { sessionId: OWN, opened: {} };
  });
  await session.close();
  return update.mock.calls.map(([, fields]) => fields.index);
}

describe("the updates that come before a session's id", () => {
  it("reach it in order, those of its own", async () => {
    await expect(openAfter(5, { of: (index) => (index % 2 ? "session-0" : OWN) })).resolves.toEqual([0, 2, 4]);
  });

  it.each([
    ["many", { earlyLimits: { maxEntries: 3, maxSize: 10_000 } }],
    ["large", { text: "x".repeat(1_000), earlyLimits: { maxEntries: 100, maxSize: 4_000 } }],
  ])("reach it from the newest back, when there are too %s", async (_name, given) => {
    await expect(openAfter(8, given)).resolves.toEqual([5, 6, 7]);
  });
});
