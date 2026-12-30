import { createClaudeCompactions } from "./compaction.js";
import { createClaudeOutcomeReader, type ClaudeTurnOutcome } from "./outcome.js";
import { createClaudePromptLedger } from "./prompts.js";
import { allAnswered, type ClaudeProgress } from "./standing.js";
import {
  decodeClaudeLine,
  resultFailed,
  type ClaudeAssistantLine,
  type ClaudeResultLine,
  type ClaudeSystemLine,
} from "./stream.js";
import { createClaudeStreaming } from "./streaming.js";
import { createClaudeTaskTracker } from "./tasks.js";
import { claudeToolResults, claudeToolUse } from "./tools.js";
import { createClaudeSessionState, createClaudeUsageMeter, type ClaudeSessionState } from "./usage.js";
import { callbacksUntil } from "../callbacks.js";
import { createToolCallLedger } from "../tool-calls.js";
import type { AgentCallbacks } from "../types.js";

export type { ClaudeTurnOutcome } from "./outcome.js";

export interface ClaudeTurnTranslator {
  /** Feed one stream-json message (a CLI stdout line or an SDK message). */
  handle(message: unknown): void;
  /** A further user message (a steer) was sent into this turn under `uuid`;
   * a `result` naming it is the turn's own, and the turn is not done until
   * one has answered it. */
  expectUserMessage(uuid: string): void;
  /** True once the turn's own `result` has arrived, every steer has been
   * answered, and no subagent it started is still owed a follow-up: every
   * live one has settled and the CLI has answered its notification with a
   * further `result`. */
  readonly done: boolean;
  /** A `result` this turn named the prompts it answers, so the CLI echoes
   * prompt uuids: the next turn's {@link ClaudeTurnTranslatorOptions.cliEchoesPromptUuid}. */
  readonly echoedPromptUuid: boolean;
  /** Tasks (background Bash, Monitor, subagents) started this turn that have
   * not settled yet. */
  readonly liveTaskIds: ReadonlySet<string>;
  finish(): ClaudeTurnOutcome;
}

/** The translator as a session uses it. */
export interface ClaudeTurnReader extends ClaudeTurnTranslator {
  /** What the turn's messages say is still under way, for `standing.ts`. */
  readonly progress: ClaudeProgress;
  /** The conversation was compacted during this turn. */
  readonly compacted: boolean;
}

export interface ClaudeTurnTranslatorOptions {
  /** The uuid stamped on this turn's prompt. With it, a `result` that answers
   * something else — a task the CLI settles on resume, another prompt — is
   * not taken for this turn's. Without it, every `result` is this turn's. */
  promptUuid?: string;
  /** An earlier turn of the same process saw a `result` name its prompt, so
   * one that names none is never this turn's own. */
  cliEchoesPromptUuid?: boolean;
  /** State shared by every turn of one Claude session. Without it, the
   * translator keeps its own, as a one-turn run needs no more. */
  session?: ClaudeSessionState;
  /** The host asked for this turn to compact (`/compact`), so a compaction it reports is `manual`;
   * otherwise the CLI started it, `auto`. */
  compact?: boolean;
}

/** What a session adds to that. */
interface ClaudeTurnReaderOptions {
  /** The session's id, which the host has been told as the turn started. */
  sessionId: string;
  /** Takes the MCP servers that the CLI lists as it starts. */
  onMcpServers: (servers: readonly unknown[]) => void;
}

/** Translate one Claude turn's stream-json messages into host callbacks. One
 * translator per turn: session-id deduplication, usage attribution, and task
 * tracking are all scoped to it. */
export function createClaudeTurnTranslator(
  callbacks: AgentCallbacks,
  options: ClaudeTurnTranslatorOptions = {},
): ClaudeTurnTranslator {
  // Whoever drives the translator decides when the turn is over.
  return createClaudeTurnReader(
    callbacksUntil(() => false, callbacks),
    options,
  );
}

