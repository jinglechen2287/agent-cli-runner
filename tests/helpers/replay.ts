/** Replays what a real CLI wrote, from a file in tests/fixtures. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { captureRequests, makeFakeChild, send, type RpcMessage } from "./fake-child.js";

export const FIXTURES = join(import.meta.dirname, "..", "fixtures");

/** A recording's lines, in order. */
export const readRecording = <Line>(file: string): Line[] =>
  readFileSync(join(FIXTURES, file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);

/** How each replay of the test differed from its recording. */
const replays: Array<() => string[]> = [];
afterEach(() => {
  expect(replays.splice(0).flatMap((mismatches) => mismatches())).toEqual([]);
});

/** A fake CLI that replays a recorded JSON-RPC exchange. A line `{"sent": …}` is
 * what the session asked, with the parameters that matter, and every line up to
 * the next is what agy then wrote. The session has to ask the same in the same
 * order, under ids of its own. The first request that differs is answered with an
 * error that shows both, and fails the test in any case. */
export function replay(file: string) {
  const lines = readRecording<RpcMessage & { sent?: RpcMessage }>(file);
  const child = makeFakeChild({ exitOnKill: true });
  const mismatches: string[] = [];
  replays.push(() => {
    const unasked = lines.filter(({ sent }) => sent).map(({ sent }) => `never sent: ${JSON.stringify(sent)}`);
    return mismatches.length > 0 ? mismatches : unasked;
  });
  captureRequests(child, (message) => {
    if (message.method === undefined) return;
    const recorded = lines[0]?.sent;
    if (!recorded || !asRecorded(message, recorded)) {
      const mismatch = `recorded: ${JSON.stringify(recorded)}\nsent: ${JSON.stringify(message)}`;
      mismatches.push(mismatch);
      send(child, { jsonrpc: "2.0", id: message.id, error: { code: -32600, message: mismatch } });
      return;
    }
    lines.shift();
    while (lines[0] && !lines[0].sent) {
      const answer = lines.shift()!;
      send(child, answer.method === undefined && answer.id === recorded.id ? { ...answer, id: message.id } : answer);
    }
  });
  return child;
}

/** Whether `message` asks what was recorded. It may have parameters the recording leaves out. */
function asRecorded({ method, params }: RpcMessage, recorded: RpcMessage): boolean {
  try {
    expect({ method, params }).toMatchObject({ method: recorded.method, params: recorded.params });
    return true;
  } catch {
    return false;
  }
}
