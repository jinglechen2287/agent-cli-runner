/**
 * A Codex session's MCP servers: their status, and the questions they ask,
 * handed to whichever turn is running.
 */
import { isDeepStrictEqual } from "node:util";
import { BACKLOG_LIMITS, createBacklog, type BacklogLimits } from "../backlog.js";
import { UnsupportedServerRequestError } from "../errors.js";
import { answerMcpElicitation } from "../mcp-elicitation.js";
import type { McpServerStatusInfo } from "../types.js";
import type { CodexAppServerClient } from "./client.js";
import { decodeCodexElicitation, decodeCodexMcpEvent, type CodexMcpEvent } from "./stream.js";
import type { RunningCodexTurn } from "./turn.js";

export interface CodexSessionMcp {
  /** The thread is open: from here its own status and questions are told from
   * another's. */
  threadOpened(threadId: string): void;
  /** The turn that is running from now on, which gets the last snapshot if
   * there is one yet, or undefined once there is none. */
  turnRunning(now: RunningCodexTurn | undefined): void;
}

function codexMcpStatus({
  name,
  status,
  error,
  needsAuth,
}: CodexMcpEvent & { method: "status" }): McpServerStatusInfo | undefined {
  const failed = (as: McpServerStatusInfo["status"]): McpServerStatusInfo => ({
    name,
    status: as,
    ...(error ? { error } : {}),
  });
  switch (status) {
    case "starting":
      return { name, status: "connecting" };
    case "ready":
      return { name, status: "connected" };
    case "failed":
      return failed(needsAuth ? "needs-auth" : "failed");
    case "cancelled":
      return failed("failed");
    default:
      return undefined;
  }
}

/** A server's status that arrived before `thread/start` named the thread. */
interface EarlyStatus {
  status: McpServerStatusInfo;
  threadId: string | undefined;
  /** Its place among all that arrived. */
  at: number;
}

/** Listens at once. Call it before the thread opens, since servers start, and
 * can ask for input, as soon as it does. `earlyLimits` is for tests, which can't
 * send as much as is usually held until then. */
export function createCodexSessionMcp(
  client: CodexAppServerClient,
  earlyLimits: BacklogLimits = BACKLOG_LIMITS,
): CodexSessionMcp {
  let turn: RunningCodexTurn | undefined;
  let threadId: string | undefined;
  /** Requests that are being answered, so Codex can say one is over. */
  const openElicitations = new Map<number | string, AbortController>();
  const statuses = new Map<string, McpServerStatusInfo>();
  /** Only the last status of each server counts, on each thread Codex named. */
  const early = createBacklog<EarlyStatus>({
    ...earlyLimits,
    dropOldest: true,
    keyOf: ({ status, threadId: about }) => JSON.stringify([about ?? null, status.name]),
  });
  let arrived = 0;

  const emitStatus = (): void => {
    const callbacks = turn?.callbacks;
    if (!callbacks?.onMcpStatus || statuses.size === 0) return;
    callbacks.onMcpStatus?.([...statuses.values()]);
  };
  /** Codex may leave the thread out, and then means this one. */
  const isOwn = (about: string | undefined): boolean => about === undefined || about === threadId;

  client.onNotification((method, params) => {
    const event = decodeCodexMcpEvent(method, params);
    if (!event) return;
    if (event.method === "resolved") {
      if (event.threadId === threadId) openElicitations.get(event.requestId)?.abort();
      return;
    }
    const status = codexMcpStatus(event);
    if (!status) return;
    if (threadId === undefined) {
      early.add({ status, threadId: event.threadId, at: (arrived += 1) });
    } else if (isOwn(event.threadId) && !isDeepStrictEqual(statuses.get(status.name), status)) {
      statuses.set(status.name, status);
      emitStatus();
    }
  });

  client.onServerRequest(async (request) => {
    if (request.method !== "mcpServer/elicitation/request") {
      throw new UnsupportedServerRequestError(request.method);
    }
    const { threadId: askedOn, turnId: askedFor, request: elicitation } = decodeCodexElicitation(request.params);
    const asked = turn;
    if (!asked || !elicitation || askedOn !== threadId) return { action: "decline" };
    const resolved = new AbortController();
    openElicitations.set(request.id, resolved);
    try {
      // A tool call that another turn left behind can still ask. Nobody waits
      // on it, and this turn's user would be answering something else. Codex
      // leaves the id out when it can't tell which turn a server asks for:
      // that is the running one, as a thread runs one at a time.
      if (askedFor && askedFor !== (await asked.turnId)) return { action: "decline" };
      return await answerMcpElicitation(asked.callbacks.onMcpElicitation, elicitation, [
        asked.stopped,
        resolved.signal,
      ]);
    } finally {
      openElicitations.delete(request.id);
    }
  });

  return {
    threadOpened(id) {
      threadId = id;
      // One that names the thread and one that doesn't may be about the same
      // server. The later counts, and the servers stay in the order they came in.
      const latest = new Map<string, EarlyStatus>();
      for (const told of early.takeAll()) {
        const { name } = told.status;
        if (isOwn(told.threadId) && told.at > (latest.get(name)?.at ?? 0)) latest.set(name, told);
      }
      for (const [name, { status }] of latest) statuses.set(name, status);
    },
    turnRunning(now) {
      turn = now;
      emitStatus();
    },
  };
}