/** `callbacks` have been through `callbacksUntil`. */
export function createClaudeTurnReader(
  callbacks: AgentCallbacks,
  options: ClaudeTurnTranslatorOptions & Partial<ClaudeTurnReaderOptions>,
): ClaudeTurnReader {
  const session = options.session ?? createClaudeSessionState();
  const prompts = createClaudePromptLedger(options.promptUuid, options.cliEchoesPromptUuid === true);
  const compactions = createClaudeCompactions(callbacks, options.compact === true ? "manual" : "auto");
  const usage = createClaudeUsageMeter(session, (snapshot) => {
    callbacks.onUsage?.(snapshot);
  });
  const calls = createToolCallLedger();
  let resultSeen = false;
  const tasks = createClaudeTaskTracker(callbacks, () => resultSeen);
  /** The parent conversation produced output this turn (not a subagent). */
  let outputSeen = false;
  const stream = createClaudeStreaming(callbacks);
  const outcome = createClaudeOutcomeReader();
  let sessionId: string | undefined;
  /** The id the host was told, which a session does as the turn starts. */
  let toldSessionId = options.sessionId;

  /** Why the compaction that this turn is for came to nothing. */
  const notCompacted = (): string | undefined => (options.compact ? compactions.failure : undefined);

  const emitSessionId = (id: string): void => {
    sessionId = id;
    if (toldSessionId === id) return;
    toldSessionId = id;
    callbacks.onSessionId?.(id);
  };

  const handleSystem = (line: ClaudeSystemLine): void => {
    switch (line.subtype) {
      case "compact_boundary":
        // A subagent compacting its own context leaves the turn's alone.
        if (line.parent_tool_use_id) return;
        // The conversation's own doing, though no assistant message says so: a
        // CLI that does not echo prompt uuids must not read this turn's empty
        // result as a leftover.
        outputSeen = true;
        usage.compacted();
        compactions.boundary(line);
        return;
      case "status":
        if (line.parent_tool_use_id) return;
        compactions.status(line);
        // All that such a turn has to show, as a boundary is for one that worked.
        if (notCompacted() !== undefined) outputSeen = true;
        return;
      case "init":
        tasks.opened();
        if (line.model) session.model = line.model;
        if (line.session_id) emitSessionId(line.session_id);
        if (line.mcp_servers) options.onMcpServers?.(line.mcp_servers);
        return;
      case "task_started":
      case "task_progress":
      case "task_updated":
      case "task_notification":
        tasks.handle(line);
        return;
      case "unknown":
        return;
      default:
        line satisfies never;
    }
  };

  const handleAssistant = ({ message, error, parent_tool_use_id: parent }: ClaudeAssistantLine): void => {
    if (!message) return;
    const texts: string[] = [];
    for (const block of message.content) {
      if (block.type === "text") {
        texts.push(block.text);
      } else if (block.type === "tool_use") {
        if (!calls.use(block.id)) continue;
        const info = claudeToolUse(block, parent);
        tasks.toolCalled(info.name, info.callId);
        callbacks.onToolUse?.(info);
      }
    }
    // Subagent prose belongs to the subagent, not this transcript —
    // matching the delta stream, which drops subagent fragments, so
    // fragments always concatenate to the next completed message. Its
    // tool calls above still belong in the parent transcript, and its usage
    // describes its own context.
    if (parent) return;
    outputSeen = true;
    const text = texts.length > 0 ? texts.join("") : undefined;
    outcome.message(text, error);
    if (text !== undefined) callbacks.onAssistantText?.(text);
    usage.message(message);
  };

  const handleResult = (line: ClaudeResultLine): void => {
    if (!prompts.answer(line, { resultSeen, outputSeen })) return;
    resultSeen = true;
    tasks.resultArrived(line);
    if (line.session_id) emitSessionId(line.session_id);
    outcome.result(line);
    usage.result(line, resultFailed(line));
  };

  const progress = (): ClaudeProgress => ({ resultSeen, inputOwed: !prompts.allAnswered, ...tasks.progress });

  return {
    handle(message) {
      const line = decodeClaudeLine(message);
      switch (line?.type) {
        case "stream_event":
          return stream(line);
        case "system":
          return handleSystem(line);
        case "assistant":
          return handleAssistant(line);
        case "user":
          for (const result of claudeToolResults(line)) {
            if (calls.result(result.callId)) callbacks.onToolResult?.(result);
          }
          return;
        case "result":
          return handleResult(line);
        case "rate_limit_event": {
          const { status, resetsAt } = line.rate_limit_info;
          session.limitResetsAt = status === "rejected" ? resetsAt : undefined;
          return;
        }
        // A kind of line this library has no use for.
        case undefined:
          return;
        default:
          line satisfies never;
      }
    },
    expectUserMessage: prompts.expect,
    get done() {
      return allAnswered(progress());
    },
    get progress() {
      return progress();
    },
    get echoedPromptUuid() {
      return prompts.echoed;
    },
    get compacted() {
      return compactions.compacted;
    },
    liveTaskIds: tasks.liveTaskIds,
    finish: () =>
      outcome.read({
        sessionId,
        usage: usage.last,
        limitResetsAt: session.limitResetsAt,
        notCompacted: notCompacted(),
      }),
  };
}
