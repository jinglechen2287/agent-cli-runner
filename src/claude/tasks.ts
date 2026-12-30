/**
 * The tasks a Claude turn starts (background Bash, Monitor, subagents): which
 * are still live, what the host is shown of each subagent, and which
 * subagents' ends the CLI still owes an answer to.
 */
import { isTerminalAgentStatus } from "../background-agents.js";
import { withoutUndefined } from "../internal.js";
import type { AgentCallbacks, BackgroundAgentInfo, BackgroundAgentStatus } from "../types.js";
import type { ClaudeProgress } from "./standing.js";
import type {
  ClaudeResultLine,
  ClaudeTaskLine,
  ClaudeTaskNotificationLine,
  ClaudeTaskProgressLine,
  ClaudeTaskStartedLine,
  ClaudeTaskUpdatedLine,
} from "./stream.js";

/** The tools that start a subagent. */
const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** A task's status, as a `task_updated` patch or a `task_notification` words
 * it; the two name a stop differently. Undefined when it says nothing a
 * snapshot can show. */
function claudeTaskStatus(status: string | undefined): BackgroundAgentStatus | undefined {
  switch (status) {
    case "pending":
    case "running":
    case "completed":
    case "failed":
      return status;
    case "killed":
    case "stopped":
      return "interrupted";
    default:
      return undefined;
  }
}

/** The answers the CLI owes to subagents that ended after the turn's own
 * result. It answers each notification with a further `result`. */
interface NotificationAnswers {
  readonly progress: Pick<ClaudeProgress, "reports" | "answering">;
  /** A subagent ended after the turn's result. */
  agentEnded(taskId: string): void;
  /** A task's notification came. */
  notified(taskId: string, runId: string | undefined): void;
  /** The CLI started answering a queued notification. */
  opened(): void;
  /** A `result` of the turn arrived. */
  answered(line: ClaudeResultLine): void;
}

function createNotificationAnswers(): NotificationAnswers {
  /** Subagents that ended after the turn's result, whose notification
   * hasn't come yet: the CLI reports a task's end before its notification. */
  const owedTasks = new Set<string>();
  /** Runs whose notification came after the turn's result and that the CLI
   * still owes an answer to. Each answer names its run, so a notification
   * that lands while the CLI is answering another is still waited for: one
   * flag would be cleared by the first answer. */
  const owedRuns = new Set<string>();
  /** A notification that named no run is owed an answer. A CLI that names
   * none is waited for by this flag, which the next result clears. */
  let owedUnnamed = false;
  /** The CLI has started on something queued, a notification or a steer: it
   * opens each answer with an `init` — and hasn't written that answer's result yet. */
  let answeringQueued = false;
  /** Owed runs whose notification landed while the CLI was answering
   * another: the only ones that answer can have taken in. */
  const notifiedMidAnswer = new Set<string>();

  const reports = (): ClaudeProgress["reports"] => {
    if (owedUnnamed || owedTasks.size > 0) return "owed";
    if (owedRuns.size === 0) return "answered";
    return !answeringQueued && [...owedRuns].every((runId) => notifiedMidAnswer.has(runId))
      ? "perhaps-answered"
      : "owed";
  };

  return {
    get progress() {
      return { reports: reports(), answering: answeringQueued };
    },
    agentEnded(taskId) {
      owedTasks.add(taskId);
    },
    notified(taskId, runId) {
      if (!owedTasks.delete(taskId)) return;
      if (!runId) {
        owedUnnamed = true;
        return;
      }
      owedRuns.add(runId);
      if (answeringQueued) notifiedMidAnswer.add(runId);
    },
    opened() {
      answeringQueued = true;
    },
    answered({ origin }) {
      owedUnnamed = false;
      answeringQueued = false;
      if (origin.kind !== "task-notification" || origin.runId === undefined) return;
      owedRuns.delete(origin.runId);
      notifiedMidAnswer.delete(origin.runId);
    },
  };
}

export interface ClaudeTaskTracker {
  /** Tasks started this turn that have not ended yet. */
  readonly liveTaskIds: ReadonlySet<string>;
  /** What the tasks still hold the turn for. */
  readonly progress: Pick<ClaudeProgress, "agents" | "tasks" | "reports" | "answering">;
  /** The model called a tool, which may start a subagent. */
  toolCalled(name: string, callId: string | undefined): void;
  handle(line: ClaudeTaskLine): void;
  /** An `init` line, which past the turn's result opens an answer. */
  opened(): void;
  /** A `result` of the turn arrived: its own, or an answer to a notification. */
  resultArrived(line: ClaudeResultLine): void;
}

/** `resultSeen` says whether the turn's own `result` has arrived: only a
 * subagent that ends after it is owed an answer. */
