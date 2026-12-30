/** The subagents a Codex turn starts, from its collab tool calls. */
import { isTerminalAgentStatus } from "../background-agents.js";
import { withoutUndefined } from "../internal.js";
import type { BackgroundAgentInfo, BackgroundAgentStatus } from "../types.js";
import type { CodexCollabItem } from "./stream-items.js";

function backgroundStatus(value: string | undefined): BackgroundAgentStatus | undefined {
  switch (value) {
    case "pending":
    case "pendingInit":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "errored":
    case "notFound":
      return "failed";
    case "interrupted":
    case "shutdown":
      return "interrupted";
    default:
      return undefined;
  }
}

/** Tracks the subagents a turn's collab tool calls start, and reports each
 * change as a complete snapshot. */
export function createCodexAgentTracker(onUpdate: (agent: BackgroundAgentInfo) => void): {
  update(item: CodexCollabItem, occurredAt: number): void;
} {
  const backgroundAgents = new Map<string, BackgroundAgentInfo>();
  return {
    update(item, occurredAt) {
      for (const { id, status: said, message } of item.agents) {
        const current = backgroundAgents.get(id);
        if (!current && !item.spawns) continue;
        const status = backgroundStatus(said) ?? current?.status ?? "pending";
        const description = current?.description ?? item.prompt;
        // One that runs again has not ended, and ends anew: what its last work came
        // to says nothing of what it does now.
        const { endedAt, summary, error, ...known } = current ?? {
          id,
          provider: "codex" as const,
          startedAt: occurredAt,
        };
        const runsAgain = current && isTerminalAgentStatus(current.status) && !isTerminalAgentStatus(status);
        const agent: BackgroundAgentInfo = {
          ...known,
          ...(runsAgain ? {} : withoutUndefined({ summary, error })),
          ...withoutUndefined({
            parentToolCallId: current?.parentToolCallId ?? item.id,
            description,
            error: status === "failed" ? message : undefined,
            summary: status === "failed" ? undefined : message,
            endedAt: isTerminalAgentStatus(status) ? (endedAt ?? occurredAt) : undefined,
          }),
          status,
          updatedAt: occurredAt,
        };
        if (status === "failed") delete agent.summary;
        else delete agent.error;
        backgroundAgents.set(id, agent);
        onUpdate(agent);
      }
    },
  };
}
