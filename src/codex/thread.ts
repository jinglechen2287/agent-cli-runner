/**
 * Opening a Codex thread: starting, resuming or forking one, and what a
 * forked side run may do on its copy.
 */
import { CodexTurnError } from "../errors.js";
import { slowRequestTimeoutMs, type CodexAppServerClient, type CodexConfigOverrides } from "./client.js";
import { toolName } from "./items.js";
import { answeredMcpServers, answeredThread } from "./stream.js";
import type { CodexItem } from "./stream-items.js";

/** Thread config for a forked side run: no web search, and every tool
 * feature off, so the copy can only answer from its history. The run adds
 * each configured MCP server, switched off by name, and still fails closed
 * on any item beyond a message or reasoning that starts anyway. Frozen, as
 * every isolated fork in the process relies on it. */
export const CODEX_FORK_CONFIG = Object.freeze({
  web_search: "disabled",
  features: Object.freeze({
    multi_agent: false,
    multi_agent_v2: false,
    goals: false,
    shell_tool: false,
    unified_exec: false,
    apps: false,
    image_generation: false,
    view_image: false,
    sleep_tool: false,
    browser_use: false,
    computer_use: false,
  } as const),
} as const);

/** What a forked side run that may use no tools started anyway, or undefined
 * for an item it may produce: talk and thought, nothing that acts. An
 * allow-list, so an item of a kind nobody knew of fails closed. */
export function forbiddenForkItem(item: CodexItem): string | undefined {
  switch (item.type) {
    case "userMessage":
    case "agentMessage":
    case "reasoning":
    case "plan":
    case "contextCompaction":
      return undefined;
    case "unknown":
      return item.kind;
    case "collabAgentToolCall":
      return item.type;
    default:
      return toolName(item);
  }
}

export interface OpenedCodexThread {
  threadId: string;
  model?: string;
}

/** How a run comes by its thread. Decided once, when its options are checked:
 * an isolated fork is a kind of its own, so nothing later can read it as a
 * run that may use tools. */
export type CodexThreadRequest = {
  cwd: string;
  model?: string | undefined;
  developerInstructions?: string | undefined;
} & (
  | {
      kind: "ordinary";
      resumeSessionId?: string | undefined;
      dangerouslyBypassApprovalsAndSandbox?: boolean | undefined;
      config?: CodexConfigOverrides | undefined;
      threadSource?: "user";
    }
  /** Keeps Codex's tools: the turn's sandbox policy bounds them. */
  | { kind: "guarded-fork"; forkSessionId: string; config?: CodexConfigOverrides | undefined }
  /** Answers from its history alone, with every tool off. */
  | { kind: "isolated-fork"; forkSessionId: string }
);

/** The MCP servers `config/read` says are configured. Anything but a config
 * is refused, not read as none: a fork would leave those it missed running. */
function configuredMcpServers(read: unknown): string[] {
  const servers = answeredMcpServers(read);
  if (!servers)
    throw new CodexTurnError("Codex app-server did not say which MCP servers an isolated fork must switch off");
  return servers;
}

/** The run a thread is opened for, when there is one yet. */
export interface CodexThreadRun {
  /** Throws once the run has been stopped, so that nothing is sent for it after that. */
  assertRunning(): void;
  /** `ms`, or what is left of the run's time when that is shorter. */
  withinTimeout(ms: number): number;
}

/** Open the thread, or the copy of one. */
export async function openCodexThread(
  client: CodexAppServerClient,
  request: CodexThreadRequest,
  run?: CodexThreadRun,
): Promise<OpenedCodexThread> {
  const answer = await requestThread(client, request, run);
  const opened = answeredThread(answer);
  const threadId = request.kind === "ordinary" ? opened.id : forkedThreadId(answer, request.forkSessionId);
  if (!threadId) throw new CodexTurnError("Codex app-server did not return a thread ID");
  const model = opened.model ?? request.model;
  return { threadId, ...(model ? { model } : {}) };
}

/** The id of the copy that `thread/fork` made. A run on the thread it was made
 * from would change that one, so its own id is refused. */
export function forkedThreadId(answer: unknown, sourceId: string): string {
  const { id: threadId } = answeredThread(answer);
  if (!threadId) throw new CodexTurnError("Codex answered the fork without a thread id", { code: "fork_failed" });
  if (threadId.toLowerCase() === sourceId.trim().toLowerCase()) {
    throw new CodexTurnError("Codex answered the fork with the id of the thread it was to copy", {
      code: "fork_failed",
    });
  }
  return threadId;
}

async function requestThread(
  client: CodexAppServerClient,
  request: CodexThreadRequest,
  run: CodexThreadRun | undefined,
): Promise<unknown> {
  const ask = (method: string, params: Record<string, unknown>): Promise<unknown> =>
    client.request(method, params, slowRequestTimeoutMs(client, "open a thread", run));
  const common = {
    cwd: request.cwd,
    ...(request.model ? { model: request.model } : {}),
    ...(request.developerInstructions ? { developerInstructions: request.developerInstructions } : {}),
    // On every thread, so resumed ones can never silently diverge from fresh
    // ones (e.g. losing raw events, and with them WebFetch URLs).
    experimentalRawEvents: true,
  };
  if (request.kind === "ordinary") {
    const params = {
      ...common,
      ...(request.dangerouslyBypassApprovalsAndSandbox
        ? { approvalPolicy: "never", sandbox: "danger-full-access" }
        : {}),
      ...(request.config ? { config: request.config } : {}),
    };
    // Nothing here reads the turns so far, which Codex would load and send whole.
    return request.resumeSessionId
      ? ask("thread/resume", { threadId: request.resumeSessionId, excludeTurns: true, ...params })
      : ask("thread/start", {
          ...params,
          ...(request.threadSource ? { threadSource: request.threadSource } : {}),
        });
  }

  let config: CodexConfigOverrides | undefined;
  if (request.kind === "isolated-fork") {
    // The user's MCP servers can only be switched off by name — an empty
    // table merges with their config and leaves every one running — so read
    // what applies here first. A config that can't be read forks nothing.
    const servers = configuredMcpServers(await ask("config/read", { cwd: request.cwd }));
    run?.assertRunning();
    config = {
      ...CODEX_FORK_CONFIG,
      mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])),
    };
  } else {
    config = request.config;
  }
  // Every fork is an ephemeral, read-only copy that asks for no approvals.
  return ask("thread/fork", {
    ...common,
    threadId: request.forkSessionId,
    ephemeral: true,
    // Ephemeral forks of paginated threads must skip hydrating history.
    excludeTurns: true,
    sandbox: "read-only",
    approvalPolicy: "never",
    ...(config ? { config } : {}),
  });
}