export function createClaudeTaskTracker(callbacks: AgentCallbacks, resultSeen: () => boolean): ClaudeTaskTracker {
  const agentToolCallIds = new Set<string>();
  const agents = new Map<string, BackgroundAgentInfo>();
  const liveTaskIds = new Set<string>();
  /** The subagents among {@link liveTaskIds}. */
  const liveAgentTaskIds = new Set<string>();
  const answers = createNotificationAnswers();

  const show = (agent: BackgroundAgentInfo): void => {
    agents.set(agent.id, agent);
    callbacks.onBackgroundAgentUpdate?.(agent);
  };

  /** Every change to a started task. A terminal `status` ends it everywhere
   * at once: it is no longer live, and a subagent's snapshot says how it
   * ended. The first end stands; what comes later only adds detail. */
  const update = (
    taskId: string,
    status: BackgroundAgentStatus | undefined,
    details: Partial<BackgroundAgentInfo> = {},
    endTime?: number,
  ): void => {
    if (status && isTerminalAgentStatus(status)) {
      liveTaskIds.delete(taskId);
      if (liveAgentTaskIds.delete(taskId) && resultSeen()) answers.agentEnded(taskId);
    }
    const current = agents.get(taskId);
    if (!current) return;
    const shown = isTerminalAgentStatus(current.status) ? current.status : (status ?? current.status);
    const now = Date.now();
    show({
      ...current,
      ...details,
      status: shown,
      updatedAt: now,
      ...(isTerminalAgentStatus(shown) ? { endedAt: current.endedAt ?? endTime ?? now } : {}),
    });
  };

  const started = (line: ClaudeTaskStartedLine): void => {
    const taskId = line.task_id;
    // Every task — a background Bash or Monitor as much as a subagent — is
    // live until it settles, so the host can tell a turn that leaves work
    // running behind it.
    liveTaskIds.add(taskId);
    const isAgent =
      line.task_type === "local_agent" ||
      line.task_type === "remote_agent" ||
      (line.tool_use_id !== undefined && agentToolCallIds.has(line.tool_use_id));
    if (!isAgent) return;
    liveAgentTaskIds.add(taskId);
    const now = Date.now();
    show({
      id: taskId,
      provider: "claude",
      ...withoutUndefined({
        parentToolCallId: line.tool_use_id,
        description: line.description,
        agentType: line.subagent_type ?? line.task_type,
      }),
      status: "running",
      startedAt: now,
      updatedAt: now,
    });
  };

  const progressed = (line: ClaudeTaskProgressLine): void => {
    const taskId = line.task_id;
    const progress = {
      ...agents.get(taskId)?.progress,
      ...withoutUndefined({
        totalTokens: line.usage.total_tokens,
        toolUses: line.usage.tool_uses,
        durationMs: line.usage.duration_ms,
        lastToolName: line.last_tool_name,
      }),
    };
    // A trailing progress rollup can arrive after the task's end; the update
    // keeps it from resurrecting a finished agent.
    update(taskId, "running", {
      ...withoutUndefined({
        parentToolCallId: line.tool_use_id,
        description: line.description,
        agentType: line.subagent_type,
        summary: line.summary,
      }),
      ...(Object.keys(progress).length > 0 ? { progress } : {}),
    });
  };

  const patched = ({ patch, task_id: taskId }: ClaudeTaskUpdatedLine): void => {
    update(
      taskId,
      claudeTaskStatus(patch.status),
      withoutUndefined({
        description: patch.description,
        error: patch.error,
      }),
      patch.end_time,
    );
  };

  const notified = (line: ClaudeTaskNotificationLine): void => {
    const taskId = line.task_id;
    const status = claudeTaskStatus(line.status);
    if (!status || !isTerminalAgentStatus(status)) return;
    // The task's own update has usually ended it already, and the
    // notification then adds nothing to its snapshot.
    if (liveTaskIds.has(taskId)) update(taskId, status);
    answers.notified(taskId, line.run_id);
  };

  return {
    liveTaskIds,
    get progress() {
      return { agents: liveAgentTaskIds.size > 0, tasks: liveTaskIds.size > 0, ...answers.progress };
    },
    toolCalled(name, callId) {
      if (callId !== undefined && AGENT_TOOL_NAMES.has(name)) agentToolCallIds.add(callId);
    },
    handle(line) {
      switch (line.subtype) {
        case "task_started":
          return started(line);
        case "task_progress":
          return progressed(line);
        case "task_updated":
          return patched(line);
        case "task_notification":
          return notified(line);
        default:
          line satisfies never;
      }
    },
    opened() {
      if (resultSeen()) answers.opened();
    },
    resultArrived: answers.answered,
  };
}
