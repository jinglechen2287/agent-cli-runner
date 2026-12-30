import { describe, expect, it } from "vitest";
import { answeredTurn, decodeCodexExecLine, decodeCodexFailure, decodeCodexTurnEvent } from "../src/codex/stream.js";
import { decodeCodexItem } from "../src/codex/stream-items.js";

/** An item as decoded, without the raw one it keeps. */
function decoded(item: unknown) {
  const read = decodeCodexItem(item);
  if (!read) return undefined;
  const { raw: _raw, ...fields } = read;
  return fields;
}

describe("a Codex item", () => {
  it.each([
    [
      { type: "commandExecution", id: "1", command: "ls", exitCode: 2, status: "failed" },
      { type: "command_execution", id: "1", command: "ls", exit_code: 2, status: "failed" },
      { type: "commandExecution", command: "ls", exitCode: 2, status: "failed" },
    ],
    [
      { type: "fileChange", id: "1", changes: [{ path: "a.ts" }, { path: "a.ts" }, { path: " " }, {}] },
      { type: "file_change", id: "1", changes: [{ path: "a.ts" }] },
      { type: "fileChange", paths: ["a.ts"] },
    ],
    [
      {
        type: "webSearch",
        id: "1",
        query: "",
        action: { type: "openPage", url: "https://a.example", queries: ["", "one"] },
      },
      {
        type: "web_search",
        id: "1",
        query: "",
        action: { type: "open_page", url: "https://a.example", queries: ["one"] },
      },
      { type: "webSearch", action: "openPage", url: "https://a.example", query: "one" },
    ],
    [
      {
        type: "collabAgentToolCall",
        id: "1",
        tool: "spawnAgent",
        prompt: "look",
        receiverThreadIds: ["a", 1],
        agentsStates: { b: { status: "pendingInit", message: "hi" } },
      },
      {
        type: "collab_tool_call",
        id: "1",
        tool: "spawn_agent",
        prompt: "look",
        receiver_thread_ids: ["a"],
        agents_states: { b: { status: "pending_init", message: "hi" } },
      },
      {
        type: "collabAgentToolCall",
        spawns: true,
        prompt: "look",
        agents: [
          { id: "a", status: undefined, message: undefined },
          { id: "b", status: "pendingInit", message: "hi" },
        ],
      },
    ],
    [
      { type: "agentMessage", id: "1", text: " Hi " },
      { type: "agent_message", id: "1", text: " Hi " },
      { type: "agentMessage", text: " Hi " },
    ],
  ])("reads the same in either spelling: %j", (camelCase, snakeCase, expected) => {
    expect(decoded(camelCase)).toMatchObject({ id: "1", ...expected });
    expect(decoded(snakeCase)).toEqual(decoded(camelCase));
  });

  it("keeps the kind of one nobody knows, and is none without a kind", () => {
    expect(decoded({ type: "some_new_thing", id: "1" })).toEqual({ type: "unknown", kind: "some_new_thing", id: "1" });
    expect([decodeCodexItem({ id: "1" }), decodeCodexItem("text"), decodeCodexItem(null)]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("what Codex tells of a turn", () => {
  it("names the turn an event belongs to, wherever Codex put the id", () => {
    expect(
      decodeCodexTurnEvent("turn/completed", { threadId: "t", turn: { id: "1", status: "in_progress" } }),
    ).toMatchObject({ threadId: "t", turnId: "1", turn: { status: "inProgress" } });
    expect(decodeCodexTurnEvent("item/started", { threadId: "t", turnId: "1", item: 7 })).toMatchObject({
      threadId: "t",
      turnId: "1",
      item: undefined,
    });
  });

  it.each([
    ["turn/somethingNew", { threadId: "t" }],
    ["item/started", null],
    ["error", "boom"],
  ])("passes over %s with %j", (method, params) => {
    expect(decodeCodexTurnEvent(method, params)).toBeUndefined();
  });

  it.each([
    [
      { message: "No.", codexErrorInfo: "unauthorized" },
      { message: "No.", code: "unauthorized", httpStatus: undefined },
    ],
    [
      { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } },
      { message: undefined, code: "httpConnectionFailed", httpStatus: 502 },
    ],
    [undefined, { message: undefined, code: undefined, httpStatus: undefined }],
  ])("reads a failure from %j", (error, expected) => {
    expect(decodeCodexFailure(error)).toEqual(expected);
    expect(answeredTurn({ turn: { id: "1", error } }).error).toEqual(expected);
  });
});

describe("a line of codex exec", () => {
  it.each([
    [{ type: "error", message: "one" }, "one"],
    [{ type: "turn.failed", error: "two" }, "two"],
    [{ type: "turn.failed", error: { message: "three" } }, "three"],
  ])("gives the reason in %j", (line, message) => {
    expect(decodeCodexExecLine(JSON.stringify(line))).toMatchObject({ type: line.type, error: { message } });
  });

  it.each(["not json", "7", '{"type":"something.new"}', '{"type":"item.started"}'])("passes over %s", (line) => {
    expect(decodeCodexExecLine(line)).toBeUndefined();
  });
});
