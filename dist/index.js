// src/claude-session.ts
import { spawn as nodeSpawn2 } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  query as sdkQuery
} from "@anthropic-ai/claude-agent-sdk";

// src/internal.ts
function answerMcpElicitation(callback, request, signals) {
  if (!callback) return Promise.resolve({ action: "decline" });
  const controller = new AbortController();
  const fire = () => controller.abort();
  for (const signal of signals) {
    if (signal.aborted) return Promise.resolve({ action: "cancel" });
    signal.addEventListener("abort", fire, { once: true });
  }
  return new Promise((resolve11) => {
    controller.signal.addEventListener("abort", () => resolve11({ action: "cancel" }), { once: true });
    Promise.resolve().then(() => callback(request, { signal: controller.signal })).then(resolve11, () => resolve11({ action: "cancel" }));
  }).finally(() => {
    for (const signal of signals) signal.removeEventListener("abort", fire);
  });
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function optionalString(value) {
  return typeof value === "string" ? value : void 0;
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function withoutUndefined(value) {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== void 0)
  );
}
function createDeferred() {
  let settled = false;
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve11, reject) => {
    resolvePromise = resolve11;
    rejectPromise = reject;
  });
  return {
    promise,
    get settled() {
      return settled;
    },
    resolve(value) {
      settled = true;
      resolvePromise(value);
    },
    reject(error) {
      settled = true;
      rejectPromise(error);
    }
  };
}
function raceTimeout(contenders, ms, onTimeout, { unref = false } = {}) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
    if (unref) timer.unref?.();
  });
  const race = Promise.race([...contenders, timeout]);
  const clear = () => clearTimeout(timer);
  race.then(clear, clear);
  return race;
}
function safeCallback(use) {
  try {
    const result = use();
    if (result !== null && typeof result === "object" && typeof result.then === "function") {
      void Promise.resolve(result).catch(() => {
      });
    }
  } catch {
  }
}
function planCompletionSummary(planItems2) {
  const completed = planItems2.filter((item) => item.status === "completed").length;
  return `${completed}/${planItems2.length} steps completed`;
}
function planToolUse(callId, planItems2, input3) {
  return { callId, name: "TodoWrite", summary: planCompletionSummary(planItems2), planItems: planItems2, input: input3 };
}
function normalizePlanStatus(value) {
  if (typeof value !== "string") return void 0;
  const status2 = value.trim();
  if (!status2) return void 0;
  return status2.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().replace(/\s+/g, "_");
}
function planItem(text3, status2) {
  const itemText = normalizeSummary(text3);
  const itemStatus = normalizePlanStatus(status2);
  return itemText && itemStatus ? { text: itemText, status: itemStatus } : void 0;
}
function toPlanItems(values, toItem) {
  if (!Array.isArray(values)) return void 0;
  const items = [];
  for (const value of values) {
    const item = isRecord(value) ? toItem(value) : void 0;
    if (!item) return void 0;
    items.push(item);
  }
  return items.length > 0 ? items : void 0;
}
function isTerminalAgentStatus(status2) {
  return status2 === "completed" || status2 === "failed" || status2 === "interrupted";
}
function normalizeSummary(value) {
  if (typeof value !== "string") return void 0;
  const summary = value.replace(/\s+/g, " ").trim();
  return summary || void 0;
}
function toTokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
function toContextWindow(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : void 0;
}

// src/claude-mcp-status.ts
var MCP_STATUS_TIMEOUT_MS = 5e3;
var MCP_STATUS_POLL_MS = 2e3;
var MCP_STATUS_POLL_LIMIT_MS = 3e4;
var CLAUDE_MCP_STATUSES = {
  pending: "connecting",
  connected: "connected",
  failed: "failed",
  "needs-auth": "needs-auth",
  disabled: "disabled"
};
function claudeMcpStatuses(servers, known = []) {
  return servers.flatMap((server) => {
    if (!isRecord(server) || typeof server.name !== "string" || typeof server.status !== "string") {
      return [];
    }
    if (!Object.hasOwn(CLAUDE_MCP_STATUSES, server.status)) return [];
    const status2 = CLAUDE_MCP_STATUSES[server.status];
    if (!status2) return [];
    const stated = typeof server.error === "string" && server.error ? server.error : void 0;
    const previous = known.find((entry) => entry.name === server.name && entry.status === status2);
    const error = stated ?? previous?.error;
    return [{ name: server.name, status: status2, ...error ? { error } : {} }];
  });
}
function createClaudeMcpStatus(runtime, activeTurn) {
  let mcpStatuses;
  let mcpStatusInFlight = false;
  let mcpPollTimer;
  const emitMcpStatus = () => {
    const callbacks = activeTurn()?.callbacks;
    const snapshot = mcpStatuses;
    if (!callbacks?.onMcpStatus || !snapshot) return;
    safeCallback(() => callbacks.onMcpStatus?.(snapshot.map((status2) => ({ ...status2 }))));
  };
  const updateMcpStatus = (next) => {
    if (JSON.stringify(next) === JSON.stringify(mcpStatuses)) return;
    mcpStatuses = next;
    emitMcpStatus();
  };
  const stopPoll = () => {
    if (mcpPollTimer) clearTimeout(mcpPollTimer);
    mcpPollTimer = void 0;
  };
  const refreshMcpStatus = async () => {
    const turn = activeTurn();
    if (!turn?.callbacks.onMcpStatus || !runtime.mcpServerStatus || mcpStatusInFlight) return;
    mcpStatusInFlight = true;
    try {
      const servers = await raceTimeout(
        [runtime.mcpServerStatus()],
        MCP_STATUS_TIMEOUT_MS,
        () => new Error("timed out"),
        { unref: true }
      );
      if (activeTurn() === turn) updateMcpStatus(claudeMcpStatuses(servers, mcpStatuses));
    } catch {
    } finally {
      mcpStatusInFlight = false;
    }
    const active = activeTurn();
    if (active && active !== turn) {
      void refreshMcpStatus();
      return;
    }
    if (active === turn && Date.now() < turn.mcpPollDeadline && mcpStatuses?.some(({ status: status2 }) => status2 === "connecting")) {
      stopPoll();
      mcpPollTimer = setTimeout(() => void refreshMcpStatus(), MCP_STATUS_POLL_MS);
      mcpPollTimer.unref?.();
    }
  };
  return {
    fromInit(servers) {
      updateMcpStatus(claudeMcpStatuses(servers, mcpStatuses));
      void refreshMcpStatus();
    },
    turnStarted() {
      if (!mcpStatuses) return;
      emitMcpStatus();
      void refreshMcpStatus();
    },
    stopPoll
  };
}

// src/usage.ts
function tokenUsage(counts, model, contextWindow) {
  return {
    contextTokens: counts.contextTokens,
    inputTokens: counts.inputTokens,
    cachedInputTokens: counts.cachedInputTokens,
    outputTokens: counts.outputTokens,
    ...model ? { model } : {},
    ...contextWindow !== void 0 ? { contextWindow } : {}
  };
}
var GPT_5_CONTEXT_WINDOW = 272e3;
var GPT_5_6_CONTEXT_WINDOW = 372e3;
var KNOWN_CONTEXT_WINDOWS = {
  "gpt-5.2": GPT_5_CONTEXT_WINDOW,
  "gpt-5.4": GPT_5_CONTEXT_WINDOW,
  "gpt-5.4-mini": GPT_5_CONTEXT_WINDOW,
  "gpt-5.5": GPT_5_CONTEXT_WINDOW,
  "gpt-5.6-luna": GPT_5_6_CONTEXT_WINDOW,
  "gpt-5.6-sol": GPT_5_6_CONTEXT_WINDOW,
  "gpt-5.6-terra": GPT_5_6_CONTEXT_WINDOW,
  "codex-auto-review": GPT_5_CONTEXT_WINDOW
};
var CLAUDE_DEFAULT_CONTEXT_WINDOW = 2e5;
var CLAUDE_1M_CONTEXT_WINDOW = 1e6;
var CLAUDE_CONTEXT_WINDOWS = {
  "claude-opus-4": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-opus-4-0": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-opus-4-1": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-opus-4-5": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-opus-4-6": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-opus-4-7": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-opus-4-8": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-opus-5": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-opus-5-5": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-sonnet-4": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-sonnet-4-0": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-sonnet-4-5": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-sonnet-4-6": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-sonnet-5": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-sonnet-5-5": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-haiku-4-5": CLAUDE_DEFAULT_CONTEXT_WINDOW,
  "claude-haiku-5-5": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-fable-5": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-fable-5-1": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-mythos-5": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-mythos-5-1": CLAUDE_1M_CONTEXT_WINDOW
};
var CLAUDE_MODEL_ID = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?!\d)/;
function claudeContextWindow(id) {
  if (/\[1m\]|[-_]1m\b/.test(id)) return CLAUDE_1M_CONTEXT_WINDOW;
  const match = CLAUDE_MODEL_ID.exec(id);
  if (!match) {
    return /fable|mythos/.test(id) ? CLAUDE_1M_CONTEXT_WINDOW : CLAUDE_DEFAULT_CONTEXT_WINDOW;
  }
  const [, family, major, minor] = match;
  const canonical = `claude-${family}-${major}${minor !== void 0 ? `-${minor}` : ""}`;
  if (Object.hasOwn(CLAUDE_CONTEXT_WINDOWS, canonical)) {
    return CLAUDE_CONTEXT_WINDOWS[canonical];
  }
  if (family === "fable" || family === "mythos") return CLAUDE_1M_CONTEXT_WINDOW;
  return Number(major) >= 5 ? CLAUDE_1M_CONTEXT_WINDOW : CLAUDE_DEFAULT_CONTEXT_WINDOW;
}
function contextWindowForModel(model) {
  if (!model) return void 0;
  const id = model.trim().toLowerCase().replace(/^[a-z0-9._-]+\//, "");
  if (!id) return void 0;
  if (Object.hasOwn(KNOWN_CONTEXT_WINDOWS, id)) {
    return KNOWN_CONTEXT_WINDOWS[id];
  }
  if (id.includes("claude")) return claudeContextWindow(id);
  if (id.startsWith("gpt-5.6")) return GPT_5_6_CONTEXT_WINDOW;
  if (id.startsWith("gpt-5")) return GPT_5_CONTEXT_WINDOW;
  return void 0;
}

// src/claude-messages.ts
function summarizeClaudeTool(name, input3) {
  if (!input3) return void 0;
  const str = (key) => normalizeSummary(input3[key]);
  switch (name) {
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
      return str("file_path");
    case "NotebookEdit":
      return str("notebook_path") ?? str("file_path");
    case "Bash":
      return str("command");
    case "Grep":
    case "Glob":
      return str("pattern");
    case "WebFetch":
      return str("url");
    case "WebSearch":
      return str("query");
    case "Task":
    case "Agent":
      return str("description");
    case "TaskCreate":
      return str("subject");
    case "TaskUpdate": {
      const taskId = str("taskId");
      const status2 = str("status")?.replace(/_/g, " ");
      if (taskId && status2) return `Task #${taskId} \xB7 ${status2}`;
      return taskId ? `Task #${taskId}` : status2;
    }
    case "Skill": {
      const skill = str("skill");
      const skillArgs = str("args");
      if (skill && skillArgs) return `${skill} \xB7 ${skillArgs}`;
      return skill;
    }
    default:
      return void 0;
  }
}
function claudeTodoPlanItems(name, input3) {
  if (name !== "TodoWrite" || !input3) return void 0;
  return toPlanItems(input3.todos, (todo) => planItem(
    normalizeSummary(todo.content) ?? normalizeSummary(todo.activeForm),
    todo.status
  ));
}
var AGENT_TOOL_NAMES = /* @__PURE__ */ new Set(["Agent", "Task"]);
function claudeBackgroundAgentStatus(status2) {
  switch (status2) {
    case "pending":
    case "running":
    case "completed":
    case "failed":
      return status2;
    case "killed":
      return "interrupted";
    default:
      return void 0;
  }
}
function optionalTokenCount(value) {
  const count = toTokenCount(value);
  return count > 0 ? count : void 0;
}
function toClaudeUsage(usage, model, contextWindow) {
  const input3 = toTokenCount(usage.input_tokens);
  const cacheRead = toTokenCount(usage.cache_read_input_tokens);
  const cacheCreation = toTokenCount(usage.cache_creation_input_tokens);
  return tokenUsage({
    contextTokens: input3 + cacheRead + cacheCreation,
    inputTokens: input3,
    cachedInputTokens: cacheRead,
    outputTokens: toTokenCount(usage.output_tokens)
  }, model, contextWindow);
}
function baseModelId(model) {
  return model.replace(/\[[^\]]*\]$/, "");
}
function qualifyModel(model, sessionModel) {
  if (!model) return sessionModel;
  if (!sessionModel) return model;
  return baseModelId(sessionModel) === baseModelId(model) ? sessionModel : model;
}
function pickPrimaryModel(modelUsage, preferred, allowFallback) {
  const entries = Object.entries(modelUsage ?? {}).filter(([, entry]) => isRecord(entry));
  if (preferred) {
    const base = baseModelId(preferred);
    const match = entries.find(([key]) => key === preferred) ?? entries.find(([key]) => baseModelId(key) === base);
    if (match) return { model: match[0], contextWindow: toContextWindow(match[1].contextWindow) };
  }
  let best = entries[0];
  if (!allowFallback || !best) return void 0;
  for (const entry of entries) {
    if ((toContextWindow(entry[1].contextWindow) ?? 0) > (toContextWindow(best[1].contextWindow) ?? 0)) {
      best = entry;
    }
  }
  return { model: best[0], contextWindow: toContextWindow(best[1].contextWindow) };
}
function countsTokens(usage) {
  return (usage.input_tokens ?? 0) > 0 || (usage.output_tokens ?? 0) > 0 || (usage.cache_read_input_tokens ?? 0) > 0 || (usage.cache_creation_input_tokens ?? 0) > 0;
}
function isTerminalTaskStatus(status2) {
  return status2 === "completed" || status2 === "failed" || status2 === "stopped" || status2 === "killed";
}
function createClaudeSessionState() {
  return { contextWindows: /* @__PURE__ */ new Map() };
}
function knownContextWindow(session, model) {
  return (model !== void 0 ? session.contextWindows.get(model) : void 0) ?? contextWindowForModel(model);
}
function namedPromptUuids(parsed) {
  const named = [];
  if (typeof parsed.user_message_uuid === "string") named.push(parsed.user_message_uuid);
  if (Array.isArray(parsed.user_message_uuids)) {
    for (const uuid of parsed.user_message_uuids) {
      if (typeof uuid === "string") named.push(uuid);
    }
  }
  return named.length > 0 ? named : void 0;
}
function createClaudeTurnTranslator(callbacks, options = {}) {
  const { promptUuid } = options;
  const session = options.session ?? createClaudeSessionState();
  const expected = promptUuid !== void 0 ? [promptUuid] : [];
  let answeredCount = 0;
  let resultSeen = false;
  let followUpPending = false;
  let echoedPromptUuid = false;
  let outputSeen = false;
  let isError = false;
  let errors = [];
  let sessionId;
  let sessionIdEmitted = false;
  let lastAssistantText;
  let resultText;
  let lastAssistantModel;
  let lastMessageUsage;
  let lastUsage;
  let compacted = false;
  let compacting = false;
  const compactionTrigger = options.compact === true ? "manual" : "auto";
  const agentToolCallIds = /* @__PURE__ */ new Set();
  const backgroundAgents = /* @__PURE__ */ new Map();
  const liveTaskIds = /* @__PURE__ */ new Set();
  const liveAgentTaskIds = /* @__PURE__ */ new Set();
  const owedTasks = /* @__PURE__ */ new Set();
  const owedRuns = /* @__PURE__ */ new Set();
  let answeringQueued = false;
  const notifiedMidAnswer = /* @__PURE__ */ new Set();
  const settleTask = (taskId) => {
    liveTaskIds.delete(taskId);
    if (liveAgentTaskIds.delete(taskId) && resultSeen) owedTasks.add(taskId);
  };
  const notifyTask = (taskId, runId) => {
    const live = liveAgentTaskIds.has(taskId);
    settleTask(taskId);
    if (!owedTasks.delete(taskId) && !(live && resultSeen)) return;
    if (!runId) {
      followUpPending = true;
      return;
    }
    owedRuns.add(runId);
    if (answeringQueued) notifiedMidAnswer.add(runId);
  };
  const isForeignResult = (parsed) => {
    if (promptUuid === void 0) return false;
    const named = namedPromptUuids(parsed);
    if (named) return !named.some((uuid) => expected.includes(uuid));
    if (resultSeen) return false;
    if (echoesPromptUuid()) return true;
    return !resultFailed(parsed) && !outputSeen && !parsed.result;
  };
  const emitBackgroundAgent = (agent) => {
    backgroundAgents.set(agent.id, agent);
    safeCallback(() => callbacks.onBackgroundAgentUpdate?.(agent));
  };
  const emitUsage = (usage) => {
    lastUsage = usage;
    safeCallback(() => callbacks.onUsage?.(usage));
  };
  const emitSessionId = (id) => {
    sessionId = id;
    if (sessionIdEmitted) return;
    sessionIdEmitted = true;
    safeCallback(() => callbacks.onSessionId?.(id));
  };
  const resultFailed = (parsed) => parsed.is_error === true || typeof parsed.subtype === "string" && parsed.subtype !== "success";
  const echoesPromptUuid = () => options.cliEchoesPromptUuid === true || echoedPromptUuid;
  let thinking = false;
  const handleStreamEvent = (parsed) => {
    if (parsed.parent_tool_use_id) return;
    if (parsed.event?.type === "content_block_start") {
      const block = parsed.event.content_block?.type;
      thinking = block === "thinking" || block === "redacted_thinking";
      if (thinking) safeCallback(() => callbacks.onThinkingStart?.());
      return;
    }
    if (parsed.event?.type === "content_block_stop") {
      if (thinking) safeCallback(() => callbacks.onThinkingEnd?.());
      thinking = false;
      return;
    }
    const delta = parsed.event?.type === "content_block_delta" ? parsed.event.delta : void 0;
    if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text) {
      const text3 = delta.text;
      safeCallback(() => callbacks.onAssistantTextDelta?.(text3));
    } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
      const text3 = delta.thinking;
      safeCallback(() => callbacks.onThinkingDelta?.(text3));
    }
  };
  const handleCompactBoundary = (parsed) => {
    if (parsed.parent_tool_use_id) return;
    const metadata2 = isRecord(parsed.compact_metadata) ? parsed.compact_metadata : {};
    const preTokens = optionalTokenCount(metadata2.pre_tokens);
    const postTokens = optionalTokenCount(metadata2.post_tokens);
    compacted = true;
    compacting = false;
    outputSeen = true;
    lastMessageUsage = void 0;
    lastUsage = void 0;
    const info = {
      // The CLI names it; when it doesn't, the turn does, as the start did.
      trigger: metadata2.trigger === "auto" || metadata2.trigger === "manual" ? metadata2.trigger : compactionTrigger,
      ...preTokens !== void 0 ? { preTokens } : {},
      ...postTokens !== void 0 ? { postTokens } : {}
    };
    safeCallback(() => callbacks.onCompaction?.(info));
  };
  const handleStatus = (parsed) => {
    if (parsed.parent_tool_use_id) return;
    if (parsed.status === "compacting") {
      if (compacting) return;
      compacting = true;
      const info2 = { trigger: compactionTrigger };
      safeCallback(() => callbacks.onCompactionStart?.(info2));
      return;
    }
    if (parsed.status !== null || !compacting) return;
    compacting = false;
    if (parsed.compact_result === "success") return;
    const error = optionalString(parsed.compact_error);
    const info = { trigger: compactionTrigger, ...error ? { error } : {} };
    safeCallback(() => callbacks.onCompactionFailed?.(info));
  };
  const handleInit = (parsed) => {
    if (resultSeen) answeringQueued = true;
    if (typeof parsed.model === "string" && parsed.model) session.model = parsed.model;
    if (parsed.session_id) emitSessionId(parsed.session_id);
  };
  const handleTaskStarted = (parsed, taskId) => {
    liveTaskIds.add(taskId);
    const isAgent = parsed.task_type === "local_agent" || parsed.task_type === "remote_agent" || typeof parsed.tool_use_id === "string" && agentToolCallIds.has(parsed.tool_use_id);
    if (!isAgent) return;
    liveAgentTaskIds.add(taskId);
    const now = Date.now();
    emitBackgroundAgent({
      id: taskId,
      provider: "claude",
      ...withoutUndefined({
        parentToolCallId: optionalString(parsed.tool_use_id),
        description: optionalString(parsed.description),
        agentType: optionalString(parsed.task_type)
      }),
      status: "running",
      startedAt: now,
      updatedAt: now
    });
  };
  const handleTaskProgress = (parsed, taskId) => {
    const current = backgroundAgents.get(taskId);
    if (!current) return;
    const usage = parsed.usage;
    const progress = {
      ...current.progress ?? {},
      ...typeof usage?.total_tokens === "number" ? { totalTokens: usage.total_tokens } : {},
      ...typeof usage?.tool_uses === "number" ? { toolUses: usage.tool_uses } : {},
      ...typeof usage?.duration_ms === "number" ? { durationMs: usage.duration_ms } : {},
      ...typeof parsed.last_tool_name === "string" ? { lastToolName: parsed.last_tool_name } : {}
    };
    emitBackgroundAgent({
      ...current,
      ...withoutUndefined({
        parentToolCallId: optionalString(parsed.tool_use_id),
        description: optionalString(parsed.description),
        agentType: optionalString(parsed.subagent_type),
        summary: optionalString(parsed.summary)
      }),
      ...Object.keys(progress).length > 0 ? { progress } : {},
      // A trailing progress rollup can arrive after the terminal
      // task_updated; it must not resurrect a finished agent.
      status: isTerminalAgentStatus(current.status) ? current.status : "running",
      updatedAt: Date.now()
    });
  };
  const handleTaskUpdated = (parsed, taskId) => {
    const patch = parsed.patch;
    if (isTerminalTaskStatus(patch?.status)) settleTask(taskId);
    const current = backgroundAgents.get(taskId);
    if (!current || !patch) return;
    const status2 = claudeBackgroundAgentStatus(patch.status) ?? current.status;
    const now = Date.now();
    emitBackgroundAgent({
      ...current,
      ...withoutUndefined({
        description: optionalString(patch.description),
        error: optionalString(patch.error)
      }),
      status: status2,
      updatedAt: now,
      ...isTerminalAgentStatus(status2) ? {
        endedAt: current.endedAt ?? (typeof patch.end_time === "number" ? patch.end_time : now)
      } : {}
    });
  };
  const handleSystem = (parsed) => {
    switch (parsed.subtype) {
      case "compact_boundary":
        return handleCompactBoundary(parsed);
      case "status":
        return handleStatus(parsed);
      case "init":
        return handleInit(parsed);
    }
    const taskId = parsed.task_id;
    if (typeof taskId !== "string") return;
    switch (parsed.subtype) {
      case "task_started":
        return handleTaskStarted(parsed, taskId);
      case "task_progress":
        return handleTaskProgress(parsed, taskId);
      case "task_updated":
        return handleTaskUpdated(parsed, taskId);
      case "task_notification":
        if (isTerminalTaskStatus(parsed.status)) notifyTask(taskId, optionalString(parsed.run_id));
        return;
    }
  };
  const handleAssistant = (parsed) => {
    const message = parsed.message;
    if (!message?.content) return;
    const texts = [];
    for (const block of message.content) {
      if (block.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
      } else if (block.type === "tool_use" && typeof block.name === "string") {
        if (AGENT_TOOL_NAMES.has(block.name) && typeof block.id === "string") {
          agentToolCallIds.add(block.id);
        }
        const planItems2 = claudeTodoPlanItems(block.name, block.input);
        const summary = planItems2 ? planCompletionSummary(planItems2) : summarizeClaudeTool(block.name, block.input);
        const info = {
          ...typeof block.id === "string" ? { callId: block.id } : {},
          name: block.name,
          ...summary !== void 0 ? { summary } : {},
          ...block.input ? { input: block.input } : {},
          ...planItems2 ? { planItems: planItems2 } : {},
          ...parsed.parent_tool_use_id ? { parentToolCallId: parsed.parent_tool_use_id } : {}
        };
        safeCallback(() => callbacks.onToolUse?.(info));
      }
    }
    if (!parsed.parent_tool_use_id) outputSeen = true;
    if (texts.length > 0 && !parsed.parent_tool_use_id) {
      const text3 = texts.join("");
      lastAssistantText = text3;
      safeCallback(() => callbacks.onAssistantText?.(text3));
    }
    if (parsed.parent_tool_use_id || message.model === "<synthetic>") return;
    const model = qualifyModel(message.model, session.model);
    if (model) lastAssistantModel = model;
    if (message.usage) {
      lastMessageUsage = message.usage;
      emitUsage(toClaudeUsage(message.usage, model, knownContextWindow(session, model)));
    }
  };
  const handleUser = (parsed) => {
    const content = parsed.message?.content;
    if (!Array.isArray(content)) return;
    const results = content.filter(
      (block) => block.type === "tool_result" && typeof block.tool_use_id === "string"
    );
    const structured = results.length === 1 && parsed.tool_use_result !== void 0 ? { structured: parsed.tool_use_result } : {};
    for (const block of results) {
      const result = {
        callId: block.tool_use_id,
        content: block.content,
        ...typeof block.is_error === "boolean" ? { isError: block.is_error } : {},
        ...structured,
        ...parsed.parent_tool_use_id ? { parentToolCallId: parsed.parent_tool_use_id } : {}
      };
      safeCallback(() => callbacks.onToolResult?.(result));
    }
  };
  const handleResult = (parsed) => {
    if (namedPromptUuids(parsed)) echoedPromptUuid = true;
    if (isForeignResult(parsed)) return;
    for (const [key, entry] of Object.entries(parsed.modelUsage ?? {})) {
      if (!entry || typeof entry !== "object") continue;
      const window = toContextWindow(entry.contextWindow);
      if (window !== void 0) session.contextWindows.set(key, window);
    }
    const followUp = resultSeen;
    resultSeen = true;
    followUpPending = false;
    answeringQueued = false;
    if (parsed.origin?.kind === "task-notification" && typeof parsed.origin.runId === "string") {
      owedRuns.delete(parsed.origin.runId);
      notifiedMidAnswer.delete(parsed.origin.runId);
    }
    const named = namedPromptUuids(parsed);
    if (named) {
      const last = Math.max(...named.map((uuid) => expected.indexOf(uuid)));
      answeredCount = Math.max(answeredCount, last + 1);
    } else if (echoesPromptUuid()) {
      answeredCount = Math.max(answeredCount, 1);
    } else {
      answeredCount = expected.length;
    }
    if (parsed.session_id) emitSessionId(parsed.session_id);
    if (typeof parsed.result === "string" && (!followUp || parsed.result)) {
      resultText = parsed.result;
    }
    isError = resultFailed(parsed);
    errors = Array.isArray(parsed.errors) ? parsed.errors.filter((entry) => typeof entry === "string") : [];
    const preferred = lastAssistantModel ?? session.model;
    const primary = pickPrimaryModel(parsed.modelUsage, preferred, !isError);
    const occupancy = lastMessageUsage ?? (!compacted && (!isError || primary) && parsed.usage && countsTokens(parsed.usage) ? parsed.usage : void 0);
    if (occupancy) {
      const model = primary?.model ?? (isError ? preferred : lastAssistantModel);
      const contextWindow = primary?.contextWindow ?? knownContextWindow(session, model);
      emitUsage(toClaudeUsage(occupancy, model, contextWindow));
    }
  };
  const handle = (message) => {
    if (!isRecord(message)) return;
    const parsed = message;
    switch (parsed.type) {
      // First: with --include-partial-messages these outnumber every other
      // line type by an order of magnitude.
      case "stream_event":
        return handleStreamEvent(parsed);
      case "system":
        return handleSystem(parsed);
      case "assistant":
        return handleAssistant(parsed);
      case "user":
        return handleUser(parsed);
      case "result":
        return handleResult(parsed);
    }
  };
  const allAnswered = () => answeredCount >= expected.length;
  const agentsSettled = () => resultSeen && liveAgentTaskIds.size === 0;
  const owesFollowUp = () => followUpPending || owedTasks.size > 0 || owedRuns.size > 0 || !allAnswered();
  return {
    handle,
    expectUserMessage(uuid) {
      expected.push(uuid);
    },
    get done() {
      return agentsSettled() && !owesFollowUp();
    },
    get resultSeen() {
      return resultSeen;
    },
    get awaitingFollowUp() {
      return agentsSettled() && owesFollowUp();
    },
    get followUpMayBeAbsorbed() {
      return agentsSettled() && !followUpPending && allAnswered() && !answeringQueued && owedTasks.size === 0 && owedRuns.size > 0 && [...owedRuns].every((runId) => notifiedMidAnswer.has(runId));
    },
    get echoedPromptUuid() {
      return echoedPromptUuid;
    },
    get compacted() {
      return compacted;
    },
    liveTaskIds,
    liveAgentTaskIds,
    finish() {
      const text3 = isError && errors.length > 0 ? errors.join("\n") : resultText ?? lastAssistantText ?? "";
      return {
        text: text3.trim(),
        ...sessionId !== void 0 ? { sessionId } : {},
        ...lastUsage !== void 0 ? { usage: lastUsage } : {},
        isError,
        errors
      };
    }
  };
}

// src/errors.ts
var AbortError = class extends Error {
  name = "AbortError";
  constructor(message = "Aborted") {
    super(message);
  }
};
var TimeoutError = class extends Error {
  name = "TimeoutError";
  constructor(message = "Timed out") {
    super(message);
  }
};
var MissingCliError = class extends Error {
  name = "MissingCliError";
  cli;
  constructor(cli) {
    super(`\`${cli}\` CLI not found. Install it and make sure it is on your PATH.`);
    this.cli = cli;
  }
};
var ProviderTurnError = class extends Error {
  name = "ProviderTurnError";
  provider;
  kind;
  code;
  retryable;
  resetAt;
  /** Exit code of the provider's process, once known. */
  exitCode;
  constructor(provider, message, options = {}) {
    super(message, options.cause === void 0 ? void 0 : { cause: options.cause });
    this.provider = provider;
    this.kind = options.kind ?? "provider_error";
    this.retryable = options.retryable ?? false;
    if (options.code !== void 0) this.code = options.code;
    if (options.resetAt !== void 0) this.resetAt = options.resetAt;
    if (options.exitCode !== void 0) this.exitCode = options.exitCode;
  }
};
var CodexTurnError = class extends ProviderTurnError {
  name = "CodexTurnError";
  constructor(message, options) {
    super("codex", message, options);
  }
};
var AgyTurnError = class extends ProviderTurnError {
  name = "AgyTurnError";
  stopReason;
  broken;
  text;
  constructor(message, options = {}) {
    super("agy", message, options);
    this.broken = options.broken ?? false;
    if (options.stopReason !== void 0) this.stopReason = options.stopReason;
    if (options.text !== void 0) this.text = options.text;
  }
};
var AgyAuthError = class extends ProviderTurnError {
  name = "AgyAuthError";
  /** The sign-in link agy printed, when it printed one. */
  url;
  data;
  constructor(message, options = {}) {
    super("agy", message, {
      kind: "auth_required",
      ...options.code !== void 0 ? { code: options.code } : {}
    });
    if (options.url !== void 0) this.url = options.url;
    if (options.data !== void 0) this.data = options.data;
  }
};
var OpencodeTurnError = class extends ProviderTurnError {
  name = "OpencodeTurnError";
  stopReason;
  text;
  constructor(message, options = {}) {
    super("opencode", message, options);
    if (options.stopReason !== void 0) this.stopReason = options.stopReason;
    if (options.text !== void 0) this.text = options.text;
  }
};
var HermesTurnError = class extends ProviderTurnError {
  name = "HermesTurnError";
  stopReason;
  text;
  sessionId;
  constructor(message, options = {}) {
    super("hermes", message, options);
    if (options.stopReason !== void 0) this.stopReason = options.stopReason;
    if (options.text !== void 0) this.text = options.text;
    if (options.sessionId !== void 0) this.sessionId = options.sessionId;
  }
};
var UnsupportedServerRequestError = class extends Error {
  constructor(method) {
    super(`Unsupported server request: ${method}`);
    this.name = "UnsupportedServerRequestError";
  }
};
var SteerRejectedError = class extends Error {
  name = "SteerRejectedError";
};
function runAborted(cli) {
  return new AbortError(`${cli} run aborted`);
}
function runTimedOut(cli, timeoutMs) {
  return new TimeoutError(`${cli} run timed out after ${timeoutMs}ms`);
}

// src/process.ts
import { execFile, spawn as nodeSpawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, extname, resolve as resolvePath, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
var SIGTERM_GRACE_MS = 2e3;
var CLAUDE_STRIPPED_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN"
];
var CODEX_STRIPPED_ENV_VARS = ["CODEX_THREAD_ID"];
var AGY_STRIPPED_ENV_VARS = ["ANTIGRAVITY_CONVERSATION_ID"];
var OPENCODE_STRIPPED_ENV_VARS = [
  "OPENCODE",
  "OPENCODE_CLIENT",
  "OPENCODE_SESSION_ID",
  "OPENCODE_TERMINAL"
];
var HERMES_STRIPPED_ENV_VARS = [
  "HERMES_SESSION_ID",
  "HERMES_SESSION_KEY",
  "HERMES_GATEWAY_SESSION",
  "HERMES_AGENT",
  "HERMES_EXEC_ASK",
  "HERMES_QUIET",
  "HERMES_RPC_SOCKET",
  "HERMES_RPC_TOKEN",
  "HERMES_KERNEL_SENTINEL",
  "HERMES_KERNEL_PARENT_PROCESS_HANDLE"
];
function strippedEnvVars(cli) {
  switch (cli) {
    case "claude":
      return CLAUDE_STRIPPED_ENV_VARS;
    case "codex":
      return CODEX_STRIPPED_ENV_VARS;
    case "agy":
      return AGY_STRIPPED_ENV_VARS;
    case "opencode":
      return OPENCODE_STRIPPED_ENV_VARS;
    case "grok":
      return ["XAI_API_KEY", "GROK_AUTH", "GROK_API_KEY", "CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_AUTH_TOKEN_FILE", "CURSOR_SERVICE_ACCOUNT_KEY", "GROK_XAI_API_BASE_URL", "GROK_MODELS_BASE_URL", "GROK_MODELS_LIST_URL", "GROK_DEFAULT_MODEL", "CURSOR_AGENT"];
    case "hermes":
      return HERMES_STRIPPED_ENV_VARS;
  }
}
function filterEnv(base, stripped) {
  const env = {};
  const normalize = (key) => process.platform === "win32" ? key.toUpperCase() : key;
  const strippedKeys = new Set(stripped.map(normalize));
  for (const [key, value] of Object.entries(base)) {
    if (value !== void 0 && !strippedKeys.has(normalize(key))) env[key] = value;
  }
  return env;
}
function childEnv(cli, base = process.env) {
  return filterEnv(base, strippedEnvVars(cli));
}
function isMissingExecutable(error) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function spawnCli(options) {
  try {
    const launch = launchCommand(options.command, options.args, options.env, { cwd: options.cwd });
    return options.spawnFn(launch.command, launch.args, {
      ...launch.options,
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32"
    });
  } catch (error) {
    if (isMissingExecutable(error)) throw new MissingCliError(options.cli);
    throw error;
  }
}
function execCli(executable, args, options) {
  return new Promise((resolve11, reject) => {
    const launch = launchCommand(executable, args, options.env, { cwd: options.cwd });
    const exited = createDeferred();
    let timedOut = false;
    let deadline;
    const child = execFile(
      launch.command,
      launch.args,
      {
        ...launch.options,
        cwd: options.cwd,
        env: options.env,
        maxBuffer: 1e6,
        // Only execFile's own kill, for outgrowing maxBuffer: the deadline
        // below stops the CLI itself.
        killSignal: "SIGKILL",
        encoding: "utf8"
      },
      (error, stdout, stderr) => {
        exited.resolve();
        clearTimeout(deadline);
        if (timedOut) {
          reject(Object.assign(error ?? new Error(`${executable} timed out`), {
            killed: true,
            stdout,
            stderr
          }));
          return;
        }
        if (!error) {
          resolve11({ stdout, stderr, exitCode: 0 });
          return;
        }
        if (typeof error.code === "number" && !error.killed) {
          resolve11({ stdout, stderr, exitCode: error.code });
          return;
        }
        reject(Object.assign(error, { stdout, stderr }));
      }
    );
    killTreeOnKill(child);
    deadline = setTimeout(() => {
      timedOut = true;
      void terminateTree((signal) => {
        child.kill(signal);
      }, exited).then(() => {
        if (exited.settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
      });
    }, options.timeoutMs);
  });
}
function createLineSplitter(onLine) {
  let buffer = "";
  let draining = false;
  const decoder = createChunkDecoder((text3) => {
    buffer += text3;
    if (draining) return;
    draining = true;
    let start = 0;
    try {
      for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n", start)) {
        onLine(buffer.slice(start, newline));
        start = newline + 1;
      }
    } finally {
      draining = false;
      if (start > 0) buffer = buffer.slice(start);
    }
  });
  return {
    push: decoder.push,
    flush() {
      decoder.flush();
      if (buffer) onLine(buffer);
      buffer = "";
    }
  };
}
function createChunkDecoder(onText) {
  const decoder = new StringDecoder("utf8");
  return {
    push(chunk) {
      const text3 = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (text3) onText(text3);
    },
    flush() {
      const rest = decoder.end();
      if (rest) onText(rest);
    }
  };
}
function writePrompt(child, prompt) {
  const stdin = child.stdin;
  if (!stdin) return;
  stdin.on("error", () => {
  });
  stdin.end(prompt);
}
function terminateTree(kill, exited, { graceMs = SIGTERM_GRACE_MS, unref = false } = {}) {
  let killTimer;
  let giveUpTimer;
  const send = (signal) => {
    try {
      kill(signal);
    } catch {
    }
  };
  const gaveUp = new Promise((resolve11) => {
    send("SIGTERM");
    killTimer = setTimeout(() => {
      if (exited.settled) return;
      send("SIGKILL");
      giveUpTimer = setTimeout(resolve11, graceMs);
      if (unref) giveUpTimer.unref?.();
    }, graceMs);
    if (unref) killTimer.unref?.();
  });
  const stopped = Promise.race([exited.promise, gaveUp]);
  const clear = () => {
    clearTimeout(killTimer);
    clearTimeout(giveUpTimer);
  };
  stopped.then(clear, clear);
  return stopped;
}
function watchLifecycle(opts) {
  let aborted = false;
  let timedOut = false;
  let timeoutTimer;
  const abortHandler = () => {
    if (aborted || timedOut) return;
    aborted = true;
    opts.terminate();
  };
  if (opts.signal) {
    if (opts.signal.aborted) abortHandler();
    else opts.signal.addEventListener("abort", abortHandler, { once: true });
  }
  if (opts.timeoutMs !== void 0) {
    timeoutTimer = setTimeout(() => {
      if (aborted || timedOut) return;
      timedOut = true;
      opts.terminate();
    }, opts.timeoutMs);
  }
  return {
    interruptionError() {
      if (aborted) return runAborted(opts.cli);
      if (timedOut) return runTimedOut(opts.cli, opts.timeoutMs);
      return null;
    },
    cleanup() {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      opts.signal?.removeEventListener("abort", abortHandler);
    }
  };
}
function signalProcessTree(child, signal, killDirect = (direct) => child.kill(direct)) {
  const killDirectSafely = () => {
    try {
      killDirect(signal);
    } catch {
    }
  };
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
    }
  }
  if (child.pid && process.platform === "win32") {
    const args = ["/pid", String(child.pid), "/T"];
    if (signal === "SIGKILL") args.push("/F");
    const killer = nodeSpawn("taskkill", args, {
      stdio: "ignore",
      windowsHide: true
    });
    let fellBack = false;
    const fallback = () => {
      if (fellBack) return;
      fellBack = true;
      killDirectSafely();
    };
    killer.once("error", fallback);
    killer.once("exit", (code) => {
      if (code !== 0) fallback();
    });
    return;
  }
  killDirectSafely();
}
function killTreeOnKill(child) {
  if (process.platform !== "win32") return;
  const killDirect = child.kill.bind(child);
  child.kill = () => {
    signalProcessTree(child, "SIGKILL", (signal) => {
      killDirect(signal);
    });
    return true;
  };
}
function resolveExecutable(name, env, { cwd = process.cwd(), platform = process.platform } = {}) {
  if (platform === "win32") return resolveWindowsExecutable(name, env, cwd);
  const isExecutable = (candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  if (name.includes("/")) {
    const candidate = resolvePath(cwd, name);
    return isExecutable(candidate) ? candidate : void 0;
  }
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = resolvePath(cwd, dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return void 0;
}
function windowsEnvValue(env, name) {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== void 0) return value;
  }
  return void 0;
}
function resolveWindowsExecutable(name, env, cwd) {
  const extensions = (windowsEnvValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((extension) => extension.toLowerCase());
  const candidates = (base) => [
    ...extname(base) ? [base] : [],
    ...extensions.map((extension) => base + extension)
  ];
  const isFile = (candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  if (/[\\/]/.test(name)) return candidates(resolvePath(cwd, name)).find(isFile);
  for (const entry of (windowsEnvValue(env, "PATH") ?? "").split(win32.delimiter)) {
    const dir = entry.replace(/"/g, "");
    if (!dir) continue;
    const found = candidates(resolvePath(cwd, dir, name)).find(isFile);
    if (found) return found;
  }
  return void 0;
}
var CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;
function escapeBatchArgument(arg) {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(CMD_META_CHARS, "^$1").replace(CMD_META_CHARS, "^$1");
}
function launchCommand(command, args, env, { cwd = process.cwd(), platform = process.platform } = {}) {
  if (platform !== "win32") return { command, args: [...args], options: {} };
  const resolved = resolveWindowsExecutable(command, env, cwd) ?? command;
  if (!/\.(cmd|bat)$/i.test(resolved)) return { command: resolved, args: [...args], options: {} };
  if (args.some((arg) => /[\r\n]/.test(arg))) {
    throw new Error(`cmd.exe cannot pass a line break in an argument to ${resolved}`);
  }
  const line2 = [
    win32.normalize(resolved).replace(CMD_META_CHARS, "^$1"),
    ...args.map(escapeBatchArgument)
  ].join(" ");
  return {
    command: windowsEnvValue(env, "ComSpec") ?? windowsEnvValue(process.env, "ComSpec") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line2}"`],
    options: { windowsVerbatimArguments: true }
  };
}

// src/claude-session.ts
var CLAUDE_INTERRUPT_GRACE_MS = 5e3;
var CLAUDE_FOLLOW_UP_GRACE_MS = 6e4;
var CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS = 5e3;
var CONTEXT_MEASURE_TIMEOUT_MS = 1e4;
function claudeElicitationRequest(request) {
  const { serverName, message } = request;
  if (request.mode === "url") {
    return request.url ? { serverName, message, mode: "url", url: request.url } : void 0;
  }
  return {
    serverName,
    message,
    mode: "form",
    requestedSchema: request.requestedSchema ?? { type: "object", properties: {} }
  };
}
var TURN_MESSAGE_TYPES = /* @__PURE__ */ new Set(["assistant", "user", "stream_event", "result"]);
var STDERR_TAIL_CHARS = 2e3;
function validateSessionOptions(opts) {
  if (opts.newSessionId && opts.resumeSessionId) {
    throw new Error(
      "newSessionId and resumeSessionId are mutually exclusive \u2014 pass one or the other"
    );
  }
  if (opts.forkSessionId && (opts.newSessionId || opts.resumeSessionId)) {
    throw new Error(
      "forkSessionId is mutually exclusive with newSessionId and resumeSessionId"
    );
  }
  if (opts.isolated && opts.resumeSessionId) {
    throw new Error("isolated Claude runs cannot resume a session");
  }
  if (opts.isolated && opts.permissionMode) {
    throw new Error("isolated Claude runs cannot set a permission mode");
  }
  if (opts.isolated && opts.tools) {
    throw new Error("isolated Claude runs cannot set tools \u2014 isolated already disables them all");
  }
  if (opts.isolated && opts.mcpServers) {
    throw new Error("isolated Claude runs cannot set MCP servers \u2014 isolated already disables MCP");
  }
}
var DENY_EVERY_TOOL = {
  matcher: "*",
  hooks: [
    async () => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "A forked side run may not use tools."
      }
    })
  ]
};
function sdkTools(tools2) {
  if (!tools2) return void 0;
  if (tools2.length === 1 && tools2[0] === "default") return { type: "preset", preset: "claude_code" };
  return [...tools2];
}
function claudeSessionQueryOptions(opts, sessionId, executablePath, spawnClaudeCodeProcess) {
  const permissionMode = opts.permissionMode === "manual" ? "default" : opts.permissionMode;
  const tools2 = opts.isolated ? [] : sdkTools(opts.tools);
  return {
    cwd: opts.cwd,
    env: childEnv("claude", opts.env ?? process.env),
    pathToClaudeCodeExecutable: executablePath,
    spawnClaudeCodeProcess,
    // A fork names its own id alongside the session it copies.
    ...opts.forkSessionId ? { resume: opts.forkSessionId, forkSession: true, sessionId } : opts.resumeSessionId ? { resume: opts.resumeSessionId } : { sessionId },
    // Omitting systemPrompt sends an empty one, not Claude Code's.
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      ...opts.appendSystemPrompt ? { append: opts.appendSystemPrompt } : {}
    },
    includePartialMessages: true,
    ...opts.model ? { model: opts.model } : {},
    ...opts.effort ? { effort: opts.effort } : {},
    ...permissionMode ? { permissionMode } : {},
    ...permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {},
    ...tools2 !== void 0 ? { tools: tools2 } : {},
    ...opts.allowedTools?.length ? { allowedTools: [...opts.allowedTools] } : {},
    ...opts.disallowedTools?.length ? { disallowedTools: [...opts.disallowedTools] } : {},
    ...opts.settingSources ? { settingSources: [...opts.settingSources] } : {},
    // Over stdin: on the command line any process could read them. Claude Code older than 2.1.327 can't take them there, and exits.
    settingsDelivery: "initialize",
    ...opts.settings !== void 0 ? { settings: opts.settings } : {},
    // An isolated fork has no tools, and refuses any it reaches for anyway; a
    // guarded fork keeps the caller's tools and guard as they are.
    ...opts.forkSessionId && opts.isolated ? { hooks: { ...opts.hooks, PreToolUse: [DENY_EVERY_TOOL, ...opts.hooks?.PreToolUse ?? []] } } : opts.hooks ? { hooks: opts.hooks } : {},
    ...opts.mcpServers ? { mcpServers: { ...opts.mcpServers } } : {},
    ...opts.strictMcpConfig ? { strictMcpConfig: true } : {},
    ...opts.isolated ? { strictMcpConfig: true, persistSession: false, extraArgs: { "safe-mode": null } } : opts.forkSessionId ? { persistSession: false } : {}
  };
}
function userMessage(prompt, uuid, priority) {
  return {
    type: "user",
    message: { role: "user", content: prompt },
    parent_tool_use_id: null,
    uuid,
    ...priority ? { priority } : {}
  };
}
function toSpawnedProcess(child) {
  if (!child.stdin || !child.stdout) {
    throw new Error("Claude process was spawned without stdio pipes");
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  return {
    stdin,
    stdout,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill(signal) {
      signalProcessTree(child, signal);
      return true;
    },
    on: child.on.bind(child),
    once: child.once.bind(child),
    off: child.off.bind(child)
  };
}
function createInputQueue() {
  const pending = [];
  let ended = false;
  let wake;
  return {
    push(message) {
      pending.push(message);
      wake?.();
    },
    end() {
      ended = true;
      wake?.();
    },
    iterable: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const next = pending.shift();
          if (next) {
            yield next;
            continue;
          }
          if (ended) return;
          await new Promise((resolve11) => {
            wake = resolve11;
          });
          wake = void 0;
        }
      }
    }
  };
}
async function createClaudeSession(opts) {
  validateSessionOptions(opts);
  const env = opts.env ?? process.env;
  const executablePath = resolveExecutable(opts.executablePath ?? "claude", env, { cwd: opts.cwd });
  if (!executablePath) throw new MissingCliError("claude");
  const sessionId = opts.resumeSessionId ?? opts.newSessionId ?? randomUUID();
  const spawnFn = opts.spawnFn ?? nodeSpawn2;
  const queryFn = opts.queryFn ?? sdkQuery;
  const interruptGraceMs = opts.interruptGraceMs ?? CLAUDE_INTERRUPT_GRACE_MS;
  const followUpGraceMs = opts.followUpGraceMs ?? CLAUDE_FOLLOW_UP_GRACE_MS;
  const absorbedFollowUpGraceMs = opts.absorbedFollowUpGraceMs ?? CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS;
  let cliEchoesPromptUuid = false;
  const sessionState = createClaudeSessionState();
  let closed = false;
  let child;
  let childExit;
  let active;
  let stderrTail = "";
  const closeHandlers = /* @__PURE__ */ new Set();
  const input3 = createInputQueue();
  const spawnClaudeCodeProcess = (spawnOptions) => {
    const spawned = spawnCli({
      cli: "claude",
      spawnFn,
      command: spawnOptions.command,
      args: spawnOptions.args,
      cwd: spawnOptions.cwd ?? opts.cwd,
      env: spawnOptions.env
    });
    const exited = createDeferred();
    child = spawned;
    childExit = exited;
    spawned.once("exit", () => exited.resolve());
    const stderr = createChunkDecoder((text3) => {
      stderrTail = (stderrTail + text3).slice(-STDERR_TAIL_CHARS);
      const callbacks = active?.callbacks;
      safeCallback(() => callbacks?.onStderr?.(text3));
    });
    spawned.stderr?.on("data", (chunk) => stderr.push(chunk));
    spawned.stderr?.on("end", () => stderr.flush());
    spawnOptions.signal.addEventListener("abort", () => signalProcessTree(spawned, "SIGKILL"), {
      once: true
    });
    return toSpawnedProcess(spawned);
  };
  const onElicitation = (request, { signal }) => {
    const turn = active;
    const elicitation = claudeElicitationRequest(request);
    if (!turn || !elicitation) return Promise.resolve({ action: "decline" });
    return answerMcpElicitation(turn.callbacks.onMcpElicitation, elicitation, [
      signal,
      turn.elicitations.signal
    ]);
  };
  const options = {
    ...claudeSessionQueryOptions(opts, sessionId, executablePath, spawnClaudeCodeProcess),
    ...opts.isolated ? {} : { onElicitation }
  };
  const runtime = queryFn({ prompt: input3.iterable, options });
  const mcpStatus = createClaudeMcpStatus(runtime, () => active);
  const killTree = () => {
    const current = child;
    const exited = childExit;
    if (!current || !exited || exited.settled) return Promise.resolve();
    return terminateTree((signal) => signalProcessTree(current, signal), exited, { unref: true });
  };
  const interruptionError = (turn) => turn.interruption === "timeout" ? runTimedOut("claude", turn.timeoutMs) : runAborted("claude");
  let closing;
  let closeReason;
  const closeWith = (reason) => {
    if (closing) return closing;
    closed = true;
    closeReason = reason;
    const turn = active;
    active = void 0;
    if (turn) turn.reject(turn.interruption ? interruptionError(turn) : reason);
    for (const handler of closeHandlers) safeCallback(() => handler(reason));
    closeHandlers.clear();
    input3.end();
    try {
      runtime.close();
    } catch {
    }
    closing = killTree();
    return closing;
  };
  const measureContext = async () => {
    if (!runtime.getContextUsage) return void 0;
    try {
      const measured = await raceTimeout(
        [runtime.getContextUsage({ detail: "full" })],
        CONTEXT_MEASURE_TIMEOUT_MS,
        () => new Error("timed out"),
        { unref: true }
      );
      const total = measured.totalTokens;
      if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return void 0;
      const model = sessionState.model ?? measured.model;
      const reported = typeof measured.maxTokens === "number" && measured.maxTokens > 0 ? measured.maxTokens : void 0;
      return tokenUsage(
        { contextTokens: Math.round(total), inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
        model,
        knownContextWindow(sessionState, model) ?? reported
      );
    } catch {
      return void 0;
    }
  };
  const exitError = (cause) => {
    const detail = cause instanceof Error ? cause.message : "Claude process exited";
    const tail = stderrTail.trim();
    return new Error(tail && !detail.includes(tail) ? `${detail}: ${tail}` : detail);
  };
  const settleTurn = (turn) => {
    if (active !== turn || turn.measuring) return;
    const outcome = turn.translator.finish();
    if (!turn.interruption && turn.compact && !outcome.isError && turn.translator.compacted && !outcome.usage) {
      turn.measuring = true;
      void measureContext().then((usage) => {
        if (active !== turn) return;
        turn.measuring = false;
        if (usage) safeCallback(() => turn.callbacks.onUsage?.(usage));
        finishTurn(turn, outcome, usage);
      });
      return;
    }
    finishTurn(turn, outcome);
  };
  const finishTurn = (turn, outcome, measured) => {
    active = void 0;
    if (turn.interruption) {
      turn.reject(interruptionError(turn));
    } else {
      turn.resolve({
        text: outcome.text,
        exitCode: outcome.isError ? 1 : 0,
        ...withoutUndefined({ sessionId: outcome.sessionId, usage: measured ?? outcome.usage })
      });
    }
    if (turn.interruption) {
      void closeWith(new Error("Claude session closed after an interrupted turn"));
      return;
    }
    if (turn.translator.liveTaskIds.size > 0) {
      void closeWith(new Error("Claude left background tasks running at the end of a turn"));
    }
  };
  void (async () => {
    try {
      for await (const message of runtime) {
        const turn = active;
        if (!turn) {
          const type = isRecord(message) ? message.type : void 0;
          if (typeof type === "string" && TURN_MESSAGE_TYPES.has(type)) {
            void closeWith(new Error("Claude produced output outside a turn"));
            return;
          }
          continue;
        }
        if (isRecord(message) && message.type === "system" && message.subtype === "init" && Array.isArray(message.mcp_servers)) {
          mcpStatus.fromInit(message.mcp_servers);
        }
        turn.translator.handle(message);
        if (turn.translator.echoedPromptUuid) cliEchoesPromptUuid = true;
        if (turn.translator.done) {
          settleTurn(turn);
        } else if (turn.translator.awaitingFollowUp) {
          if (turn.followUpTimer) clearTimeout(turn.followUpTimer);
          turn.followUpTimer = setTimeout(
            () => settleTurn(turn),
            turn.translator.followUpMayBeAbsorbed ? absorbedFollowUpGraceMs : followUpGraceMs
          );
        } else if (turn.followUpTimer) {
          clearTimeout(turn.followUpTimer);
          turn.followUpTimer = void 0;
        }
      }
      void closeWith(exitError());
    } catch (error) {
      void closeWith(exitError(error));
    }
  })();
  const startTurn = (turnOptions, compact) => {
    if (closed) return Promise.reject(closeReason ?? new Error("Claude session is closed"));
    if (active) return Promise.reject(new Error("Claude session already has an active turn"));
    const { prompt, signal, timeoutMs, ...callbacks } = turnOptions;
    if (signal?.aborted) return Promise.reject(runAborted("claude"));
    return new Promise((resolve11, reject) => {
      let timeoutTimer;
      let graceTimer;
      const cleanup = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (graceTimer) clearTimeout(graceTimer);
        if (turn.followUpTimer) clearTimeout(turn.followUpTimer);
        signal?.removeEventListener("abort", onAbort);
        mcpStatus.stopPoll();
        turn.elicitations.abort();
      };
      const promptUuid = randomUUID();
      const turn = {
        compact,
        measuring: false,
        translator: createClaudeTurnTranslator(callbacks, {
          promptUuid,
          cliEchoesPromptUuid,
          session: sessionState,
          compact
        }),
        callbacks,
        interruption: null,
        timeoutMs,
        followUpTimer: void 0,
        elicitations: new AbortController(),
        mcpPollDeadline: Date.now() + MCP_STATUS_POLL_LIMIT_MS,
        resolve: (result) => {
          cleanup();
          resolve11(result);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        }
      };
      const interrupt = (kind) => {
        if (active !== turn || turn.interruption) return;
        turn.interruption = kind;
        if (turn.measuring) {
          active = void 0;
          turn.reject(interruptionError(turn));
          return;
        }
        runtime.interrupt().catch(() => {
        });
        if (turn.translator.resultSeen) {
          void closeWith(new Error("Claude session closed after an interrupted turn"));
          return;
        }
        graceTimer = setTimeout(() => {
          if (active === turn) void closeWith(new Error("Claude did not stop after an interrupt"));
        }, interruptGraceMs);
      };
      const onAbort = () => interrupt("abort");
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== void 0) {
        timeoutTimer = setTimeout(() => interrupt("timeout"), timeoutMs);
      }
      active = turn;
      input3.push(userMessage(prompt, promptUuid));
      mcpStatus.turnStarted();
    });
  };
  return {
    sessionId,
    cwd: opts.cwd,
    get closed() {
      return closed;
    },
    runTurn(turnOptions) {
      return startTurn(turnOptions, false);
    },
    compact({ instructions, ...turnOptions }) {
      const focus = instructions?.trim();
      return startTurn({ ...turnOptions, prompt: focus ? `/compact ${focus}` : "/compact" }, true);
    },
    steer({ prompt }) {
      if (closed) return Promise.reject(new SteerRejectedError("Claude session is closed"));
      const turn = active;
      if (!turn) return Promise.reject(new SteerRejectedError("Claude session has no active turn"));
      if (turn.interruption) {
        return Promise.reject(new SteerRejectedError("Claude turn is being interrupted"));
      }
      if (turn.compact) {
        return Promise.reject(new SteerRejectedError("Claude is compacting the conversation"));
      }
      if (turn.translator.resultSeen) {
        return Promise.reject(new SteerRejectedError("Claude turn is already finishing"));
      }
      const uuid = randomUUID();
      turn.translator.expectUserMessage(uuid);
      input3.push(userMessage(prompt, uuid, "next"));
      return Promise.resolve();
    },
    onClose(handler) {
      if (closed) {
        safeCallback(() => handler(closeReason ?? new Error("Claude session is closed")));
        return () => {
        };
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close() {
      return closeWith(new Error("Claude session closed"));
    }
  };
}

// src/run-claude.ts
async function runClaude(opts) {
  const {
    prompt,
    signal,
    timeoutMs,
    cwd,
    executablePath,
    env,
    spawnFn,
    queryFn,
    model,
    effort,
    appendSystemPrompt,
    permissionMode,
    disallowedTools,
    tools: tools2,
    allowedTools,
    settingSources,
    settings,
    hooks,
    strictMcpConfig,
    newSessionId,
    resumeSessionId,
    isolated,
    forkSessionId,
    ...callbacks
  } = opts;
  if (signal?.aborted) throw runAborted("claude");
  const session = await createClaudeSession(withoutUndefined({
    cwd,
    executablePath,
    env,
    spawnFn,
    queryFn,
    model,
    effort,
    appendSystemPrompt,
    permissionMode,
    disallowedTools,
    tools: tools2,
    allowedTools,
    settingSources,
    settings,
    hooks,
    strictMcpConfig,
    newSessionId,
    resumeSessionId,
    isolated,
    forkSessionId
  }));
  try {
    return await session.runTurn({
      prompt,
      ...withoutUndefined({ signal, timeoutMs }),
      ...callbacks
    });
  } finally {
    await session.close();
  }
}

// src/fork.ts
import { deleteSession, forkSession } from "@anthropic-ai/claude-agent-sdk";

// src/codex-client.ts
import { spawn as nodeSpawn3 } from "node:child_process";

// package.json
var version = "0.11.0";

// src/jsonrpc-process.ts
var DEFAULT_REQUEST_TIMEOUT_MS = 1e4;
function rpcError(value, fallback) {
  if (!isRecord(value)) return new Error(fallback);
  const message = typeof value.message === "string" ? value.message : fallback;
  const error = new Error(message);
  if (value.code !== void 0) error.code = value.code;
  if (value.data !== void 0) error.data = value.data;
  return error;
}
function startJsonRpcProcess(options) {
  const { label } = options;
  const child = spawnCli({
    cli: options.cli,
    spawnFn: options.spawnFn,
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env
  });
  const pending = /* @__PURE__ */ new Map();
  const notificationHandlers = /* @__PURE__ */ new Set();
  let serverRequestRegistration;
  const stderrHandlers = /* @__PURE__ */ new Set();
  const nonJsonHandlers = /* @__PURE__ */ new Set();
  const closeHandlers = /* @__PURE__ */ new Set();
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let nextId = 1;
  let closed = false;
  let closeError;
  let terminationRequested = false;
  let stderr = "";
  const whenExited = createDeferred();
  const send = (message) => {
    if (closed) return;
    const framed = options.jsonrpcField ? { jsonrpc: "2.0", ...message } : message;
    child.stdin?.write(`${JSON.stringify(framed)}
`);
  };
  const rejectPending = (error) => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  };
  const fail = (error) => {
    if (closed) return;
    closed = true;
    closeError = error;
    rejectPending(error);
    for (const handler of closeHandlers) safeCallback(() => handler(error));
  };
  const respondToServerRequest = async (message) => {
    const id = message.id;
    const method = message.method;
    if (typeof id !== "number" && typeof id !== "string" || typeof method !== "string") return;
    const handler = serverRequestRegistration?.handler;
    if (!handler) {
      send({
        id,
        error: { code: -32601, message: `Unsupported server request: ${method}` }
      });
      return;
    }
    try {
      const result = await handler({ id, method, params: message.params });
      send({ id, result: result ?? null });
    } catch (error) {
      if (error instanceof UnsupportedServerRequestError) {
        send({ id, error: { code: -32601, message: error.message } });
        return;
      }
      send({
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : "Server request handler failed"
        }
      });
    }
  };
  const handleLine = (line2) => {
    let message;
    try {
      message = JSON.parse(line2);
    } catch {
      if (line2.trim()) for (const handler of nonJsonHandlers) safeCallback(() => handler(line2));
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.method === "string" && message.id !== void 0) {
      void respondToServerRequest(message);
      return;
    }
    if (typeof message.method === "string") {
      for (const handler of notificationHandlers) {
        safeCallback(() => handler(message.method, message.params));
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error !== void 0) {
      request.reject(rpcError(message.error, `${label} request failed`));
    } else {
      request.resolve(message.result);
    }
  };
  const splitter = createLineSplitter(handleLine);
  child.stdout?.on("data", (chunk) => splitter.push(chunk));
  const stderrDecoder = createChunkDecoder((text3) => {
    stderr = (stderr + text3).slice(-4e3);
    for (const handler of stderrHandlers) safeCallback(() => handler(text3));
  });
  child.stderr?.on("data", (chunk) => stderrDecoder.push(chunk));
  child.stdin?.on("error", (error) => fail(error));
  child.stdout?.on("error", (error) => fail(error));
  child.stderr?.on("error", (error) => fail(error));
  child.on("error", (error) => {
    fail(isMissingExecutable(error) ? new MissingCliError(options.cli) : error);
  });
  child.on("close", (code) => {
    whenExited.resolve();
    splitter.flush();
    stderrDecoder.flush();
    const detail = stderr.trim();
    fail(new Error(
      `${label} exited${code === null ? "" : ` with code ${code}`}${detail ? `: ${detail}` : ""}`
    ));
  });
  const client = {
    request(method, params = {}, requestTimeoutMs) {
      if (closed) return Promise.reject(new Error(`${label} is closed`));
      const id = nextId++;
      return new Promise((resolve11, reject) => {
        const limit = requestTimeoutMs === void 0 ? timeoutMs : requestTimeoutMs;
        const timer = limit === null ? void 0 : setTimeout(() => {
          pending.delete(id);
          reject(new TimeoutError(`${label} request timed out: ${method}`));
        }, limit);
        pending.set(id, { resolve: resolve11, reject, timer });
        send({ id, method, params });
      });
    },
    notify(method, params) {
      send({ method, params: params ?? {} });
    },
    onNotification(handler) {
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onServerRequest(handler) {
      if (serverRequestRegistration) {
        throw new Error(
          `${label} client already has a server request handler \u2014 remove it first`
        );
      }
      const registration = { handler };
      serverRequestRegistration = registration;
      return () => {
        if (serverRequestRegistration === registration) serverRequestRegistration = void 0;
      };
    },
    onStderr(handler) {
      stderrHandlers.add(handler);
      return () => stderrHandlers.delete(handler);
    },
    onStdoutNonJson(handler) {
      nonJsonHandlers.add(handler);
      return () => nonJsonHandlers.delete(handler);
    },
    onClose(handler) {
      if (closed) {
        safeCallback(() => handler(closeError ?? new Error(`${label} is closed`)));
        return () => {
        };
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close() {
      if (terminationRequested || whenExited.settled) return;
      terminationRequested = true;
      if (!closed) fail(new Error(`${label} was closed`));
      void terminateTree((signal) => signalProcessTree(child, signal), whenExited, { unref: true }).then(whenExited.resolve);
    }
  };
  return { client, whenExited: whenExited.promise };
}

// src/codex-client.ts
var CLIENT_INFO = {
  name: "agent_cli_runner",
  title: "Agent CLI Runner",
  version
};
async function startCodexAppServer(options) {
  const { client, whenExited } = startJsonRpcProcess({
    cli: "codex",
    label: "Codex app-server",
    spawnFn: options.spawnFn ?? nodeSpawn3,
    command: options.executablePath ?? "codex",
    args: ["app-server", "--stdio"],
    cwd: options.cwd,
    env: childEnv("codex", options.env ?? process.env),
    ...options.requestTimeoutMs !== void 0 ? { requestTimeoutMs: options.requestTimeoutMs } : {}
  });
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (options.signal?.aborted) throw new AbortError();
    await client.request("initialize", {
      clientInfo: CLIENT_INFO,
      capabilities: {
        experimentalApi: true,
        ...options.extensions ? { extensions: options.extensions } : {}
      }
    });
    client.notify("initialized", {});
    return { client, whenExited };
  } catch (error) {
    client.close();
    throw options.signal?.aborted ? new AbortError() : error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
async function createCodexAppServerClient(options) {
  return (await startCodexAppServer(options)).client;
}

// src/codex-items.ts
function record(value) {
  return isRecord(value) ? value : void 0;
}
function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : void 0;
}
function property(item, camel, snake) {
  return item[camel] ?? item[snake];
}
function itemType(item) {
  return text(item.type);
}
function webAction(item) {
  return record(item.action);
}
function webActionType(item) {
  const type = text(webAction(item)?.type);
  if (type === "openPage") return "open_page";
  if (type === "findInPage") return "find_in_page";
  return type;
}
function isWebItem(item) {
  const type = itemType(item);
  return type === "webSearch" || type === "web_search";
}
function webUrl(item) {
  return text(webAction(item)?.url) ?? text(item.url);
}
function toolName(item) {
  switch (itemType(item)) {
    case "commandExecution":
    case "command_execution":
      return "Bash";
    case "fileChange":
    case "file_change":
      return "Edit";
    case "mcpToolCall":
    case "mcp_tool_call": {
      const tool = text(item.tool);
      const server = text(item.server);
      return tool && server ? `mcp__${server}__${tool}` : tool ?? "MCP";
    }
    case "dynamicToolCall":
      return text(item.tool) ?? "Tool";
    case "webSearch":
    case "web_search":
      return webActionType(item) === "open_page" || webActionType(item) === "find_in_page" || webActionType(item) === "other" ? "WebFetch" : "WebSearch";
    default:
      return null;
  }
}
function webSearchQuery(item) {
  const direct = normalizeSummary(item.query);
  if (direct) return direct;
  const action = record(item.action);
  const query = normalizeSummary(action?.query);
  if (query) return query;
  if (!Array.isArray(action?.queries)) return void 0;
  for (const candidate of action.queries) {
    const normalized = normalizeSummary(candidate);
    if (normalized) return normalized;
  }
  return void 0;
}
function toolInput(item) {
  const type = itemType(item);
  if (type !== "webSearch" && type !== "web_search") return item;
  const action = webAction(item);
  const actionType = webActionType(item);
  const url = webUrl(item);
  if ((actionType === "open_page" || actionType === "other") && url) {
    const input3 = { ...item, url };
    delete input3.query;
    return input3;
  }
  const pattern = text(action?.pattern) ?? text(item.pattern);
  if (actionType === "find_in_page" && (url || pattern)) {
    const input3 = {
      ...item,
      ...url ? { url } : {},
      ...pattern ? { prompt: `Find ${pattern} in page` } : {}
    };
    delete input3.query;
    return input3;
  }
  const query = webSearchQuery(item);
  return query ? { ...item, query } : item;
}
function summarizeTool(item) {
  switch (itemType(item)) {
    case "commandExecution":
    case "command_execution":
      return normalizeSummary(item.command);
    case "webSearch":
    case "web_search": {
      const action = webAction(item);
      const actionType = webActionType(item);
      const url = webUrl(item);
      if (actionType === "open_page") return url ?? webSearchQuery(item);
      if (actionType === "find_in_page") {
        const pattern = text(action?.pattern) ?? text(item.pattern);
        if (pattern && url) return `${pattern} \xB7 ${url}`;
        return pattern ?? url ?? webSearchQuery(item);
      }
      if (actionType === "other") return url ?? webSearchQuery(item);
      return webSearchQuery(item);
    }
    case "fileChange":
    case "file_change": {
      if (!Array.isArray(item.changes)) return void 0;
      const paths = item.changes.flatMap((change) => {
        const path = normalizeSummary(record(change)?.path);
        return path ? [path] : [];
      });
      if (paths.length === 1) return paths[0];
      return paths.length > 1 ? `${paths.length} files` : void 0;
    }
    default:
      return void 0;
  }
}
function firstHttpUrl(value) {
  if (!value) return void 0;
  const start = value.search(/https?:\/\//u);
  if (start < 0) return void 0;
  let end = start;
  let parenthesisDepth = 0;
  while (end < value.length) {
    const character = value[end];
    if (!character || /[\s<>"'\]]/u.test(character)) break;
    if (character === "(") {
      parenthesisDepth += 1;
    } else if (character === ")") {
      if (parenthesisDepth === 0) break;
      parenthesisDepth -= 1;
    }
    end += 1;
  }
  return value.slice(start, end).replace(/[.,;:]$/u, "") || void 0;
}
function rawResponseOutputText(item) {
  if (typeof item.output === "string") return text(item.output);
  if (!Array.isArray(item.output)) return void 0;
  const parts = item.output.flatMap((part) => {
    const value = text(record(part)?.text);
    return value ? [value] : [];
  });
  return parts.length > 0 ? parts.join("\n") : void 0;
}
function rawWebOutputUrl(item) {
  const output = rawResponseOutputText(item);
  if (!output) return void 0;
  for (const line2 of output.split("\n")) {
    const headerStart = line2.search(/\(\s*https?:\/\//u);
    if (headerStart < 0 || !line2.trimEnd().endsWith(")")) continue;
    const url = firstHttpUrl(line2.slice(headerStart + 1));
    if (url) return url;
  }
  return void 0;
}
function singleRawWebCall(item) {
  if (itemType(item) !== "custom_tool_call" || text(item.name) !== "exec") return void 0;
  const input3 = text(item.input);
  const callId = text(item.call_id) ?? text(item.callId);
  if (!input3 || !callId) return void 0;
  if (!/^\s*(?:(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*)?await\s+tools\.web__run\s*\(/u.test(input3)) {
    return void 0;
  }
  const matches = input3.match(/tools\.web__run\s*\(/gu);
  if (matches?.length !== 1) return void 0;
  const inputUrl = firstHttpUrl(input3);
  return { callId, ...inputUrl ? { inputUrl } : {} };
}
function withWebUrl(item, url) {
  if (!url || webUrl(item)) return item;
  return { ...item, url };
}
function planItems(value) {
  return toPlanItems(value, (step) => planItem(step.step ?? step.text, step.status));
}
function planToolInfo(params, turnId) {
  const items = planItems(params.plan);
  if (!items) return void 0;
  return planToolUse(`${turnId}:plan`, items, params);
}
function backgroundStatus(value) {
  switch (value) {
    case "pending":
    case "pendingInit":
    case "pending_init":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "errored":
    case "notFound":
    case "not_found":
      return "failed";
    case "interrupted":
    case "shutdown":
      return "interrupted";
    default:
      return void 0;
  }
}
function toUsage(params, threadId, turnId, model, fallbackWindow) {
  if (params.threadId !== threadId || params.turnId !== turnId) return void 0;
  const reported = record(params.tokenUsage);
  const last = record(reported?.last);
  if (!last) return void 0;
  if (toTokenCount(last.totalTokens) <= 0) return void 0;
  const input3 = toTokenCount(last.inputTokens);
  return codexTokenUsage({
    // Input side only (cached included), per the TokenUsage contract — not
    // last.totalTokens, which also counts output. Matches the Claude and
    // isolated-exec paths. A compaction sends no request: Codex reports its
    // estimate of the compacted history as a total with no input behind it.
    contextTokens: input3 > 0 ? input3 : toTokenCount(last.totalTokens),
    input: input3,
    cached: toTokenCount(last.cachedInputTokens),
    output: toTokenCount(last.outputTokens)
  }, model, toContextWindow(reported?.modelContextWindow) ?? fallbackWindow);
}
function codexTokenUsage(counts, model, contextWindow) {
  return tokenUsage({
    contextTokens: counts.contextTokens,
    inputTokens: Math.max(0, counts.input - counts.cached),
    cachedInputTokens: counts.cached,
    outputTokens: counts.output
  }, model, contextWindow);
}
function threadIdFrom(value) {
  return text(record(record(value)?.thread)?.id);
}
function turnIdFrom(value) {
  return text(record(record(value)?.turn)?.id);
}
function turnStatus(value) {
  return text(record(record(value)?.turn)?.status);
}
function codexMcpStatus(params) {
  const name = text(params.name);
  if (!name) return void 0;
  const error = text(params.error);
  const failed = (status2) => ({
    name,
    status: status2,
    ...error ? { error } : {}
  });
  switch (params.status) {
    case "starting":
      return { name, status: "connecting" };
    case "ready":
      return { name, status: "connected" };
    case "failed":
      return failed(params.failureReason === "reauthenticationRequired" ? "needs-auth" : "failed");
    case "cancelled":
      return failed("failed");
    default:
      return void 0;
  }
}
function codexElicitationRequest(params) {
  const serverName = text(params.serverName);
  const message = typeof params.message === "string" ? params.message : void 0;
  if (!serverName || message === void 0) return void 0;
  if (params.mode === "form") {
    const requestedSchema = record(params.requestedSchema);
    return requestedSchema ? { serverName, message, mode: "form", requestedSchema } : void 0;
  }
  if (params.mode === "url") {
    const url = text(params.url);
    return url ? { serverName, message, mode: "url", url } : void 0;
  }
  return void 0;
}
function createWebToolTracker(emit) {
  const pendingWebTools = /* @__PURE__ */ new Map();
  const rawWebCalls = /* @__PURE__ */ new Map();
  const unassignedRawWebCalls = [];
  const assignRawWebCall = (id, pending) => {
    if (pending.rawCallId) return;
    for (let index = unassignedRawWebCalls.length - 1; index >= 0; index -= 1) {
      const call2 = rawWebCalls.get(unassignedRawWebCalls[index]);
      if (!call2 || call2.webItemId) unassignedRawWebCalls.splice(index, 1);
    }
    if (unassignedRawWebCalls.length !== 1) return;
    const callId = unassignedRawWebCalls.shift();
    if (!callId) return;
    const call = rawWebCalls.get(callId);
    if (!call) return;
    call.webItemId = id;
    pending.rawCallId = callId;
  };
  const emitPendingWebTool = (id, force) => {
    const pending = pendingWebTools.get(id);
    if (!pending) return;
    const rawCall = pending.rawCallId ? rawWebCalls.get(pending.rawCallId) : void 0;
    const item = withWebUrl(pending.item, rawCall?.inputUrl ?? rawCall?.outputUrl);
    const needsUrl = toolName(item) === "WebFetch" && !webUrl(item);
    if (!force && needsUrl && rawCall && !rawCall.outputCompleted) return;
    emit.toolUse(id, item);
    if (pending.completed) emit.toolResult(id, item);
    if (pending.completed || force) pendingWebTools.delete(id);
  };
  return {
    onWebItem(item, completed) {
      const id = text(item.id) ?? `${itemType(item)}:web`;
      const pending = pendingWebTools.get(id) ?? {
        item,
        completed: false
      };
      pending.item = item;
      pending.completed = completed;
      assignRawWebCall(id, pending);
      pendingWebTools.set(id, pending);
      if (pending.completed) emitPendingWebTool(id, false);
    },
    onRawResponseItem(item) {
      const rawCall = singleRawWebCall(item);
      if (rawCall) {
        rawWebCalls.set(rawCall.callId, {
          ...rawCall,
          outputCompleted: false
        });
        unassignedRawWebCalls.push(rawCall.callId);
        return;
      }
      if (itemType(item) !== "custom_tool_call_output") return;
      const callId = text(item.call_id) ?? text(item.callId);
      if (!callId) return;
      const call = rawWebCalls.get(callId);
      if (!call) return;
      call.outputCompleted = true;
      const outputUrl = rawWebOutputUrl(item);
      if (outputUrl) call.outputUrl = outputUrl;
      if (call.webItemId) {
        emitPendingWebTool(call.webItemId, false);
      }
    },
    flush() {
      for (const id of [...pendingWebTools.keys()]) emitPendingWebTool(id, true);
    }
  };
}
function createCodexAgentTracker(onUpdate) {
  const backgroundAgents = /* @__PURE__ */ new Map();
  return {
    update(item, occurredAt) {
      const type = itemType(item);
      if (type !== "collabAgentToolCall" && type !== "collab_tool_call") return;
      const tool = text(item.tool);
      const isSpawn = tool === "spawnAgent" || tool === "spawn_agent";
      const states = record(property(item, "agentsStates", "agents_states")) ?? {};
      const rawReceiverIds = property(item, "receiverThreadIds", "receiver_thread_ids");
      const receiverIds = Array.isArray(rawReceiverIds) ? rawReceiverIds.filter((id) => typeof id === "string") : [];
      for (const id of /* @__PURE__ */ new Set([...receiverIds, ...Object.keys(states)])) {
        const current = backgroundAgents.get(id);
        if (!current && !isSpawn) continue;
        const state = record(states[id]);
        const status2 = backgroundStatus(state?.status) ?? current?.status ?? "pending";
        const message = text(state?.message);
        const itemId = text(item.id);
        const description = current?.description ?? text(item.prompt);
        const agent = {
          ...current ?? {
            id,
            provider: "codex",
            startedAt: occurredAt
          },
          ...!current?.parentToolCallId && itemId ? { parentToolCallId: itemId } : {},
          ...description ? { description } : {},
          status: status2,
          ...message && status2 === "failed" ? { error: message } : {},
          ...message && status2 !== "failed" ? { summary: message } : {},
          updatedAt: occurredAt,
          ...isTerminalAgentStatus(status2) ? { endedAt: current?.endedAt ?? occurredAt } : {}
        };
        if (status2 === "failed") delete agent.summary;
        else delete agent.error;
        backgroundAgents.set(id, agent);
        onUpdate(agent);
      }
    }
  };
}

// src/fork.ts
var DEFAULT_FORK_TIMEOUT_MS = 6e4;
async function forkClaudeSession(sessionId, options) {
  const { sessionId: forked } = await forkSession(sessionId, { dir: options.cwd });
  return forked;
}
async function deleteClaudeSession(sessionId, options) {
  await deleteSession(sessionId, { dir: options.cwd });
}
async function forkCodexThread(options) {
  const signal = options.signal;
  if (signal?.aborted) throw new AbortError();
  const timeoutMs = options.timeoutMs ?? DEFAULT_FORK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const client = await createCodexAppServerClient({
    cwd: options.cwd,
    requestTimeoutMs: timeoutMs,
    ...withoutUndefined({
      executablePath: options.executablePath || void 0,
      env: options.env,
      spawnFn: options.spawnFn,
      signal
    })
  });
  const abort = () => client.close();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) throw new AbortError();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new TimeoutError("Codex fork timed out while the app-server started");
    const forked = await client.request(
      "thread/fork",
      { threadId: options.threadId, cwd: options.cwd, ephemeral: false },
      remaining
    );
    const id = threadIdFrom(forked);
    if (!id) throw new Error("Codex answered the fork without a thread id");
    return id;
  } catch (error) {
    if (signal?.aborted) throw new AbortError();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    client.close();
  }
}

// src/agy-session.ts
import { lstat as lstat2, mkdtemp, readdir as readdir3, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as join3 } from "node:path";

// src/acp-config.ts
import { readFile, stat } from "node:fs/promises";
import { extname as extname2 } from "node:path";
function hasCapability(capabilities, group, name) {
  const section = capabilities[group];
  return isRecord(section) && (section[name] === true || isRecord(section[name]));
}
function parseConfigOptions(value) {
  if (!Array.isArray(value)) return void 0;
  return value.filter(isRecord).flatMap((option) => {
    if (typeof option.id !== "string") return [];
    const choices = Array.isArray(option.options) ? option.options.filter(isRecord).flatMap((entry) => Array.isArray(entry.options) ? entry.options.filter(isRecord) : [entry]) : [];
    const values = choices.flatMap((choice) => typeof choice.value === "string" ? [{ value: choice.value, ...typeof choice.name === "string" ? { name: choice.name } : {} }] : []);
    return [{
      id: option.id,
      ...typeof option.category === "string" ? { category: option.category } : {},
      ...typeof option.currentValue === "string" ? { currentValue: option.currentValue } : {},
      values
    }];
  });
}
function findOption(options, category) {
  return options.find((option) => option.category === category) ?? options.find((option) => option.id === category);
}
function acpMcpServers(servers) {
  const pairs = (record2) => Object.entries(record2 ?? {}).map(([name, value]) => ({ name, value }));
  return servers.map((server) => {
    if ("url" in server) {
      return { type: server.type, name: server.name, url: server.url, headers: pairs(server.headers) };
    }
    return { name: server.name, command: server.command, args: server.args ?? [], env: pairs(server.env) };
  });
}
var MAX_IMAGE_BYTES = 10 * 1024 * 1024;
var IMAGE_TYPES = {
  ".bmp": "image/bmp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp"
};
async function imageBlock(path, fail) {
  const mimeType = IMAGE_TYPES[extname2(path).toLowerCase()];
  if (!mimeType) throw fail(`Images must be bmp, jpeg, png or webp, not ${path}`, "unsupported_image");
  const info = await stat(path);
  if (!info.isFile()) throw fail(`Image ${path} is not a file`, "unsupported_image");
  if (info.size > MAX_IMAGE_BYTES) throw fail(`Image ${path} is larger than 10 MiB`, "image_too_large");
  return { type: "image", mimeType, data: (await readFile(path)).toString("base64") };
}
async function discoverAcpModels(client, sessionId, configOptions, options) {
  const modelOption = findOption(parseConfigOptions(configOptions) ?? [], "model");
  if (!modelOption) throw options.fail("The agent offered no model option");
  const current = modelOption.currentValue;
  const models = [];
  for (const choice of modelOption.values) {
    const base = { id: choice.value, label: choice.name ?? choice.value, isCurrent: choice.value === current };
    let response;
    try {
      response = await client.request("session/set_config_option", {
        sessionId,
        configId: modelOption.id,
        value: choice.value
      });
    } catch (error) {
      const refused = error instanceof Error && typeof error.code === "number";
      if (!options.skipFailedModels || !refused) throw error;
      models.push({ ...base, efforts: [] });
      continue;
    }
    const thought = findOption(parseConfigOptions(isRecord(response) ? response.configOptions : void 0) ?? [], "thought_level");
    models.push({
      id: base.id,
      label: base.label,
      efforts: thought?.values.map((level) => level.value) ?? [],
      ...thought?.currentValue ? { defaultEffort: thought.currentValue } : {},
      isCurrent: base.isCurrent
    });
  }
  return models;
}

// src/acp-items.ts
function text2(value) {
  return typeof value === "string" ? value : void 0;
}
function acpChunkText(update) {
  const content = isRecord(update.content) ? update.content : void 0;
  return typeof content?.text === "string" ? content.text : "";
}
function mergeAcpToolCall(previous, update) {
  const toolCallId = text2(update.toolCallId) ?? previous?.toolCallId;
  if (!toolCallId) return void 0;
  const next = { ...previous, toolCallId };
  const name = text2(update.name);
  if (name) next.name = name;
  const kind = text2(update.kind);
  if (kind) next.kind = kind;
  const title = text2(update.title);
  if (title) next.title = title;
  const status2 = text2(update.status);
  if (status2) next.status = status2;
  if (isRecord(update.rawInput)) next.rawInput = update.rawInput;
  if (isRecord(update.args)) next.args = update.args;
  if (update.rawOutput !== void 0 && update.rawOutput !== null) next.rawOutput = update.rawOutput;
  if (update.content !== void 0 && update.content !== null) next.content = update.content;
  if (Array.isArray(update.locations)) next.locations = update.locations.filter(isRecord);
  if (isRecord(update._meta)) next.meta = update._meta;
  return next;
}
function isTerminalToolStatus(status2) {
  return status2 === "completed" || status2 === "failed";
}
function acpToolResult(call, exitCode3, { preferContent = false } = {}) {
  if (!isTerminalToolStatus(call.status)) return void 0;
  const isError = call.status === "failed" || exitCode3 !== void 0 && exitCode3 !== 0;
  return {
    callId: call.toolCallId,
    content: preferContent ? call.content ?? call.rawOutput : call.rawOutput ?? call.content,
    ...isError ? { isError: true } : {},
    ...call.rawOutput !== void 0 ? { structured: call.rawOutput } : {}
  };
}
function acpPlanToolUse(sessionId, update) {
  const planItems2 = toPlanItems(update.entries, (entry) => planItem(entry.content, entry.status));
  if (!planItems2) return void 0;
  return planToolUse(`${sessionId}:plan`, planItems2, { entries: update.entries });
}
function acpUsage(update, model) {
  const size = typeof update.size === "number" && update.size > 0 ? Math.round(update.size) : void 0;
  return tokenUsage(
    { contextTokens: toTokenCount(update.used), inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    model,
    size
  );
}
function acpFinalUsage(last, usage, model, { addThoughtTokens = false } = {}) {
  if (!isRecord(usage)) return last;
  const thought = addThoughtTokens ? toTokenCount(usage.thoughtTokens) : 0;
  return tokenUsage(
    {
      contextTokens: last?.contextTokens ?? 0,
      inputTokens: toTokenCount(usage.inputTokens),
      cachedInputTokens: toTokenCount(usage.cachedReadTokens),
      outputTokens: toTokenCount(usage.outputTokens) + thought
    },
    last?.model ?? model,
    last?.contextWindow
  );
}
function pickPermissionOption(options, kind) {
  const find = (wanted) => options.find((option) => option.kind === wanted)?.optionId;
  const fallback = kind === "allow_always" ? "allow_once" : kind === "reject_always" ? "reject_once" : void 0;
  return find(kind) ?? (fallback ? find(fallback) : void 0);
}
function permissionOptions(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option) => {
    if (!isRecord(option) || typeof option.optionId !== "string") return [];
    return [{
      optionId: option.optionId,
      ...typeof option.name === "string" ? { name: option.name } : {},
      ...typeof option.kind === "string" ? { kind: option.kind } : {}
    }];
  });
}
function mcpToolName(server, tool) {
  const part = (value) => typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) && !value.includes("__");
  return part(server) && part(tool) && !server.endsWith("_") && !tool.startsWith("_") ? `mcp__${server}__${tool}` : void 0;
}
function acpPaths(call, extra = []) {
  const paths = [...(call.locations ?? []).map((location) => location.path), ...extra];
  return [...new Set(paths.filter((path) => typeof path === "string" && !!path.trim()))];
}

// src/acp-permission.ts
var ACP_CANCELLED = { outcome: { outcome: "cancelled" } };
function acpSelected(optionId) {
  return { outcome: { outcome: "selected", optionId } };
}
function acpRejected(kind, choices) {
  if (kind === "question") return ACP_CANCELLED;
  const id = pickPermissionOption(choices, "reject_once");
  return id ? acpSelected(id) : ACP_CANCELLED;
}
async function askAcpPermission(input3) {
  const { kind, choices, callback } = input3;
  if (input3.ended.aborted) return ACP_CANCELLED;
  if (!callback) return acpRejected(kind, choices);
  const answered = new AbortController();
  const fire = () => answered.abort();
  input3.ended.addEventListener("abort", fire, { once: true });
  try {
    const answer = await new Promise((resolve11) => {
      answered.signal.addEventListener("abort", () => resolve11(void 0), { once: true });
      if (input3.ended.aborted) {
        resolve11(void 0);
        return;
      }
      Promise.resolve().then(() => callback({
        kind,
        toolCall: input3.toolCall,
        options: choices.map((choice) => ({ id: choice.optionId, name: choice.name ?? choice.optionId, kind: choice.kind ?? "" })),
        ...input3.paths ? { paths: input3.paths } : {}
      }, { signal: answered.signal })).then((value) => resolve11(value), () => resolve11(void 0));
    });
    if (answered.signal.aborted) return ACP_CANCELLED;
    if (answer === void 0) return acpRejected(kind, choices);
    if (answer === "cancel") return ACP_CANCELLED;
    return choices.some((choice) => choice.optionId === answer) ? acpSelected(answer) : ACP_CANCELLED;
  } finally {
    input3.ended.removeEventListener("abort", fire);
  }
}

// src/agy-client.ts
import { spawn as nodeSpawn4 } from "node:child_process";

// src/agy-paths.ts
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
var AGY_DEFAULT_APP_DATA_DIR = "antigravity-cli";
function agyGeminiDir(options) {
  if (options.geminiDir) return options.geminiDir;
  const { env } = options;
  if (env.GEMINI_HOME) return env.GEMINI_HOME;
  return join(env.HOME ?? env.USERPROFILE ?? homedir(), ".gemini");
}
function agyDataRoot(options) {
  return join(agyGeminiDir(options), options.appDataDir ?? AGY_DEFAULT_APP_DATA_DIR);
}
function isAgyId(id) {
  return /^[\w-]+$/.test(id);
}
var SAFE_SEGMENT = /^[\w.-]+$/;
async function literalPath(root, segments) {
  let path = root;
  for (const segment of segments) {
    if (!SAFE_SEGMENT.test(segment) || segment === "." || segment === "..") return void 0;
    path = join(path, segment);
    try {
      if ((await lstat(path)).isSymbolicLink()) return void 0;
    } catch {
      return void 0;
    }
  }
  return path;
}

// src/agy-client.ts
var INITIALIZE_TIMEOUT_MS = 9e4;
var AUTHENTICATE_TIMEOUT_MS = 3e4;
var MIN_AGY_VERSION = [1, 5, 0];
var AUTH_LINK_PREFIX = "Open the following link to authenticate the ACP server: ";
var NO_BROWSER_PREFIX = "No browser is available here";
var BROWSER_MARKER = "__AGENT_CLI_RUNNER_AGY_AUTH_URL__";
var SIGN_IN_MESSAGE = "agy needs you to sign in: run `agy` or `agy acp --login`";
var CLIENT_INFO2 = { name: "agent-cli-runner", title: "Agent CLI Runner", version };
var BROWSER_HELPER_SOURCE = `process.stderr.on("error",()=>process.exit(0)).write("${BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",()=>process.exit(0))`;
function quoteBrowserArgument(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
function agyBrowserCommand(execPath = process.execPath) {
  const helper = process.platform === "win32" ? execPath.replaceAll("\\", "/") : execPath;
  const command = [helper, "-e", BROWSER_HELPER_SOURCE, "--", "%s"].map(quoteBrowserArgument).join(" ");
  const separator = process.platform === "win32" ? ";" : ":";
  if (command.includes(separator) || /[\r\n\0]/.test(helper) || helper.includes("%s")) return void 0;
  return command;
}
function agyAcpLaunch(options) {
  const args = ["acp"];
  if (options.geminiDir) args.push("--gemini-dir", options.geminiDir);
  if (options.appDataDir) args.push("--app-data-dir", options.appDataDir);
  if (options.skipPermissions) args.push("--dangerously-skip-permissions");
  const env = childEnv("agy", options.env ?? process.env);
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "1";
  env.SSH_CONNECTION ||= "127.0.0.1 0 127.0.0.1 22";
  if (options.geminiDir) env.GEMINI_HOME = options.geminiDir;
  const browser = agyBrowserCommand();
  if (browser) env.BROWSER = browser;
  return { args, env };
}
function agyAuthLink(line2) {
  const trimmed = line2.trim();
  if (trimmed.startsWith(AUTH_LINK_PREFIX)) return trimmed.slice(AUTH_LINK_PREFIX.length).trim() || void 0;
  const marker = trimmed.indexOf(BROWSER_MARKER);
  if (marker === -1) return void 0;
  try {
    const url = JSON.parse(trimmed.slice(marker + BROWSER_MARKER.length));
    return typeof url === "string" && url ? url : void 0;
  } catch {
    return void 0;
  }
}
function isAgyAuthError(error) {
  if (!(error instanceof Error)) return false;
  const code = error.code;
  return code === -32e3 || code === -32603 && error.message.startsWith(NO_BROWSER_PREFIX);
}
function agyRequestError(error, fallback) {
  if (error instanceof AgyAuthError || error instanceof AgyTurnError) return error;
  if (isAgyAuthError(error)) {
    const data = error.data;
    const noBrowser = error.message.startsWith(NO_BROWSER_PREFIX);
    return new AgyAuthError(noBrowser ? SIGN_IN_MESSAGE : error.message || "agy needs you to sign in", {
      code: error.code,
      ...data !== void 0 ? { data } : {}
    });
  }
  if (error instanceof Error) {
    const code = error.code;
    if (typeof code === "number" || typeof code === "string") {
      return new AgyTurnError(error.message || fallback, { code, cause: error });
    }
    return error;
  }
  return new AgyTurnError(fallback, { cause: error });
}
var FORK_ABORT_WAIT_MS = 5e3;
function closeOnAbort(client, signal) {
  let held;
  const abort = () => {
    if (!held) return client.close();
    const close = () => client.close();
    raceTimeout([held], FORK_ABORT_WAIT_MS, () => new AbortError()).then(close, close);
  };
  signal?.addEventListener("abort", abort, { once: true });
  return {
    holdFor(fork) {
      held = fork;
      return fork.finally(() => {
        held = void 0;
      });
    },
    dispose: () => signal?.removeEventListener("abort", abort)
  };
}
async function requestAgyFork({ client, agent }, sourceId, params, timeoutMs) {
  if (!hasCapability(agent.capabilities, "sessionCapabilities", "fork")) {
    throw new AgyTurnError("This agy cannot fork sessions: it needs 1.5.23 or newer", { kind: "unsupported", code: "fork_unsupported" });
  }
  let forked;
  try {
    forked = await client.request("session/fork", { sessionId: sourceId, ...params }, timeoutMs);
  } catch (error) {
    throw agyRequestError(error, "agy could not fork the session");
  }
  const opened = isRecord(forked) ? forked : {};
  const { sessionId } = opened;
  if (typeof sessionId !== "string" || !isAgyId(sessionId) || sessionId.toLowerCase() === sourceId.toLowerCase()) {
    throw new AgyTurnError("agy did not return a session id of the fork's own");
  }
  return { sessionId, opened };
}
function parseVersion(value) {
  const match = value ? /(\d+)\.(\d+)\.(\d+)/.exec(value) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : void 0;
}
function olderThan(version2, minimum) {
  for (let index = 0; index < 3; index += 1) {
    if (version2[index] !== minimum[index]) return version2[index] < minimum[index];
  }
  return false;
}
function agyAtLeast(agent, minimum) {
  const parsed = parseVersion(agent.version);
  return parsed !== void 0 && !olderThan(parsed, minimum);
}
async function startAgyAcp(options) {
  const launch = agyAcpLaunch(options);
  const { client, whenExited } = startJsonRpcProcess({
    cli: "agy",
    label: "agy acp",
    spawnFn: options.spawnFn ?? nodeSpawn4,
    command: options.executablePath || "agy",
    args: launch.args,
    cwd: options.cwd,
    env: launch.env,
    jsonrpcField: true
  });
  let rejectSignIn;
  const signInNeeded = new Promise((_resolve, reject) => {
    rejectSignIn = reject;
  });
  signInNeeded.catch(() => {
  });
  const onLine = (line2) => {
    const url = agyAuthLink(line2);
    if (url) rejectSignIn?.(new AgyAuthError(SIGN_IN_MESSAGE, { url }));
  };
  const disposeStdout = client.onStdoutNonJson(onLine);
  let stderrLine = "";
  const disposeStderr = client.onStderr((chunk) => {
    stderrLine += chunk;
    const lines = stderrLine.split("\n");
    stderrLine = lines.pop() ?? "";
    for (const line2 of lines) onLine(line2);
  });
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  const step = (request, ms, label) => raceTimeout([request, signInNeeded], ms, () => new AgyTurnError(`agy acp ${label} timed out`, { code: "timeout" }));
  try {
    if (options.signal?.aborted) throw new AbortError();
    const initialized = await step(client.request("initialize", {
      protocolVersion: 2,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: { notices: {}, compaction: {} }
      },
      clientInfo: CLIENT_INFO2
    }, null), INITIALIZE_TIMEOUT_MS, "initialize");
    const result = isRecord(initialized) ? initialized : {};
    const protocolVersion = typeof result.protocolVersion === "number" ? result.protocolVersion : 0;
    if (protocolVersion !== 1 && protocolVersion !== 2) {
      throw new AgyTurnError(`agy acp speaks ACP protocol ${protocolVersion}, not 1 or 2`, {
        kind: "unsupported",
        code: "unsupported_protocol"
      });
    }
    const agentInfo2 = isRecord(result.agentInfo) ? result.agentInfo : {};
    const agentVersion = typeof agentInfo2.version === "string" ? agentInfo2.version : void 0;
    const parsed = parseVersion(agentVersion);
    if (parsed && olderThan(parsed, MIN_AGY_VERSION)) {
      throw new AgyTurnError(`agy ${agentVersion} is too old: this library needs agy 1.5.0 or newer`, {
        kind: "unsupported",
        code: "unsupported_version"
      });
    }
    await step(
      client.request("authenticate", { methodId: options.authMethod ?? "oauth-personal" }, null),
      AUTHENTICATE_TIMEOUT_MS,
      "authenticate"
    );
    return {
      client,
      whenExited,
      agent: {
        ...agentVersion ? { version: agentVersion } : {},
        protocolVersion,
        capabilities: isRecord(result.agentCapabilities) ? result.agentCapabilities : {}
      }
    };
  } catch (error) {
    client.close();
    if (options.signal?.aborted) throw new AbortError();
    throw agyRequestError(error, "agy acp failed to start");
  } finally {
    options.signal?.removeEventListener("abort", abort);
    disposeStdout();
    disposeStderr();
  }
}

// src/agy-children.ts
import { readdir, readFile as readFile2, stat as stat2 } from "node:fs/promises";
var MAX_FILES = 256;
var MAX_FILE_BYTES = 1024 * 1024;
async function readJsonFiles(dir, limit = MAX_FILES) {
  if (!dir) return [];
  let names;
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json") && name !== "read.json");
  } catch {
    return [];
  }
  const files = [];
  for (const name of names) {
    const path = await literalPath(dir, [name]);
    if (!path) continue;
    try {
      const info = await stat2(path);
      if (info.isFile()) files.push({ path, modified: info.mtimeMs, size: info.size });
    } catch {
    }
  }
  files.sort((a, b) => b.modified - a.modified);
  const records = [];
  for (const { path, size } of files.slice(0, limit)) {
    if (size > MAX_FILE_BYTES) continue;
    try {
      const value = JSON.parse(await readFile2(path, "utf8"));
      if (isRecord(value)) records.push(value);
    } catch {
    }
  }
  return records;
}
function generatedDir(root, conversationId, leaf) {
  return literalPath(root, ["brain", conversationId, ".system_generated", leaf]);
}
function timeOf(message) {
  return typeof message.timestamp === "string" ? Date.parse(message.timestamp) : Number.NaN;
}
var LAUNCH_TOOL_NAMES = /* @__PURE__ */ new Set(["invoke_subagent", "start_subagent"]);
function childEventFrom(message, childId) {
  if (typeof message.content !== "string") return void 0;
  if (message.sender === childId) return { kind: "report", content: message.content };
  if (message.sender !== "system") return void 0;
  const idle = `Subagent ${childId} has gone idle.`;
  if (message.content.startsWith(idle)) {
    const quoted = message.content.slice(idle.length).replace(/^\s*This was the subagent's most recent response:\s*/, "");
    return { kind: "idle", content: quoted.trim() };
  }
  if (message.content.startsWith(`Subagent "${childId}" has been explicitly canceled`) || message.content.startsWith(`Subagent ${childId} has been explicitly canceled`)) {
    return { kind: "canceled", content: "" };
  }
  return void 0;
}
function parentToolCall(message) {
  const tool = isRecord(message.sourceMetadata) ? message.sourceMetadata.tool : void 0;
  const toolCall = isRecord(tool) ? tool.toolCall : void 0;
  if (!isRecord(toolCall) || typeof toolCall.id !== "string") return void 0;
  return typeof toolCall.name === "string" ? { id: toolCall.id, name: toolCall.name } : { id: toolCall.id };
}
function compareAt(a, b) {
  return (Number.isNaN(a.at) ? 0 : a.at) - (Number.isNaN(b.at) ? 0 : b.at);
}
async function listAgyChildIds(root, sessionId) {
  if (!isAgyId(sessionId)) return [];
  const records = await readJsonFiles(await generatedDir(root, sessionId, "subagents"), Number.POSITIVE_INFINITY);
  return [...new Set(records.flatMap((record2) => typeof record2.conversationId === "string" && isAgyId(record2.conversationId) ? [record2.conversationId] : []))];
}
async function readAgyChildren(root, rootSessionId, launches) {
  const children = /* @__PURE__ */ new Map();
  if (!isAgyId(rootSessionId) || launches.length === 0) return children;
  const wanted = new Set(launches);
  const records = await readJsonFiles(await generatedDir(root, rootSessionId, "subagents"));
  if (records.length === 0) return children;
  const parentInbox = await readJsonFiles(await generatedDir(root, rootSessionId, "messages"));
  for (const record2 of records) {
    const childId = record2.conversationId;
    if (typeof childId !== "string" || !isAgyId(childId)) continue;
    const childInbox = await readJsonFiles(await generatedDir(root, childId, "messages"));
    const launchesOfChild = [];
    const followUps = [];
    for (const message of childInbox) {
      if (message.sender !== rootSessionId) continue;
      const toolCall = parentToolCall(message);
      if (!toolCall) continue;
      const at = timeOf(message);
      if (wanted.has(toolCall.id) || toolCall.name === void 0 || LAUNCH_TOOL_NAMES.has(toolCall.name)) {
        launchesOfChild.push({ toolCallId: toolCall.id, at });
      } else if (toolCall.name === "send_message" && !Number.isNaN(at)) {
        followUps.push(at);
      }
    }
    launchesOfChild.sort(compareAt);
    if (!launchesOfChild.some((launch) => wanted.has(launch.toolCallId))) continue;
    const descriptor = isRecord(record2.subagentDescriptor) ? record2.subagentDescriptor : {};
    const events = parentInbox.flatMap((message) => {
      const event = childEventFrom(message, childId);
      return event ? [{ ...event, at: timeOf(message) }] : [];
    }).sort(compareAt);
    const killed = record2.state === "SUBAGENT_STATE_KILLED";
    launchesOfChild.forEach((launch, index) => {
      if (!wanted.has(launch.toolCallId)) return;
      const next = launchesOfChild[index + 1]?.at;
      let latestFollowUp;
      for (const followUpAt of followUps) {
        if ((Number.isNaN(launch.at) || followUpAt >= launch.at) && (next === void 0 || Number.isNaN(next) || followUpAt < next) && (latestFollowUp === void 0 || followUpAt > latestFollowUp)) {
          latestFollowUp = followUpAt;
        }
      }
      const since = latestFollowUp !== void 0 ? Number.isNaN(launch.at) ? latestFollowUp : Math.max(launch.at, latestFollowUp) : launch.at;
      const own = events.filter((event) => (Number.isNaN(since) || Number.isNaN(event.at) || event.at >= since) && (next === void 0 || Number.isNaN(next) || Number.isNaN(event.at) || event.at < next));
      const lastReport = own.filter((event) => event.kind === "report").at(-1);
      const lastIdle = own.filter((event) => event.kind === "idle").at(-1);
      const newest = lastReport ?? lastIdle;
      const tail = own.at(-1);
      const canceledByNotice = tail?.kind === "canceled";
      const state = killed && next === void 0 || canceledByNotice ? "killed" : newest ? "reported" : "running";
      const reportedAt = canceledByNotice ? tail.at : newest?.at;
      children.set(launch.toolCallId, {
        childId,
        ...typeof descriptor.role === "string" ? { role: descriptor.role } : {},
        ...typeof descriptor.typeName === "string" ? { typeName: descriptor.typeName } : {},
        state,
        ...newest ? { summary: newest.content } : {},
        ...reportedAt !== void 0 && !Number.isNaN(reportedAt) ? { reportedAt } : {},
        ...latestFollowUp !== void 0 ? { latestFollowUpAt: latestFollowUp } : {}
      });
    });
  }
  return children;
}

// src/agy-items.ts
var mergeAgyToolCall = mergeAcpToolCall;
function input(call) {
  return call.rawInput ?? call.args;
}
function field(call, names) {
  const values = input(call);
  if (!values) return void 0;
  for (const name of names) {
    if (values[name] !== void 0) return values[name];
  }
  return void 0;
}
var COMMAND_FIELDS = ["CommandLine", "command_line", "commandLine", "command"];
var SUBAGENT_TITLES = /* @__PURE__ */ new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  "Run invoke_subagent"
]);
var SCHEDULE_TITLES = /* @__PURE__ */ new Set(["Run schedule", "Running schedule"]);
function isAgySubagentCall(call) {
  if (call.kind !== void 0 && call.kind !== "other") return false;
  if (call.title === void 0 || !SUBAGENT_TITLES.has(call.title)) return false;
  return call.meta?.is_mcp_tool_call !== true;
}
function isAgyScheduleCall(call) {
  return call.title !== void 0 && SCHEDULE_TITLES.has(call.title) && call.meta?.is_mcp_tool_call !== true;
}
function isAgyTaskControlCall(call) {
  return call.name === "manage_task" && call.meta?.is_mcp_tool_call !== true;
}
function isAgyDaemon(call) {
  return call.kind === "execute" && input(call)?.IsDaemon === true;
}
function toolOutlivesPrompt(call) {
  if (isAgyScheduleCall(call)) return true;
  return call.kind === "execute" && input(call)?.IsDaemon !== true;
}
var TOOL_NAMES = {
  run_command: "Bash",
  view_file: "Read",
  read_file: "Read",
  write_to_file: "Write",
  write_file: "Write",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  edit_file: "Edit",
  sed_file: "Edit",
  notebook_edit: "NotebookEdit",
  grep_search: "Grep",
  find_by_name: "Glob",
  list_dir: "LS",
  search_web: "WebSearch",
  read_url_content: "WebFetch"
};
var FILE_TOOLS = /* @__PURE__ */ new Set(["Read", "Write", "Edit", "NotebookEdit"]);
function withDirectToolName(call, servers) {
  const joined = call.name ?? "";
  const [server, another] = servers.filter((each) => joined.startsWith(`mcp_${each}_`));
  if (server === void 0 || another !== void 0) return call;
  const name = mcpToolName(server, joined.slice(`mcp_${server}_`.length));
  return name ? { ...call, name } : call;
}
function agyToolName(call) {
  if (isAgySubagentCall(call)) return "Agent";
  const name = call.name ?? "";
  if (name === "call_mcp_tool") {
    const args = input(call);
    return mcpToolName(args?.ServerName, args?.ToolName) ?? name;
  }
  if (isAgyTaskControlCall(call) && input(call)?.Action === "kill") return "TaskStop";
  if (Object.hasOwn(TOOL_NAMES, name)) return TOOL_NAMES[name];
  return name || "Tool";
}
function titleSummary(call) {
  const title = normalizeSummary(call.title);
  if (!title || /^Run(?:ning)? [\w-]+\??$/.test(title)) return void 0;
  return title;
}
function summarize(call, name) {
  if (name.startsWith("mcp__")) return void 0;
  if (isAgyTaskControlCall(call)) return normalizeSummary(input(call)?.Action);
  if (name === "Bash") return normalizeSummary(field(call, COMMAND_FIELDS)) ?? titleSummary(call);
  if (FILE_TOOLS.has(name)) {
    return normalizeSummary(call.locations?.[0]?.path) ?? titleSummary(call);
  }
  if (name === "Agent") return normalizeSummary(field(call, ["Role"])) ?? titleSummary(call);
  return titleSummary(call);
}
function agyToolUse(call) {
  const name = agyToolName(call);
  if (call.name?.startsWith("mcp__")) {
    const { toolSummary, ...args } = input(call) ?? {};
    const said = normalizeSummary(toolSummary);
    return { callId: call.toolCallId, name, ...said ? { summary: said } : {}, input: args };
  }
  const summary = summarize(call, name);
  const values = input(call);
  if (values && name === "update_steps" && call.meta?.is_mcp_tool_call !== true) {
    const items = toPlanItems(values.steps, (step) => planItem(step.title, step.status === "done" ? "completed" : step.status));
    if (items) return planToolUse(call.toolCallId, items, values);
  }
  const paths = name === "Edit" ? acpPaths(call) : [];
  return {
    ...paths.length > 1 ? { filePaths: paths } : {},
    callId: call.toolCallId,
    name,
    ...summary ? { summary } : {},
    ...values ? { input: values } : {}
  };
}
function exitCode(output) {
  if (!isRecord(output)) return void 0;
  for (const key of ["exit_code", "exitCode"]) {
    const value = output[key];
    if (typeof value === "number") return value;
  }
  return void 0;
}
function agyToolResult(call) {
  return acpToolResult(call, exitCode(call.rawOutput));
}
var agyPlanToolUse = acpPlanToolUse;
var agyUsage = acpUsage;
function agyFinalUsage(last, response, model) {
  return acpFinalUsage(last, response, model);
}

// src/agy-outcome.ts
import { pathToFileURL } from "node:url";
var AGY_ERROR_STEP_TYPE = 17;
var AGY_PLANNER_RESPONSE_STEP_TYPE = 15;
var AGY_TOOL_CALL_STEP_TYPE = 132;
var MAX_ERROR_PAYLOAD_BYTES = 16384;
var API_ERROR = /Error (\d{3}), Message: (.+?), Status: ([A-Z_]+)/s;
var STATUS_ERROR = new RegExp("(?<![A-Z_])([A-Z_]+) \\(code (\\d{3})\\): (\\P{Cc}+)", "u");
var ANCHORED_STATUS_ERROR = new RegExp("^([A-Z_]+) \\(code (\\d{3})\\): (\\P{Cc}+)", "u");
var QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b|\\?"reason\\?"\s*:\s*\\?"QUOTA_EXHAUSTED\\?"/;
var INVALID_THINKING_SIGNATURE = /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
var RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]+)|\\?"quotaResetTimeStamp\\?"\s*:\s*\\?"([^"\\]+)\\?"/;
var RESET_DELAY = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])|\\?"quotaResetDelay\\?"\s*:\s*\\?"((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)\\?"/;
var RETRY_DELAY = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])|\\?"retryDelay\\?"\s*:\s*\\?"((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)\\?"/;
var RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
var WARNING_QUOTA_REACHED = /^(?:[\w-]+\s+)?quota reached\./i;
var GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
var GO_DURATION_UNIT_MS = {
  ns: 1e-6,
  us: 1e-3,
  \u00B5s: 1e-3,
  \u03BCs: 1e-3,
  ms: 1,
  s: 1e3,
  m: 6e4,
  h: 36e5
};
function firstCapture(match) {
  return match?.[1] ?? match?.[2];
}
function resetAtFrom(text3, now) {
  const timestamp = firstCapture(RESET_TIMESTAMP.exec(text3));
  if (timestamp !== void 0 && !Number.isNaN(Date.parse(timestamp))) return timestamp;
  const delay = firstCapture(RESET_DELAY.exec(text3)) ?? firstCapture(RETRY_DELAY.exec(text3)) ?? RESETS_IN.exec(text3)?.[1];
  if (delay === void 0) return void 0;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit] ?? 0);
  }
  if (!Number.isFinite(delayMs) || delayMs <= 0) return void 0;
  const reset = new Date(now.getTime() + delayMs);
  return Number.isFinite(reset.getTime()) ? reset.toISOString() : void 0;
}
function statusError(text3, anchored = false) {
  const match = (anchored ? ANCHORED_STATUS_ERROR : STATUS_ERROR).exec(text3);
  return match === null ? null : [match[0], match[2], match[3], match[1]];
}
function trailingWarningLine(text3) {
  const trimmed = text3.trimEnd();
  if (!trimmed) return void 0;
  const lastBreak = trimmed.lastIndexOf("\n");
  const line2 = (lastBreak === -1 ? trimmed : trimmed.slice(lastBreak + 1)).trim();
  const match = /^⚠\s+(.+)$/.exec(line2);
  return match?.[1];
}
function isRecognizedAgyWarning(warning) {
  return statusError(warning, true) !== null || WARNING_QUOTA_REACHED.test(warning);
}
function hasAgyWarningBanner(text3) {
  const warning = trailingWarningLine(text3);
  return warning !== void 0 && isRecognizedAgyWarning(warning);
}
function stripTrailingAgyWarningBanner(text3) {
  const trimmed = text3.trimEnd();
  if (!trimmed) return "";
  const lastBreak = trimmed.lastIndexOf("\n");
  const line2 = (lastBreak === -1 ? trimmed : trimmed.slice(lastBreak + 1)).trim();
  const match = /^⚠\s+(.+)$/.exec(line2);
  if (!match?.[1] || !isRecognizedAgyWarning(match[1])) return text3;
  return lastBreak === -1 ? "" : trimmed.slice(0, lastBreak).trimEnd();
}
function apiTurnError(apiError, text3, stopReason, now, extraRetryable = false) {
  const [, httpStatus, message, status2] = apiError;
  const rateLimited = httpStatus === "429" || status2 === "RESOURCE_EXHAUSTED";
  const resetAt = resetAtFrom(text3, now);
  return new AgyTurnError(message.trim(), {
    stopReason,
    kind: rateLimited ? "usage_limit" : "provider_error",
    ...status2 ? { code: status2 } : {},
    retryable: rateLimited || extraRetryable || Number(httpStatus) >= 500,
    ...resetAt ? { resetAt } : {}
  });
}
function classifyAgyWarningMessage(text3, stopReason, now) {
  const warning = trailingWarningLine(text3);
  if (warning === void 0) return void 0;
  const apiError = statusError(warning, true);
  if (apiError !== null) return apiTurnError(apiError, warning, stopReason, now);
  if (WARNING_QUOTA_REACHED.test(warning)) {
    const resetAt = resetAtFrom(warning, now);
    return new AgyTurnError(warning, {
      stopReason,
      kind: "usage_limit",
      code: "QUOTA_EXHAUSTED",
      retryable: true,
      ...resetAt ? { resetAt } : {}
    });
  }
  return void 0;
}
function classifyAgyTurnOutcome(stopReason, step, now, warningFallback) {
  const errorText = step?.type === AGY_ERROR_STEP_TYPE ? new TextDecoder().decode(step.payload ?? new Uint8Array()) : void 0;
  if (errorText === void 0 && stopReason !== "refusal") {
    if (warningFallback === void 0) return void 0;
    const error = classifyAgyWarningMessage(warningFallback, stopReason, now);
    return error ? { error, source: "warning-text" } : void 0;
  }
  const source = errorText !== void 0 ? "steps-db" : "stop-reason";
  const stepIndex = step?.index;
  const withMeta = (error, resumeWith) => ({
    error,
    source,
    ...resumeWith ? { resumeWith } : {},
    ...stepIndex !== void 0 ? { stepIndex } : {}
  });
  const text3 = errorText ?? "";
  const apiError = API_ERROR.exec(text3) ?? statusError(text3);
  const base = { stopReason };
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text3)) {
    const resetAt = resetAtFrom(text3, now);
    const message = apiError?.[2]?.trim() || "You have reached your Antigravity quota for this period.";
    return withMeta(new AgyTurnError(message, {
      ...base,
      kind: "usage_limit",
      code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
      retryable: true,
      ...resetAt ? { resetAt } : {}
    }));
  }
  if (INVALID_THINKING_SIGNATURE.test(text3)) {
    return withMeta(new AgyTurnError(
      "Antigravity's saved conversation can no longer be sent to the model; start a fresh session.",
      { ...base, kind: "provider_error", code: "INVALID_THINKING_SIGNATURE", retryable: true, broken: true }
    ));
  }
  if (apiError === null) {
    return withMeta(new AgyTurnError("Antigravity stopped this turn because of an error.", {
      ...base,
      kind: "provider_error"
    }));
  }
  const transientNotFound = apiError[1] === "404" && step?.reachedModel === true;
  return withMeta(
    apiTurnError([apiError[0], apiError[1], apiError[2], apiError[3]], text3, stopReason, now, transientNotFound),
    transientNotFound ? "continue" : void 0
  );
}
var sqliteModule;
function loadSqlite() {
  sqliteModule ??= import("node:sqlite").then(
    (module) => module,
    () => void 0
  );
  return sqliteModule;
}
async function loadNodeSqliteStepReader(options = {}) {
  const sqlite = await loadSqlite();
  return sqlite && nodeSqliteStepReader(sqlite, options);
}
function openStepLog(sqlite, file) {
  try {
    return readyStepLog(new sqlite.DatabaseSync(file, { readOnly: true }));
  } catch {
    const uri = pathToFileURL(file);
    uri.searchParams.set("mode", "rw");
    return readyStepLog(new sqlite.DatabaseSync(uri.href, { readOnly: false }));
  }
}
function readyStepLog(database) {
  try {
    database.exec("PRAGMA busy_timeout = 0");
    database.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
function nodeSqliteStepReader(sqlite, options = {}) {
  const withSteps = (op, file, read) => {
    let database;
    try {
      database = openStepLog(sqlite, file);
    } catch (error) {
      options.onError?.(op, error);
      return void 0;
    }
    try {
      const hasSteps = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== void 0;
      return hasSteps ? read(database) : void 0;
    } catch (error) {
      options.onError?.(op, error);
      return void 0;
    } finally {
      database.close();
    }
  };
  return {
    lastIndex(file) {
      return withSteps("lastIndex", file, (database) => {
        const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
        return typeof index === "number" ? index : -1;
      });
    },
    lastStepAfter(file, index) {
      return withSteps("lastStepAfter", file, (database) => {
        const row = database.prepare(
          `SELECT idx AS idx, step_type AS type, substr(step_payload, 1, ?) AS payload
             FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`
        ).get(MAX_ERROR_PAYLOAD_BYTES, index);
        if (typeof row?.type !== "number") return void 0;
        const reachedModel = typeof row.idx === "number" ? database.prepare("SELECT 1 FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? LIMIT 1").get(index, row.idx, AGY_PLANNER_RESPONSE_STEP_TYPE) !== void 0 : database.prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1").get(index, AGY_PLANNER_RESPONSE_STEP_TYPE) !== void 0;
        return {
          ...typeof row.idx === "number" ? { index: row.idx } : {},
          type: row.type,
          payload: row.payload instanceof Uint8Array ? row.payload : null,
          reachedModel
        };
      });
    }
  };
}

// src/agy-process.ts
import { createHash } from "node:crypto";
import { readdir as readdir2, readFile as readFile3, stat as stat3 } from "node:fs/promises";
import { join as join2, resolve } from "node:path";
var leases = /* @__PURE__ */ new WeakMap();
function leaseAgyProcess(held, cwd) {
  const lease = leases.get(held);
  if (!lease) throw new Error("not a process startAgyProcess started");
  return lease(cwd);
}
function withoutLaunch(options) {
  const { executablePath: _path, env: _env, spawnFn: _spawn, geminiDir: _gemini, appDataDir: _data, authMethod: _auth, dangerouslySkipPermissions: _skip, ...own } = options;
  return own;
}
var MAX_FILES2 = 5e3;
var MAX_DEPTH = 8;
var SKIPPED = /* @__PURE__ */ new Set([".git", "node_modules"]);
async function stamp(path) {
  try {
    const info = await stat3(path);
    return `${path}:${info.size}:${info.mtimeMs}`;
  } catch {
    return `${path}:-`;
  }
}
async function filesBelow(folder, found = [], depth = 0) {
  if (depth > MAX_DEPTH) throw new Error("too many folders");
  const entries = await readdir2(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join2(folder, entry.name);
    const isFolder = entry.isDirectory() || entry.isSymbolicLink() && await stat3(path).then((info) => info.isDirectory(), () => false);
    if (isFolder) await filesBelow(path, found, depth + 1);
    else if (found.push(path) > MAX_FILES2) throw new Error("too many files");
  }
  return found;
}
async function settingsState(cwd, { env = process.env, executablePath, geminiDir, appDataDir }) {
  const program = executablePath || "agy";
  const home = agyGeminiDir({ geminiDir, env });
  const files = [
    resolveExecutable(program, env, { cwd }) ?? program,
    ...["GEMINI.md", "AGENTS.md", "settings.json"].map((name) => join2(home, name)),
    join2(agyDataRoot({ geminiDir, appDataDir, env }), "settings.json")
  ];
  try {
    const folders = [join2(home, "config"), join2(cwd, ".agents"), join2(cwd, ".gemini")];
    for (const found of await Promise.all(folders.map((folder) => filesBelow(folder)))) files.push(...found);
  } catch {
    return void 0;
  }
  return (await Promise.all(files.sort().map(stamp))).join("\n");
}
async function conversationState(root, sessionId) {
  return (await Promise.all([".db", ".db-wal"].map((suffix) => stamp(join2(root, "conversations", `${sessionId}${suffix}`))))).join("\n");
}
function launchOf(options) {
  const { executablePath, env, spawnFn, geminiDir, appDataDir, authMethod, dangerouslySkipPermissions } = options;
  return withoutUndefined({ executablePath, env, spawnFn, geminiDir, appDataDir, authMethod, dangerouslySkipPermissions });
}
async function toolsState(root, server) {
  const folder = join2(root, "mcp", server);
  const names = (await readdir2(folder).catch(() => [])).sort();
  const texts = await Promise.all(names.map((name) => readFile3(join2(folder, name), "utf8").catch(() => "")));
  return createHash("sha256").update(JSON.stringify([names, texts])).digest("hex");
}
async function startAgyProcess(options) {
  const cwd = resolve(options.cwd);
  const launch = launchOf(options);
  const root = agyDataRoot({ geminiDir: launch.geminiDir, appDataDir: launch.appDataDir, env: launch.env ?? process.env });
  const startedWith = await settingsState(cwd, launch);
  const { dangerouslySkipPermissions: skipPermissions = false, ...start } = launch;
  const started = await startAgyAcp({ cwd, ...start, skipPermissions, ...options.signal ? { signal: options.signal } : {} });
  const { client, whenExited } = started;
  let closed = false;
  let leased = false;
  const conversations = /* @__PURE__ */ new Map();
  const servers = /* @__PURE__ */ new Map();
  client.onClose(() => {
    closed = true;
  });
  const held = {
    get closed() {
      return closed;
    },
    async isCurrent() {
      if (closed || leased || startedWith === void 0) return false;
      const [settings, ...unchanged] = await Promise.all([
        settingsState(cwd, launch),
        ...[...conversations].map(async ([id, state]) => await conversationState(root, id) === state),
        ...[...servers].map(async ([name, state]) => await toolsState(root, name) === state)
      ]);
      return !closed && !leased && settings === startedWith && unchanged.every(Boolean);
    },
    onClose: (handler) => client.onClose(handler),
    async close() {
      client.close();
      await whenExited;
    }
  };
  leases.set(held, (sessionCwd) => {
    if (closed) throw new Error("agy process is closed");
    if (resolve(sessionCwd) !== cwd) throw new Error("agy process was started in another folder");
    if (leased) throw new Error("agy process already has a session open");
    leased = true;
    return {
      started,
      launch,
      async opened(names) {
        for (const name of names) if (!servers.has(name)) servers.set(name, await toolsState(root, name));
      },
      async release(sessionId) {
        conversations.set(sessionId, await conversationState(root, sessionId));
        leased = false;
      }
    };
  });
  return held;
}

// src/agy-session.ts
var AGY_INTERRUPT_GRACE_MS = 15e3;
var OPEN_TIMEOUT_MS = 6e4;
var EAGER_SERVERS_FROM = [1, 5, 26];
var CLOSE_TIMEOUT_MS = 2e3;
var COMMANDS_WAIT_MS = 5e3;
var ISOLATED_MAX_OUTPUT_CHARS = 128e3;
var REPLY_QUIET_MS = 3e3;
var OPEN_REPLY_QUIET_MS = 12e4;
var HOLD_CHECK_MS = 3e4;
var PROMPT_AGENT_CHECK_MS = 5e3;
var LOST_AGENT_MS = 12e4;
var OUTCOME_POLL_DELAYS_MS = [25, 50, 100, 200, 400];
var STEP_INDEX_RETRY_DELAYS_MS = [50, 100];
async function removeAgyConversationFiles(root, sessionId) {
  if (!isAgyId(sessionId)) return;
  let failure2;
  const remove = async (segments, recursive = false) => {
    const path = join3(root, ...segments);
    try {
      const info = await lstat2(path);
      if (info.isSymbolicLink()) return;
      await rm(path, { recursive, force: true });
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") failure2 ??= { error };
    }
  };
  for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal", ".meta"]) {
    await remove(["conversations", `${sessionId}${suffix}`]);
  }
  await remove(["brain", sessionId], true);
  await remove(["annotations", `${sessionId}.pbtxt`]);
  if (failure2) throw failure2.error;
}
async function removeAgySessionFiles(root, sessionId, removed = /* @__PURE__ */ new Set()) {
  if (!isAgyId(sessionId) || removed.has(sessionId)) return;
  removed.add(sessionId);
  for (const child of await listAgyChildIds(root, sessionId)) await removeAgySessionFiles(root, child, removed);
  await removeAgyConversationFiles(root, sessionId).catch(() => {
  });
}
async function removeThrowawayFiles(options, root, sessionId) {
  if (options.forkSessionId) await removeAgyConversationFiles(root, sessionId).catch(() => {
  });
  else if (options.isolated || options.ephemeral) await removeAgySessionFiles(root, sessionId);
}
async function workspaceUntouched(cwd) {
  const allowed = { ".agents": "skills", ".gemini": "skills" };
  try {
    for (const name of await readdir3(cwd)) {
      const inner = allowed[name];
      if (!inner) return false;
      const entries = await readdir3(join3(cwd, name));
      if (entries.some((entry) => entry !== inner)) return false;
      if (entries.length && (await readdir3(join3(cwd, name, inner))).length > 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}
function agyImageBlock(path) {
  return imageBlock(path, (message, code) => new AgyTurnError(message, { kind: "invalid_request", code }));
}
function checkOptions(options) {
  if (options.commandHoldMs !== void 0 && !(Number.isFinite(options.commandHoldMs) && options.commandHoldMs > 0)) {
    throw new Error("commandHoldMs must be a positive number of milliseconds");
  }
  if (options.abandonedCommandHoldMs !== void 0) {
    if (!(Number.isFinite(options.abandonedCommandHoldMs) && options.abandonedCommandHoldMs > 0)) {
      throw new Error("abandonedCommandHoldMs must be a positive number of milliseconds");
    }
    if (options.commandHoldMs === void 0) {
      throw new Error("abandonedCommandHoldMs requires commandHoldMs");
    }
  }
  if (options.ephemeral && options.resumeSessionId) throw new Error("ephemeral agy sessions cannot resume a session");
  if (options.forkSessionId && (options.resumeSessionId || options.isolated || options.ephemeral)) {
    throw new Error("a forked agy session cannot also resume, be isolated or be ephemeral");
  }
  if (options.isolated) {
    if (options.resumeSessionId) throw new Error("isolated agy runs cannot resume a session");
    if (options.mcpServers?.length) throw new Error("isolated agy runs cannot take MCP servers");
    if (options.mode !== void 0) throw new Error("isolated agy runs cannot set a mode");
    if (options.dangerouslySkipPermissions) throw new Error("isolated agy runs cannot skip permissions");
  }
  if (options.process && (options.isolated || options.ephemeral || options.forkSessionId)) {
    throw new Error("an agy session that keeps no files needs a process of its own");
  }
}
async function createAgySession(given) {
  checkOptions(given);
  const lease = given.process ? leaseAgyProcess(given.process, given.cwd) : void 0;
  const options = lease ? { ...withoutLaunch(given), ...lease.launch } : given;
  const cwd = options.isolated ? await mkdtemp(join3(tmpdir(), "agent-cli-runner-agy-")) : options.cwd;
  const removeTempCwd = async () => {
    if (options.isolated) await rm(cwd, { recursive: true, force: true }).catch(() => {
    });
  };
  const env = options.env ?? process.env;
  const root = agyDataRoot({ geminiDir: options.geminiDir, appDataDir: options.appDataDir, env });
  let started;
  try {
    started = lease?.started ?? await startAgyAcp({
      cwd,
      env,
      ...options.executablePath ? { executablePath: options.executablePath } : {},
      ...options.spawnFn ? { spawnFn: options.spawnFn } : {},
      ...options.signal ? { signal: options.signal } : {},
      ...options.geminiDir ? { geminiDir: options.geminiDir } : {},
      ...options.appDataDir ? { appDataDir: options.appDataDir } : {},
      ...options.authMethod ? { authMethod: options.authMethod } : {},
      ...options.dangerouslySkipPermissions ? { skipPermissions: true } : {}
    });
  } catch (error) {
    await removeTempCwd();
    throw error;
  }
  const { client, whenExited, agent } = started;
  const abort = closeOnAbort(client, options.signal);
  let openedId;
  try {
    if (options.signal?.aborted) throw new AbortError();
    return await openSession({
      options,
      cwd,
      root,
      client,
      whenExited,
      agent,
      lease,
      removeTempCwd,
      onOpened: (id) => {
        openedId = id;
      },
      holdFor: abort.holdFor
    });
  } catch (error) {
    client.close();
    if ((options.isolated || options.ephemeral || options.forkSessionId) && openedId) {
      await whenExited;
      await removeThrowawayFiles(options, root, openedId);
    }
    await removeTempCwd();
    throw options.signal?.aborted ? new AbortError() : error;
  } finally {
    abort.dispose();
  }
}
function appendCapability(agent) {
  const meta = isRecord(agent.capabilities._meta) ? agent.capabilities._meta : void 0;
  const antigravity = meta && isRecord(meta.antigravity) ? meta.antigravity : void 0;
  const systemPrompt = antigravity && isRecord(antigravity.systemPrompt) ? antigravity.systemPrompt : void 0;
  return systemPrompt?.append === true;
}
async function openSession(context) {
  const { options, cwd, root, client, whenExited, agent, lease } = context;
  const isolated = options.isolated === true;
  const diagnose = (message) => {
    safeCallback(() => options.onDiagnostic?.(message));
  };
  const outcomePollDelaysMs = options.outcomePollDelaysMs ?? OUTCOME_POLL_DELAYS_MS;
  const stepReader = options.stepReader === null ? void 0 : options.stepReader ?? await loadNodeSqliteStepReader({
    onError: (op, error) => {
      if (run) run.stepReadError = true;
      diagnose(`step log ${op} failed: ${errorMessage(error)}`);
    }
  });
  const interruptGraceMs = options.interruptGraceMs ?? AGY_INTERRUPT_GRACE_MS;
  const replyQuietMs = options.replyQuietMs ?? REPLY_QUIET_MS;
  const appendViaMeta = appendCapability(agent);
  let sessionId = options.resumeSessionId ?? "";
  let closed = false;
  let retiring = false;
  let closePromise;
  let closedBy;
  const closeHandlers = /* @__PURE__ */ new Set();
  const tellClosed = (error) => {
    if (closedBy) return;
    closedBy = error;
    for (const handler of closeHandlers) safeCallback(() => handler(error));
  };
  let configOptions = [];
  let currentMode;
  let availableModes = [];
  const sentValues = /* @__PURE__ */ new Map();
  const availableCommands = /* @__PURE__ */ new Set();
  const commandsAnnounced = createDeferred();
  const servers = (options.mcpServers ?? []).map((server) => server.name);
  const toolCalls = /* @__PURE__ */ new Map();
  const agents = /* @__PURE__ */ new Map();
  let launchedSubagent = false;
  const endedAgents = /* @__PURE__ */ new Set();
  const suppressedTools = /* @__PURE__ */ new Set();
  let lastUsage;
  let sizeUnknown = false;
  let run;
  let quietUntilPrompt = false;
  let pendingPermissions = 0;
  let agentReadSeq = 0;
  let appliedAgentRead = 0;
  let inactivityTimer;
  let replyTimer;
  let holdTimer;
  let promptAgentTimer;
  let commandHoldTimer;
  let commandHoldArmedAt;
  let commandHoldLimitMs;
  let commandHoldGraceTimer;
  const currentModel = () => {
    const option = findOption(configOptions, "model");
    return sentValues.get(option?.id ?? "model") ?? option?.currentValue;
  };
  const applyConfig = (value) => {
    const parsed = parseConfigOptions(value);
    if (!parsed) return;
    configOptions = parsed;
    for (const [id, sent] of sentValues) {
      const reported = parsed.find((option) => option.id === id)?.currentValue;
      if (reported && reported !== sent && !sent.startsWith(`${reported}-`)) sentValues.delete(id);
    }
    const modeOption = findOption(parsed, "mode");
    if (modeOption?.currentValue) currentMode = modeOption.currentValue;
    if (modeOption && availableModes.length === 0) availableModes = modeOption.values.map((choice) => choice.value);
  };
  const applyModes = (value) => {
    if (!isRecord(value)) return;
    if (typeof value.currentModeId === "string") currentMode = value.currentModeId;
    if (Array.isArray(value.availableModes)) {
      availableModes = value.availableModes.filter(isRecord).flatMap((mode) => typeof mode.id === "string" ? [mode.id] : []);
    }
  };
  const runningAgents = (owner) => [...agents.values()].filter((entry) => entry.info.status === "running" && (owner ? owner.agents.has(entry.info.id) : true));
  const trackedAgents = (owner) => [...agents.values()].filter((entry) => entry.info.status !== "failed" && (owner ? owner.agents.has(entry.info.id) : true));
  const emitAgent = (entry) => {
    const snapshot = { ...entry.info };
    const target = run ?? entry.owner;
    safeCallback(() => target.callbacks.onBackgroundAgentUpdate?.(snapshot));
  };
  const hasNewerFollowUp = (entry, child) => child.latestFollowUpAt !== void 0 && (entry.endedFollowUpAt === void 0 || child.latestFollowUpAt > entry.endedFollowUpAt);
  const markRunning = (entry, child, now) => {
    if (entry.info.status === "running" && entry.preview === void 0) return;
    if (!hasNewerFollowUp(entry, child)) return;
    const updatedAt = Math.max(now, entry.preview?.updatedAt ?? 0, entry.info.updatedAt);
    delete entry.preview;
    delete entry.endedFollowUpAt;
    const { endedAt: _endedAt, summary: _summary, ...base } = entry.info;
    entry.info = { ...base, status: "running", updatedAt };
    emitAgent(entry);
  };
  const endedInfo = (entry, child, now) => {
    const { summary: _summary, ...base } = entry.info;
    const status2 = child.state === "killed" ? "interrupted" : "completed";
    const endedAt = child.reportedAt ?? (entry.info.status === status2 && entry.info.endedAt !== void 0 ? entry.info.endedAt : now);
    return {
      ...base,
      status: status2,
      ...child.summary ? { summary: child.summary } : {},
      updatedAt: Math.max(now, entry.preview?.updatedAt ?? 0, entry.info.updatedAt),
      endedAt
    };
  };
  const commitEnded = (entry, child, now) => {
    const next = endedInfo(entry, child, now);
    delete entry.preview;
    entry.endedFollowUpAt = child.latestFollowUpAt;
    if (entry.info.status === "running" || entry.info.status !== next.status || entry.info.summary !== next.summary || entry.info.endedAt !== next.endedAt) {
      entry.info = next;
      emitAgent(entry);
      return true;
    }
    return false;
  };
  const refreshAgents = async () => {
    const ids = trackedAgents().map((entry) => entry.info.id);
    if (ids.length === 0 || !sessionId) return;
    const seq = ++agentReadSeq;
    const children = await readAgyChildren(root, sessionId, ids);
    if (closed || seq < appliedAgentRead) return;
    appliedAgentRead = seq;
    const now = Date.now();
    for (const [toolCallId, child] of children) {
      const entry = agents.get(toolCallId);
      if (!entry || entry.info.status === "failed") continue;
      entry.seen = true;
      if (child.state === "running") {
        markRunning(entry, child, now);
        continue;
      }
      commitEnded(entry, child, now);
    }
  };
  const prompting = (target) => run === target && !target.done.settled && target.outstanding > 0;
  const previewAgents = async (target) => {
    const ids = runningAgents().map((entry) => entry.info.id);
    if (ids.length === 0 || !sessionId) return;
    const children = await readAgyChildren(root, sessionId, ids);
    if (!prompting(target)) return;
    const now = Date.now();
    for (const [toolCallId, child] of children) {
      const entry = agents.get(toolCallId);
      if (!entry || entry.info.status !== "running") continue;
      if (child.state === "running") {
        markRunning(entry, child, now);
        continue;
      }
      const shown = endedInfo(entry, child, now);
      entry.endedFollowUpAt = child.latestFollowUpAt;
      if (entry.preview?.status === shown.status && entry.preview.summary === shown.summary) continue;
      entry.preview = shown;
      safeCallback(() => target.callbacks.onBackgroundAgentUpdate?.({ ...shown }));
    }
  };
  const armPromptAgentCheck = () => {
    const target = run;
    if (promptAgentTimer || closed || !target || !target.callbacks.onBackgroundAgentUpdate) return;
    if (!prompting(target) || runningAgents().length === 0) return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (!closed && prompting(target)) await previewAgents(target);
        } finally {
          if (promptAgentTimer === timer) promptAgentTimer = void 0;
          armPromptAgentCheck();
        }
      })();
    }, PROMPT_AGENT_CHECK_MS);
    promptAgentTimer = timer;
    timer.unref?.();
  };
  const interruptAgents = () => {
    const now = Date.now();
    for (const entry of runningAgents()) {
      entry.info = entry.preview ? { ...entry.preview, updatedAt: now } : { ...entry.info, status: "interrupted", updatedAt: now, endedAt: now };
      emitAgent(entry);
    }
  };
  const isNonDaemonExecute = (call) => call !== void 0 && call.kind === "execute" && !isAgyDaemon(call);
  const markOpenCommandsSuperseded = (target) => {
    for (const id of target.openTools) {
      if (isNonDaemonExecute(toolCalls.get(id))) target.supersededCommands.add(id);
    }
  };
  const allOpenCommandsSuperseded = (target) => {
    let hasCommand = false;
    for (const id of target.openTools) {
      const call = toolCalls.get(id);
      if (!call || !toolOutlivesPrompt(call)) continue;
      if (!isNonDaemonExecute(call) || !target.supersededCommands.has(id)) return false;
      hasCommand = true;
    }
    return hasCommand;
  };
  const commandHoldDelay = (target) => {
    if (options.commandHoldMs === void 0) return void 0;
    if (options.abandonedCommandHoldMs !== void 0 && allOpenCommandsSuperseded(target)) {
      return Math.min(options.abandonedCommandHoldMs, options.commandHoldMs);
    }
    return options.commandHoldMs;
  };
  const isCancelRpcError = (error) => error instanceof AgyTurnError && (error.code === -32800 || /^(?:request\s+)?cancell?ed$/i.test(error.message.trim()));
  const preAnswerCommandHoldReady = (target) => {
    if (options.commandHoldMs === void 0) return false;
    if (target.kind !== "turn" || target.outstanding !== 1 || target.answered || target.holding) return false;
    if (target.cancelRequested || target.commandHoldRelease || target.checkingOutcome) return false;
    if (target.replyOpen || !target.freshReply) return false;
    for (const call of toolCalls.values()) {
      if (isTerminalToolStatus(call.status)) continue;
      if (isAgyDaemon(call) || toolOutlivesPrompt(call) && call.kind !== "execute") return false;
    }
    let hasCommand = false;
    for (const id of target.openTools) {
      if (!isNonDaemonExecute(toolCalls.get(id))) return false;
      hasCommand = true;
    }
    return hasCommand;
  };
  const heldTools = (target) => [...target.openTools].some((id) => {
    const call = toolCalls.get(id);
    return call !== void 0 && toolOutlivesPrompt(call);
  });
  const isWaitedTool = (id) => {
    const call = toolCalls.get(id);
    return call === void 0 || !isAgyDaemon(call);
  };
  const waitedTools = (target) => [...target.openTools].filter(isWaitedTool).length;
  const replyOpenTools = (target) => [...target.openTools].filter(
    (id) => isWaitedTool(id) && !(options.abandonedCommandHoldMs !== void 0 && target.supersededCommands.has(id))
  ).length;
  const backgroundOutstanding = (target) => runningAgents(target).length > 0 || heldTools(target);
  const flush = (target) => {
    if (!target.buffer.trim()) {
      target.buffer = "";
      return;
    }
    const message = target.buffer;
    target.buffer = "";
    target.lastMessage = message;
    target.promptLastMessage = message;
    const clean = stripTrailingAgyWarningBanner(message);
    if (clean.trim()) target.lastCleanMessage = clean;
    safeCallback(() => target.callbacks.onAssistantText?.(message));
  };
  const result = (target) => {
    const measured = target.kind === "compact" ? target.usage : target.usage ?? lastUsage;
    const unknown = !measured && (target.kind === "compact" || sizeUnknown);
    const usage = unknown ? void 0 : agyFinalUsage(measured, target.lastResponse?.usage, currentModel());
    return {
      text: target.kind === "compact" ? "" : target.lastMessage,
      exitCode: 0,
      sessionId,
      ...usage ? { usage } : {}
    };
  };
  const clearInactivity = () => {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = void 0;
  };
  const clearReplyTimer = () => {
    if (replyTimer) clearTimeout(replyTimer);
    replyTimer = void 0;
  };
  const clearCommandHold = () => {
    if (commandHoldTimer) clearTimeout(commandHoldTimer);
    commandHoldTimer = void 0;
    commandHoldArmedAt = void 0;
    commandHoldLimitMs = void 0;
  };
  const clearCommandHoldGrace = () => {
    if (commandHoldGraceTimer) clearTimeout(commandHoldGraceTimer);
    commandHoldGraceTimer = void 0;
  };
  const finish = (target, outcome) => {
    if (target.done.settled) return;
    if (run === target) {
      run = void 0;
      clearInactivity();
      clearReplyTimer();
    }
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = void 0;
    if (promptAgentTimer) clearTimeout(promptAgentTimer);
    promptAgentTimer = void 0;
    clearCommandHold();
    clearCommandHoldGrace();
    for (const id of target.agents) {
      if (agents.get(id)?.info.status === "running") continue;
      agents.delete(id);
      endedAgents.add(id);
    }
    target.ended.abort();
    for (const steer of target.steers.splice(0)) {
      steer.reject(new SteerRejectedError("The agy turn ended before taking the steer"));
    }
    if (outcome.result) {
      const usage = outcome.result.usage;
      if (usage) safeCallback(() => target.callbacks.onUsage?.(usage));
      target.done.resolve(outcome.result);
    } else {
      target.done.reject(outcome.error ?? new Error("agy turn ended"));
    }
    if (target.kind === "continuation") safeCallback(() => target.onEnd?.(outcome));
  };
  const armInactivity = () => {
    clearInactivity();
    const limit = options.inactivityTimeoutMs;
    const target = run;
    if (limit === void 0 || !target || target.checkingOutcome) return;
    inactivityTimer = setTimeout(() => {
      if (run !== target) return;
      const paused = pendingPermissions > 0 || waitedTools(target) > 0 || runningAgents(target).length > 0 || replyTimer !== void 0;
      if (paused) {
        armInactivity();
        return;
      }
      const error = new TimeoutError(`agy sent nothing for ${limit}ms`);
      finish(target, { error });
      void closeWith(error);
    }, limit);
    inactivityTimer.unref?.();
  };
  const settleSuccess = async (target) => {
    flush(target);
    if (isolated && !await workspaceUntouched(cwd)) {
      finish(target, { error: new AgyTurnError("The isolated agy run changed its workspace", { code: "workspace_modified" }) });
      return;
    }
    if (target.done.settled) return;
    if (target.kind === "compact") {
      const said = target.compaction;
      const refused = !target.cleanStep && hasAgyWarningBanner(target.promptLastMessage);
      const compacted = said === "completed" || said === void 0 && !refused;
      const before = target.usedBefore;
      const after = target.usage?.contextTokens;
      const dropped = before !== void 0 && after !== void 0 && after < before;
      if (!compacted) {
        const warning = refused ? classifyAgyTurnOutcome("end_turn", void 0, /* @__PURE__ */ new Date(), target.promptLastMessage)?.error : void 0;
        finish(target, { error: runError(target, warning ?? new AgyTurnError("agy could not compact the conversation")) });
        return;
      }
      if (said !== "completed" && !dropped) delete target.usage;
      lastUsage = target.usage;
      sizeUnknown = !target.usage;
      if (said === void 0) {
        target.compaction = "completed";
        safeCallback(() => target.callbacks.onCompaction?.({
          trigger: "manual",
          ...before !== void 0 ? { preTokens: before } : {},
          ...dropped ? { postTokens: after } : {}
        }));
      }
    }
    finish(target, { result: result(target) });
  };
  const replyEnded = async (target) => {
    flush(target);
    await refreshAgents();
    if (target.done.settled || pendingPermissions > 0) return;
    if (target.kind === "continuation") {
      if (!backgroundOutstanding(target)) finish(target, { result: result(target) });
      else if (trackedAgents(target).length > 0 && !holdTimer) armHoldCheck(target);
      return;
    }
    if (target.holding && !backgroundOutstanding(target)) await settleSuccess(target);
  };
  const armReplyEnd = (target, replyOpen) => {
    clearReplyTimer();
    replyTimer = setTimeout(() => {
      replyTimer = void 0;
      if (run === target) void replyEnded(target);
    }, replyOpen ? OPEN_REPLY_QUIET_MS : replyQuietMs);
    replyTimer.unref?.();
  };
  const checkHeldAgents = async (target) => {
    const ids = trackedAgents(target).map((entry) => entry.info.id);
    if (ids.length === 0 || !sessionId) return;
    const seq = ++agentReadSeq;
    const children = await readAgyChildren(root, sessionId, ids);
    if (closed || run !== target || target.done.settled || seq < appliedAgentRead) return;
    appliedAgentRead = seq;
    const now = Date.now();
    let dropped = false;
    let killed = false;
    for (const entry of trackedAgents(target)) {
      const child = children.get(entry.info.id);
      if (child) {
        entry.seen = true;
        if (child.state === "running") {
          markRunning(entry, child, now);
        } else if (child.state === "killed") {
          const wasRunning = entry.info.status === "running";
          commitEnded(entry, child, now);
          if (wasRunning) killed = true;
        }
        continue;
      }
      if (entry.info.status !== "running" || entry.seen || now - entry.info.startedAt < LOST_AGENT_MS) continue;
      delete entry.preview;
      delete entry.endedFollowUpAt;
      entry.info = {
        ...entry.info,
        status: "failed",
        error: "agy left no record of this subagent",
        updatedAt: now,
        endedAt: now
      };
      emitAgent(entry);
      dropped = true;
    }
    if (replyTimer || pendingPermissions > 0 || target.done.settled) return;
    if (dropped) {
      await replyEnded(target);
    } else if (killed && !backgroundOutstanding(target)) {
      if (target.kind === "continuation") finish(target, { result: result(target) });
      else if (target.holding) await settleSuccess(target);
    }
  };
  const armHoldCheck = (target) => {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTimer = void 0;
      if (run !== target || target.done.settled) return;
      armHoldCheck(target);
      void checkHeldAgents(target);
    }, HOLD_CHECK_MS);
    holdTimer.unref?.();
  };
  const armCommandHold = (target, elapsedMs = 0) => {
    const limit = commandHoldDelay(target);
    if (limit === void 0) return;
    const clampedElapsed = Math.max(0, elapsedMs);
    const remaining = Math.max(0, limit - clampedElapsed);
    clearCommandHold();
    commandHoldArmedAt = Date.now() - clampedElapsed;
    commandHoldLimitMs = limit;
    commandHoldTimer = setTimeout(() => {
      commandHoldTimer = void 0;
      const firedLimit = commandHoldLimitMs;
      const armedAt = commandHoldArmedAt;
      commandHoldArmedAt = void 0;
      commandHoldLimitMs = void 0;
      if (run !== target || target.done.settled) return;
      const currentLimit = commandHoldDelay(target);
      if (currentLimit !== void 0 && firedLimit !== void 0 && currentLimit > firedLimit) {
        armCommandHold(target, armedAt !== void 0 ? Date.now() - armedAt : firedLimit);
        return;
      }
      if (target.holding) {
        const replying = target.repliedSinceAnswer && replyTimer !== void 0;
        if (!heldTools(target) || runningAgents(target).length > 0 || replying || pendingPermissions > 0) {
          armCommandHold(target);
          return;
        }
        void settleSuccess(target);
        return;
      }
      void tryPreAnswerCommandHold(target);
    }, remaining);
    commandHoldTimer.unref?.();
  };
  const tryPreAnswerCommandHold = async (target) => {
    if (run !== target || target.done.settled || !preAnswerCommandHoldReady(target)) return;
    const seq = target.activitySeq;
    await refreshAgents();
    if (run !== target || target.done.settled || target.activitySeq !== seq || !preAnswerCommandHoldReady(target)) return;
    if (runningAgents().length > 0 || pendingPermissions > 0) {
      armCommandHold(target);
      return;
    }
    if (stepReader !== void 0) {
      if (target.stepIndex === void 0) {
        armCommandHold(target);
        return;
      }
      const path = await literalPath(root, ["conversations", `${sessionId}.db`]);
      if (run !== target || target.done.settled || target.activitySeq !== seq || !preAnswerCommandHoldReady(target)) return;
      if (runningAgents().length > 0 || pendingPermissions > 0) {
        armCommandHold(target);
        return;
      }
      const step = path ? stepReader.lastStepAfter(path, target.stepIndex) : void 0;
      if (run !== target || target.done.settled || target.activitySeq !== seq || !preAnswerCommandHoldReady(target)) return;
      if (runningAgents().length > 0 || pendingPermissions > 0) {
        armCommandHold(target);
        return;
      }
      if (step?.type !== AGY_PLANNER_RESPONSE_STEP_TYPE && step?.type !== AGY_ERROR_STEP_TYPE) {
        armCommandHold(target);
        return;
      }
    }
    target.commandHoldRelease = true;
    for (const id of target.openTools) target.releasedTools.add(id);
    const abandoned = options.abandonedCommandHoldMs !== void 0 && allOpenCommandsSuperseded(target);
    diagnose(
      abandoned ? "releasing prompt after abandonedCommandHoldMs while abandoned background command(s) stayed open" : "releasing prompt after commandHoldMs while background command(s) stayed open"
    );
    client.notify("session/cancel", { sessionId });
    clearCommandHoldGrace();
    commandHoldGraceTimer = setTimeout(() => {
      commandHoldGraceTimer = void 0;
      if (run !== target || target.done.settled || target.outstanding === 0 || !target.commandHoldRelease) return;
      void finalizeReleasedPrompt(target, { closeAfter: true });
    }, interruptGraceMs);
    commandHoldGraceTimer.unref?.();
  };
  const dbPath = () => isAgyId(sessionId) ? join3(root, "conversations", `${sessionId}.db`) : void 0;
  const sleepAbortable = (ms, signal) => {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve11) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve11(false);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve11(!signal.aborted);
      }, ms);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
  const recordStepIndex = async (target) => {
    const path = dbPath();
    if (!stepReader || !path) return false;
    try {
      const info = await lstat2(path);
      if (info.isSymbolicLink()) return false;
    } catch {
      target.stepIndex = -1;
      return true;
    }
    const retryDelays = options.outcomePollDelaysMs ? options.outcomePollDelaysMs.slice(0, STEP_INDEX_RETRY_DELAYS_MS.length) : STEP_INDEX_RETRY_DELAYS_MS;
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      if (attempt > 0) {
        if (!await sleepAbortable(retryDelays[attempt - 1], target.ended.signal)) return false;
        if (target.done.settled || target.cancelRequested) return false;
      }
      const index = stepReader.lastIndex(path);
      if (index !== void 0) {
        target.stepIndex = index;
        target.stepReadError = false;
        return true;
      }
    }
    diagnose("could not read step log index before prompt");
    return false;
  };
  const formatPromptText = (prompt) => (
    // Without _meta the system prompt rides in front of the prompt, except
    // for a slash command such as /compact, which must come first.
    options.appendSystemPrompt && !appendViaMeta && !prompt.startsWith("/") ? `${options.appendSystemPrompt}

${prompt}` : prompt
  );
  const outcomeError = async (target, stopReason) => {
    let step;
    target.stepReadError = false;
    const warningBanner = hasAgyWarningBanner(target.promptLastMessage);
    if (stepReader && target.stepIndex !== void 0) {
      const readLatest = async () => {
        const path = await literalPath(root, ["conversations", `${sessionId}.db`]);
        return path ? stepReader.lastStepAfter(path, target.stepIndex) : void 0;
      };
      step = await readLatest();
      const shouldPoll = (current) => current?.type !== AGY_ERROR_STEP_TYPE && (warningBanner || current === void 0 || target.kind === "turn" && current.type === AGY_TOOL_CALL_STEP_TYPE);
      if (shouldPoll(step) && outcomePollDelaysMs.length > 0) {
        const startedAt = Date.now();
        for (let attempt = 0; attempt < outcomePollDelaysMs.length; attempt += 1) {
          if (target.done.settled || target.cancelRequested) return void 0;
          if (!await sleepAbortable(outcomePollDelaysMs[attempt], target.ended.signal)) return void 0;
          if (target.done.settled || target.cancelRequested) return void 0;
          const next = await readLatest();
          if (next !== void 0) step = next;
          if (step?.type === AGY_ERROR_STEP_TYPE) {
            diagnose(`step 17 appeared after ${attempt + 1} poll(s) (${Date.now() - startedAt}ms)`);
            break;
          }
          if (!warningBanner && step?.type === AGY_PLANNER_RESPONSE_STEP_TYPE) break;
        }
      }
    }
    if (target.done.settled || target.cancelRequested) return void 0;
    const confirmedClean = step?.type === AGY_PLANNER_RESPONSE_STEP_TYPE;
    target.cleanStep = confirmedClean;
    const corroboratedIncomplete = stepReader !== void 0 && !confirmedClean && (target.stepReadError || step !== void 0);
    const outcome = classifyAgyTurnOutcome(
      stopReason,
      step,
      /* @__PURE__ */ new Date(),
      corroboratedIncomplete ? target.promptLastMessage : void 0
    );
    if (!outcome) return void 0;
    if (outcome.source === "warning-text") {
      diagnose(`classified turn outcome from streamed warning banner (${outcome.error.kind})`);
    }
    return { ...outcome, error: runError(target, outcome.error) };
  };
  const runError = (target, error) => new AgyTurnError(error.message, {
    kind: error.kind,
    retryable: error.retryable,
    broken: error.broken,
    ...error.code !== void 0 ? { code: error.code } : {},
    ...error.resetAt !== void 0 ? { resetAt: error.resetAt } : {},
    ...error.stopReason !== void 0 ? { stopReason: error.stopReason } : {},
    ...target.lastMessage ? { text: target.lastMessage } : {}
  });
  const tryResumeAfter404 = async (target, outcome) => {
    if (!outcome.resumeWith || target.outcomeResumed || target.kind !== "turn" || isolated || options.ephemeral) {
      return false;
    }
    let canRetry = true;
    if (outcome.stepIndex !== void 0) {
      target.stepIndex = outcome.stepIndex;
    } else {
      const refreshed = await recordStepIndex(target);
      if (target.done.settled) return true;
      if (target.cancelRequested) {
        finish(target, { error: target.interruption ?? runAborted("agy") });
        return true;
      }
      canRetry = refreshed;
    }
    if (!canRetry) return false;
    target.outcomeResumed = true;
    target.answered = false;
    target.repliedSinceAnswer = false;
    target.replyOpen = false;
    target.freshReply = false;
    target.commandHoldRelease = false;
    target.releaseAcked = false;
    target.cancelErrorAfterRelease = false;
    target.releaseFinalizing = false;
    target.releasedTools.clear();
    delete target.lastResponse;
    delete target.promptError;
    target.buffer = "";
    target.lastMessage = target.lastCleanMessage;
    target.promptLastMessage = "";
    target.stepReadError = false;
    clearReplyTimer();
    diagnose(`transient NOT_FOUND (404); retrying once with "${outcome.resumeWith}"`);
    if (target.done.settled) return true;
    if (target.cancelRequested) {
      finish(target, { error: target.interruption ?? runAborted("agy") });
      return true;
    }
    sendPrompt(target, [{ type: "text", text: formatPromptText(outcome.resumeWith) }]);
    armInactivity();
    return true;
  };
  const suppressReleasedTools = (target) => {
    for (const id of target.releasedTools) {
      suppressedTools.add(id);
      target.openTools.delete(id);
      target.supersededCommands.delete(id);
      toolCalls.delete(id);
    }
  };
  const finalizeReleasedPrompt = async (target, { closeAfter }) => {
    if (target.done.settled || target.releaseFinalizing) return;
    target.releaseFinalizing = true;
    const finishInterrupted = () => {
      suppressReleasedTools(target);
      if (closeAfter) retiring = true;
      finish(target, { error: target.interruption ?? runAborted("agy") });
      if (closeAfter) void endProcess();
    };
    try {
      flush(target);
      if (target.cancelRequested) {
        finishInterrupted();
        return;
      }
      target.checkingOutcome = true;
      clearInactivity();
      let outcome;
      try {
        outcome = await outcomeError(target, "end_turn");
      } finally {
        target.checkingOutcome = false;
      }
      if (target.done.settled) return;
      if (target.cancelRequested) {
        finishInterrupted();
        return;
      }
      suppressReleasedTools(target);
      if (outcome) {
        if (!closeAfter && await tryResumeAfter404(target, outcome)) return;
        if (closeAfter) retiring = true;
        finish(target, { error: outcome.error });
        if (outcome.error.broken || closeAfter) {
          if (closeAfter) diagnose("agy did not answer session/cancel after commandHoldMs; closing session");
          void endProcess();
        }
        return;
      }
      if (closeAfter) retiring = true;
      await settleSuccess(target);
      if (closeAfter) {
        diagnose("agy did not answer session/cancel after commandHoldMs; closing session");
        void endProcess();
      }
    } finally {
      if (target.done.settled) target.releaseFinalizing = false;
    }
  };
  const promptsAnswered = async (target) => {
    if (target.done.settled) return;
    flush(target);
    if (target.cancelRequested) {
      if (target.commandHoldRelease) suppressReleasedTools(target);
      finish(target, { error: target.interruption ?? runAborted("agy") });
      return;
    }
    const response = target.lastResponse;
    if (target.commandHoldRelease) {
      if (target.releaseAcked || target.cancelErrorAfterRelease) {
        await finalizeReleasedPrompt(target, { closeAfter: false });
        return;
      }
    }
    if (!response) {
      finish(target, { error: target.promptError ?? new AgyTurnError("agy answered no prompt") });
      return;
    }
    const stopReason = typeof response.stopReason === "string" ? response.stopReason : "";
    if (stopReason === "end_turn" || stopReason === "refusal") {
      target.checkingOutcome = true;
      clearInactivity();
      let outcome;
      try {
        outcome = await outcomeError(target, stopReason);
      } finally {
        target.checkingOutcome = false;
      }
      if (target.done.settled) return;
      if (target.cancelRequested) {
        finish(target, { error: target.interruption ?? runAborted("agy") });
        return;
      }
      if (outcome) {
        if (await tryResumeAfter404(target, outcome)) return;
        finish(target, { error: outcome.error });
        if (outcome.error.broken) void closeWith(outcome.error);
        return;
      }
      if (stopReason === "refusal") {
        finish(target, { error: new AgyTurnError("agy refused the turn", { stopReason, ...target.lastMessage ? { text: target.lastMessage } : {} }) });
        return;
      }
      await refreshAgents();
      if (target.done.settled) return;
      if (target.kind !== "compact" && backgroundOutstanding(target)) {
        target.holding = true;
        armInactivity();
        armHoldCheck(target);
        armCommandHold(target);
        if (target.repliedSinceAnswer && !replyTimer) armReplyEnd(target, target.replyOpen);
        return;
      }
      await settleSuccess(target);
      return;
    }
    finish(target, {
      error: new AgyTurnError(
        stopReason === "cancelled" ? "agy cancelled the turn" : `agy stopped the turn: ${stopReason || "no stop reason"}`,
        { stopReason, ...target.lastMessage ? { text: target.lastMessage } : {} }
      )
    });
  };
  const sendPrompt = (target, blocks, steer) => {
    target.outstanding += 1;
    target.activitySeq += 1;
    target.freshReply = false;
    target.replyOpen = true;
    target.toolBatchClosed = true;
    if (!target.holding) clearCommandHold();
    quietUntilPrompt = false;
    armPromptAgentCheck();
    const previous = target.outstanding > 1;
    const leaveSteers = () => {
      const index = steer ? target.steers.indexOf(steer) : -1;
      if (index >= 0) target.steers.splice(index, 1);
    };
    client.request("session/prompt", { sessionId, prompt: blocks }, null).then(
      (response) => {
        target.outstanding -= 1;
        if (isRecord(response)) {
          target.lastResponse = response;
          if (target.commandHoldRelease && (response.stopReason === "cancelled" || response.stopReason === "end_turn")) {
            target.releaseAcked = true;
          }
        }
        leaveSteers();
        if (steer && !steer.settled) steer.resolve();
        target.steers.shift()?.resolve();
        if (target.outstanding === 0) {
          clearCommandHoldGrace();
          target.answered = true;
          void promptsAnswered(target);
        } else if (target.outstanding === 1 && !target.holding && !commandHoldTimer && preAnswerCommandHoldReady(target)) {
          armCommandHold(target);
        }
      },
      (error) => {
        target.outstanding -= 1;
        leaveSteers();
        const failure2 = agyRequestError(error, "agy prompt failed");
        if (steer) {
          if (!steer.settled) steer.reject(new SteerRejectedError(failure2.message));
        } else {
          target.promptError = failure2;
          if (target.commandHoldRelease && isCancelRpcError(failure2)) target.cancelErrorAfterRelease = true;
        }
        if (target.outstanding === 0) {
          clearCommandHoldGrace();
          target.answered = true;
          void promptsAnswered(target);
        } else if (target.outstanding === 1 && !target.holding && !commandHoldTimer && preAnswerCommandHoldReady(target)) {
          armCommandHold(target);
        }
      }
    );
    if (steer && previous) target.steers.push(steer);
  };
  const closeWith = async (reason) => {
    if (run) finish(run, { error: reason });
    await endProcess();
  };
  const startContinuation = (reason) => {
    if (quietUntilPrompt || closed || !options.onContinuation) return void 0;
    let handlers;
    try {
      handlers = options.onContinuation({ reason });
    } catch {
      handlers = void 0;
    }
    if (!handlers) return void 0;
    const continuation = newRun("continuation", handlers);
    continuation.onEnd = handlers.onEnd;
    continuation.done.promise.catch(() => {
    });
    run = continuation;
    return continuation;
  };
  const isOutput = (kind) => kind === "agent_message_chunk" || kind === "agent_thought_chunk" || kind === "tool_call" || kind === "tool_call_update" || kind === "plan";
  const mergeCall = (existing, update) => {
    const merged = mergeAgyToolCall(existing, update);
    return merged && withDirectToolName(merged, servers);
  };
  const handleToolUpdate = (target, update) => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : void 0;
    if (!id) return;
    const existing = toolCalls.get(id);
    const merged = mergeCall(existing, update);
    if (!merged) return;
    toolCalls.set(id, merged);
    if (isAgySubagentCall(merged)) launchedSubagent = true;
    if (!target) {
      if (isTerminalToolStatus(merged.status)) toolCalls.delete(id);
      return;
    }
    if (!target.toolUses.has(id)) {
      target.toolUses.add(id);
      if (!target.inheritedTools.has(id) && !isAgyTaskControlCall(merged) && !isAgyScheduleCall(merged)) {
        if (target.toolBatchClosed) markOpenCommandsSuperseded(target);
        target.toolBatchClosed = false;
      }
      if (!existing) target.freshReply = false;
      flush(target);
      if (isolated) {
        client.notify("session/cancel", { sessionId });
        target.cancelRequested = true;
        target.interruption = new AgyTurnError("The isolated agy run tried to use a tool", { code: "tool_used" });
        finish(target, { error: target.interruption });
        return;
      }
      safeCallback(() => target.callbacks.onToolUse?.(agyToolUse(merged)));
      if (isAgySubagentCall(merged) && !agents.has(id) && !endedAgents.has(id) && merged.status !== "failed") {
        const values = merged.rawInput ?? merged.args ?? {};
        const now = Date.now();
        const entry = {
          owner: target,
          seen: false,
          info: {
            id,
            provider: "agy",
            parentToolCallId: id,
            ...typeof values.Role === "string" ? { description: values.Role } : {},
            ...typeof values.TypeName === "string" ? { agentType: values.TypeName } : {},
            status: "running",
            startedAt: now,
            updatedAt: now
          }
        };
        agents.set(id, entry);
        target.agents.add(id);
        emitAgent(entry);
        armPromptAgentCheck();
      }
    }
    if (isTerminalToolStatus(merged.status)) {
      target.openTools.delete(id);
      target.supersededCommands.delete(id);
      target.inheritedTools.delete(id);
      const agent2 = agents.get(id);
      if (merged.status === "failed" && agent2?.info.status === "running") {
        const now = Date.now();
        agent2.info = { ...agent2.info, status: "failed", updatedAt: now, endedAt: now };
        emitAgent(agent2);
      }
      if (!target.toolResults.has(id)) {
        const resultInfo = agyToolResult(merged);
        if (resultInfo) {
          target.toolResults.add(id);
          safeCallback(() => target.callbacks.onToolResult?.(resultInfo));
        }
      }
      if (target.releasedTools.has(id)) suppressedTools.add(id);
      toolCalls.delete(id);
    } else {
      target.openTools.add(id);
    }
  };
  const handleUpdate = (update) => {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if ((kind === "tool_call" || kind === "tool_call_update") && typeof update.toolCallId === "string" && suppressedTools.has(update.toolCallId)) {
      return;
    }
    switch (kind) {
      case "config_option_update":
        applyConfig(update.configOptions);
        return;
      case "current_mode_update":
        if (typeof update.currentModeId === "string") currentMode = update.currentModeId;
        return;
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          availableCommands.clear();
          for (const command of update.availableCommands) {
            if (isRecord(command) && typeof command.name === "string") availableCommands.add(command.name);
          }
          commandsAnnounced.resolve();
        }
        return;
      case "session_info_update":
      case "user_message_chunk":
        return;
      default:
        break;
    }
    let target = run;
    const updateToolId = typeof update.toolCallId === "string" ? update.toolCallId : void 0;
    const updateStatus = typeof update.status === "string" ? update.status : void 0;
    const isPassivePreAnswerToolUpdate = Boolean(
      target && !target.answered && kind === "tool_call_update" && updateToolId !== void 0 && (target.toolUses.has(updateToolId) || toolCalls.has(updateToolId)) && (isNonDaemonExecute(toolCalls.get(updateToolId)) || isTerminalToolStatus(updateStatus))
    );
    if (!target && isOutput(kind)) target = startContinuation("output");
    if (target) armInactivity();
    if (target && isOutput(kind) && !isPassivePreAnswerToolUpdate) {
      target.activitySeq += 1;
      target.replyOpen = true;
      if (!target.holding) clearCommandHold();
      if (target.answered) target.repliedSinceAnswer = true;
    }
    if (target && kind === "usage_update") target.replyOpen = false;
    if (target && (target.answered || target.kind === "continuation") && (isOutput(kind) || kind === "usage_update")) {
      armReplyEnd(target, kind !== "usage_update" || replyOpenTools(target) > 0);
    }
    switch (kind) {
      case "agent_message_chunk": {
        const text3 = acpChunkText(update);
        if (!target || !text3) return;
        target.buffer += text3;
        target.outputChars += text3.length;
        if (text3.trim().length > 0) {
          target.freshReply = true;
          target.toolBatchClosed = true;
        }
        if (isolated && target.outputChars > ISOLATED_MAX_OUTPUT_CHARS) {
          client.notify("session/cancel", { sessionId });
          target.cancelRequested = true;
          target.interruption = new AgyTurnError("The isolated agy run wrote too much", { code: "output_too_large" });
          finish(target, { error: target.interruption });
          return;
        }
        const delta = text3;
        safeCallback(() => target.callbacks.onAssistantTextDelta?.(delta));
        return;
      }
      case "agent_thought_chunk": {
        if (target) {
          target.freshReply = false;
          target.toolBatchClosed = true;
        }
        if (target?.buffer.trim()) flush(target);
        const text3 = acpChunkText(update);
        if (target && run === target && text3) safeCallback(() => target.callbacks.onThinkingDelta?.(text3));
        return;
      }
      case "tool_call":
      case "tool_call_update":
        handleToolUpdate(target, update);
        if (target && isPassivePreAnswerToolUpdate && !target.holding) {
          if (!preAnswerCommandHoldReady(target)) clearCommandHold();
          else if (!commandHoldTimer) armCommandHold(target);
        }
        if (target && commandHoldTimer !== void 0) {
          const nextLimit = commandHoldDelay(target);
          if (nextLimit !== void 0 && commandHoldLimitMs !== void 0 && nextLimit !== commandHoldLimitMs) {
            const elapsed = nextLimit < commandHoldLimitMs ? 0 : commandHoldArmedAt !== void 0 ? Date.now() - commandHoldArmedAt : 0;
            armCommandHold(target, elapsed);
          }
        }
        return;
      case "plan": {
        const plan = target && sessionId ? agyPlanToolUse(sessionId, update) : void 0;
        if (target && plan) safeCallback(() => target.callbacks.onToolUse?.(plan));
        return;
      }
      case "usage_update": {
        const usage = agyUsage(update, currentModel());
        if (target?.kind === "compact" && target.compaction !== "completed") {
          if (target.outstanding === 0 && !target.answered) {
            lastUsage = usage;
            sizeUnknown = false;
            return;
          }
          target.usage = usage;
          if (target.answered) flush(target);
          return;
        }
        lastUsage = usage;
        sizeUnknown = false;
        if (!target) return;
        target.toolBatchClosed = true;
        target.usage = usage;
        if (target.answered || target.kind === "continuation") flush(target);
        safeCallback(() => target.callbacks.onUsage?.(usage));
        if (!target.holding && !commandHoldTimer && preAnswerCommandHoldReady(target)) armCommandHold(target);
        return;
      }
      case "compaction_update": {
        const status2 = update.status;
        if (target?.kind === "compact" && (status2 === "failed" || status2 === "cancelled")) {
          target.compaction ??= "failed";
          return;
        }
        if (status2 !== "completed") return;
        if (target?.kind === "compact") {
          if (target.compaction === "completed") return;
          target.compaction = "completed";
        }
        lastUsage = void 0;
        sizeUnknown = true;
        if (!target) return;
        delete target.usage;
        safeCallback(() => target.callbacks.onCompaction?.({ trigger: target.kind === "compact" ? "manual" : "auto" }));
        return;
      }
      default:
        return;
    }
  };
  const stopUpdates = client.onNotification((method, params) => {
    if (method !== "session/update" || !isRecord(params)) return;
    if (sessionId && params.sessionId !== sessionId) return;
    if (isRecord(params.update)) handleUpdate(params.update);
  });
  const stopRequests = client.onServerRequest(async (request) => {
    if (request.method !== "session/request_permission") {
      throw new UnsupportedServerRequestError(request.method);
    }
    const params = isRecord(request.params) ? request.params : {};
    if (params.sessionId !== sessionId || isolated) return ACP_CANCELLED;
    const choices = permissionOptions(params.options);
    const update = isRecord(params.toolCall) ? params.toolCall : {};
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    const merged = mergeCall(toolCalls.get(toolCallId), update);
    if (merged) toolCalls.set(toolCallId, merged);
    const kind = toolCallId.startsWith("interaction_") ? "question" : "approval";
    if (kind === "approval" && options.dangerouslySkipPermissions) {
      const id = choices.find((choice) => choice.kind === "allow_once")?.optionId;
      return id ? acpSelected(id) : ACP_CANCELLED;
    }
    const target = run ?? startContinuation("permission");
    if (!target) return ACP_CANCELLED;
    const callback = target.callbacks.onPermissionRequest;
    if (!callback || !merged) return acpRejected(kind, choices);
    pendingPermissions += 1;
    try {
      return await askAcpPermission({ kind, toolCall: agyToolUse(merged), choices, callback, ended: target.ended.signal });
    } finally {
      pendingPermissions -= 1;
      if (run === target) {
        armInactivity();
        if (pendingPermissions === 0 && !replyTimer && !target.done.settled && (target.holding || target.kind === "continuation")) {
          armReplyEnd(target, (target.kind === "continuation" || target.repliedSinceAnswer) && target.replyOpen);
        }
      }
    }
  });
  const stopStderr = client.onStderr((chunk) => {
    const target = run;
    if (target) safeCallback(() => target.callbacks.onStderr?.(chunk));
  });
  const stopClose = client.onClose((error) => {
    const wasClosed = closed;
    closed = true;
    if (run) finish(run, { error });
    if (!wasClosed) interruptAgents();
    tellClosed(error);
  });
  const defaults = {};
  let pendingSettings = Promise.resolve();
  const setOption = async (option, value) => {
    const response = await client.request("session/set_config_option", {
      sessionId,
      configId: option.id,
      value
    });
    sentValues.set(option.id, value);
    if (isRecord(response)) applyConfig(response.configOptions);
  };
  const applySettings = async (wanted) => {
    const { mode, model, effort } = wanted;
    if (mode !== void 0) {
      if (availableModes.length > 0 && !availableModes.includes(mode)) {
        throw new AgyTurnError(`agy mode "${mode}" is not one of ${availableModes.join(", ")}`, {
          kind: "invalid_request",
          code: "mode_unavailable"
        });
      }
      if (mode !== currentMode) {
        const modeOption = findOption(configOptions, "mode");
        if (modeOption) await setOption(modeOption, mode);
        else await client.request("session/set_mode", { sessionId, modeId: mode });
        currentMode = mode;
      }
    }
    const modelId = model === "default" ? defaults.model : model;
    if (modelId !== void 0) {
      const modelOption = findOption(configOptions, "model");
      if (modelOption) {
        const listed = modelOption.values.map((choice) => choice.value);
        const known = listed.includes(modelId) || listed.some((value) => modelId.startsWith(`${value}-`));
        if (!known) {
          throw new AgyTurnError(`agy model "${modelId}" is not available; choose one of ${listed.join(", ")}`, {
            kind: "invalid_request",
            code: "model_unavailable"
          });
        }
        const current = sentValues.get(modelOption.id) ?? modelOption.currentValue;
        if (modelId !== current) await setOption(modelOption, modelId);
      }
    }
    if (effort !== void 0) {
      const thought = findOption(configOptions, "thought_level");
      if (thought) {
        const levels = thought.values.map((choice) => choice.value);
        if (!levels.includes(effort)) {
          throw new AgyTurnError(`agy effort "${effort}" is not one of ${levels.join(", ")}`, {
            kind: "invalid_request",
            code: "effort_unavailable"
          });
        }
        if (effort !== thought.currentValue) await setOption(thought, effort);
      }
    }
  };
  const eagerServers = agyAtLeast(agent, EAGER_SERVERS_FROM) ? servers.filter((name) => options.eagerMcpServers?.includes(name)) : [];
  const antigravity = {
    ...options.appendSystemPrompt && appendViaMeta ? { systemPrompt: { append: options.appendSystemPrompt } } : {},
    ...eagerServers.length > 0 ? { eagerMcpServers: eagerServers } : {}
  };
  const openParams = {
    cwd,
    mcpServers: acpMcpServers(options.mcpServers ?? []),
    ...Object.keys(antigravity).length > 0 ? { _meta: { antigravity } } : {}
  };
  if (options.resumeSessionId && !hasCapability(agent.capabilities, "sessionCapabilities", "resume")) {
    throw new AgyTurnError("This agy cannot resume sessions", { kind: "unsupported", code: "resume_unsupported" });
  }
  let openedRecord;
  if (options.forkSessionId) {
    const fork = await context.holdFor(requestAgyFork(context, options.forkSessionId, openParams, OPEN_TIMEOUT_MS));
    sessionId = fork.sessionId;
    openedRecord = fork.opened;
  } else {
    let opened;
    try {
      opened = options.resumeSessionId ? await client.request("session/resume", { sessionId: options.resumeSessionId, ...openParams }, OPEN_TIMEOUT_MS) : await client.request("session/new", openParams, OPEN_TIMEOUT_MS);
    } catch (error) {
      throw agyRequestError(error, "agy could not open the session");
    }
    openedRecord = isRecord(opened) ? opened : {};
    if (!options.resumeSessionId) {
      if (typeof openedRecord.sessionId !== "string" || !openedRecord.sessionId) {
        throw new AgyTurnError("agy did not return a session id");
      }
      sessionId = openedRecord.sessionId;
    }
  }
  context.onOpened(sessionId);
  await lease?.opened(servers.filter((name) => !eagerServers.includes(name)));
  if (options.signal?.aborted) throw new AbortError();
  applyModes(openedRecord.modes);
  applyConfig(openedRecord.configOptions);
  defaults.model = findOption(configOptions, "model")?.currentValue;
  try {
    await applySettings({
      model: options.model,
      effort: options.effort,
      mode: isolated ? "default" : options.mode
    });
  } catch (error) {
    throw agyRequestError(error, "agy could not apply the session's settings");
  }
  const baseline = {
    mode: currentMode,
    model: currentModel(),
    effort: findOption(configOptions, "thought_level")?.currentValue
  };
  function newRun(kind, callbacks) {
    return {
      kind,
      callbacks,
      done: createDeferred(),
      outstanding: 0,
      buffer: "",
      lastMessage: "",
      lastCleanMessage: "",
      promptLastMessage: "",
      outputChars: 0,
      toolUses: /* @__PURE__ */ new Set(),
      toolResults: /* @__PURE__ */ new Set(),
      openTools: /* @__PURE__ */ new Set(),
      inheritedTools: new Set(toolCalls.keys()),
      toolBatchClosed: false,
      supersededCommands: /* @__PURE__ */ new Set(),
      agents: /* @__PURE__ */ new Set(),
      holding: false,
      answered: false,
      replyOpen: false,
      freshReply: false,
      activitySeq: 0,
      repliedSinceAnswer: false,
      cancelRequested: false,
      commandHoldRelease: false,
      releaseAcked: false,
      cancelErrorAfterRelease: false,
      releaseFinalizing: false,
      releasedTools: /* @__PURE__ */ new Set(),
      outcomeResumed: false,
      checkingOutcome: false,
      stepReadError: false,
      ended: new AbortController(),
      steers: []
    };
  }
  const interrupt = (target, error) => {
    if (target.done.settled) return;
    clearCommandHoldGrace();
    target.interruption = error;
    target.ended.abort();
    if (target.outstanding === 0) {
      finish(target, { error });
      return;
    }
    target.cancelRequested = true;
    quietUntilPrompt = true;
    client.notify("session/cancel", { sessionId });
    const grace = setTimeout(() => {
      if (target.done.settled) return;
      void closeWith(error);
    }, interruptGraceMs);
    grace.unref?.();
    target.done.promise.then(() => clearTimeout(grace), () => clearTimeout(grace));
  };
  const start = async (kind, turnOptions) => {
    if (closed || retiring) throw new Error("agy session is closed");
    if (run && run.kind !== "continuation") throw new Error("agy session already has an active turn");
    if (turnOptions.signal?.aborted) throw runAborted("agy");
    const previous = run;
    const target = newRun(kind, turnOptions);
    target.done.promise.catch(() => {
    });
    run = target;
    if (previous) {
      flush(previous);
      finish(previous, { result: result(previous) });
    }
    const abort = () => interrupt(target, runAborted("agy"));
    turnOptions.signal?.addEventListener("abort", abort, { once: true });
    safeCallback(() => turnOptions.onSessionId?.(sessionId));
    const timer = turnOptions.timeoutMs === void 0 ? void 0 : setTimeout(() => interrupt(target, runTimedOut("agy", turnOptions.timeoutMs)), turnOptions.timeoutMs);
    const prepare = async () => {
      if (kind === "compact") {
        if (!commandsAnnounced.settled) {
          await Promise.race([commandsAnnounced.promise, sleepAbortable(COMMANDS_WAIT_MS, target.ended.signal)]);
        }
        if (target.done.settled) return;
        if (!availableCommands.has("compact")) {
          finish(target, {
            error: new AgyTurnError("This agy session offers no /compact command", {
              kind: "unsupported",
              code: "compaction_unsupported"
            })
          });
          return;
        }
      }
      await pendingSettings;
      if (target.done.settled) return;
      const model = turnOptions.model === "default" ? defaults.model : turnOptions.model ?? baseline.model;
      const effort = turnOptions.effort ?? (model === baseline.model ? baseline.effort : void 0);
      const applying = applySettings({ model, effort, mode: isolated ? "default" : turnOptions.mode ?? baseline.mode });
      pendingSettings = applying.catch(() => {
      });
      await applying;
      if (target.done.settled) return;
      const blocks = [];
      blocks.push({ type: "text", text: formatPromptText(turnOptions.prompt) });
      if (turnOptions.imagePaths?.length) {
        const prompt = agent.capabilities.promptCapabilities;
        if (!isRecord(prompt) || prompt.image !== true) {
          throw new AgyTurnError("This agy takes no images", { kind: "unsupported", code: "images_unsupported" });
        }
        for (const path of turnOptions.imagePaths) blocks.push(await agyImageBlock(path));
      }
      await recordStepIndex(target);
      if (target.done.settled || target.interruption) return;
      if (kind === "compact") {
        if (lastUsage) target.usedBefore = lastUsage.contextTokens;
        if (!target.done.settled) safeCallback(() => target.callbacks.onCompactionStart?.({ trigger: "manual" }));
      }
      if (target.done.settled || target.interruption) return;
      sendPrompt(target, blocks);
      armInactivity();
    };
    try {
      prepare().catch((error) => finish(target, { error: agyRequestError(error, "agy turn failed") }));
      return await target.done.promise;
    } finally {
      turnOptions.signal?.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  };
  const idle = () => !run && toolCalls.size === 0 && !launchedSubagent;
  const shut = (keepProcess) => {
    if (closePromise) return closePromise;
    const wasClosed = closed;
    const keep = keepProcess && lease !== void 0 && !closed && !retiring && idle();
    closed = true;
    if (run) finish(run, { error: new Error("agy session closed") });
    interruptAgents();
    closePromise = (async () => {
      let answered = false;
      if (!wasClosed && hasCapability(agent.capabilities, "sessionCapabilities", "close")) {
        answered = await client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS).then(() => true, () => false);
      }
      if (keep && answered && idle()) {
        for (const stop of [stopUpdates, stopRequests, stopStderr, stopClose]) stop();
        await lease.release(sessionId);
        tellClosed(new Error("agy session closed"));
        return;
      }
      client.close();
      await whenExited;
      await removeThrowawayFiles(options, root, sessionId);
      await context.removeTempCwd();
    })();
    return closePromise;
  };
  const close = () => shut(true);
  function endProcess() {
    return shut(false);
  }
  return {
    get sessionId() {
      return sessionId;
    },
    cwd,
    get closed() {
      return closed;
    },
    outcomeSource: stepReader ? "steps-db" : "stop-reason",
    runTurn(turnOptions) {
      return start("turn", turnOptions);
    },
    compact(compactOptions) {
      if (commandsAnnounced.settled && !availableCommands.has("compact")) {
        return Promise.reject(new AgyTurnError("This agy session offers no /compact command", {
          kind: "unsupported",
          code: "compaction_unsupported"
        }));
      }
      const prompt = compactOptions.instructions ? `/compact ${compactOptions.instructions}` : "/compact";
      return start("compact", { ...compactOptions, prompt });
    },
    steer({ prompt }) {
      const target = run;
      if (closed || !target || target.kind !== "turn" || target.outstanding === 0 || target.done.settled || target.cancelRequested || target.commandHoldRelease) {
        return Promise.reject(new SteerRejectedError("agy session has no prompt running to steer"));
      }
      const accepted = createDeferred();
      sendPrompt(target, [{ type: "text", text: prompt }], accepted);
      return accepted.promise;
    },
    onClose(handler) {
      if (closedBy) {
        const error = closedBy;
        safeCallback(() => handler(error));
        return () => {
        };
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    close
  };
}

// src/run-agy.ts
async function runAgy(opts) {
  if (opts.signal?.aborted) throw runAborted("agy");
  const {
    prompt,
    cwd,
    executablePath,
    env,
    signal,
    timeoutMs,
    spawnFn,
    imagePaths,
    onPermissionRequest,
    onSessionId,
    onAssistantText,
    onAssistantTextDelta,
    onThinkingDelta,
    onToolUse,
    onToolResult,
    onBackgroundAgentUpdate,
    onStderr,
    onUsage,
    onCompaction,
    onMcpStatus,
    onMcpElicitation,
    ...sessionOptions
  } = opts;
  const session = await createAgySession({
    cwd,
    ...sessionOptions,
    ...withoutUndefined({ executablePath, env, spawnFn, signal })
  });
  try {
    return await session.runTurn({
      prompt,
      ...withoutUndefined({
        imagePaths,
        signal,
        timeoutMs,
        onPermissionRequest,
        onSessionId,
        onAssistantText,
        onAssistantTextDelta,
        onThinkingDelta,
        onToolUse,
        onToolResult,
        onBackgroundAgentUpdate,
        onStderr,
        onUsage,
        onCompaction,
        onMcpStatus,
        onMcpElicitation
      })
    });
  } finally {
    await session.close();
  }
}

// src/opencode-session.ts
import { mkdtemp as mkdtemp2, rm as rm2 } from "node:fs/promises";
import { tmpdir as tmpdir2 } from "node:os";
import { join as join4, resolve as resolve3 } from "node:path";

// src/opencode-config.ts
import { readFileSync } from "node:fs";
var rule = (action, effect, resource = "*") => ({ action, resource, effect });
var policy = (resource, effect, action = "tool.use") => ({ action, resource, effect });
var NO_QUESTION_TOOL = rule("question", "deny");
var READS = [
  rule("read", "allow"),
  rule("glob", "allow"),
  rule("grep", "allow"),
  rule("skill", "allow"),
  rule("read", "ask", "*.env"),
  rule("read", "ask", "*.env.*"),
  rule("read", "allow", "*.env.example")
];
var READ_ONLY_ACTIONS = ["read", "glob", "grep", "webfetch", "websearch", "skill", "subagent", "external_directory"];
function readOnlyPolicies(subagents) {
  return [
    policy("*", "deny"),
    ...READ_ONLY_ACTIONS.filter((action) => subagents || action !== "subagent").map((action) => policy(`${action}:*`, "allow"))
  ];
}
function preset(input3) {
  const plain = { config: {}, disableProjectConfig: false, answerOnce: false };
  if (input3.role === "isolated") {
    return {
      config: { policies: [policy("*", "deny"), policy("*", "deny", "mcp.use"), policy("*", "deny", "plugin.use")] },
      disableProjectConfig: true,
      answerOnce: false
    };
  }
  if (input3.role === "side-fork") {
    return { config: { policies: readOnlyPolicies(false) }, disableProjectConfig: true, mode: "plan", answerOnce: false };
  }
  if (input3.permissionMode === void 0) return plain;
  switch (input3.permissionMode) {
    case "manual":
      return { ...plain, config: { permissions: [rule("*", "ask"), ...READS, rule("external_directory", "ask")] } };
    case "acceptEdits":
      return {
        ...plain,
        config: { permissions: [rule("*", "ask"), ...READS, rule("edit", "allow"), rule("external_directory", "ask")] }
      };
    case "bypassPermissions":
      return { config: { permissions: [rule("*", "allow")] }, disableProjectConfig: false, answerOnce: true };
    case "plan":
      return { config: { policies: readOnlyPolicies(true) }, disableProjectConfig: true, mode: "plan", answerOnce: false };
  }
}
var APPENDED_ARRAYS = /* @__PURE__ */ new Set(["permissions", "policies"]);
function mergeOpencodeConfig(base, extra) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = merged[key];
    if (APPENDED_ARRAYS.has(key) && Array.isArray(current) && Array.isArray(value)) {
      merged[key] = [...current, ...value];
    } else if (isRecord(current) && isRecord(value)) {
      merged[key] = mergeOpencodeConfig(current, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}
function opencodeLaunch(input3) {
  const chosen = preset(input3);
  const host = input3.role === "isolated" ? void 0 : input3.config;
  const config = !host ? chosen.config : input3.role === "side-fork" ? mergeOpencodeConfig(host, chosen.config) : mergeOpencodeConfig(chosen.config, host);
  const asks = input3.role === "side-fork" || input3.role === "session" && input3.permissionMode !== void 0;
  return { ...chosen, config: asks ? mergeOpencodeConfig(config, { permissions: [NO_QUESTION_TOOL] }) : config };
}
function parseJsonc(text3) {
  let out = "";
  for (let i = 0; i < text3.length; i++) {
    const char = text3[i];
    if (char === '"') {
      const start = i;
      for (i++; i < text3.length && text3[i] !== '"'; i++) if (text3[i] === "\\") i++;
      out += text3.slice(start, i + 1);
    } else if (char === "/" && text3[i + 1] === "/") {
      while (i < text3.length && text3[i] !== "\n") i++;
      out += "\n";
    } else if (char === "/" && text3[i + 1] === "*") {
      const end = text3.indexOf("*/", i + 2);
      i = end < 0 ? text3.length : end + 1;
      out += " ";
    } else if (char === ",") {
      const rest = /^[\s]*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|[\s])*[}\]]/.exec(text3.slice(i + 1));
      if (!rest) out += char;
    } else {
      out += char;
    }
  }
  return JSON.parse(out);
}
var configError = (message) => new OpencodeTurnError(message, { kind: "invalid_request", code: "invalid_config" });
function configObject(text3, source) {
  let parsed;
  try {
    parsed = parseJsonc(text3);
  } catch (error) {
    throw configError(`OpenCode config from ${source} is not valid JSONC: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw configError(`OpenCode config from ${source} is not a JSON object.`);
  return parsed;
}
function opencodeChildEnv(base, launch) {
  const env = childEnv("opencode", base);
  let host = {};
  if (launch.disableProjectConfig && env.OPENCODE_CONFIG) {
    const file = env.OPENCODE_CONFIG;
    let text3;
    try {
      text3 = readFileSync(file, "utf8");
    } catch (error) {
      throw configError(`Cannot read the OpenCode config in OPENCODE_CONFIG (${file}): ${error instanceof Error ? error.message : String(error)}`);
    }
    host = configObject(text3, `OPENCODE_CONFIG (${file})`);
    delete env.OPENCODE_CONFIG;
  }
  if (env.OPENCODE_CONFIG_CONTENT) {
    host = mergeOpencodeConfig(host, configObject(env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT"));
  }
  if (Object.keys(launch.config).length > 0) {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(mergeOpencodeConfig(host, launch.config));
  } else if (Object.keys(host).length > 0) {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(host);
  }
  if (launch.disableProjectConfig) {
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
  }
  return env;
}

// src/opencode-client.ts
import { spawn as nodeSpawn5 } from "node:child_process";
var INITIALIZE_TIMEOUT_MS2 = 6e4;
var SUPPORTED_MAJOR = 2;
var CLIENT_INFO3 = { name: "agent-cli-runner", title: "Agent CLI Runner", version };
var CHILD_SESSION_UPDATES = "opencode/child-session-updates";
var QUOTA_EXHAUSTED2 = -32003;
function opencodeRequestError(error, fallback, now = Date.now()) {
  if (error instanceof OpencodeTurnError || error instanceof AbortError) return error;
  if (!(error instanceof Error)) return new OpencodeTurnError(fallback, { cause: error });
  const { code, data } = error;
  const details2 = isRecord(data) ? data : {};
  const status2 = typeof details2.status === "number" ? details2.status : void 0;
  const message = error.message || fallback;
  const text3 = message.toLowerCase();
  const codeOption = typeof code === "number" || typeof code === "string" ? { code } : {};
  const retryAfterMs = typeof details2.retryAfterMs === "number" && details2.retryAfterMs > 0 ? details2.retryAfterMs : void 0;
  if (code === QUOTA_EXHAUSTED2 || status2 === 429 || /\b429\b|rate.?limit|quota|usage limit|too many requests|insufficient (credits|balance)/.test(text3)) {
    return new OpencodeTurnError(message, {
      kind: "usage_limit",
      retryable: true,
      ...codeOption,
      ...retryAfterMs !== void 0 ? { resetAt: new Date(now + retryAfterMs).toISOString() } : {},
      cause: error
    });
  }
  if (status2 === 401 || status2 === 403 || /\b401\b|\b403\b|unauthori[sz]ed|auth(entication)? required|api key|opencode auth login|not logged in/.test(text3)) {
    return new OpencodeTurnError(message, { kind: "auth_required", ...codeOption, cause: error });
  }
  if (code === -32601) return new OpencodeTurnError(message, { kind: "unsupported", code, cause: error });
  if (code === -32602) return new OpencodeTurnError(message, { kind: "invalid_request", code, cause: error });
  if (codeOption.code === void 0) return error;
  return new OpencodeTurnError(message, { ...codeOption, cause: error });
}
function majorVersion(value) {
  const match = value ? /(\d+)\.\d+\.\d+/.exec(value) : null;
  return match ? Number(match[1]) : void 0;
}
async function startOpencodeAcp(options) {
  const { client, whenExited } = startJsonRpcProcess({
    cli: "opencode",
    label: "opencode acp",
    spawnFn: options.spawnFn ?? nodeSpawn5,
    command: options.executablePath || "opencode",
    args: ["acp"],
    cwd: options.cwd,
    env: options.env,
    jsonrpcField: true
  });
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (options.signal?.aborted) throw new AbortError();
    const initialized = await raceTimeout(
      [client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { compaction: {} },
          _meta: { [CHILD_SESSION_UPDATES]: true }
        },
        clientInfo: CLIENT_INFO3
      }, null)],
      INITIALIZE_TIMEOUT_MS2,
      () => new OpencodeTurnError("opencode acp initialize timed out", { code: "timeout" })
    );
    const result = isRecord(initialized) ? initialized : {};
    const agentInfo2 = isRecord(result.agentInfo) ? result.agentInfo : {};
    const agentVersion = typeof agentInfo2.version === "string" ? agentInfo2.version : void 0;
    if (majorVersion(agentVersion) !== SUPPORTED_MAJOR) {
      throw new OpencodeTurnError(
        `OpenCode ${agentVersion ?? "of an unknown version"} is not supported: this library needs OpenCode 2.x (npm install -g @opencode/cli)`,
        { kind: "unsupported", code: "unsupported_version" }
      );
    }
    const meta = isRecord(result._meta) ? result._meta : {};
    const steering = isRecord(meta.steering) && meta.steering.supported === true;
    return {
      client,
      whenExited,
      agent: {
        ...agentVersion ? { version: agentVersion } : {},
        capabilities: isRecord(result.agentCapabilities) ? result.agentCapabilities : {},
        steering
      }
    };
  } catch (error) {
    client.close();
    if (options.signal?.aborted) throw new AbortError();
    throw opencodeRequestError(error, "opencode acp failed to start");
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

// src/opencode-items.ts
import { resolve as resolve2 } from "node:path";
var TOOL_NAMES2 = {
  skill: "Skill",
  shell: "Bash",
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  apply_patch: "Edit",
  patch: "Edit",
  glob: "Glob",
  grep: "Grep",
  list: "LS",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  todowrite: "TodoWrite",
  subagent: "Agent",
  task: "Agent"
};
var FILE_TOOLS2 = /* @__PURE__ */ new Set(["Read", "Write", "Edit"]);
function input2(call) {
  return call.rawInput ?? call.args;
}
function field2(call, names) {
  const values = input2(call);
  if (!values) return void 0;
  for (const name of names) {
    if (values[name] !== void 0) return values[name];
  }
  return void 0;
}
function opencodeToolName(call) {
  const name = call.name ?? call.title ?? "";
  if (Object.hasOwn(TOOL_NAMES2, name)) return TOOL_NAMES2[name];
  return name || "Tool";
}
function summarize2(call, name) {
  switch (name) {
    case "Skill":
      return normalizeSummary(field2(call, ["id"]));
    case "Bash":
      return normalizeSummary(field2(call, ["command"]));
    case "Glob":
    case "Grep":
      return normalizeSummary(field2(call, ["pattern"]));
    case "WebFetch":
      return normalizeSummary(field2(call, ["url"]));
    case "WebSearch":
      return normalizeSummary(field2(call, ["query"]));
    case "Agent":
      return normalizeSummary(field2(call, ["description"]));
    default:
      break;
  }
  if (FILE_TOOLS2.has(name) || name === "LS") {
    return normalizeSummary(field2(call, ["path", "filePath"])) ?? normalizeSummary(call.locations?.[0]?.path);
  }
  return void 0;
}
function nestedNames(value) {
  if (!Array.isArray(value)) return [];
  const names = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.tool !== "string") return [];
    const parts = item.tool.split(".");
    const name = parts.length === 2 ? mcpToolName(parts[0], parts[1]) : item.tool === "search" ? "ToolSearch" : void 0;
    if (!name) return [];
    names.push(name);
  }
  return names;
}
function metadata(call) {
  return isRecord(call.rawOutput) && isRecord(call.rawOutput.metadata) ? call.rawOutput.metadata : {};
}
function opencodeEditPaths(call, cwd, paths = /* @__PURE__ */ new Map()) {
  const files = metadata(call).files;
  const extra = [field2(call, ["path", "filePath"]), ...Array.isArray(files) ? files.filter(isRecord).map((file) => file.file) : []];
  for (const path of acpPaths(call, extra)) {
    const key = cwd ? resolve2(cwd, path) : path;
    if (!paths.has(key)) paths.set(key, path);
  }
  return paths;
}
function opencodeToolUse(call, knownPaths) {
  const name = opencodeToolName(call);
  if (name === "execute") {
    const names = nestedNames(metadata(call).toolCalls);
    if (names.length === 1) return { callId: call.toolCallId, name: names[0] };
    if (names.length > 1) return { callId: call.toolCallId, name: "ExecuteBatch", nestedToolNames: names };
  }
  const paths = name === "Edit" ? knownPaths ?? [...opencodeEditPaths(call).values()] : [];
  const summary = normalizeSummary(paths[0]) ?? summarize2(call, name);
  const values = input2(call);
  return {
    callId: call.toolCallId,
    name,
    ...paths.length > 1 || paths.length && paths[0] !== summary ? { filePaths: paths } : {},
    ...summary ? { summary } : {},
    ...values ? { input: values } : {}
  };
}
function exitCode2(call) {
  const output = call.rawOutput;
  if (!isRecord(output)) return void 0;
  const meta = metadata(call);
  for (const value of [meta.exit, meta.exitCode, output.exitCode, output.exit_code]) {
    if (typeof value === "number") return value;
  }
  return void 0;
}
function opencodeToolResult(call) {
  return acpToolResult(call, exitCode2(call), { preferContent: true });
}
function opencodeBackgroundShell(call) {
  const meta = metadata(call);
  return meta.status === "running" && typeof meta.shellID === "string" ? meta.shellID : void 0;
}
function opencodeAgentStatus(status2) {
  switch (status2) {
    case "created":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "interrupted";
    default:
      return void 0;
  }
}
var SESSION_ID = /\bsessionID: (ses_[A-Za-z0-9]+)/;
function opencodeChildSessionId(call) {
  const texts = [];
  const collect = (value) => {
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (isRecord(value)) Object.values(value).forEach(collect);
  };
  collect(call.content);
  collect(call.rawOutput);
  for (const text3 of texts) {
    const match = SESSION_ID.exec(text3);
    if (match) return match[1];
  }
  return void 0;
}
function opencodeTargetChildSessionId(call) {
  for (const source of [call.rawInput, call.args]) {
    if (!source) continue;
    const value = source.sessionID;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return void 0;
}

// src/session-registry.ts
function createSessionRegistry(busyError) {
  const open = /* @__PURE__ */ new Map();
  const reserved = /* @__PURE__ */ new Set();
  const busy = (key, except) => reserved.has(key) || [...open.get(key) ?? []].some((handle) => handle !== except && handle.busy());
  return {
    register(key, handle) {
      const handles = open.get(key) ?? /* @__PURE__ */ new Set();
      handles.add(handle);
      open.set(key, handles);
      return () => {
        handles.delete(handle);
        if (handles.size === 0 && open.get(key) === handles) open.delete(key);
      };
    },
    busy,
    reserve(key) {
      if (busy(key)) throw busyError(key);
      reserved.add(key);
      return () => {
        reserved.delete(key);
      };
    }
  };
}

// src/opencode-session.ts
var OPENCODE_INTERRUPT_GRACE_MS = 15e3;
var OPENCODE_REPLY_QUIET_MS = 3e3;
var OPENCODE_SUBAGENT_HOLD_MS = 10 * 6e4;
var FIRST_REPLY_MS = 6e4;
var COMMANDS_WAIT_MS2 = 5e3;
var MAX_TIMER_MS = 2147483647;
var OPEN_TIMEOUT_MS2 = 6e4;
var CLOSE_TIMEOUT_MS2 = 2e3;
var DELETE_TIMEOUT_MS = 1e4;
var SETTINGS_RESTORE_MS = 1e4;
var CHILD_UPDATE = "opencode/session/child_update";
var CHILD_SESSION_META = "opencode/child-session";
var sessionBusy = (sessionId) => new OpencodeTurnError(`OpenCode session ${sessionId} is busy`, {
  kind: "invalid_request",
  code: "session_busy"
});
var sessions = createSessionRegistry(sessionBusy);
function opencodeSessionBusy(sessionId) {
  return sessions.busy(sessionId);
}
function reserveOpencodeSession(sessionId) {
  return sessions.reserve(sessionId);
}
function answeredByAgent(error) {
  return error instanceof Error && typeof error.code === "number";
}
async function deleteOpencodeSessions(input3) {
  if (input3.ids.length === 0) return;
  const note = (message) => safeCallback(() => input3.onDiagnostic?.(message));
  const remove = async (client, ids2) => {
    const unreached = [];
    for (const sessionId of ids2) {
      await client.request("session/delete", { sessionId }, DELETE_TIMEOUT_MS).catch((error) => {
        if (answeredByAgent(error)) note(`OpenCode did not delete session ${sessionId}: ${errorMessage(error)}`);
        else unreached.push(sessionId);
      });
    }
    return unreached;
  };
  let ids = input3.ids;
  if (input3.client) {
    ids = await remove(input3.client, ids);
    if (ids.length === 0) return;
  }
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), DELETE_TIMEOUT_MS);
  deadline.unref?.();
  try {
    const fresh = await input3.start(controller.signal);
    try {
      const left = await remove(fresh.client, ids);
      if (left.length > 0) note(`Could not reach OpenCode to delete sessions ${left.join(", ")}`);
    } finally {
      fresh.client.close();
    }
  } catch (error) {
    note(`Could not delete OpenCode sessions ${ids.join(", ")}: ${errorMessage(error)}`);
  } finally {
    clearTimeout(deadline);
  }
}
function positive(name, value) {
  if (value !== void 0 && !(Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS)) {
    throw new Error(`${name} must be a positive number of milliseconds, at most ${MAX_TIMER_MS}`);
  }
}
function validate(options) {
  positive("interruptGraceMs", options.interruptGraceMs);
  positive("replyQuietMs", options.replyQuietMs);
  positive("subagentHoldMs", options.subagentHoldMs);
  if (options.forkSessionId && options.resumeSessionId) {
    throw new Error("An OpenCode session cannot both resume and fork a session");
  }
  if (options.ephemeral && options.resumeSessionId) throw new Error("ephemeral OpenCode sessions cannot resume a session");
  if (options.isolated) {
    if (options.resumeSessionId || options.forkSessionId) throw new Error("isolated OpenCode runs cannot resume or fork a session");
    if (options.permissionMode !== void 0) throw new Error("isolated OpenCode runs cannot set a permission mode");
    if (options.mode !== void 0) throw new Error("isolated OpenCode runs cannot set a mode");
    if (options.mcpServers?.length) throw new Error("isolated OpenCode runs cannot take MCP servers");
    if (options.config !== void 0) throw new Error("isolated OpenCode runs cannot take config");
  }
  if (options.mcpServers?.some((server) => "url" in server && server.type === "sse")) {
    throw new OpencodeTurnError("OpenCode takes stdio and http MCP servers, not sse", {
      kind: "invalid_request",
      code: "mcp_sse_unsupported"
    });
  }
}
async function createOpencodeSession(options) {
  validate(options);
  const role = options.isolated ? "isolated" : options.forkSessionId ? "side-fork" : "session";
  const launch = opencodeLaunch({
    role,
    ...options.permissionMode ? { permissionMode: options.permissionMode } : {},
    ...options.config ? { config: options.config } : {}
  });
  const env = opencodeChildEnv(options.env ?? process.env, launch);
  const cwd = options.isolated ? await mkdtemp2(join4(tmpdir2(), "agent-cli-runner-opencode-")) : resolve3(options.cwd);
  const removeTempCwd = async () => {
    if (options.isolated) await rm2(cwd, { recursive: true, force: true }).catch(() => {
    });
  };
  const start = (signal) => startOpencodeAcp({
    cwd,
    env,
    signal,
    ...options.executablePath ? { executablePath: options.executablePath } : {},
    ...options.spawnFn ? { spawnFn: options.spawnFn } : {}
  });
  let started;
  try {
    started = await startOpencodeAcp({
      cwd,
      env,
      ...options.executablePath ? { executablePath: options.executablePath } : {},
      ...options.spawnFn ? { spawnFn: options.spawnFn } : {},
      ...options.signal ? { signal: options.signal } : {}
    });
  } catch (error) {
    await removeTempCwd();
    throw error;
  }
  const { client } = started;
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  const owned = [];
  const owns = role !== "session" || options.ephemeral === true;
  try {
    if (options.signal?.aborted) throw new AbortError();
    return await openSession2({
      options,
      cwd,
      started,
      launchMode: launch.mode,
      answerOnce: launch.answerOnce,
      owns,
      owned,
      start,
      removeTempCwd
    });
  } catch (error) {
    const alive = !options.signal?.aborted;
    await deleteOpencodeSessions({
      ids: owned,
      ...alive ? { client } : {},
      start,
      ...options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}
    });
    client.close();
    await started.whenExited;
    await removeTempCwd();
    throw options.signal?.aborted ? new AbortError() : error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
function agentInfo(agent, group, name) {
  return hasCapability(agent.capabilities, group, name);
}
async function openSession2(context) {
  const { options, cwd, started } = context;
  const { client, whenExited, agent } = started;
  const isolated = options.isolated === true;
  const interruptGraceMs = options.interruptGraceMs ?? OPENCODE_INTERRUPT_GRACE_MS;
  const replyQuietMs = options.replyQuietMs ?? OPENCODE_REPLY_QUIET_MS;
  const subagentHoldMs = options.subagentHoldMs ?? OPENCODE_SUBAGENT_HOLD_MS;
  const note = (message) => safeCallback(() => options.onDiagnostic?.(message));
  const unsupported = (message, code) => new OpencodeTurnError(message, { kind: "unsupported", code });
  if (context.owns && !agentInfo(agent, "sessionCapabilities", "delete")) {
    throw unsupported("This OpenCode cannot delete sessions, so it cannot run an isolated, ephemeral or forked session", "delete_unsupported");
  }
  if (options.resumeSessionId && !agentInfo(agent, "sessionCapabilities", "resume")) {
    throw unsupported("This OpenCode cannot resume sessions", "resume_unsupported");
  }
  if (options.forkSessionId && !agentInfo(agent, "sessionCapabilities", "fork")) {
    throw unsupported("This OpenCode cannot fork sessions", "fork_unsupported");
  }
  let sessionId = options.resumeSessionId ?? "";
  let ready = false;
  let closed = false;
  let clientDead = false;
  let closePromise;
  let configOptions = [];
  const availableCommands = /* @__PURE__ */ new Set();
  const callKey = (owner, id) => JSON.stringify([owner, id]);
  const toolCalls = /* @__PURE__ */ new Map();
  const children = /* @__PURE__ */ new Map();
  const unlinkedCalls = /* @__PURE__ */ new Map();
  const namedChildren = /* @__PURE__ */ new Map();
  let lastUsage;
  let run;
  let quietUntilPrompt = false;
  let quietTimer;
  const commandsHeard = createDeferred();
  commandsHeard.promise.catch(() => {
  });
  let holdTimer;
  const currentValue = (category) => findOption(configOptions, category)?.currentValue;
  const currentModel = () => currentValue("model");
  const applyConfig = (value) => {
    const parsed = parseConfigOptions(value);
    if (parsed) configOptions = parsed;
  };
  const activeChildren = () => [...children.values()].some((child) => child.info.status === "pending" || child.info.status === "running") || [...namedChildren.keys()].some((id) => !children.has(id));
  const emitChild = (child) => {
    const target = run;
    if (!target) return;
    const snapshot = { ...child.info };
    safeCallback(() => target.callbacks.onBackgroundAgentUpdate?.(snapshot));
  };
  const interruptChildren = () => {
    const now = Date.now();
    for (const child of children.values()) {
      if (child.info.status !== "pending" && child.info.status !== "running") continue;
      child.info = { ...child.info, status: "interrupted", updatedAt: now, endedAt: now };
      emitChild(child);
    }
  };
  const linkCall = (owner, callId) => {
    const queue = unlinkedCalls.get(owner) ?? [];
    queue.push(callId);
    unlinkedCalls.set(owner, queue);
  };
  const unlinkCall = (owner, callId) => {
    const queue = unlinkedCalls.get(owner);
    const index = queue?.indexOf(callId) ?? -1;
    if (queue && index >= 0) queue.splice(index, 1);
  };
  const launchDetails = (owner, callId) => {
    const values = (callId ? toolCalls.get(callKey(owner, callId))?.rawInput : void 0) ?? {};
    return {
      ...typeof values.description === "string" ? { description: values.description } : {},
      ...typeof values.agent === "string" ? { agentType: values.agent } : {}
    };
  };
  const nameChild = (target, owner, callId, childId) => {
    unlinkCall(owner, callId);
    const existing = children.get(childId);
    if (!existing) {
      namedChildren.set(childId, { callId, details: launchDetails(owner, callId) });
      return;
    }
    const guessed = existing.info.parentToolCallId;
    if (guessed !== callId) {
      existing.info = { ...existing.info, ...launchDetails(owner, callId), parentToolCallId: callId };
      if (guessed && !target.followUpTargets.has(callKey(owner, guessed)) && ![...children.values()].some((child) => child.parentSessionId === owner && child.info.parentToolCallId === guessed)) {
        unlinkedCalls.set(owner, [guessed, ...unlinkedCalls.get(owner) ?? []]);
      }
      emitChild(existing);
    }
    confirmChild(target, existing);
  };
  function confirmChild(target, child) {
    if (child.confirmed) return;
    child.confirmed = true;
    const held = child.deferred.splice(0);
    for (const update of held) handleTool(target, update, child);
  }
  const childFor = (params) => {
    const id = typeof params.childSessionId === "string" ? params.childSessionId : void 0;
    if (!id) return void 0;
    const existing = children.get(id);
    if (existing) return existing;
    const parentSessionId = typeof params.parentSessionId === "string" ? params.parentSessionId : sessionId;
    const named = namedChildren.get(id);
    const waiting = unlinkedCalls.get(parentSessionId) ?? [];
    const guessing = [...children.values()].some((other) => !other.confirmed && other.parentSessionId === parentSessionId);
    const onlyCandidate = waiting.length === 1 && !guessing;
    const callId = named?.callId ?? waiting.shift();
    if (named) {
      unlinkCall(parentSessionId, named.callId);
      namedChildren.delete(id);
    }
    const details2 = named?.details ?? launchDetails(parentSessionId, callId);
    const now = Date.now();
    const child = {
      parentSessionId,
      confirmed: named !== void 0 || onlyCandidate || callId === void 0,
      deferred: [],
      info: {
        id,
        provider: "opencode",
        ...callId ? { parentToolCallId: callId } : {},
        ...details2,
        ...typeof params.title === "string" ? { description: params.title } : {},
        status: "pending",
        startedAt: now,
        updatedAt: now
      }
    };
    children.set(id, child);
    return child;
  };
  const flush = (target) => {
    const message = target.buffer;
    target.buffer = "";
    delete target.bufferMessageId;
    if (!message.trim()) return;
    target.lastMessage = message;
    safeCallback(() => target.callbacks.onAssistantText?.(message));
  };
  const result = (target) => {
    const totals = target.usage ? void 0 : acpFinalUsage(void 0, target.response?.usage, currentModel(), { addThoughtTokens: true });
    const usage = target.usage ?? (totals && { ...totals, contextTokens: totals.inputTokens + totals.cachedInputTokens });
    return {
      text: target.kind === "compact" ? "" : target.lastMessage,
      exitCode: 0,
      sessionId,
      ...usage ? { usage } : {}
    };
  };
  const clearTimers = () => {
    if (quietTimer) clearTimeout(quietTimer);
    if (holdTimer) clearTimeout(holdTimer);
    quietTimer = void 0;
    holdTimer = void 0;
  };
  const finish = (target, outcome) => {
    if (target.done.settled) return;
    if (run === target) {
      for (const child of children.values()) confirmChild(target, child);
      target.toolUses.clear();
      target.editLocations.clear();
      toolCalls.clear();
      namedChildren.clear();
      unlinkedCalls.clear();
      run = void 0;
      clearTimers();
    }
    target.ended.abort();
    restoreBaseline();
    if (outcome.result) {
      const usage = outcome.result.usage;
      if (usage && usage !== target.usage) safeCallback(() => target.callbacks.onUsage?.(usage));
      target.done.resolve(outcome.result);
    } else {
      target.done.reject(outcome.error ?? new OpencodeTurnError("OpenCode turn ended"));
    }
  };
  async function closeWith(reason) {
    if (run) finish(run, { error: reason });
    await close();
  }
  const holdTimeoutMessage = (ms) => {
    const minutes = ms / 6e4;
    const wait = Number.isInteger(minutes) && minutes >= 1 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${ms}ms`;
    return `OpenCode stopped waiting for its subagents after ${wait} with no activity`;
  };
  const endHeld = (target) => {
    if (target.done.settled) return;
    flush(target);
    interruptChildren();
    finish(target, { result: result(target) });
    void close();
  };
  const timeoutHold = (target) => {
    if (target.done.settled) return;
    flush(target);
    const activeIds = [...children.values()].filter((child) => child.info.status === "pending" || child.info.status === "running").map((child) => `${child.info.id}(${child.info.status})`);
    const namedIds = [...namedChildren.keys()].filter((id) => !children.has(id));
    const toolIds = [...target.openTools];
    const reasons = [
      activeIds.length ? `active children: ${activeIds.join(", ")}` : "",
      namedIds.length ? `unconfirmed children: ${namedIds.join(", ")}` : "",
      toolIds.length ? `open parent tools: ${toolIds.join(", ")}` : ""
    ].filter(Boolean);
    interruptChildren();
    finish(target, {
      error: withText(
        new OpencodeTurnError(holdTimeoutMessage(subagentHoldMs), { code: "subagent_timeout" }),
        target.lastMessage
      )
    });
    note(`OpenCode held turn timed out (${reasons.join("; ") || "no active hold items"})`);
    void close();
  };
  const syncHoldTimer = (target) => {
    if (run !== target || target.done.settled || !target.holding) return;
    clearTimers();
    if (target.permissionCancels.size > 0) return;
    if (activeChildren() || target.openTools.size > 0) {
      holdTimer = setTimeout(() => {
        holdTimer = void 0;
        if (run === target) timeoutHold(target);
      }, subagentHoldMs);
      holdTimer.unref?.();
      return;
    }
    const wait = target.replyStarted ? replyQuietMs : FIRST_REPLY_MS;
    quietTimer = setTimeout(() => {
      quietTimer = void 0;
      if (run !== target || target.done.settled) return;
      if (target.permissionCancels.size > 0 || target.openTools.size > 0 || activeChildren()) {
        syncHoldTimer(target);
        return;
      }
      endHeld(target);
    }, wait);
    quietTimer.unref?.();
  };
  const hold = (target) => {
    target.holding = true;
    syncHoldTimer(target);
  };
  const withText = (error, text3) => {
    if (!(error instanceof OpencodeTurnError)) {
      return new OpencodeTurnError(error.message, { cause: error, ...text3 ? { text: text3 } : {} });
    }
    if (!text3 || error.text !== void 0) return error;
    return new OpencodeTurnError(error.message, {
      kind: error.kind,
      retryable: error.retryable,
      ...error.code !== void 0 ? { code: error.code } : {},
      ...error.resetAt !== void 0 ? { resetAt: error.resetAt } : {},
      ...error.stopReason !== void 0 ? { stopReason: error.stopReason } : {},
      text: text3,
      cause: error.cause ?? error
    });
  };
  const promptAnswered = (target, response, error) => {
    target.prompting = false;
    if (target.done.settled) return;
    flush(target);
    const textOption = target.lastMessage ? { text: target.lastMessage } : {};
    if (target.cancelRequested) {
      const stillRunning = activeChildren();
      if (stillRunning) interruptChildren();
      finish(target, { error: target.interruption ?? runAborted("opencode") });
      if (stillRunning) void close();
      return;
    }
    if (error !== void 0) {
      const failure2 = opencodeRequestError(error, "OpenCode prompt failed");
      finish(target, { error: withText(failure2, target.lastMessage) });
      return;
    }
    const record2 = isRecord(response) ? response : {};
    target.response = record2;
    const stopReason = typeof record2.stopReason === "string" ? record2.stopReason : "";
    if (stopReason === "end_turn" && target.compactionFailed !== void 0 && target.kind === "compact") {
      finish(target, {
        error: new OpencodeTurnError(`OpenCode did not compact the session: ${target.compactionFailed || "no reason given"}`, {
          code: "compaction_failed",
          stopReason
        })
      });
      return;
    }
    if (stopReason === "end_turn" || stopReason === "cancelled" && target.rejectedPermission) {
      if (target.kind === "turn" && activeChildren()) {
        hold(target);
        return;
      }
      finish(target, { result: result(target) });
      if (target.backgroundShell) void close();
      return;
    }
    finish(target, {
      error: new OpencodeTurnError(
        stopReason === "cancelled" ? "OpenCode cancelled the turn" : `OpenCode stopped the turn: ${stopReason || "no stop reason"}`,
        { stopReason, ...textOption }
      )
    });
  };
  const sendPrompt = (target, blocks) => {
    target.prompting = true;
    quietUntilPrompt = false;
    client.request("session/prompt", { sessionId, prompt: blocks }, null).then(
      (response) => promptAnswered(target, response),
      (error) => promptAnswered(target, void 0, error)
    );
  };
  const interrupt = (target, error) => {
    if (target.done.settled) return;
    target.interruption = error;
    target.ended.abort();
    if (!target.prompting) {
      const holding = target.holding;
      if (holding) interruptChildren();
      finish(target, { error });
      if (holding) void close();
      return;
    }
    target.cancelRequested = true;
    quietUntilPrompt = true;
    client.notify("session/cancel", { sessionId });
    const grace = setTimeout(() => {
      if (!target.done.settled) void closeWith(error);
    }, interruptGraceMs);
    grace.unref?.();
    target.done.promise.then(() => clearTimeout(grace), () => clearTimeout(grace));
  };
  const handleTool = (target, update, child) => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : void 0;
    if (!id) return;
    if (child && !child.confirmed) {
      child.deferred.push(update);
      return;
    }
    const owner = child ? child.info.id : sessionId;
    const key = callKey(owner, id);
    const merged = mergeAcpToolCall(toolCalls.get(key), update);
    if (!merged) return;
    toolCalls.set(key, merged);
    const parentToolCallId = child?.info.parentToolCallId;
    const tool = opencodeToolName(merged);
    const isSubagent = tool === "Agent";
    if (tool === "Edit") {
      target.editLocations.set(key, opencodeEditPaths(merged, cwd, target.editLocations.get(key)));
    }
    const displayUse = () => {
      const paths = target.editLocations.get(key);
      const use = opencodeToolUse(merged, paths && [...paths.values()]);
      if (parentToolCallId) use.parentToolCallId = parentToolCallId;
      return use;
    };
    const targetChildId = isSubagent ? opencodeTargetChildSessionId(merged) : void 0;
    if (targetChildId) {
      target.followUpTargets.set(key, targetChildId);
      unlinkCall(owner, id);
    }
    if (!target.toolSeen.has(key)) {
      target.toolSeen.add(key);
      if (!child) flush(target);
      if (isolated && !child) {
        client.notify("session/cancel", { sessionId });
        target.cancelRequested = true;
        target.interruption = new OpencodeTurnError("The isolated OpenCode run tried to use a tool", { code: "tool_used" });
        void closeWith(target.interruption);
        return;
      }
      if (isSubagent && merged.status !== "failed" && !target.followUpTargets.has(key)) linkCall(owner, id);
    }
    const argumentsArrived = merged.status !== void 0 && merged.status !== "pending";
    if (!target.toolUses.has(key) && argumentsArrived) {
      const use = displayUse();
      const refinable = !isTerminalToolStatus(merged.status) && (use.name === "execute" || use.name === "Edit");
      if (refinable) use.traceId = target.toolUses.size + 1;
      const { input: _input, ...display } = use;
      target.toolUses.set(key, refinable ? display : void 0);
      safeCallback(() => target.callbacks.onToolUse?.(use));
    }
    if (!isTerminalToolStatus(merged.status)) {
      if (!child) target.openTools.add(id);
      return;
    }
    if (!child) target.openTools.delete(id);
    if (!child && opencodeBackgroundShell(merged)) target.backgroundShell = true;
    if (isSubagent) {
      if (merged.status === "failed") unlinkCall(owner, id);
      else if (merged.status === "completed") {
        const named = opencodeChildSessionId(merged);
        const requested = target.followUpTargets.get(key);
        if (named && named !== requested) nameChild(target, owner, id, named);
      }
    }
    if (!target.toolResults.has(key)) {
      const info = opencodeToolResult(merged);
      if (info) {
        target.toolResults.add(key);
        const original = target.toolUses.get(key);
        if (original?.traceId !== void 0) {
          const final = displayUse();
          if (original.name === "execute" && tool === "execute" && final.name !== "execute") {
            info.refinedUse = { ...final, traceId: original.traceId };
          } else if (original.name === "Edit" && final.name === "Edit") {
            const count = (use) => use.filePaths?.length ?? (use.summary ? 1 : 0);
            if (count(final) > count(original)) {
              const { input: _input, ...display } = final;
              info.refinedUse = { ...display, traceId: original.traceId };
            }
          }
          target.toolUses.set(key, void 0);
        }
        safeCallback(() => target.callbacks.onToolResult?.(parentToolCallId ? { ...info, parentToolCallId } : info));
      }
    }
    if (target.toolResults.has(key)) {
      target.editLocations.delete(key);
      toolCalls.delete(key);
    }
  };
  const OUTPUT = /* @__PURE__ */ new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);
  const CHILD_ACTIVITY = /* @__PURE__ */ new Set([...OUTPUT, "compaction_update", "compaction_summary_chunk", "usage_update"]);
  const strayOutput = () => {
    if (quietUntilPrompt || closed) return;
    void closeWith(new OpencodeTurnError("OpenCode sent output with no turn open", { code: "unexpected_output" }));
  };
  const handleUpdate = (update) => {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    const childMeta = isRecord(update._meta) && isRecord(update._meta[CHILD_SESSION_META]) ? update._meta[CHILD_SESSION_META] : void 0;
    if (childMeta) {
      handleChildUpdate({
        childSessionId: childMeta.id,
        parentSessionId: childMeta.parentID,
        title: childMeta.title,
        type: "update",
        update
      });
      return;
    }
    switch (kind) {
      case "config_option_update":
        applyConfig(update.configOptions);
        return;
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          availableCommands.clear();
          for (const command of update.availableCommands) {
            if (isRecord(command) && typeof command.name === "string") availableCommands.add(command.name);
          }
          commandsHeard.resolve();
        }
        return;
      case "usage_update": {
        lastUsage = acpUsage(update, currentModel());
        const target2 = run;
        if (!target2) return;
        target2.usage = lastUsage;
        const usage = lastUsage;
        safeCallback(() => target2.callbacks.onUsage?.(usage));
        if (run === target2) syncHoldTimer(target2);
        return;
      }
      case "compaction_update": {
        const target2 = run;
        if (!target2) return;
        const id = typeof update.compactionId === "string" ? update.compactionId : "";
        const trigger = target2.kind === "compact" ? "manual" : "auto";
        let recognized = false;
        if (update.status === "in_progress") {
          recognized = true;
          safeCallback(() => target2.callbacks.onCompactionStart?.({ trigger }));
        } else if ((update.status === "completed" || update.status === "failed") && !target2.compactions.has(id)) {
          recognized = true;
          target2.compactions.add(id);
          if (update.status === "completed") {
            safeCallback(() => target2.callbacks.onCompaction?.({ trigger }));
          } else {
            const reason = typeof update.error === "string" ? update.error : typeof update.message === "string" ? update.message : void 0;
            if (target2.kind === "compact") target2.compactionFailed = reason ?? "";
            safeCallback(() => target2.callbacks.onCompactionFailed?.({ trigger, ...reason ? { error: reason } : {} }));
          }
        }
        if (recognized && run === target2) syncHoldTimer(target2);
        return;
      }
      case "compaction_summary_chunk": {
        const target2 = run;
        if (target2 && target2.holding) syncHoldTimer(target2);
        return;
      }
      default:
        break;
    }
    if (!OUTPUT.has(kind)) return;
    const target = run;
    if (!target) {
      strayOutput();
      return;
    }
    if (quietUntilPrompt) return;
    if (target.holding) target.replyStarted = true;
    switch (kind) {
      case "agent_message_chunk": {
        const text3 = acpChunkText(update);
        if (!text3) break;
        const messageId = typeof update.messageId === "string" ? update.messageId : void 0;
        if (messageId && target.bufferMessageId && messageId !== target.bufferMessageId) flush(target);
        if (messageId) target.bufferMessageId = messageId;
        target.buffer += text3;
        safeCallback(() => target.callbacks.onAssistantTextDelta?.(text3));
        break;
      }
      case "agent_thought_chunk": {
        const text3 = acpChunkText(update);
        if (!text3) break;
        safeCallback(() => target.callbacks.onThinkingDelta?.(text3));
        break;
      }
      case "tool_call":
      case "tool_call_update":
        handleTool(target, update);
        break;
      case "plan": {
        const plan = acpPlanToolUse(sessionId, update);
        if (plan) safeCallback(() => target.callbacks.onToolUse?.(plan));
        break;
      }
      default:
        break;
    }
    if (run === target) syncHoldTimer(target);
  };
  function handleChildUpdate(params) {
    const target = run;
    if (!target) return;
    const isNewChild = typeof params.childSessionId === "string" && !children.has(params.childSessionId);
    const child = childFor(params);
    if (!child) return;
    if (params.type === "status" && typeof params.status === "string") {
      const status2 = opencodeAgentStatus(params.status);
      if (!status2 || status2 === child.info.status) {
        if (isNewChild && status2 && run === target) syncHoldTimer(target);
        return;
      }
      const now = Date.now();
      const ended = status2 === "completed" || status2 === "failed" || status2 === "interrupted";
      const { endedAt: _priorEndedAt, ...base } = child.info;
      child.info = { ...base, status: status2, updatedAt: now, ...ended ? { endedAt: now } : {} };
      emitChild(child);
      if (ended) {
        target.replyStarted = false;
      }
      if (run === target) syncHoldTimer(target);
      return;
    }
    const update = isRecord(params.update) ? params.update : void 0;
    const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (!update || !CHILD_ACTIVITY.has(kind)) return;
    if (kind === "tool_call" || kind === "tool_call_update") handleTool(target, update, child);
    if (run === target) syncHoldTimer(target);
  }
  client.onNotification((method, params) => {
    if (!isRecord(params)) return;
    if (method === "$/cancel_request") {
      const requestId = params.requestId;
      if (typeof requestId === "number" || typeof requestId === "string") {
        run?.permissionCancels.get(requestId)?.abort();
      }
      return;
    }
    if (method === CHILD_UPDATE) {
      if (params.rootSessionId === sessionId) handleChildUpdate(params);
      return;
    }
    if (method !== "session/update") return;
    if (sessionId && params.sessionId !== sessionId) return;
    if (isRecord(params.update)) handleUpdate(params.update);
  });
  client.onServerRequest(async (request) => {
    if (request.method !== "session/request_permission") {
      throw new UnsupportedServerRequestError(request.method);
    }
    const params = isRecord(request.params) ? request.params : {};
    const from = typeof params.sessionId === "string" ? params.sessionId : "";
    if (from !== sessionId && !children.has(from) || isolated) return ACP_CANCELLED;
    const choices = permissionOptions(params.options);
    const update = isRecord(params.toolCall) ? params.toolCall : {};
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    const childMeta = isRecord(update._meta) && isRecord(update._meta[CHILD_SESSION_META]) ? update._meta[CHILD_SESSION_META] : void 0;
    const childId = children.has(from) ? from : typeof childMeta?.id === "string" ? childMeta.id : void 0;
    const child = childId ? children.get(childId) : void 0;
    const key = callKey(childId ?? from, toolCallId);
    const merged = mergeAcpToolCall(toolCalls.get(key), update);
    if (merged) toolCalls.set(key, merged);
    if (context.answerOnce) {
      const id = choices.find((choice) => choice.kind === "allow_once")?.optionId;
      return id ? acpSelected(id) : ACP_CANCELLED;
    }
    const target = run;
    if (!target || !merged) return ACP_CANCELLED;
    const paths = opencodeToolName(merged) === "Edit" ? [...opencodeEditPaths(merged, cwd).values()] : void 0;
    const use = opencodeToolUse(merged, paths);
    const parentToolCallId = child?.info.parentToolCallId;
    const requestAbort = new AbortController();
    const abortOnEnd = () => requestAbort.abort();
    if (target.ended.signal.aborted) requestAbort.abort();
    else target.ended.signal.addEventListener("abort", abortOnEnd, { once: true });
    target.permissionCancels.set(request.id, requestAbort);
    syncHoldTimer(target);
    let response;
    try {
      response = await askAcpPermission({
        kind: "approval",
        toolCall: parentToolCallId ? { ...use, parentToolCallId } : use,
        choices,
        ...target.callbacks.onPermissionRequest ? { callback: target.callbacks.onPermissionRequest } : {},
        ended: requestAbort.signal
      });
    } finally {
      target.ended.signal.removeEventListener("abort", abortOnEnd);
      if (target.permissionCancels.get(request.id) === requestAbort) {
        target.permissionCancels.delete(request.id);
      }
      syncHoldTimer(target);
    }
    const outcome = isRecord(response) && isRecord(response.outcome) ? response.outcome : {};
    const chosen = choices.find((choice) => choice.optionId === outcome.optionId);
    if (chosen?.kind?.startsWith("reject")) target.rejectedPermission = true;
    return response;
  });
  client.onStderr((chunk) => {
    const target = run;
    if (target) safeCallback(() => target.callbacks.onStderr?.(chunk));
  });
  client.onClose((error) => {
    clientDead = true;
    if (run) finish(run, { error });
    if (ready) void close();
  });
  const defaults = {};
  let pendingSettings = Promise.resolve();
  const setOption = async (option, value) => {
    const response = await client.request("session/set_config_option", { sessionId, configId: option.id, value });
    if (isRecord(response)) applyConfig(response.configOptions);
  };
  const invalid2 = (message, code) => new OpencodeTurnError(message, { kind: "invalid_request", code });
  const SETTINGS = ["mode", "model", "thought_level"];
  const applySettings = async (wanted) => {
    const before = new Map(SETTINGS.map((category) => [category, currentValue(category)]));
    let touched = false;
    const change = async (category, value) => {
      const option = findOption(configOptions, category);
      if (!option || option.currentValue === value) return;
      touched = true;
      await setOption(option, value);
    };
    try {
      if (wanted.mode !== void 0) {
        const option = findOption(configOptions, "mode");
        const modes = option?.values.map((choice) => choice.value) ?? [];
        if (!modes.includes(wanted.mode)) {
          throw invalid2(`OpenCode mode "${wanted.mode}" is not one of ${modes.join(", ") || "none"}`, "mode_unavailable");
        }
        await change("mode", wanted.mode);
      }
      if (wanted.model !== void 0) {
        const listed = findOption(configOptions, "model")?.values.map((choice) => choice.value) ?? [];
        if (!listed.includes(wanted.model)) {
          throw invalid2(`OpenCode model "${wanted.model}" is not available; choose one of ${listed.join(", ")}`, "model_unavailable");
        }
        await change("model", wanted.model);
      }
      if (wanted.effort !== void 0) {
        const levels = findOption(configOptions, "thought_level")?.values.map((choice) => choice.value) ?? [];
        if (levels.includes(wanted.effort)) {
          await change("thought_level", wanted.effort);
        } else if (wanted.strictEffort) {
          throw invalid2(
            `OpenCode effort "${wanted.effort}" is not offered by ${currentModel() ?? "this model"}${levels.length ? `; choose one of ${levels.join(", ")}` : ""}`,
            "effort_unavailable"
          );
        }
      }
    } catch (error) {
      if (error instanceof TimeoutError) {
        if (ready) void closeWith(error);
        throw error;
      }
      try {
        for (const category of touched ? SETTINGS : []) {
          const option = findOption(configOptions, category);
          const previous = before.get(category);
          if (option && previous !== void 0 && option.currentValue !== previous) await setOption(option, previous);
        }
      } catch (restoreError) {
        if (ready) void closeWith(opencodeRequestError(restoreError, "OpenCode could not restore the session's settings"));
      }
      throw error;
    }
  };
  const openParams = { cwd, mcpServers: acpMcpServers(options.mcpServers ?? []) };
  let opened;
  try {
    opened = options.forkSessionId ? await client.request("session/fork", { sessionId: options.forkSessionId, ...openParams }, OPEN_TIMEOUT_MS2) : options.resumeSessionId ? await client.request("session/resume", { sessionId: options.resumeSessionId, ...openParams }, OPEN_TIMEOUT_MS2) : await client.request("session/new", openParams, OPEN_TIMEOUT_MS2);
  } catch (error) {
    throw opencodeRequestError(error, "OpenCode could not open the session");
  }
  const openedRecord = isRecord(opened) ? opened : {};
  if (!options.resumeSessionId) {
    if (typeof openedRecord.sessionId !== "string" || !openedRecord.sessionId) {
      throw new OpencodeTurnError("OpenCode did not return a session id");
    }
    sessionId = openedRecord.sessionId;
  }
  if (context.owns) context.owned.push(sessionId);
  applyConfig(openedRecord.configOptions);
  defaults.model = currentModel();
  const openModel = options.model === "default" ? defaults.model : options.model;
  try {
    await applySettings({
      model: openModel,
      effort: options.effort,
      strictEffort: true,
      mode: options.mode ?? context.launchMode
    });
  } catch (error) {
    throw opencodeRequestError(error, "OpenCode could not apply the session's settings");
  }
  const baseline = {
    mode: currentValue("mode"),
    model: currentModel(),
    effort: currentValue("thought_level")
  };
  function restoreBaseline() {
    if (clientDead || !ready) return;
    pendingSettings = pendingSettings.then(() => {
      if (clientDead) return;
      return applySettings({ model: baseline.model, effort: baseline.effort, mode: isolated ? void 0 : baseline.mode });
    }).catch((error) => {
      note(`OpenCode would not restore the session's settings: ${errorMessage(error)}`);
      void close();
    });
  }
  const newRun = (kind, callbacks) => ({
    kind,
    callbacks,
    done: createDeferred(),
    prompting: false,
    buffer: "",
    lastMessage: "",
    toolSeen: /* @__PURE__ */ new Set(),
    toolUses: /* @__PURE__ */ new Map(),
    editLocations: /* @__PURE__ */ new Map(),
    toolResults: /* @__PURE__ */ new Set(),
    openTools: /* @__PURE__ */ new Set(),
    followUpTargets: /* @__PURE__ */ new Map(),
    holding: false,
    replyStarted: false,
    permissionCancels: /* @__PURE__ */ new Map(),
    cancelRequested: false,
    rejectedPermission: false,
    backgroundShell: false,
    ended: new AbortController(),
    compactions: /* @__PURE__ */ new Set()
  });
  const formatPromptText = (prompt) => (
    // A slash command such as /compact must come first.
    options.appendSystemPrompt && !prompt.startsWith("/") ? `${options.appendSystemPrompt}

${prompt}` : prompt
  );
  const start = async (kind, turnOptions) => {
    if (closed) throw new Error("OpenCode session is closed");
    if (run) throw new Error("OpenCode session already has an active turn");
    if (opencodeSessionBusy(sessionId)) throw sessionBusy(sessionId);
    if (turnOptions.signal?.aborted) throw runAborted("opencode");
    const target = newRun(kind, turnOptions);
    target.done.promise.catch(() => {
    });
    run = target;
    const abort = () => interrupt(target, runAborted("opencode"));
    turnOptions.signal?.addEventListener("abort", abort, { once: true });
    safeCallback(() => turnOptions.onSessionId?.(sessionId));
    const timer = turnOptions.timeoutMs === void 0 ? void 0 : setTimeout(() => interrupt(target, runTimedOut("opencode", turnOptions.timeoutMs)), turnOptions.timeoutMs);
    const prepare = async () => {
      await pendingSettings;
      if (target.done.settled) return;
      const model = turnOptions.model === "default" ? defaults.model : turnOptions.model ?? baseline.model;
      const applying = applySettings({
        model,
        effort: turnOptions.effort ?? baseline.effort,
        strictEffort: turnOptions.effort !== void 0,
        mode: isolated ? void 0 : turnOptions.mode ?? baseline.mode
      });
      pendingSettings = applying.catch(() => {
      });
      await applying;
      if (target.done.settled) return;
      const blocks = [{ type: "text", text: formatPromptText(turnOptions.prompt) }];
      if (turnOptions.imagePaths?.length) {
        const prompt = agent.capabilities.promptCapabilities;
        if (!isRecord(prompt) || prompt.image !== true) {
          throw new OpencodeTurnError("This OpenCode takes no images", { kind: "unsupported", code: "images_unsupported" });
        }
        for (const path of turnOptions.imagePaths) {
          blocks.push(await imageBlock(path, (message, code) => new OpencodeTurnError(message, { kind: "invalid_request", code })));
        }
      }
      if (target.done.settled || target.interruption) return;
      sendPrompt(target, blocks);
    };
    try {
      prepare().catch((error) => finish(target, { error: opencodeRequestError(error, "OpenCode turn failed") }));
      return await target.done.promise;
    } finally {
      turnOptions.signal?.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  };
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    const closing = createDeferred();
    closePromise = closing.promise;
    unregister();
    commandsHeard.reject(new Error("closed"));
    interruptChildren();
    if (run) finish(run, { error: new OpencodeTurnError("OpenCode session closed", { code: "session_closed" }) });
    void (async () => {
      await raceTimeout([pendingSettings], SETTINGS_RESTORE_MS, () => new TimeoutError(""), { unref: true }).catch(() => {
      });
      const live = !clientDead;
      if (context.owned.length > 0) {
        await deleteOpencodeSessions({
          ids: context.owned,
          ...live ? { client } : {},
          start: context.start,
          ...options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}
        });
      } else if (live && agentInfo(agent, "sessionCapabilities", "close")) {
        await client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS2).catch(() => {
        });
      }
      client.close();
      await whenExited;
      await context.removeTempCwd();
    })().catch((error) => note(`OpenCode session close failed: ${errorMessage(error)}`)).finally(() => closing.resolve());
    return closePromise;
  }
  const unregister = sessions.register(sessionId, { busy: () => run !== void 0 });
  ready = true;
  return {
    get sessionId() {
      return sessionId;
    },
    cwd,
    get closed() {
      return closed;
    },
    runTurn(turnOptions) {
      return start("turn", turnOptions);
    },
    async compact(compactOptions) {
      if (!availableCommands.has("compact")) {
        await raceTimeout([commandsHeard.promise], COMMANDS_WAIT_MS2, () => new TimeoutError(""), { unref: true }).catch(() => {
        });
      }
      if (!availableCommands.has("compact")) {
        throw new OpencodeTurnError("This OpenCode session offers no /compact command", {
          kind: "unsupported",
          code: "compaction_unsupported"
        });
      }
      return start("compact", { ...compactOptions, prompt: "/compact" });
    },
    async steer({ prompt }) {
      const target = run;
      if (!agent.steering) throw new SteerRejectedError("This OpenCode takes no steering");
      if (closed || !target || target.kind !== "turn" || !target.prompting || target.done.settled || target.cancelRequested) {
        throw new SteerRejectedError("OpenCode session has no prompt running to steer");
      }
      let response;
      try {
        response = await client.request("_session/steering", { sessionId, prompt: [{ type: "text", text: prompt }] });
      } catch (error) {
        throw new SteerRejectedError(errorMessage(error));
      }
      const outcome = isRecord(response) ? response.outcome : void 0;
      if (outcome !== "injected") {
        const reason = isRecord(response) && typeof response.reason === "string" ? response.reason : String(outcome);
        throw new SteerRejectedError(`OpenCode did not take the steer: ${reason}`);
      }
    },
    onClose(handler) {
      return client.onClose(handler);
    },
    close
  };
}

// src/run-opencode.ts
async function runOpencode(opts) {
  if (opts.signal?.aborted) throw runAborted("opencode");
  const {
    prompt,
    cwd,
    executablePath,
    env,
    signal,
    timeoutMs,
    spawnFn,
    imagePaths,
    onPermissionRequest,
    onSessionId,
    onAssistantText,
    onAssistantTextDelta,
    onThinkingDelta,
    onToolUse,
    onToolResult,
    onBackgroundAgentUpdate,
    onStderr,
    onUsage,
    onCompaction,
    onCompactionStart,
    onCompactionFailed,
    onMcpStatus,
    onMcpElicitation,
    ...sessionOptions
  } = opts;
  const session = await createOpencodeSession({
    cwd,
    ...sessionOptions,
    ...withoutUndefined({ executablePath, env, spawnFn, signal })
  });
  try {
    return await session.runTurn({
      prompt,
      ...withoutUndefined({
        imagePaths,
        signal,
        timeoutMs,
        onPermissionRequest,
        onSessionId,
        onAssistantText,
        onAssistantTextDelta,
        onThinkingDelta,
        onToolUse,
        onToolResult,
        onBackgroundAgentUpdate,
        onStderr,
        onUsage,
        onCompaction,
        onCompactionStart,
        onCompactionFailed,
        onMcpStatus,
        onMcpElicitation
      })
    });
  } finally {
    await session.close();
  }
}

// src/agy-fork.ts
import { resolve as resolve4 } from "node:path";
var FORK_TIMEOUT_MS = 6e4;
var CLOSE_TIMEOUT_MS3 = 2e3;
async function forkAgySession(sessionId, options) {
  const { signal, geminiDir, appDataDir } = options;
  const env = options.env ?? process.env;
  const cwd = resolve4(options.cwd);
  const started = await startAgyAcp({
    cwd,
    env,
    ...options.executablePath ? { executablePath: options.executablePath } : {},
    ...options.spawnFn ? { spawnFn: options.spawnFn } : {},
    ...signal ? { signal } : {},
    ...geminiDir ? { geminiDir } : {},
    ...appDataDir ? { appDataDir } : {}
  });
  const abort = closeOnAbort(started.client, signal);
  let copy;
  try {
    if (signal?.aborted) throw new AbortError();
    copy = (await abort.holdFor(requestAgyFork(started, sessionId, { cwd, mcpServers: [] }, FORK_TIMEOUT_MS))).sessionId;
    if (signal?.aborted) throw new AbortError();
    if (hasCapability(started.agent.capabilities, "sessionCapabilities", "close")) {
      await started.client.request("session/close", { sessionId: copy }, CLOSE_TIMEOUT_MS3).catch(() => {
      });
    }
    if (signal?.aborted) throw new AbortError();
    return copy;
  } catch (error) {
    if (!signal?.aborted) throw error;
    started.client.close();
    await started.whenExited;
    if (copy) await deleteAgySession(copy, options).catch(() => {
    });
    throw new AbortError();
  } finally {
    abort.dispose();
    started.client.close();
    await started.whenExited;
  }
}
async function deleteAgySession(sessionId, options = {}) {
  await removeAgyConversationFiles(agyDataRoot({ geminiDir: options.geminiDir, appDataDir: options.appDataDir, env: options.env ?? process.env }), sessionId);
}

// src/opencode-fork.ts
import { resolve as resolve5 } from "node:path";
var REQUEST_TIMEOUT_MS = 3e4;
var CLOSE_TIMEOUT_MS4 = 2e3;
async function withOpencode(sessionId, options, use) {
  const cwd = resolve5(options.cwd);
  const release = reserveOpencodeSession(sessionId);
  try {
    const started = await startOpencodeAcp({
      cwd,
      env: opencodeChildEnv(options.env ?? process.env, opencodeLaunch({ role: "session" })),
      ...options.executablePath ? { executablePath: options.executablePath } : {},
      ...options.spawnFn ? { spawnFn: options.spawnFn } : {},
      ...options.signal ? { signal: options.signal } : {}
    });
    const abort = () => started.client.close();
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      if (options.signal?.aborted) throw new AbortError();
      const result = await use(started, cwd);
      if (options.signal?.aborted) throw new AbortError();
      return result;
    } catch (error) {
      throw options.signal?.aborted ? new AbortError() : error;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      started.client.close();
      await started.whenExited;
    }
  } finally {
    release();
  }
}
async function forkOpencodeSession(sessionId, options) {
  return withOpencode(sessionId, options, async ({ client, agent }, cwd) => {
    if (!hasCapability(agent.capabilities, "sessionCapabilities", "fork")) {
      throw new OpencodeTurnError("This OpenCode cannot fork sessions", { kind: "unsupported", code: "fork_unsupported" });
    }
    let forked;
    try {
      forked = await client.request("session/fork", { sessionId, cwd, mcpServers: [] }, REQUEST_TIMEOUT_MS);
    } catch (error) {
      throw opencodeRequestError(error, "OpenCode could not fork the session");
    }
    const id = isRecord(forked) && typeof forked.sessionId === "string" ? forked.sessionId : void 0;
    if (!id) throw new OpencodeTurnError("OpenCode did not return the fork's session id");
    if (hasCapability(agent.capabilities, "sessionCapabilities", "close")) {
      await client.request("session/close", { sessionId: id }, CLOSE_TIMEOUT_MS4).catch(() => {
      });
    }
    return id;
  });
}
async function deleteOpencodeSession(sessionId, options) {
  await withOpencode(sessionId, options, async ({ client, agent }) => {
    if (!hasCapability(agent.capabilities, "sessionCapabilities", "delete")) {
      throw new OpencodeTurnError("This OpenCode cannot delete sessions", { kind: "unsupported", code: "delete_unsupported" });
    }
    try {
      await client.request("session/delete", { sessionId }, REQUEST_TIMEOUT_MS);
    } catch (error) {
      throw opencodeRequestError(error, "OpenCode could not delete the session");
    }
  });
}

// src/hermes-session.ts
import { mkdtemp as mkdtemp3, rm as rm3 } from "node:fs/promises";
import { tmpdir as tmpdir3 } from "node:os";
import { join as join5, resolve as resolve8 } from "node:path";

// src/hermes-client.ts
import { spawn as nodeSpawn6 } from "node:child_process";
import { resolve as resolve6 } from "node:path";
var HERMES_MIN_VERSION = "0.23.5";
var INITIALIZE_TIMEOUT_MS3 = 9e4;
var CLIENT_INFO4 = { name: "agent-cli-runner", title: "Agent CLI Runner", version };
var PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function hermesAcpArgs(options) {
  return [...hermesProfileArgs(options.profile), ...options.yolo ? ["--yolo"] : [], "acp"];
}
function hermesProfileArgs(profile) {
  if (profile === void 0) return [];
  if (!PROFILE.test(profile)) {
    throw new HermesTurnError(`"${profile}" is not a Hermes profile name`, { kind: "invalid_request", code: "invalid_profile" });
  }
  return ["-p", profile];
}
function hermesExecutable(cwd, executablePath) {
  return executablePath && /[\\/]/.test(executablePath) ? resolve6(cwd, executablePath) : executablePath;
}
function versionAtLeast(value, minimum) {
  const parse = (text3) => /^(\d+)\.(\d+)\.(\d+)/.exec(text3)?.slice(1).map(Number);
  const have = parse(value);
  const want = parse(minimum);
  if (!have || !want) return false;
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== want[index]) return have[index] > want[index];
  }
  return true;
}
function details(error) {
  const data = error.data;
  return isRecord(data) && typeof data.details === "string" ? data.details : void 0;
}
var USAGE_LIMIT = /\b429\b|rate.?limit|quota|usage limit|too many requests|billing|credits? (?:are )?exhausted|insufficient (?:credits|balance|funds)/i;
var AUTH = /\b401\b|\b403\b|unauthori[sz]ed|sign(?:ing)? in again|log ?in again|refresh token|not logged in|api key|authenticat(?:e|ion) (?:failed|required)|credentials? (?:are )?(?:missing|invalid|expired)/i;
var GATEWAY_START = /Gateway could not start|no local fallback|Gateway inaccessible|Gateway (?:starting|stopped|draining|restarting)/i;
var OUTCOME_UNKNOWN = /Gateway disconnected|turn outcome is unknown|unknown_execution|do not resend/i;
function hermesRequestError(error, fallback, context) {
  if (error instanceof HermesTurnError || error instanceof AbortError) return error;
  if (!(error instanceof Error)) return new HermesTurnError(fallback, { cause: error });
  const code = error.code;
  const reason = details(error);
  const message = reason && reason !== "admitted_turn_failed" ? reason : error.message || fallback;
  const text3 = context.text?.trim();
  const base = {
    cause: error,
    ...context.sessionId ? { sessionId: context.sessionId } : {},
    ...text3 ? { text: text3 } : {}
  };
  if (reason === "not_found") {
    return new HermesTurnError(`Hermes has no session ${context.sessionId ?? ""}`.trim(), {
      ...base,
      kind: "invalid_request",
      code: "session_not_found"
    });
  }
  if (reason === "model_switch_cancelled") {
    return new HermesTurnError("Hermes did not switch the model: the switch was declined", {
      ...base,
      kind: "invalid_request",
      code: "model_refused"
    });
  }
  if (reason === "session_busy") {
    return new HermesTurnError(`Hermes session ${context.sessionId ?? ""} is busy`.trim(), {
      ...base,
      kind: "invalid_request",
      code: "session_busy"
    });
  }
  if (reason === "admitted_turn_failed") {
    const said = text3 || error.message;
    if (USAGE_LIMIT.test(said)) return new HermesTurnError(said, { ...base, kind: "usage_limit", code: "admitted_turn_failed" });
    if (AUTH.test(said)) return new HermesTurnError(said, { ...base, kind: "auth_required", code: "admitted_turn_failed" });
    return new HermesTurnError(said || "Hermes turn failed", { ...base, code: "admitted_turn_failed" });
  }
  if (OUTCOME_UNKNOWN.test(message) && context.phase === "prompt") {
    return new HermesTurnError(message, { ...base, code: "turn_outcome_unknown" });
  }
  if (GATEWAY_START.test(message) || OUTCOME_UNKNOWN.test(message)) {
    return new HermesTurnError(message, {
      ...base,
      code: context.phase === "open" ? "gateway_unavailable" : "turn_outcome_unknown",
      retryable: context.phase === "open"
    });
  }
  if (code === -32601) return new HermesTurnError(message, { ...base, kind: "unsupported", code });
  if (code === -32602) return new HermesTurnError(message, { ...base, kind: "invalid_request", code });
  if (typeof code !== "number") return error;
  return new HermesTurnError(message, { ...base, code: reason ?? code });
}
async function startHermesAcp(options) {
  const args = hermesAcpArgs(options);
  if (options.signal?.aborted) throw new AbortError();
  const { client, whenExited } = startJsonRpcProcess({
    cli: "hermes",
    label: "hermes acp",
    spawnFn: options.spawnFn ?? nodeSpawn6,
    command: options.executablePath || "hermes",
    args,
    cwd: options.cwd,
    env: options.env,
    jsonrpcField: true
  });
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (options.signal?.aborted) throw new AbortError();
    const initialized = await raceTimeout(
      [client.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} }
        },
        clientInfo: CLIENT_INFO4
      }, null)],
      INITIALIZE_TIMEOUT_MS3,
      () => new HermesTurnError("hermes acp initialize timed out", { code: "timeout" })
    );
    const result = isRecord(initialized) ? initialized : {};
    if (result.protocolVersion !== 1) {
      throw new HermesTurnError(`Hermes chose ACP protocol ${String(result.protocolVersion)}, and this library speaks 1`, {
        kind: "unsupported",
        code: "unsupported_protocol"
      });
    }
    const agentInfo2 = isRecord(result.agentInfo) ? result.agentInfo : {};
    const name = typeof agentInfo2.name === "string" ? agentInfo2.name : void 0;
    const agentVersion = typeof agentInfo2.version === "string" ? agentInfo2.version : void 0;
    if (name !== "hermes-agent") {
      throw new HermesTurnError(`${name ?? "This program"} is not Hermes Agent`, { kind: "unsupported", code: "unsupported_agent" });
    }
    if (!agentVersion || !versionAtLeast(agentVersion, HERMES_MIN_VERSION) || agentVersion.startsWith("0.0.0")) {
      throw new HermesTurnError(
        `Hermes ${agentVersion ?? "of an unknown version"} is not supported: this library needs Hermes ${HERMES_MIN_VERSION} or newer (run \`hermes update\`)`,
        { kind: "unsupported", code: "unsupported_version" }
      );
    }
    return {
      client,
      whenExited,
      agent: {
        version: agentVersion,
        capabilities: isRecord(result.agentCapabilities) ? result.agentCapabilities : {}
      }
    };
  } catch (error) {
    client.close();
    if (options.signal?.aborted) throw new AbortError();
    throw hermesRequestError(error, "hermes acp failed to start", { phase: "open" });
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

// src/hermes-items.ts
var TOOL_NAMES3 = {
  terminal: "Bash",
  read_file: "Read",
  search_files: "Grep",
  web_search: "WebSearch",
  web_extract: "WebFetch",
  write_file: "Write",
  patch: "Edit",
  delegate_task: "Task",
  todo: "TodoWrite"
};
var BRIDGE = "tool_call";
var MAX_TOOL_NAME = 64;
function sanitize(value) {
  return value.replace(/[^A-Za-z0-9_]/g, "_");
}
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function rawName(call) {
  const title = call.title ?? call.name ?? "";
  const colon = title.indexOf(":");
  return (colon >= 0 ? title.slice(0, colon) : title).trim().split(/\s+/)[0] ?? "";
}
function preview(call) {
  const title = call.title ?? "";
  const colon = title.indexOf(":");
  const text3 = colon >= 0 ? title.slice(colon + 1).trim() : "";
  return text3 || void 0;
}
function hermesToolName(call, servers = []) {
  let name = rawName(call);
  if (name === BRIDGE) {
    const calls = call.rawInput?.calls;
    const first = Array.isArray(calls) ? calls[0] : void 0;
    if (isRecord(first) && typeof first.name === "string" && first.name) name = first.name;
  }
  const mapped = Object.hasOwn(TOOL_NAMES3, name) ? TOOL_NAMES3[name] : void 0;
  if (mapped) return mapped;
  if (name.startsWith("mcp__editor_") && !(name.length === MAX_TOOL_NAME && /_[0-9a-f]{8}$/.test(name))) {
    for (const server of servers) {
      const match = new RegExp(`^mcp__editor_${escapeRegExp(sanitize(server))}_[0-9a-f]{8}__(.+)$`).exec(name);
      if (match) return `mcp__${server}__${match[1]}`;
    }
  }
  return name;
}
function isPermissionCardId(id) {
  return cardName(id) !== void 0;
}
function hermesPaths(call) {
  const paths = [];
  if (Array.isArray(call.content)) {
    for (const block of call.content) {
      if (isRecord(block) && block.type === "diff" && typeof block.path === "string" && block.path) {
        for (const path of block.path.split(",")) if (path.trim()) paths.push(path.trim());
      }
    }
  }
  return acpPaths(call, paths);
}
function cardName(id) {
  if (id.startsWith("edit-approval-")) return "Edit";
  if (id.startsWith("perm-check-")) return "Bash";
  if (id.startsWith("model-confirm-")) return "ModelSwitch";
  if (id.startsWith("clarify-")) return "Question";
  return void 0;
}
function hermesToolUse(call, servers = []) {
  const card = cardName(call.toolCallId);
  const summary = (card ? call.title : preview(call)) ?? hermesPaths(call)[0];
  return {
    callId: call.toolCallId,
    name: card ?? hermesToolName(call, servers),
    ...summary ? { summary } : {},
    ...call.rawInput ? { input: call.rawInput } : {}
  };
}
function hermesToolResult(call) {
  return acpToolResult(call, void 0, { preferContent: call.rawOutput === void 0 });
}
function hermesUsageTotals(usage) {
  if (!isRecord(usage)) return void 0;
  if (usage.inputTokens === void 0 && usage.outputTokens === void 0) return void 0;
  const cachedReadTokens = toTokenCount(usage.cachedReadTokens);
  const outputTokens = toTokenCount(usage.outputTokens);
  const total = toTokenCount(usage.totalTokens);
  const inputTokens = Math.max(toTokenCount(usage.inputTokens), total - cachedReadTokens - outputTokens);
  if (inputTokens + cachedReadTokens + outputTokens === 0) return void 0;
  return { inputTokens, cachedReadTokens, outputTokens };
}
var CONTEXT_READ_SHARE = 0.9;
function hermesTurnUsage(current, previous, context, model) {
  if (!current || !previous) return void 0;
  const read = current.inputTokens + current.cachedReadTokens - previous.inputTokens - previous.cachedReadTokens;
  const reset = current.inputTokens < previous.inputTokens || current.cachedReadTokens < previous.cachedReadTokens || current.outputTokens < previous.outputTokens || context !== void 0 && read < context.used * CONTEXT_READ_SHARE;
  const base = reset ? { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 } : previous;
  const inputTokens = current.inputTokens - base.inputTokens;
  const cachedInputTokens = current.cachedReadTokens - base.cachedReadTokens;
  return tokenUsage(
    {
      contextTokens: context?.used ?? inputTokens + cachedInputTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens: current.outputTokens - base.outputTokens
    },
    model,
    context?.size
  );
}
var NO_USAGE = Object.freeze({ inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 });

// src/hermes-sessions.ts
import { resolve as resolve7 } from "node:path";
function defaultHermesExec(executablePath = "hermes") {
  return (args, options) => execCli(executablePath, args, options);
}
function hermesSessionKey(profile, sessionId) {
  return `${profile ?? "default"}\0${sessionId}`;
}
var idOf = (key) => key.slice(key.indexOf("\0") + 1);
function hermesSessionBusyError(sessionId) {
  return new HermesTurnError(`Hermes session ${sessionId} is busy`, { kind: "invalid_request", code: "session_busy", sessionId });
}
var hermesSessions = createSessionRegistry((key) => hermesSessionBusyError(idOf(key)));
var SESSION_ID2 = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,}$/;
var FULL_SESSION_ID = /^local-[0-9a-f]{64}$/;
function assertHermesSessionId(sessionId, { full = false } = {}) {
  if (!(full ? FULL_SESSION_ID : SESSION_ID2).test(sessionId)) {
    throw new HermesTurnError(
      full ? `"${sessionId}" is not a whole Hermes session id (local-<64 hex>)` : `"${sessionId}" is not a Hermes session id`,
      { kind: "invalid_request", code: "invalid_session_id" }
    );
  }
}
var FORK_TIMEOUT_MS2 = 6e4;
var DELETE_TIMEOUT_MS2 = 3e4;
var DELETE_RETRY_MS = [250, 500, 1e3, 2e3];
async function forkHermesSession(sessionId, options) {
  assertHermesSessionId(sessionId);
  if (options.signal?.aborted) throw new AbortError();
  const release = hermesSessions.reserve(hermesSessionKey(options.profile, sessionId));
  const cwd = resolve7(options.cwd);
  const timeoutMs = options.timeoutMs ?? FORK_TIMEOUT_MS2;
  const controller = new AbortController();
  const stop = () => controller.abort();
  options.signal?.addEventListener("abort", stop, { once: true });
  const deadline = setTimeout(stop, timeoutMs);
  deadline.unref?.();
  try {
    const started = await startHermesAcp({
      cwd,
      env: childEnv("hermes", options.env ?? process.env),
      signal: controller.signal,
      ...options.profile !== void 0 ? { profile: options.profile } : {},
      ...options.executablePath ? { executablePath: options.executablePath } : {},
      ...options.spawnFn ? { spawnFn: options.spawnFn } : {}
    });
    const close = () => started.client.close();
    controller.signal.addEventListener("abort", close, { once: true });
    try {
      let forked;
      try {
        forked = await started.client.request("session/fork", { sessionId, cwd, mcpServers: [] }, timeoutMs);
      } catch (error) {
        throw hermesRequestError(error, "Hermes could not fork the session", { phase: "open", sessionId });
      }
      const id = isRecord(forked) && typeof forked.sessionId === "string" ? forked.sessionId : "";
      if (!id) throw new HermesTurnError(`Hermes returned no session id for the fork of ${sessionId}`, { sessionId });
      return id;
    } finally {
      controller.signal.removeEventListener("abort", close);
      started.client.close();
      await started.whenExited;
    }
  } catch (error) {
    if (options.signal?.aborted) throw new AbortError();
    if (controller.signal.aborted) throw new HermesTurnError(`Forking Hermes session ${sessionId} timed out`, { code: "timeout", sessionId });
    throw error;
  } finally {
    clearTimeout(deadline);
    options.signal?.removeEventListener("abort", stop);
    release();
  }
}
var sleep = (ms, signal) => new Promise((done) => {
  const finish = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", finish);
    done();
  };
  const timer = setTimeout(finish, ms);
  signal?.addEventListener("abort", finish, { once: true });
});
async function deleteHermesSession(sessionId, options = {}) {
  assertHermesSessionId(sessionId, { full: true });
  if (options.signal?.aborted) throw new AbortError();
  const release = hermesSessions.reserve(hermesSessionKey(options.profile, sessionId));
  try {
    await deleteReserved(sessionId, options);
  } finally {
    release();
  }
}
async function deleteReserved(sessionId, options) {
  assertHermesSessionId(sessionId, { full: true });
  const exec = options.exec ?? defaultHermesExec(options.executablePath);
  const env = childEnv("hermes", options.env ?? process.env);
  const args = [...hermesProfileArgs(options.profile), "sessions", "delete", sessionId, "--yes"];
  for (let attempt = 0; ; attempt += 1) {
    if (options.signal?.aborted) throw new AbortError();
    let result;
    try {
      result = await exec(args, { env, timeoutMs: options.timeoutMs ?? DELETE_TIMEOUT_MS2 });
    } catch (error) {
      throw new HermesTurnError(`Could not run hermes sessions delete ${sessionId}: ${errorMessage(error)}`, { cause: error, sessionId });
    }
    const output = `${result.stdout}
${result.stderr}`.trim();
    if (result.exitCode === 0) {
      if (output.includes(`'${sessionId}'`)) return;
      throw new HermesTurnError(`Hermes did not confirm deleting session ${sessionId}: ${output || "no output"}`, { sessionId });
    }
    if (/^No session '/m.test(output)) {
      throw new HermesTurnError(`Hermes has no session ${sessionId}`, { kind: "invalid_request", code: "session_not_found", sessionId });
    }
    const busy = /Cannot delete active session|queued or running turn|session_busy/i.test(output);
    const delay = DELETE_RETRY_MS[attempt];
    if (busy && delay !== void 0) {
      await sleep(delay, options.signal);
      continue;
    }
    if (busy) {
      throw new HermesTurnError(`Hermes session ${sessionId} is still active, so it was not deleted`, {
        kind: "invalid_request",
        code: "session_busy",
        sessionId
      });
    }
    throw new HermesTurnError(`Hermes did not delete session ${sessionId}: ${output || `exit code ${result.exitCode}`}`, {
      sessionId,
      exitCode: result.exitCode
    });
  }
}

// src/hermes-session.ts
var HERMES_INTERRUPT_GRACE_MS = 15e3;
var HERMES_REPLY_QUIET_MS = 3e3;
var MAX_TIMER_MS2 = 2147483647;
var OPEN_TIMEOUT_MS3 = 9e4;
var SETTING_TIMEOUT_MS = 1e4;
var MODEL_SWITCH_TIMEOUT_MS = 5 * 6e4;
var SETTINGS_RESTORE_MS2 = 1e4;
var MODE_POLICIES = {
  default: "ask",
  accept_edits: "workspace_session",
  dont_ask: "session"
};
var POLICY_MODES = Object.fromEntries(
  Object.entries(MODE_POLICIES).map(([mode, policy2]) => [policy2, mode])
);
var INHERITED_EFFORT = "default";
var NO_TOOLS = "No tools available.";
var NOTHING_COMPRESSED = /^No changes from compression\b|nothing to compress/i;
var TOOLS_CHECK_MS = 3e4;
function positive2(name, value) {
  if (value !== void 0 && !(Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS2)) {
    throw new Error(`${name} must be a positive number of milliseconds, at most ${MAX_TIMER_MS2}`);
  }
}
var invalid = (message, code) => new HermesTurnError(message, { kind: "invalid_request", code });
function validate2(options) {
  positive2("interruptGraceMs", options.interruptGraceMs);
  positive2("replyQuietMs", options.replyQuietMs);
  if (options.forkSessionId && options.resumeSessionId) throw invalid("A Hermes session cannot both resume and fork a session", "invalid_options");
  if (options.resumeSessionId) assertHermesSessionId(options.resumeSessionId);
  if (options.forkSessionId) assertHermesSessionId(options.forkSessionId);
  if (options.ephemeral && options.resumeSessionId) throw invalid("ephemeral Hermes sessions cannot resume a session", "invalid_options");
  if (options.dangerouslySkipPermissions && (options.resumeSessionId || options.forkSessionId)) {
    throw invalid("dangerouslySkipPermissions applies to new Hermes sessions only, not a resume or fork", "invalid_options");
  }
  const sanitized = /* @__PURE__ */ new Map();
  for (const server of options.mcpServers ?? []) {
    const key = server.name.replace(/[^A-Za-z0-9_]/g, "_");
    const other = sanitized.get(key);
    if (other !== void 0) {
      throw invalid(`MCP servers "${other}" and "${server.name}" read the same to Hermes; rename one`, "invalid_options");
    }
    sanitized.set(key, server.name);
  }
  if (options.isolated) {
    if (options.profile === void 0) {
      throw new HermesTurnError("isolated Hermes runs need a tool-free profile (`profile`)", { kind: "unsupported", code: "isolated_unsupported" });
    }
    if (options.resumeSessionId || options.forkSessionId) throw invalid("isolated Hermes runs cannot resume or fork a session", "invalid_options");
    if (options.mcpServers?.length) throw invalid("isolated Hermes runs cannot take MCP servers", "invalid_options");
    if (options.dangerouslySkipPermissions) throw invalid("isolated Hermes runs cannot skip permissions", "invalid_options");
  }
}
async function createHermesSession(input3) {
  validate2(input3);
  const env = childEnv("hermes", input3.env ?? process.env);
  const executablePath = hermesExecutable(input3.cwd, input3.executablePath);
  const options = executablePath ? { ...input3, executablePath } : input3;
  const cwd = options.isolated ? await mkdtemp3(join5(tmpdir3(), "agent-cli-runner-hermes-")) : resolve8(options.cwd);
  const removeTempCwd = async () => {
    if (options.isolated) await rm3(cwd, { recursive: true, force: true }).catch(() => {
    });
  };
  let started;
  try {
    started = await startHermesAcp({
      cwd,
      env,
      ...options.profile !== void 0 ? { profile: options.profile } : {},
      ...options.dangerouslySkipPermissions ? { yolo: true } : {},
      ...options.executablePath ? { executablePath: options.executablePath } : {},
      ...options.spawnFn ? { spawnFn: options.spawnFn } : {},
      ...options.signal ? { signal: options.signal } : {}
    });
  } catch (error) {
    await removeTempCwd();
    throw error;
  }
  const { client } = started;
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  const owned = [];
  const cleanup = createCleanup(options, env, owned);
  try {
    if (options.signal?.aborted) throw new AbortError();
    return await openSession3({ options, cwd, started, owned, cleanup, removeTempCwd });
  } catch (error) {
    client.close();
    await started.whenExited;
    await cleanup();
    await removeTempCwd();
    throw options.signal?.aborted ? new AbortError() : error;
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
function createCleanup(options, env, owned) {
  return async () => {
    for (const sessionId of owned.splice(0)) {
      try {
        await deleteReserved(sessionId, {
          env,
          ...options.profile !== void 0 ? { profile: options.profile } : {},
          ...options.executablePath ? { executablePath: options.executablePath } : {},
          ...options.exec ? { exec: options.exec } : {}
        });
      } catch (error) {
        safeCallback(() => options.onDiagnostic?.(`Could not delete Hermes session ${sessionId}: ${errorMessage(error)}`));
      }
    }
  };
}
async function openSession3(context) {
  const { options, cwd, started } = context;
  const { client, whenExited, agent } = started;
  const isolated = options.isolated === true;
  const yolo = options.dangerouslySkipPermissions === true;
  const interruptGraceMs = options.interruptGraceMs ?? HERMES_INTERRUPT_GRACE_MS;
  const replyQuietMs = options.replyQuietMs ?? HERMES_REPLY_QUIET_MS;
  const servers = (options.mcpServers ?? []).map((server) => server.name);
  const note = (message) => safeCallback(() => options.onDiagnostic?.(message));
  const owns = isolated || options.ephemeral === true || options.forkSessionId !== void 0;
  if (options.resumeSessionId && !agent.capabilities.loadSession && !hasCapability(agent.capabilities, "sessionCapabilities", "resume")) {
    throw new HermesTurnError("This Hermes cannot resume sessions", { kind: "unsupported", code: "resume_unsupported" });
  }
  if (options.forkSessionId && !hasCapability(agent.capabilities, "sessionCapabilities", "fork")) {
    throw new HermesTurnError("This Hermes cannot fork sessions", { kind: "unsupported", code: "fork_unsupported" });
  }
  let sessionId = options.resumeSessionId ?? "";
  let opening = true;
  let ready = false;
  let closed = false;
  let clientDead = false;
  let closePromise;
  let configOptions = [];
  const toolCalls = /* @__PURE__ */ new Map();
  let lastContext;
  let totals;
  let run;
  let sessionSettings = false;
  const sessionEnded = new AbortController();
  let unregister = () => {
  };
  let quietUntilPrompt = false;
  let quietTimer;
  const currentValue = (category) => findOption(configOptions, category)?.currentValue;
  const currentModel = () => currentValue("model");
  const currentMode = () => {
    const policy2 = currentValue("mode");
    return policy2 === void 0 ? void 0 : POLICY_MODES[policy2] ?? policy2;
  };
  const applyConfig = (value) => {
    const parsed = parseConfigOptions(value);
    if (parsed) configOptions = parsed;
  };
  const flush = (target) => {
    const message = target.buffer;
    target.buffer = "";
    delete target.bufferMessageId;
    if (!message.trim()) return;
    target.lastMessage = message;
    safeCallback(() => target.callbacks.onAssistantText?.(message));
  };
  const clearQuiet = () => {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = void 0;
  };
  const finish = (target, outcome) => {
    if (target.done.settled) return;
    if (run === target) {
      run = void 0;
      clearQuiet();
    }
    target.ended.abort();
    if (target.kind !== "continuation") restoreBaseline(target);
    if (outcome.result) {
      const usage = outcome.result.usage;
      if (usage && usage !== target.usage) safeCallback(() => target.callbacks.onUsage?.(usage));
      target.done.resolve(outcome.result);
    } else {
      target.done.reject(outcome.error ?? new HermesTurnError("Hermes turn ended", { sessionId }));
    }
    if (target.onEnd) {
      const end = target.onEnd;
      safeCallback(() => end(outcome.result ? { result: outcome.result } : { error: outcome.error ?? new Error("ended") }));
    }
  };
  async function closeWith(reason) {
    if (run) finish(run, { error: reason });
    await close();
  }
  const result = (target, usage) => ({
    text: target.kind === "compact" ? "" : target.lastMessage,
    exitCode: 0,
    sessionId,
    ...usage ? { usage } : {}
  });
  const armQuiet = (target) => {
    if (target.kind !== "continuation") return;
    clearQuiet();
    quietTimer = setTimeout(() => {
      quietTimer = void 0;
      if (run !== target || target.done.settled) return;
      if (target.openTools.size > 0 || target.pendingAsks > 0) {
        armQuiet(target);
        return;
      }
      flush(target);
      finish(target, { result: result(target, target.usage) });
    }, replyQuietMs);
    quietTimer.unref?.();
  };
  const startContinuation = (reason) => {
    if (quietUntilPrompt || closed || opening || !options.onContinuation) return void 0;
    let handlers;
    try {
      handlers = options.onContinuation({ reason });
    } catch {
      handlers = void 0;
    }
    if (!handlers) return void 0;
    const continuation = newRun("continuation", handlers);
    if (handlers.onEnd) continuation.onEnd = handlers.onEnd;
    run = continuation;
    armQuiet(continuation);
    return continuation;
  };
  const withText = (error, target) => {
    const text3 = (target.lastMessage || target.said).trim();
    if (!(error instanceof HermesTurnError)) {
      return new HermesTurnError(error.message, { cause: error, sessionId, ...text3 ? { text: text3 } : {} });
    }
    if (!text3 || error.text !== void 0) return error;
    return new HermesTurnError(error.message, {
      kind: error.kind,
      retryable: error.retryable,
      ...error.code !== void 0 ? { code: error.code } : {},
      ...error.resetAt !== void 0 ? { resetAt: error.resetAt } : {},
      ...error.stopReason !== void 0 ? { stopReason: error.stopReason } : {},
      sessionId,
      text: text3,
      cause: error.cause ?? error
    });
  };
  const promptAnswered = (target, response, error) => {
    target.prompting = false;
    if (target.cancelGrace) clearTimeout(target.cancelGrace);
    delete target.cancelGrace;
    target.answered?.resolve();
    if (target.done.settled) return;
    flush(target);
    const record2 = isRecord(response) ? response : {};
    const stopReason = typeof record2.stopReason === "string" ? record2.stopReason : "";
    const current = hermesUsageTotals(record2.usage);
    const turnUsage = hermesTurnUsage(current, totals, target.promptContext, currentModel());
    if (current) totals = current;
    const failure2 = error === void 0 ? void 0 : withText(hermesRequestError(error, "Hermes prompt failed", { phase: "prompt", sessionId, text: target.lastMessage || target.said }), target);
    if (failure2 instanceof HermesTurnError && failure2.code === "turn_outcome_unknown") {
      finish(target, { error: failure2 });
      return;
    }
    if (target.interruption) {
      quietUntilPrompt = false;
      finish(target, { error: target.interruption });
      return;
    }
    if (target.steer !== void 0 && failure2 === void 0) {
      const text3 = target.steer;
      delete target.steer;
      target.cancelRequested = false;
      target.slash = text3.trimStart().startsWith("/");
      target.lastMessage = "";
      target.said = "";
      sendPrompt(target, [{ type: "text", text: text3 }]);
      return;
    }
    if (failure2 !== void 0) {
      if (target.kind === "compact") {
        const reason = failure2.message;
        safeCallback(() => target.callbacks.onCompactionFailed?.({ trigger: "manual", error: reason }));
        finish(target, { error: new HermesTurnError(`Hermes did not compact the session: ${reason}`, { code: "compaction_failed", sessionId, cause: failure2 }) });
        return;
      }
      finish(target, { error: failure2 });
      return;
    }
    if (target.kind === "compact" && stopReason === "end_turn") {
      const reply = target.lastMessage.trim();
      if (!reply || NOTHING_COMPRESSED.test(reply)) {
        const reason = reply || "Hermes compressed nothing";
        safeCallback(() => target.callbacks.onCompactionFailed?.({ trigger: "manual", error: reason }));
        finish(target, {
          error: new HermesTurnError(`Hermes did not compact the session: ${reason}`, { code: "compaction_failed", stopReason, sessionId, text: reply })
        });
        return;
      }
      const after = target.usage?.contextTokens;
      safeCallback(() => target.callbacks.onCompaction?.({
        trigger: "manual",
        ...target.contextBefore !== void 0 ? { preTokens: target.contextBefore } : {},
        ...after !== void 0 && after !== target.contextBefore ? { postTokens: after } : {}
      }));
      finish(target, { result: result(target, target.usage) });
      return;
    }
    if (stopReason === "end_turn") {
      const usage = turnUsage ?? target.usage;
      finish(target, { result: result(target, usage) });
      return;
    }
    finish(target, {
      error: withText(new HermesTurnError(
        stopReason === "cancelled" ? "Hermes cancelled the turn" : `Hermes stopped the turn: ${stopReason || "no stop reason"}`,
        { stopReason, sessionId }
      ), target)
    });
  };
  const sendPrompt = (target, blocks) => {
    target.prompting = true;
    target.answered = createDeferred();
    delete target.promptContext;
    quietUntilPrompt = false;
    client.request("session/prompt", { sessionId, prompt: blocks }, null).then(
      (response) => promptAnswered(target, response),
      (error) => promptAnswered(target, void 0, error)
    );
  };
  const cancelPrompt = (target, cause) => {
    target.cancelRequested = true;
    client.notify("session/cancel", { sessionId });
    if (target.cancelGrace) return;
    target.cancelGrace = setTimeout(() => {
      delete target.cancelGrace;
      if (target.done.settled) return;
      void closeWith(new HermesTurnError(
        `Hermes did not confirm the cancel within ${interruptGraceMs}ms; the viewer was stopped, and the turn may still run on the gateway`,
        { code: "cancel_unconfirmed", sessionId, ...cause ? { cause } : {} }
      ));
    }, interruptGraceMs);
    target.cancelGrace.unref?.();
  };
  const interrupt = (target, error) => {
    if (target.done.settled) return;
    target.interruption = error;
    target.ended.abort();
    if (!target.prompting) {
      finish(target, { error });
      return;
    }
    quietUntilPrompt = true;
    cancelPrompt(target, error);
  };
  const handleTool = (target, update) => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : void 0;
    if (!id || isPermissionCardId(id)) return;
    const merged = mergeAcpToolCall(toolCalls.get(id), update);
    if (!merged) return;
    toolCalls.set(id, merged);
    if (!target.toolUses.has(id)) {
      target.toolUses.add(id);
      flush(target);
      if (isolated) {
        client.notify("session/cancel", { sessionId });
        void closeWith(new HermesTurnError("The isolated Hermes run tried to use a tool", { code: "tool_used", sessionId }));
        return;
      }
      const use = hermesToolUse(merged, servers);
      safeCallback(() => target.callbacks.onToolUse?.(use));
    }
    if (!isTerminalToolStatus(merged.status)) {
      target.openTools.add(id);
      return;
    }
    target.openTools.delete(id);
    if (!target.toolResults.has(id)) {
      const info = hermesToolResult(merged);
      if (info) {
        target.toolResults.add(id);
        safeCallback(() => target.callbacks.onToolResult?.(info));
      }
    }
    if (target.toolResults.has(id)) toolCalls.delete(id);
  };
  const OUTPUT = /* @__PURE__ */ new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);
  const handleUpdate = (update) => {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    switch (kind) {
      case "config_option_update":
        applyConfig(update.configOptions);
        return;
      case "usage_update": {
        const used = typeof update.used === "number" ? update.used : void 0;
        if (used === void 0) return;
        lastContext = { used, ...typeof update.size === "number" && update.size > 0 ? { size: update.size } : {} };
        const target2 = run;
        if (!target2 || opening) return;
        if (target2.prompting) target2.promptContext = lastContext;
        const snapshot2 = acpUsage(update, currentModel());
        target2.usage = snapshot2;
        safeCallback(() => target2.callbacks.onUsage?.(snapshot2));
        return;
      }
      default:
        break;
    }
    if (opening || !OUTPUT.has(kind)) return;
    const target = run ?? startContinuation("output");
    if (!target || quietUntilPrompt && target.kind !== "continuation") return;
    switch (kind) {
      case "agent_message_chunk": {
        const text3 = acpChunkText(update);
        if (!text3) break;
        target.said += text3;
        const messageId = typeof update.messageId === "string" ? update.messageId : target.slash ? "slash" : void 0;
        if (!messageId) break;
        if (target.bufferMessageId && messageId !== target.bufferMessageId) flush(target);
        target.bufferMessageId = messageId;
        target.buffer += text3;
        safeCallback(() => target.callbacks.onAssistantTextDelta?.(text3));
        break;
      }
      case "agent_thought_chunk": {
        const text3 = acpChunkText(update);
        if (!text3) break;
        safeCallback(() => target.callbacks.onThinkingDelta?.(text3));
        break;
      }
      case "tool_call":
      case "tool_call_update":
        handleTool(target, update);
        break;
      case "plan": {
        const plan = acpPlanToolUse(sessionId, update);
        if (plan) safeCallback(() => target.callbacks.onToolUse?.(plan));
        break;
      }
      default:
        break;
    }
    if (run === target) armQuiet(target);
  };
  client.onNotification((method, params) => {
    if (method !== "session/update" || !isRecord(params)) return;
    if (sessionId && params.sessionId !== sessionId) return;
    if (isRecord(params.update)) handleUpdate(params.update);
  });
  const answerer = () => {
    if (opening || sessionSettings) return { session: true, ended: sessionEnded.signal };
    const target = run ?? startContinuation("permission");
    return target ? { target, session: true, ended: target.ended.signal } : { session: false, ended: sessionEnded.signal };
  };
  const askPermission = async (params) => {
    const choices = permissionOptions(params.options);
    if (yolo) {
      const id = choices.find((choice) => choice.kind === "allow_once")?.optionId;
      return id ? acpSelected(id) : acpRejected("approval", choices);
    }
    if (isolated) return acpRejected("approval", choices);
    const update = isRecord(params.toolCall) ? params.toolCall : {};
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    const call = mergeAcpToolCall(toolCalls.get(toolCallId), update) ?? { toolCallId: toolCallId || "permission" };
    const { target, session, ended } = answerer();
    const callback = target?.callbacks.onPermissionRequest ?? (session ? options.onPermissionRequest : void 0);
    if (target) target.pendingAsks += 1;
    try {
      const paths = hermesPaths(call);
      const response = await askAcpPermission({
        kind: "approval",
        toolCall: hermesToolUse(call, servers),
        choices,
        ...callback ? { callback } : {},
        ...paths.length ? { paths } : {},
        ended
      });
      return response === ACP_CANCELLED ? acpRejected("approval", choices) : response;
    } finally {
      if (target) {
        target.pendingAsks -= 1;
        if (run === target) armQuiet(target);
      }
    }
  };
  const askQuestion = async (params) => {
    if (isolated) return { action: "decline" };
    const { target, session, ended } = answerer();
    const callback = target?.callbacks.onMcpElicitation ?? (session ? options.onMcpElicitation : void 0);
    const message = typeof params.message === "string" ? params.message : "";
    const request = params.mode === "url" && typeof params.url === "string" ? { serverName: "hermes", message, mode: "url", url: params.url } : { serverName: "hermes", message, mode: "form", requestedSchema: isRecord(params.requestedSchema) ? params.requestedSchema : {} };
    if (target) target.pendingAsks += 1;
    try {
      return await answerMcpElicitation(callback, request, [ended]);
    } finally {
      if (target) {
        target.pendingAsks -= 1;
        if (run === target) armQuiet(target);
      }
    }
  };
  client.onServerRequest(async (request) => {
    const params = isRecord(request.params) ? request.params : {};
    const foreign = Boolean(sessionId) && typeof params.sessionId === "string" && params.sessionId !== sessionId;
    if (request.method === "session/request_permission") {
      return foreign ? acpRejected("approval", permissionOptions(params.options)) : askPermission(params);
    }
    if (request.method === "elicitation/create") return foreign ? { action: "decline" } : askQuestion(params);
    throw new UnsupportedServerRequestError(request.method);
  });
  client.onStderr((chunk) => {
    const target = run;
    if (target) safeCallback(() => target.callbacks.onStderr?.(chunk));
  });
  client.onClose((error) => {
    clientDead = true;
    sessionEnded.abort();
    if (run) {
      const target = run;
      finish(target, {
        error: target.prompting ? new HermesTurnError(`hermes acp exited during the turn, whose outcome is unknown: ${error.message}`, {
          code: "turn_outcome_unknown",
          sessionId,
          cause: error
        }) : error
      });
    }
    if (ready) void close();
  });
  const defaults = {};
  let pendingSettings = Promise.resolve();
  let baseline = {};
  let turnChanged;
  let restoring = 0;
  const sessionEffort = () => options.effort ?? (options.resumeSessionId || options.forkSessionId ? void 0 : INHERITED_EFFORT);
  const setOption = async (option, value) => {
    const response = await client.request("session/set_config_option", { sessionId, configId: option.id, value }, SETTING_TIMEOUT_MS);
    if (isRecord(response)) applyConfig(response.configOptions);
  };
  const countsRestart = () => {
    totals = NO_USAGE;
  };
  const switchModel = async (model) => {
    const option = findOption(configOptions, "model");
    if (option?.currentValue === model) return;
    if (option?.values.some((choice) => choice.value === model)) {
      const response = await client.request("session/set_config_option", { sessionId, configId: option.id, value: model }, MODEL_SWITCH_TIMEOUT_MS);
      if (isRecord(response)) applyConfig(response.configOptions);
    } else {
      await client.request("session/set_model", { sessionId, modelId: model }, MODEL_SWITCH_TIMEOUT_MS);
    }
    countsRestart();
  };
  const snapshot = () => ({
    model: currentModel(),
    effort: currentValue("thought_level"),
    serviceTier: findOption(configOptions, "service_tier")?.currentValue,
    mode: currentMode()
  });
  const applySettings = async (wanted) => {
    if (wanted.mode !== void 0) {
      const policy2 = MODE_POLICIES[wanted.mode];
      const option = findOption(configOptions, "mode");
      if (!policy2 || !option?.values.some((choice) => choice.value === policy2)) {
        throw invalid(`Hermes mode "${wanted.mode}" is not one of ${Object.keys(MODE_POLICIES).join(", ")}`, "mode_unavailable");
      }
    }
    if (wanted.effort !== void 0 && wanted.effort !== INHERITED_EFFORT) {
      const levels = findOption(configOptions, "thought_level")?.values.map((choice) => choice.value) ?? [];
      if (!levels.includes(wanted.effort)) {
        throw invalid(`Hermes effort "${wanted.effort}" is not one of ${levels.join(", ") || "none"}`, "effort_unavailable");
      }
    }
    const before = snapshot();
    let touched = false;
    const change = async (category, value) => {
      const option = findOption(configOptions, category);
      if (!option || option.currentValue === value) return;
      touched = true;
      await setOption(option, value);
      if (category === "thought_level") countsRestart();
    };
    try {
      if (wanted.model !== void 0 && wanted.model !== currentModel()) {
        touched = true;
        await switchModel(wanted.model);
      }
      if (wanted.serviceTier !== void 0) {
        const tiers = findOption(configOptions, "service_tier")?.values.map((choice) => choice.value) ?? [];
        if (!tiers.includes(wanted.serviceTier)) {
          throw invalid(
            `Hermes service tier "${wanted.serviceTier}" is not offered by ${currentModel() ?? "this model"}${tiers.length ? `; choose one of ${tiers.join(", ")}` : ""}`,
            "service_tier_unavailable"
          );
        }
      }
      if (wanted.mode !== void 0) await change("mode", MODE_POLICIES[wanted.mode]);
      if (wanted.effort !== void 0) await change("thought_level", wanted.effort);
      if (wanted.serviceTier !== void 0) await change("service_tier", wanted.serviceTier);
    } catch (error) {
      if (error instanceof TimeoutError) {
        if (ready) void closeWith(error);
        throw error;
      }
      if (touched) {
        try {
          if (before.model !== void 0 && currentModel() !== before.model) await switchModel(before.model);
          for (const [category, value] of [
            ["mode", before.mode === void 0 ? void 0 : MODE_POLICIES[before.mode]],
            ["thought_level", wanted.effort !== void 0 && currentValue("thought_level") !== before.effort ? sessionEffort() ?? before.effort : void 0],
            ["service_tier", before.serviceTier]
          ]) {
            const option = findOption(configOptions, category);
            const offered = value === INHERITED_EFFORT || option?.values.some((choice) => choice.value === value);
            if (option && value !== void 0 && option.currentValue !== value && offered) {
              await setOption(option, value);
              if (category === "thought_level") countsRestart();
            }
          }
        } catch (restoreError) {
          if (ready) void closeWith(hermesRequestError(restoreError, "Hermes could not restore the session's settings", { phase: "open", sessionId }));
        }
      }
      throw error;
    }
  };
  const openParams = { cwd, mcpServers: acpMcpServers(isolated ? [] : options.mcpServers ?? []) };
  let opened;
  try {
    opened = options.forkSessionId ? await client.request("session/fork", { sessionId: options.forkSessionId, ...openParams }, OPEN_TIMEOUT_MS3) : options.resumeSessionId ? await client.request("session/load", { sessionId: options.resumeSessionId, ...openParams }, OPEN_TIMEOUT_MS3) : await client.request("session/new", openParams, OPEN_TIMEOUT_MS3);
  } catch (error) {
    throw hermesRequestError(error, "Hermes could not open the session", {
      phase: "open",
      ...options.resumeSessionId ?? options.forkSessionId ? { sessionId: options.resumeSessionId ?? options.forkSessionId } : {}
    });
  }
  const openedRecord = isRecord(opened) ? opened : {};
  if (!options.resumeSessionId) {
    if (typeof openedRecord.sessionId !== "string" || !openedRecord.sessionId) {
      throw new HermesTurnError("Hermes did not return a session id");
    }
    sessionId = openedRecord.sessionId;
  }
  if (owns) context.owned.push(sessionId);
  if (!options.resumeSessionId && !options.forkSessionId) totals = NO_USAGE;
  applyConfig(openedRecord.configOptions);
  defaults.model = currentModel();
  try {
    await applySettings({
      model: options.model === "default" ? void 0 : options.model,
      effort: options.effort,
      serviceTier: options.serviceTier,
      mode: options.mode ?? (yolo ? "dont_ask" : void 0)
    });
  } catch (error) {
    throw hermesRequestError(error, "Hermes could not apply the session's settings", { phase: "open", sessionId });
  } finally {
    opening = false;
  }
  if (isolated) {
    let tools2 = "";
    const listing = newRun("turn", { onAssistantText: (text3) => {
      tools2 = text3;
    } });
    listing.slash = true;
    run = listing;
    sendPrompt(listing, [{ type: "text", text: "/tools" }]);
    const deadline = setTimeout(() => interrupt(listing, new HermesTurnError(
      `Hermes did not list the isolated run's tools within ${TOOLS_CHECK_MS}ms`,
      { code: "timeout", sessionId }
    )), TOOLS_CHECK_MS);
    try {
      await listing.done.promise;
    } catch (error) {
      throw hermesRequestError(error, "Hermes could not list the isolated run's tools", { phase: "open", sessionId });
    } finally {
      clearTimeout(deadline);
    }
    if (tools2.trim() !== NO_TOOLS) {
      throw new HermesTurnError(
        `Hermes profile "${options.profile}" offers tools, so an isolated run is not possible on it: ${tools2.trim().split("\n")[0] ?? ""}`,
        { kind: "unsupported", code: "isolated_unsupported", sessionId }
      );
    }
  }
  baseline = snapshot();
  function restoreBaseline(target) {
    const changed = turnChanged;
    if (clientDead || !ready || !changed) return;
    const settled = target.prompting && target.answered ? Promise.race([target.answered.promise, new Promise((done) => setTimeout(done, interruptGraceMs).unref?.())]) : void 0;
    turnChanged = void 0;
    const { wanted, before } = changed;
    const moved = (key) => wanted[key] !== void 0 && wanted[key] !== before[key];
    const back = {
      ...moved("model") && before.model !== void 0 ? { model: before.model } : {},
      ...moved("mode") && before.mode !== void 0 ? { mode: before.mode } : {},
      ...moved("effort") ? { effort: sessionEffort() } : {},
      // A model switch can drop the tier with it: it goes back with the model.
      ...(moved("serviceTier") || moved("model")) && before.serviceTier !== void 0 ? { serviceTier: before.serviceTier } : {}
    };
    restoring += 1;
    pendingSettings = pendingSettings.then(() => settled).then(async () => {
      if (clientDead) return;
      sessionSettings = true;
      try {
        await applySettings(back);
      } finally {
        sessionSettings = false;
      }
    }).finally(() => {
      restoring -= 1;
    }).catch((error) => {
      note(`Hermes would not restore the session's settings: ${errorMessage(error)}`);
      void close();
    });
  }
  function newRun(kind, callbacks) {
    const target = {
      kind,
      callbacks,
      done: createDeferred(),
      prompting: false,
      slash: false,
      buffer: "",
      lastMessage: "",
      said: "",
      toolUses: /* @__PURE__ */ new Set(),
      toolResults: /* @__PURE__ */ new Set(),
      openTools: /* @__PURE__ */ new Set(),
      pendingAsks: 0,
      cancelRequested: false,
      ended: new AbortController()
    };
    target.done.promise.catch(() => {
    });
    return target;
  }
  const waitFor = (done, signal, until) => new Promise((resolveWait) => {
    let timer;
    const settle2 = (outcome) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolveWait(outcome);
    };
    const abort = () => settle2("aborted");
    if (signal?.aborted) {
      settle2("aborted");
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    if (until !== void 0) timer = setTimeout(() => settle2("timeout"), Math.max(0, until - Date.now()));
    void done.then(() => settle2("done"), () => settle2("done"));
  });
  const start = async (kind, turnOptions) => {
    if (closed) throw new Error("Hermes session is closed");
    if (turnOptions.signal?.aborted) throw runAborted("hermes");
    const until = turnOptions.timeoutMs === void 0 ? void 0 : Date.now() + turnOptions.timeoutMs;
    while (run?.kind === "continuation") {
      const waited = await waitFor(run.done.promise, turnOptions.signal, until);
      if (waited === "aborted") throw runAborted("hermes");
      if (waited === "timeout") throw runTimedOut("hermes", turnOptions.timeoutMs);
    }
    if (turnOptions.signal?.aborted) throw runAborted("hermes");
    if (until !== void 0 && Date.now() >= until) throw runTimedOut("hermes", turnOptions.timeoutMs);
    if (closed) throw new Error("Hermes session is closed");
    if (run) throw new Error("Hermes session already has an active turn");
    if (hermesSessions.busy(registryKey, handle)) throw hermesSessionBusyError(sessionId);
    const wanted = {
      ...turnOptions.model !== void 0 ? { model: turnOptions.model === "default" ? defaults.model : turnOptions.model } : {},
      ...turnOptions.mode !== void 0 ? { mode: turnOptions.mode } : {},
      ...turnOptions.effort !== void 0 ? { effort: turnOptions.effort } : {},
      ...turnOptions.serviceTier !== void 0 ? { serviceTier: turnOptions.serviceTier } : {}
    };
    if (wanted.effort !== void 0 && sessionEffort() === void 0) {
      throw invalid("A turn's effort can't be put back on a resumed or forked session that doesn't name its own: set the session's `effort`", "override_unrestorable");
    }
    if (wanted.serviceTier !== void 0 && baseline.serviceTier === void 0) {
      throw invalid("A turn's service tier can't be put back on a session with no tier: set the session's `serviceTier`", "override_unrestorable");
    }
    const target = newRun(kind, turnOptions);
    target.slash = turnOptions.prompt.trimStart().startsWith("/");
    if (lastContext) target.contextBefore = lastContext.used;
    run = target;
    const abort = () => interrupt(target, runAborted("hermes"));
    turnOptions.signal?.addEventListener("abort", abort, { once: true });
    safeCallback(() => turnOptions.onSessionId?.(sessionId));
    const timer = until === void 0 ? void 0 : setTimeout(() => interrupt(target, runTimedOut("hermes", turnOptions.timeoutMs)), Math.max(0, until - Date.now()));
    const prepare = async () => {
      await pendingSettings;
      if (target.done.settled) return;
      if (Object.keys(wanted).length > 0) {
        turnChanged = { wanted, before: snapshot() };
        const applying = applySettings(wanted);
        pendingSettings = applying.catch(() => {
        });
        await applying;
      }
      if (target.done.settled) return;
      const blocks = [{ type: "text", text: turnOptions.prompt }];
      if (turnOptions.imagePaths?.length) {
        const prompt = agent.capabilities.promptCapabilities;
        if (!isRecord(prompt) || prompt.image !== true) {
          throw new HermesTurnError("This Hermes takes no images", { kind: "unsupported", code: "images_unsupported" });
        }
        if (turnOptions.imagePaths.length > 10) throw invalid("Hermes takes at most 10 images per prompt", "too_many_images");
        for (const path of turnOptions.imagePaths) {
          if (path.toLowerCase().endsWith(".bmp")) throw invalid(`Hermes takes png, jpeg and webp images, not ${path}`, "unsupported_image");
          blocks.push(await imageBlock(path, (message, code) => invalid(message, code)));
        }
      }
      if (target.done.settled || target.interruption) return;
      if (kind === "compact") safeCallback(() => turnOptions.onCompactionStart?.({ trigger: "manual" }));
      if (target.done.settled || target.interruption) return;
      sendPrompt(target, blocks);
    };
    try {
      prepare().catch((error) => finish(target, { error: hermesRequestError(error, "Hermes turn failed", { phase: "open", sessionId }) }));
      return await target.done.promise;
    } finally {
      turnOptions.signal?.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  };
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    const closing = createDeferred();
    closePromise = closing.promise;
    sessionEnded.abort();
    const active = run;
    if (active) finish(active, { error: new HermesTurnError("Hermes session closed", { code: "session_closed", sessionId }) });
    void (async () => {
      if (active?.prompting && active.answered && !clientDead) {
        client.notify("session/cancel", { sessionId });
        await Promise.race([active.answered.promise, new Promise((done) => setTimeout(done, interruptGraceMs).unref?.())]);
      }
      await Promise.race([pendingSettings, new Promise((done) => setTimeout(done, SETTINGS_RESTORE_MS2).unref?.())]);
      client.close();
      await whenExited;
      await context.cleanup();
      await context.removeTempCwd();
    })().finally(() => unregister()).catch((error) => note(`Hermes session close failed: ${errorMessage(error)}`)).finally(() => closing.resolve());
    return closePromise;
  }
  const registryKey = hermesSessionKey(options.profile, sessionId);
  const handle = { busy: () => closed || run !== void 0 && run.kind !== "continuation" || restoring > 0 };
  unregister = hermesSessions.register(registryKey, handle);
  ready = true;
  return {
    get sessionId() {
      return sessionId;
    },
    cwd,
    get closed() {
      return closed;
    },
    runTurn(turnOptions) {
      return start("turn", turnOptions);
    },
    async compact(compactOptions = {}) {
      const focus = compactOptions.instructions?.trim() ?? "";
      if (/^here\b/i.test(focus) || /(^|\s)--\S/.test(focus)) {
        throw invalid("Compaction focus text can't start with `here` or hold a `--` word, which Hermes reads as options", "invalid_request");
      }
      const { instructions: _instructions, ...rest } = compactOptions;
      return start("compact", { ...rest, prompt: focus ? `/compress ${focus}` : "/compress" });
    },
    async steer({ prompt }) {
      const target = run;
      if (closed || !target || target.kind !== "turn" || !target.prompting || target.done.settled || target.interruption) {
        throw new SteerRejectedError("Hermes session has no prompt running to steer");
      }
      target.steer = target.steer === void 0 ? prompt : `${target.steer}

${prompt}`;
      if (!target.cancelRequested) cancelPrompt(target);
    },
    onClose(handler) {
      return client.onClose(handler);
    },
    close
  };
}

// src/run-hermes.ts
async function runHermes(opts) {
  if (opts.signal?.aborted) throw runAborted("hermes");
  const {
    prompt,
    cwd,
    executablePath,
    env,
    signal,
    timeoutMs,
    spawnFn,
    imagePaths,
    onSessionId,
    onAssistantText,
    onAssistantTextDelta,
    onThinkingDelta,
    onToolUse,
    onToolResult,
    onBackgroundAgentUpdate,
    onStderr,
    onUsage,
    onCompaction,
    onCompactionStart,
    onCompactionFailed,
    onMcpStatus,
    onMcpElicitation,
    ...sessionOptions
  } = opts;
  const until = timeoutMs === void 0 ? void 0 : Date.now() + timeoutMs;
  const opening = new AbortController();
  const stopOpening = () => opening.abort();
  signal?.addEventListener("abort", stopOpening, { once: true });
  const deadline = timeoutMs === void 0 ? void 0 : setTimeout(stopOpening, timeoutMs);
  let session;
  try {
    session = await createHermesSession({
      cwd,
      ...sessionOptions,
      ...withoutUndefined({ executablePath, env, spawnFn, onMcpElicitation }),
      signal: opening.signal
    });
  } catch (error) {
    if (signal?.aborted) throw runAborted("hermes");
    if (opening.signal.aborted) throw runTimedOut("hermes", timeoutMs);
    throw error;
  } finally {
    if (deadline) clearTimeout(deadline);
    signal?.removeEventListener("abort", stopOpening);
  }
  try {
    const left = until === void 0 ? void 0 : until - Date.now();
    if (left !== void 0 && left <= 0) throw runTimedOut("hermes", timeoutMs);
    return await session.runTurn({
      prompt,
      ...withoutUndefined({
        imagePaths,
        signal,
        timeoutMs: left,
        onSessionId,
        onAssistantText,
        onAssistantTextDelta,
        onThinkingDelta,
        onToolUse,
        onToolResult,
        onBackgroundAgentUpdate,
        onStderr,
        onUsage,
        onCompaction,
        onCompactionStart,
        onCompactionFailed,
        onMcpStatus,
        onMcpElicitation
      })
    });
  } finally {
    await session.close();
  }
}

// src/hermes-models.ts
import { mkdtemp as mkdtemp4, rm as rm4 } from "node:fs/promises";
import { tmpdir as tmpdir4 } from "node:os";
import { join as join6 } from "node:path";
var DISCOVERY_TIMEOUT_MS = 9e4;
var INHERITED_EFFORT2 = "default";
function hermesModelsFrom(configOptions) {
  const options = parseConfigOptions(configOptions) ?? [];
  const model = findOption(options, "model");
  if (!model) throw new HermesTurnError("Hermes offered no model option");
  const effort = findOption(options, "thought_level");
  const efforts = (effort?.values ?? []).map((choice) => choice.value).filter((value) => value !== INHERITED_EFFORT2);
  const currentEffort = effort?.currentValue && effort.currentValue !== INHERITED_EFFORT2 ? effort.currentValue : void 0;
  const tiers = findOption(options, "service_tier")?.values.map((choice) => choice.value) ?? [];
  return model.values.map((choice) => {
    const isCurrent = choice.value === model.currentValue;
    return {
      id: choice.value,
      label: choice.name ?? choice.value,
      efforts,
      ...isCurrent && currentEffort ? { defaultEffort: currentEffort } : {},
      ...isCurrent && tiers.length ? { serviceTiers: tiers } : {},
      isCurrent
    };
  });
}
async function listHermesModels(executable, cwd, options = {}) {
  const executablePath = hermesExecutable(cwd, executable) ?? executable;
  const env = childEnv("hermes", options.env ?? process.env);
  const folder = await mkdtemp4(join6(tmpdir4(), "agent-cli-runner-hermes-models-"));
  let sessionId;
  try {
    const { client, whenExited } = await startHermesAcp({
      executablePath,
      cwd: folder,
      env,
      ...options.profile !== void 0 ? { profile: options.profile } : {},
      ...options.spawnFn ? { spawnFn: options.spawnFn } : {}
    });
    try {
      const opened = await client.request("session/new", { cwd: folder, mcpServers: [] }, DISCOVERY_TIMEOUT_MS);
      const record2 = isRecord(opened) ? opened : {};
      if (typeof record2.sessionId === "string" && record2.sessionId) sessionId = record2.sessionId;
      return hermesModelsFrom(record2.configOptions);
    } finally {
      client.close();
      await whenExited;
    }
  } finally {
    if (sessionId) {
      await deleteReserved(sessionId, {
        env,
        executablePath,
        ...options.profile !== void 0 ? { profile: options.profile } : {},
        ...options.exec ? { exec: options.exec } : {}
      }).catch((error) => {
        safeCallback(() => options.onDiagnostic?.(`Could not delete Hermes's model-listing session ${sessionId}: ${errorMessage(error)}`));
      });
    }
    await rm4(folder, { recursive: true, force: true }).catch(() => {
    });
  }
}

// src/run-codex.ts
import { spawn } from "node:child_process";

// src/codex-turn.ts
var TURN_START_TIMEOUT_MS = 6e4;
var MAX_PRE_ACK_NOTIFICATIONS = 1e4;
var CODEX_FORK_CONFIG = {
  web_search: "disabled",
  features: {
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
    computer_use: false
  }
};
var FORK_ALLOWED_ITEMS = /* @__PURE__ */ new Set([
  "userMessage",
  "user_message",
  "agentMessage",
  "agent_message",
  "reasoning",
  "plan",
  "contextCompaction"
]);
function requestCodexThread(client, opts) {
  const forkParams = (threadId, config) => ({
    threadId,
    cwd: opts.cwd,
    ...opts.model ? { model: opts.model } : {},
    ...opts.developerInstructions ? { developerInstructions: opts.developerInstructions } : {},
    ephemeral: true,
    // Ephemeral forks of paginated threads must skip hydrating history.
    excludeTurns: true,
    sandbox: "read-only",
    approvalPolicy: "never",
    experimentalRawEvents: true,
    ...config ? { config } : {}
  });
  if (opts.forkSessionId && !opts.isolated) {
    return client.request("thread/fork", forkParams(opts.forkSessionId, opts.forkConfig));
  }
  if (opts.forkSessionId) {
    const forkSessionId = opts.forkSessionId;
    return client.request("config/read", { cwd: opts.cwd }).then((read) => client.request(
      "thread/fork",
      forkParams(forkSessionId, {
        ...CODEX_FORK_CONFIG,
        mcp_servers: Object.fromEntries(
          Object.keys(record(record(record(read)?.config)?.mcp_servers) ?? {}).map((name) => [name, { enabled: false }])
        )
      })
    ));
  }
  const params = {
    cwd: opts.cwd,
    experimentalRawEvents: true,
    ...opts.model ? { model: opts.model } : {},
    ...opts.developerInstructions ? { developerInstructions: opts.developerInstructions } : {},
    ...opts.dangerouslyBypassApprovalsAndSandbox ? { approvalPolicy: "never", sandbox: "danger-full-access" } : {},
    ...opts.config ? { config: opts.config } : {}
  };
  return opts.resumeSessionId ? client.request("thread/resume", { threadId: opts.resumeSessionId, ...params }) : client.request("thread/start", {
    ...params,
    ...opts.threadSource ? { threadSource: opts.threadSource } : {}
  });
}
function openedCodexThread(value, fallbackModel) {
  const threadId = threadIdFrom(value);
  if (!threadId) throw new CodexTurnError("Codex app-server did not return a thread ID");
  const model = text(record(value)?.model) ?? fallbackModel;
  return { threadId, ...model ? { model } : {} };
}
async function runCodexAppServerTurn(opts, {
  client,
  thread: openedThread,
  ownsClient: ownedClient,
  retireClientOnUnackedStart,
  continuity,
  start
}) {
  if (opts.signal?.aborted) {
    if (ownedClient) client.close();
    throw runAborted("codex");
  }
  const isPreviousTurn = (turnId2) => continuity?.previousTurnIds?.has(turnId2) ?? false;
  let threadId = openedThread?.threadId ?? opts.resumeSessionId;
  let turnId;
  let turnStartSent = false;
  let ackReceived = false;
  const preAckNotifications = [];
  let pendingTurnError;
  const resolvePendingTurnError = () => {
    if (!pendingTurnError || !turnId) return;
    const held = pendingTurnError;
    pendingTurnError = void 0;
    if (held.turnId !== turnId) return;
    webTools.flush();
    settleError(held.error);
  };
  const matchTurn = (eventTurnId) => {
    if (!turnStartSent || !eventTurnId) return void 0;
    if (isPreviousTurn(eventTurnId)) return void 0;
    if (turnId && eventTurnId !== turnId) return void 0;
    if (!turnId) {
      turnId = eventTurnId;
      turnLatched.resolve();
      resolvePendingTurnError();
    }
    return eventTurnId;
  };
  const turnScoped = (params) => params.threadId === threadId ? matchTurn(text(params.turnId)) : void 0;
  const turnLatched = createDeferred();
  let resolvedModel = opts.model ?? openedThread?.model;
  let finalText = "";
  let latestUsage;
  let settled = false;
  let interruption;
  let timeout;
  const emittedTools = /* @__PURE__ */ new Set();
  const completion = createDeferred();
  void completion.promise.catch(() => {
  });
  const lifecycle = createDeferred();
  const lifecycleFailure = lifecycle.promise;
  void lifecycleFailure.catch(() => {
  });
  const failLifecycle = (error) => {
    if (lifecycle.settled) return;
    lifecycle.reject(error);
  };
  const raceLifecycle = (operation) => Promise.race([operation, lifecycleFailure]);
  const turnKnown = createDeferred();
  const steer = async (prompt) => {
    if (settled || interruption) throw new SteerRejectedError("Codex turn is already finishing");
    try {
      const known = await Promise.race([
        turnKnown.promise,
        completion.promise.then(() => {
          throw new SteerRejectedError("Codex turn ended before it could be steered");
        }),
        lifecycleFailure
      ]);
      if (!known) throw new SteerRejectedError("Codex turn ended before it could be steered");
    } catch (error) {
      if (error instanceof SteerRejectedError) throw error;
      throw new SteerRejectedError(`Codex turn ended before it could be steered: ${errorMessage(error)}`);
    }
    if (settled || interruption || !threadId || !turnId) {
      throw new SteerRejectedError("Codex turn is already finishing");
    }
    try {
      await client.request("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: [{ type: "text", text: prompt, text_elements: [] }]
      });
    } catch (error) {
      throw new SteerRejectedError(`Codex refused the steer: ${errorMessage(error)}`);
    }
  };
  continuity?.onSteerable?.(steer);
  const settleOk = () => {
    if (settled) return;
    settled = true;
    completion.resolve();
  };
  const settleError = (error) => {
    if (settled) return;
    settled = true;
    completion.reject(error);
  };
  const sendInterrupt = () => threadId && turnId ? client.request("turn/interrupt", { threadId, turnId }).catch(() => {
  }) : Promise.resolve();
  const requestInterrupt = () => {
    const stopped = interruption;
    if (!stopped || !threadId || !turnId) return;
    void sendInterrupt().finally(() => failLifecycle(stopped));
  };
  const refuseForkedTool = (params) => {
    if (!turnScoped(params)) return false;
    const item = record(params.item);
    const type = item ? text(item.type) : void 0;
    if (!item || !type || FORK_ALLOWED_ITEMS.has(type)) return false;
    const name = toolName(item) ?? type;
    void sendInterrupt();
    settleError(new CodexTurnError(`A forked side run tried to use ${name}`));
    return true;
  };
  const interrupt = (error) => {
    if (interruption || settled) return;
    interruption = error;
    if (threadId && turnId) requestInterrupt();
    else failLifecycle(error);
  };
  const abortHandler = () => interrupt(runAborted("codex"));
  if (opts.signal) {
    if (opts.signal.aborted) abortHandler();
    else opts.signal.addEventListener("abort", abortHandler, { once: true });
  }
  let runDeadline;
  if (opts.timeoutMs !== void 0) {
    runDeadline = Date.now() + opts.timeoutMs;
    timeout = setTimeout(
      () => interrupt(runTimedOut("codex", opts.timeoutMs)),
      opts.timeoutMs
    );
  }
  const emitToolUse = (id, item) => {
    if (emittedTools.has(id)) return;
    const name = toolName(item);
    if (!name) return;
    emittedTools.add(id);
    const summary = summarizeTool(item);
    safeCallback(() => opts.onToolUse?.({
      callId: id,
      name,
      ...summary ? { summary } : {},
      input: toolInput(item)
    }));
  };
  const emitToolResult = (id, item) => {
    const exitCode3 = item.exitCode;
    const status2 = text(item.status);
    safeCallback(() => opts.onToolResult?.({
      callId: id,
      content: item,
      ...typeof exitCode3 === "number" && exitCode3 !== 0 || status2 === "failed" ? { isError: true } : {}
    }));
  };
  const webTools = createWebToolTracker({ toolUse: emitToolUse, toolResult: emitToolResult });
  const agents = createCodexAgentTracker((agent) => {
    safeCallback(() => opts.onBackgroundAgentUpdate?.(agent));
  });
  const handleItem = (method, params) => {
    if (!turnScoped(params)) return;
    const item = record(params.item);
    if (!item) return;
    const occurredAt = typeof params.startedAtMs === "number" ? params.startedAtMs : typeof params.completedAtMs === "number" ? params.completedAtMs : Date.now();
    agents.update(item, occurredAt);
    if (itemType(item) === "contextCompaction") {
      const trigger = start === "compact" ? "manual" : "auto";
      if (method === "item/started") {
        const info = { trigger };
        safeCallback(() => opts.onCompactionStart?.(info));
      } else if (method === "item/completed") {
        const info = { trigger };
        safeCallback(() => opts.onCompaction?.(info));
      }
      return;
    }
    if (itemType(item) === "reasoning") {
      safeCallback(() => method === "item/started" ? opts.onThinkingStart?.() : opts.onThinkingEnd?.());
      return;
    }
    if (method === "item/completed" && itemType(item) === "agentMessage") {
      const message = text(item.text);
      if (message) {
        finalText = message;
        safeCallback(() => opts.onAssistantText?.(message));
      }
      return;
    }
    if (isWebItem(item)) {
      webTools.onWebItem(item, method === "item/completed");
      return;
    }
    const name = toolName(item);
    if (!name) return;
    const id = text(item.id) ?? `${itemType(item)}:${name}`;
    emitToolUse(id, item);
    if (method === "item/completed") emitToolResult(id, item);
  };
  const dispatchNotification = (method, params) => {
    if (method === "turn/started" && params.threadId === threadId) {
      matchTurn(text(record(params.turn)?.id));
      if (interruption) requestInterrupt();
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      if (opts.forkSessionId && opts.isolated && method === "item/started" && refuseForkedTool(params)) return;
      handleItem(method, params);
      return;
    }
    if (method === "item/agentMessage/delta") {
      if (!turnScoped(params)) return;
      const chunk = typeof params.delta === "string" ? params.delta : "";
      if (chunk) safeCallback(() => opts.onAssistantTextDelta?.(chunk));
      return;
    }
    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      if (!turnScoped(params)) return;
      const chunk = typeof params.delta === "string" ? params.delta : "";
      if (chunk) safeCallback(() => opts.onThinkingDelta?.(chunk));
      return;
    }
    if (method === "rawResponseItem/completed") {
      if (!turnScoped(params)) return;
      const item = record(params.item);
      if (item) webTools.onRawResponseItem(item);
      return;
    }
    if (method === "turn/plan/updated") {
      const eventTurnId = turnScoped(params);
      if (!eventTurnId) return;
      const info = planToolInfo(params, eventTurnId);
      if (info) safeCallback(() => opts.onToolUse?.(info));
      return;
    }
    if (method === "thread/tokenUsage/updated" && threadId && turnId) {
      const usage = toUsage(params, threadId, turnId, resolvedModel, opts.contextWindow);
      if (!usage) return;
      latestUsage = usage;
      safeCallback(() => opts.onUsage?.(usage));
      return;
    }
    if (method === "error" && params.threadId === threadId) {
      if (params.willRetry === true) return;
      const errorTurnId = text(params.turnId);
      const message2 = text(record(params.error)?.message) ?? "Codex turn failed";
      if (errorTurnId) {
        if (!turnStartSent || isPreviousTurn(errorTurnId)) return;
        if (!turnId) {
          pendingTurnError = {
            turnId: errorTurnId,
            error: new CodexTurnError(`Codex error: ${message2}`)
          };
          return;
        }
        if (errorTurnId !== turnId) return;
      }
      webTools.flush();
      settleError(new CodexTurnError(`Codex error: ${message2}`));
      return;
    }
    if (method !== "turn/completed" || params.threadId !== threadId) return;
    if (!matchTurn(text(record(params.turn)?.id))) return;
    webTools.flush();
    if (interruption) {
      failLifecycle(interruption);
      return;
    }
    const status2 = text(record(params.turn)?.status);
    if (status2 === "completed") {
      settleOk();
      return;
    }
    const message = text(record(record(params.turn)?.error)?.message) ?? `Codex turn ${status2 ?? "failed"}`;
    settleError(new CodexTurnError(message));
  };
  const removeNotification = client.onNotification((method, rawParams) => {
    const params = record(rawParams);
    if (!params) return;
    const untaggedFatalError = method === "error" && params.willRetry !== true && !text(params.turnId);
    if (turnStartSent && !ackReceived && method !== "turn/started" && !untaggedFatalError && params.threadId === threadId) {
      if (preAckNotifications.length >= MAX_PRE_ACK_NOTIFICATIONS) {
        preAckNotifications.length = 0;
        settleError(new CodexTurnError(
          "Codex app-server flooded events without acknowledging turn/start"
        ));
        return;
      }
      preAckNotifications.push({ method, params });
      return;
    }
    dispatchNotification(method, params);
  });
  const removeClose = client.onClose((error) => settleError(error));
  const removeStderr = client.onStderr((chunk) => safeCallback(() => opts.onStderr?.(chunk)));
  try {
    const thread = openedThread ?? openedCodexThread(
      await raceLifecycle(requestCodexThread(client, opts)),
      resolvedModel
    );
    threadId = thread.threadId;
    if (!openedThread) resolvedModel = thread.model;
    safeCallback(() => opts.onSessionId?.(thread.threadId));
    if (interruption) throw interruption;
    const input3 = [
      { type: "text", text: opts.prompt, text_elements: [] },
      ...(opts.imagePaths ?? []).map((path) => ({ type: "localImage", path }))
    ];
    const turnStartTimeoutMs = runDeadline === void 0 ? TURN_START_TIMEOUT_MS : Math.max(1, Math.min(TURN_START_TIMEOUT_MS, runDeadline - Date.now()));
    let turnResult;
    turnStartSent = true;
    safeCallback(() => continuity?.onTurnStartSent?.());
    try {
      const startDeadline = Date.now() + turnStartTimeoutMs;
      turnResult = await Promise.race([
        start === "compact" ? client.request("thread/compact/start", { threadId }, turnStartTimeoutMs) : client.request("turn/start", {
          threadId,
          input: input3,
          cwd: opts.turnCwd ?? opts.cwd,
          ...opts.model ? { model: opts.model } : {},
          ...opts.reasoningEffort ? { effort: opts.reasoningEffort } : {},
          ...opts.serviceTier !== void 0 ? { serviceTier: opts.serviceTier } : {},
          ...opts.sandboxPolicy ? { sandboxPolicy: opts.sandboxPolicy } : {}
        }, turnStartTimeoutMs),
        completion.promise.then(() => {
          throw new CodexTurnError("Codex turn settled before turn/start was acknowledged");
        }),
        lifecycleFailure
      ]);
      if (start === "compact") {
        ackReceived = true;
        for (const entry of preAckNotifications.splice(0)) {
          dispatchNotification(entry.method, entry.params);
        }
        if (!turnId) {
          await raceTimeout(
            [
              turnLatched.promise,
              completion.promise.then(() => {
                throw new CodexTurnError("Codex compaction settled before it started");
              }),
              lifecycleFailure
            ],
            Math.max(1, startDeadline - Date.now()),
            () => new TimeoutError("Codex app-server did not start the compaction")
          );
        }
      }
    } catch (error) {
      if ((error instanceof TimeoutError || error instanceof AbortError) && threadId) {
        if (!interruption) void sendInterrupt();
        if (retireClientOnUnackedStart) client.close();
      }
      throw error;
    }
    turnId = turnIdFrom(turnResult) ?? turnId;
    ackReceived = true;
    for (const entry of preAckNotifications.splice(0)) {
      dispatchNotification(entry.method, entry.params);
    }
    if (!turnId) throw new CodexTurnError("Codex app-server did not return a turn ID");
    turnKnown.resolve(true);
    resolvePendingTurnError();
    if (interruption) requestInterrupt();
    const ackStatus = turnStatus(turnResult);
    const ackTerminal = ackStatus !== void 0 && ackStatus !== "completed" && ackStatus !== "inProgress" && ackStatus !== "in_progress";
    let exitCode3 = 0;
    if (ackTerminal && !settled) {
      settled = true;
      exitCode3 = 1;
    } else {
      await raceLifecycle(completion.promise);
      if (ackTerminal) exitCode3 = 1;
    }
    return {
      text: finalText.trim(),
      exitCode: exitCode3,
      sessionId: thread.threadId,
      ...latestUsage ? { usage: latestUsage } : {}
    };
  } finally {
    continuity?.onSteerable?.(null);
    turnKnown.resolve(false);
    if (timeout) clearTimeout(timeout);
    webTools.flush();
    opts.signal?.removeEventListener("abort", abortHandler);
    removeNotification();
    removeClose();
    removeStderr();
    const finishedTurnId = turnId;
    if (finishedTurnId) safeCallback(() => continuity?.onTurnId?.(finishedTurnId));
    if (ownedClient) client.close();
  }
}

// src/codex-app-server.ts
var ARCHIVE_TIMEOUT_MS = 2e3;
var FORM_INPUT_EXTENSION = "openai/standard-form-input";
async function createCodexAppServerSession(options) {
  const { client, whenExited } = await startCodexAppServer({
    cwd: options.cwd,
    ...withoutUndefined({
      executablePath: options.executablePath || void 0,
      env: options.env,
      spawnFn: options.spawnFn,
      requestTimeoutMs: options.requestTimeoutMs
    }),
    extensions: { [FORM_INPUT_EXTENSION]: {} }
  });
  let activeTurn;
  let threadId;
  const previousTurnIds = /* @__PURE__ */ new Set();
  const openElicitations = /* @__PURE__ */ new Map();
  const mcpStatuses = /* @__PURE__ */ new Map();
  const earlyStatus = [];
  const emitMcpStatus = () => {
    const callbacks = activeTurn?.callbacks;
    if (!callbacks?.onMcpStatus || mcpStatuses.size === 0) return;
    const snapshot = [...mcpStatuses.values()].map((status2) => ({ ...status2 }));
    safeCallback(() => callbacks.onMcpStatus?.(snapshot));
  };
  const applyMcpStatus = (params) => {
    const tagged = text(params.threadId);
    if (tagged && tagged !== threadId) return false;
    const status2 = codexMcpStatus(params);
    if (!status2) return false;
    const previous = mcpStatuses.get(status2.name);
    if (previous && JSON.stringify(previous) === JSON.stringify(status2)) return false;
    mcpStatuses.set(status2.name, status2);
    return true;
  };
  client.onNotification((method, rawParams) => {
    const params = record(rawParams);
    if (!params) return;
    if (method === "serverRequest/resolved") {
      if (params.threadId !== threadId) return;
      const requestId = params.requestId;
      if (typeof requestId === "string" || typeof requestId === "number") {
        openElicitations.get(requestId)?.abort();
      }
      return;
    }
    if (method !== "mcpServer/startupStatus/updated") return;
    if (threadId === void 0) {
      earlyStatus.push(params);
      return;
    }
    if (applyMcpStatus(params)) emitMcpStatus();
  });
  client.onServerRequest(async (request) => {
    if (request.method !== "mcpServer/elicitation/request") {
      throw new UnsupportedServerRequestError(request.method);
    }
    const params = record(request.params);
    const turn = activeTurn;
    const stale = typeof params?.turnId === "string" && previousTurnIds.has(params.turnId);
    const elicitation = params && params.threadId === threadId && turn && !stale ? codexElicitationRequest(params) : void 0;
    if (!turn || !elicitation) return { action: "decline" };
    const resolved = new AbortController();
    openElicitations.set(request.id, resolved);
    try {
      return await answerMcpElicitation(turn.callbacks.onMcpElicitation, elicitation, [
        turn.elicitations.signal,
        resolved.signal
      ]);
    } finally {
      openElicitations.delete(request.id);
    }
  });
  let opened;
  try {
    opened = openedCodexThread(
      await requestCodexThread(client, { ...options, threadSource: "user" }),
      options.model
    );
  } catch (error) {
    client.close();
    throw error;
  }
  threadId = opened.threadId;
  for (const params of earlyStatus.splice(0)) applyMcpStatus(params);
  let closed = false;
  let running = false;
  let steerRunning = null;
  let closePromise;
  let exited = false;
  let turnStarted = false;
  client.onClose(() => {
    if (!closed) exited = true;
    closed = true;
    activeTurn?.elicitations.abort();
  });
  const archives = () => !!options.archive && turnStarted;
  const archiveThread = async () => {
    const failed = (error) => safeCallback(() => options.onArchiveError?.(
      opened.threadId,
      error instanceof Error ? error : new Error(String(error))
    ));
    if (exited) return failed(new Error("Codex app-server exited before the thread was archived"));
    try {
      await client.request("thread/archive", { threadId: opened.threadId }, options.archiveTimeoutMs ?? ARCHIVE_TIMEOUT_MS);
    } catch (error) {
      failed(error);
    }
  };
  const run = async (turnOptions, start) => {
    if (closed) throw new Error("Codex app-server session is closed");
    if (running) throw new Error("Codex app-server session already has an active turn");
    running = true;
    const turn = { callbacks: turnOptions, elicitations: new AbortController() };
    activeTurn = turn;
    emitMcpStatus();
    try {
      return await runCodexAppServerTurn({
        ...turnOptions,
        cwd: options.cwd,
        ...withoutUndefined({
          executablePath: options.executablePath || void 0,
          env: options.env,
          spawnFn: options.spawnFn,
          dangerouslyBypassApprovalsAndSandbox: options.dangerouslyBypassApprovalsAndSandbox,
          developerInstructions: options.developerInstructions || void 0
        })
      }, {
        client,
        thread: opened,
        ownsClient: false,
        retireClientOnUnackedStart: true,
        start,
        continuity: {
          previousTurnIds,
          onTurnId: (turnId) => {
            previousTurnIds.add(turnId);
          },
          onTurnStartSent: () => {
            turnStarted = true;
          },
          // A compaction takes no more input.
          ...start === "turn" ? {
            onSteerable: (steer) => {
              steerRunning = steer;
            }
          } : {}
        }
      });
    } finally {
      running = false;
      steerRunning = null;
      activeTurn = void 0;
      turn.elicitations.abort();
    }
  };
  return {
    threadId: opened.threadId,
    cwd: options.cwd,
    get closed() {
      return closed;
    },
    runTurn(turnOptions) {
      return run(turnOptions, "turn");
    },
    compact(compactOptions) {
      return run({ ...compactOptions, prompt: "" }, "compact");
    },
    async steer({ prompt }) {
      if (closed) throw new SteerRejectedError("Codex app-server session is closed");
      if (!steerRunning) throw new SteerRejectedError("Codex app-server session has no active turn");
      return steerRunning(prompt);
    },
    onClose(handler) {
      return client.onClose(handler);
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      const exit = () => {
        client.close();
        return whenExited;
      };
      closePromise = archives() ? Promise.resolve().then(archiveThread).then(exit) : exit();
      return closePromise;
    }
  };
}
async function runCodexAppServer(opts) {
  if (opts.signal?.aborted) throw runAborted("codex");
  const ownedClient = !opts.appServerClient;
  const client = opts.appServerClient ?? await createCodexAppServerClient({
    cwd: opts.cwd,
    ...withoutUndefined({
      executablePath: opts.executablePath || void 0,
      env: opts.env,
      spawnFn: opts.spawnFn
    })
  });
  return runCodexAppServerTurn(opts, {
    client,
    ownsClient: ownedClient,
    retireClientOnUnackedStart: ownedClient,
    start: "turn"
  });
}

// src/run-codex.ts
function buildIsolatedArgs(opts) {
  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "read-only"
  ];
  if (opts.model !== void 0) args.push("--model", opts.model);
  if (opts.developerInstructions !== void 0) {
    args.push("-c", `developer_instructions=${JSON.stringify(opts.developerInstructions)}`);
  }
  if (opts.reasoningEffort !== void 0) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(opts.reasoningEffort)}`);
  }
  for (const path of opts.imagePaths ?? []) args.push("-i", path);
  args.push("-");
  return args;
}
function isExecPlanItem(item) {
  return item.type === "todo_list" || item.type === "plan_update";
}
function execToolName(item) {
  return isExecPlanItem(item) ? "TodoWrite" : toolName(item);
}
function execPlanItems(item) {
  return toPlanItems(Array.isArray(item.items) ? item.items : item.plan, (entry) => planItem(
    normalizeSummary(entry.text) ?? normalizeSummary(entry.step),
    typeof entry.completed === "boolean" ? entry.completed ? "completed" : "pending" : entry.status
  ));
}
function execToolSummary(item, planItems2) {
  if (isExecPlanItem(item) && planItems2) return planCompletionSummary(planItems2);
  return summarizeTool(item);
}
function execUsage(usage, opts) {
  const input3 = toTokenCount(usage.input_tokens);
  const cached = toTokenCount(usage.cached_input_tokens);
  const output = toTokenCount(usage.output_tokens);
  if (input3 + output <= 0) return void 0;
  return codexTokenUsage(
    // Input side only (cached included), per the TokenUsage contract — not
    // app-server's totalTokens, which also counts output.
    { contextTokens: input3, input: input3, cached, output },
    opts.model,
    opts.contextWindow ?? contextWindowForModel(opts.model)
  );
}
function errorDetail(event) {
  if (typeof event.message === "string") return event.message;
  if (typeof event.error === "string") return event.error;
  if (isRecord(event.error) && typeof event.error.message === "string") return event.error.message;
  return void 0;
}
function execFatalError(event) {
  if (event.type !== "error" && event.type !== "turn.failed") return void 0;
  const detail = errorDetail(event);
  return new CodexTurnError(detail ? `Codex error: ${detail}` : "Codex error");
}
async function runIsolatedCodex(opts) {
  const child = spawnCli({
    cli: "codex",
    spawnFn: opts.spawnFn ?? spawn,
    command: opts.executablePath ?? "codex",
    args: buildIsolatedArgs(opts),
    cwd: opts.cwd,
    env: childEnv("codex", opts.env ?? process.env)
  });
  return new Promise((resolve11, reject) => {
    let settled = false;
    let sessionId;
    let finalText = "";
    let latestUsage;
    let fatalError;
    const emittedTools = /* @__PURE__ */ new Set();
    const ended = createDeferred();
    const lifecycle = watchLifecycle({
      cli: "codex",
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
      terminate: () => void terminateTree((signal) => signalProcessTree(child, signal), ended)
    });
    const handleLine = (line2) => {
      let event;
      try {
        event = JSON.parse(line2);
      } catch {
        return;
      }
      fatalError ??= execFatalError(event);
      if (event.type === "thread.started" && typeof event.thread_id === "string") {
        const threadId = event.thread_id;
        sessionId = threadId;
        safeCallback(() => opts.onSessionId?.(threadId));
        return;
      }
      if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item.text === "string") {
        const message = event.item.text;
        finalText = message;
        safeCallback(() => opts.onAssistantText?.(message));
        return;
      }
      if (event.type === "turn.completed") {
        fatalError = void 0;
        const usage = isRecord(event.usage) ? execUsage(event.usage, opts) : void 0;
        if (usage) {
          latestUsage = usage;
          safeCallback(() => opts.onUsage?.(usage));
        }
        return;
      }
      if (event.type !== "item.started" && event.type !== "item.completed") return;
      const item = event.item;
      if (!item) return;
      const name = execToolName(item);
      if (!name) return;
      const id = typeof item.id === "string" ? item.id : `${String(item.type)}:${name}`;
      if (!emittedTools.has(id)) {
        emittedTools.add(id);
        const planItems2 = execPlanItems(item);
        const summary = execToolSummary(item, planItems2);
        safeCallback(() => opts.onToolUse?.({
          callId: id,
          name,
          ...summary ? { summary } : {},
          ...planItems2 ? { planItems: planItems2 } : {},
          input: toolInput(item)
        }));
      }
      if (event.type === "item.completed") {
        safeCallback(() => opts.onToolResult?.({ callId: id, content: item }));
      }
    };
    const splitter = createLineSplitter(handleLine);
    child.stdout?.on("data", (chunk) => splitter.push(chunk));
    const stderrDecoder = createChunkDecoder(
      (text3) => safeCallback(() => opts.onStderr?.(text3))
    );
    child.stderr?.on("data", (chunk) => stderrDecoder.push(chunk));
    child.on("error", (error) => {
      ended.resolve();
      if (settled) return;
      settled = true;
      lifecycle.cleanup();
      reject(isMissingExecutable(error) ? new MissingCliError("codex") : error);
    });
    child.on("close", (code) => {
      ended.resolve();
      if (settled) return;
      settled = true;
      splitter.flush();
      stderrDecoder.flush();
      lifecycle.cleanup();
      const interruption = lifecycle.interruptionError();
      if (interruption) {
        reject(interruption);
        return;
      }
      if (fatalError) {
        fatalError.exitCode = code ?? -1;
        reject(fatalError);
        return;
      }
      resolve11({
        text: finalText.trim(),
        exitCode: code ?? -1,
        ...sessionId ? { sessionId } : {},
        ...latestUsage ? { usage: latestUsage } : {}
      });
    });
    writePrompt(child, opts.prompt);
  });
}
async function runCodex(opts) {
  if (opts.forkConfig && (!opts.forkSessionId || opts.isolated)) {
    throw new Error("only a guarded fork can take fork config");
  }
  if (opts.forkSessionId) {
    validateForkedRun(opts);
    return runCodexAppServer(opts);
  }
  if (opts.isolated) {
    validateIsolatedRun(opts);
    return runIsolatedCodex(opts);
  }
  validateAppServerRun(opts);
  return opts.appServerSession ? opts.appServerSession.runTurn(opts) : runCodexAppServer(opts);
}
function validateAppServerRun(opts) {
  if (opts.appServerClient && opts.appServerSession) {
    throw new Error("Codex runs cannot use both appServerClient and appServerSession");
  }
  if (!opts.appServerSession) return;
  if (opts.resumeSessionId) {
    throw new Error("Session-backed Codex runs cannot resume another session");
  }
  if (opts.developerInstructions !== void 0 || opts.dangerouslyBypassApprovalsAndSandbox !== void 0 || opts.env !== void 0 || opts.executablePath !== void 0 || opts.spawnFn !== void 0) {
    throw new Error("Session-backed Codex runs cannot override thread or client options");
  }
  if (opts.cwd !== opts.appServerSession.cwd) {
    throw new Error("Codex run cwd must match the app-server session cwd");
  }
}
function validateIsolatedRun(opts) {
  if (opts.appServerSession || opts.appServerClient) {
    throw new Error("isolated Codex runs cannot reuse app-server state");
  }
  if (opts.resumeSessionId) throw new Error("isolated Codex runs cannot resume a session");
  if (opts.dangerouslyBypassApprovalsAndSandbox) {
    throw new Error("isolated Codex runs cannot bypass approvals and sandboxing");
  }
  if (opts.sandboxPolicy) {
    throw new Error("isolated Codex runs cannot override the sandbox policy");
  }
  if (opts.turnCwd !== void 0) {
    throw new Error("isolated Codex runs cannot set a turn cwd");
  }
  if (opts.serviceTier !== void 0) {
    throw new Error("isolated Codex runs cannot set a service tier \u2014 codex exec has no equivalent");
  }
}
function validateForkedRun(opts) {
  if (opts.appServerSession || opts.appServerClient) {
    throw new Error("forked Codex runs cannot reuse app-server state");
  }
  if (opts.resumeSessionId) {
    throw new Error("forkSessionId and resumeSessionId are mutually exclusive");
  }
  if (opts.dangerouslyBypassApprovalsAndSandbox) {
    throw new Error("forked Codex runs cannot bypass approvals and sandboxing");
  }
  if (opts.isolated && opts.sandboxPolicy) {
    throw new Error("forked Codex runs cannot override the sandbox policy");
  }
  if (opts.sandboxPolicy && opts.sandboxPolicy.type !== "readOnly") {
    throw new Error("forked Codex runs keep a read-only sandbox");
  }
  if (opts.turnCwd !== void 0) {
    throw new Error("forked Codex runs cannot set a turn cwd");
  }
}

// src/providers.ts
function frozen(capabilities) {
  return Object.freeze(capabilities);
}
var PROVIDER_CAPABILITIES = Object.freeze({
  claude: frozen({
    serviceTiers: false,
    compactionFocus: true,
    sideFork: true,
    lastingFork: true,
    deleteSession: true,
    mcpStatus: true,
    mcpElicitation: true,
    toolHooks: true,
    permissionCallback: false,
    readOnlyTurns: true,
    images: false,
    failedTurn: "resolves"
  }),
  codex: frozen({
    serviceTiers: true,
    compactionFocus: false,
    sideFork: true,
    lastingFork: true,
    deleteSession: false,
    mcpStatus: true,
    mcpElicitation: true,
    toolHooks: false,
    permissionCallback: false,
    readOnlyTurns: true,
    images: true,
    failedTurn: "rejects"
  }),
  grok: frozen({
    serviceTiers: false,
    compactionFocus: false,
    sideFork: false,
    lastingFork: false,
    deleteSession: false,
    mcpStatus: false,
    mcpElicitation: false,
    toolHooks: false,
    permissionCallback: true,
    readOnlyTurns: false,
    images: false,
    failedTurn: "rejects"
  }),
  agy: frozen({
    serviceTiers: false,
    compactionFocus: true,
    sideFork: true,
    lastingFork: true,
    deleteSession: true,
    mcpStatus: false,
    mcpElicitation: false,
    toolHooks: false,
    permissionCallback: true,
    readOnlyTurns: false,
    images: true,
    failedTurn: "rejects"
  }),
  opencode: frozen({
    serviceTiers: false,
    compactionFocus: false,
    sideFork: true,
    lastingFork: true,
    deleteSession: true,
    mcpStatus: false,
    mcpElicitation: false,
    toolHooks: false,
    permissionCallback: true,
    readOnlyTurns: true,
    images: true,
    failedTurn: "rejects"
  }),
  hermes: frozen({
    serviceTiers: true,
    compactionFocus: true,
    sideFork: true,
    lastingFork: true,
    deleteSession: true,
    mcpStatus: false,
    mcpElicitation: true,
    toolHooks: false,
    permissionCallback: true,
    readOnlyTurns: false,
    images: true,
    failedTurn: "rejects"
  })
});

// src/agy-models.ts
import { mkdtemp as mkdtemp5, rm as rm5 } from "node:fs/promises";
import { tmpdir as tmpdir5 } from "node:os";
import { join as join7 } from "node:path";
var DISCOVERY_TIMEOUT_MS2 = 3e4;
async function listAgyModels(executablePath, _cwd, { env = process.env, ...folders } = {}) {
  const cwd = await mkdtemp5(join7(tmpdir5(), "agent-cli-runner-agy-"));
  try {
    const { client, whenExited } = await startAgyAcp({ executablePath, cwd, env, ...folders });
    let sessionId;
    const deadline = setTimeout(() => client.close(), DISCOVERY_TIMEOUT_MS2);
    deadline.unref?.();
    try {
      const opened = await client.request("session/new", { cwd, mcpServers: [] }, DISCOVERY_TIMEOUT_MS2);
      const record2 = isRecord(opened) ? opened : {};
      if (typeof record2.sessionId !== "string") throw new AgyTurnError("agy did not return a session id");
      sessionId = record2.sessionId;
      return await discoverAcpModels(client, sessionId, record2.configOptions, {
        fail: () => new AgyTurnError("agy offered no model option")
      });
    } finally {
      clearTimeout(deadline);
      if (sessionId) await client.request("session/close", { sessionId }, 2e3).catch(() => {
      });
      client.close();
      await whenExited;
      if (sessionId) await removeAgySessionFiles(agyDataRoot({ env, ...folders }), sessionId);
    }
  } finally {
    await rm5(cwd, { recursive: true, force: true }).catch(() => {
    });
  }
}

// src/grok.ts
import { spawn as spawn2 } from "node:child_process";
import { mkdtemp as mkdtemp6, rm as rm6 } from "node:fs/promises";
import { tmpdir as tmpdir6 } from "node:os";
import { join as join8, resolve as resolve9 } from "node:path";
var tools = {
  read_file: "Read",
  write: "Write",
  write_file: "Write",
  edit_file: "Edit",
  str_replace: "Edit",
  run_terminal_command: "Bash",
  list_dir: "LS",
  grep: "Grep",
  glob: "Glob",
  web_search: "WebSearch",
  web_fetch: "WebFetch",
  task: "Agent",
  skill: "Skill",
  todo_write: "TodoWrite",
  tool_search: "ToolSearch"
};
function invocation(call) {
  const meta = call.meta?.["x.ai/tool"];
  const input3 = call.rawInput ?? call.args ?? {};
  const raw = isRecord(meta) && typeof meta.name === "string" ? meta.name : call.name ?? call.kind ?? "Tool";
  if (raw === "use_tool" && typeof input3.tool_name === "string") {
    const parts = input3.tool_name.split("__");
    const id = parts.length === 2 ? mcpToolName(parts[0], parts[1]) : void 0;
    return { callId: call.toolCallId, name: id ?? raw };
  }
  const name = Object.hasOwn(tools, raw) ? tools[raw] : raw;
  const path = input3.target_file ?? input3.file_path ?? input3.path ?? input3.target_directory ?? call.locations?.[0]?.path;
  const summary = normalizeSummary(
    name === "Bash" ? input3.command : path ?? input3.query ?? input3.pattern ?? input3.url ?? input3.description
  );
  const filePaths = name === "Edit" ? acpPaths(call, [path]) : [];
  return {
    callId: call.toolCallId,
    name,
    input: input3,
    ...summary ? { summary } : {},
    ...filePaths.length ? { filePaths } : {}
  };
}
function failure(error) {
  if (error instanceof ProviderTurnError || error instanceof AbortError || error instanceof TimeoutError || error instanceof MissingCliError)
    return error;
  const code = isRecord(error) ? error.code : null;
  const message = error instanceof Error ? error.message : "";
  if (code === 429 || /quota|rate.?limit|usage limit/i.test(message))
    return new ProviderTurnError("grok", "Grok usage limit reached.", { kind: "usage_limit", cause: error });
  if (code === 401 || /authentication required|not logged in|unauthenticated/i.test(message)) return loginError(error);
  const retryable = typeof code === "number" && [408, 500, 502, 503, 504].includes(code) || /temporarily unavailable|service unavailable|connection (?:reset|refused)|timed out/i.test(message);
  return new ProviderTurnError(
    "grok",
    retryable ? "Grok Build is temporarily unavailable. Try again." : "Grok Build could not complete the request.",
    {
      retryable,
      cause: error,
      ...typeof code === "number" ? { code } : {}
    }
  );
}
function loginError(cause) {
  return new ProviderTurnError("grok", "Sign in to Grok Build.", { kind: "auth_required", cause });
}
async function connect(options) {
  if (options.signal?.aborted) throw new AbortError();
  const args = ["--no-auto-update", "--no-memory"];
  if (options.appendSystemPrompt) args.push(`--rules=${options.appendSystemPrompt}`);
  args.push("agent", "--no-leader");
  if (options.model && options.model !== "default") args.push("--model", options.model);
  if (options.effort) args.push("--reasoning-effort", options.effort);
  args.push("stdio");
  const proc = startJsonRpcProcess({
    cli: "grok",
    label: "Grok Build",
    cwd: resolve9(options.cwd),
    command: options.executablePath ?? "grok",
    args,
    env: childEnv("grok", options.env),
    spawnFn: options.spawnFn ?? spawn2,
    jsonrpcField: true,
    requestTimeoutMs: 3e4
  });
  const { client } = proc;
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  const close = async () => {
    options.signal?.removeEventListener("abort", abort);
    client.close();
    await proc.whenExited;
  };
  try {
    const response = await client.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "agent-cli-runner", version: "1" },
      clientCapabilities: { mcp: { http: true } }
    });
    if (!isRecord(response) || response.protocolVersion !== 1 || !isRecord(response.agentCapabilities)) {
      throw new ProviderTurnError("grok", "Unsupported Grok ACP version.", { kind: "unsupported" });
    }
    if (!Array.isArray(response.authMethods) || !response.authMethods.some((method) => isRecord(method) && method.id === "cached_token"))
      throw loginError();
    await client.request("authenticate", { methodId: "cached_token", _meta: { headless: true } });
    return { client, close, capabilities: response.agentCapabilities };
  } catch (e) {
    await close();
    throw options.signal?.aborted ? new AbortError() : failure(e);
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
async function checkGrokLogin(options) {
  try {
    const connection = await connect(options);
    await connection.close();
    return true;
  } catch (e) {
    if (e instanceof ProviderTurnError && e.kind === "auth_required") return false;
    throw e;
  }
}
function modelsOf(session) {
  const config = parseConfigOptions(session.configOptions) ?? [];
  const model = findOption(config, "model");
  const effort = findOption(config, "thought_level");
  const models = isRecord(session.models) ? session.models : {};
  const current = model?.currentValue ?? models.currentModelId;
  const choices = model?.values.length ? model.values : (Array.isArray(models.availableModels) ? models.availableModels : []).filter(isRecord).map((m) => ({ value: m.modelId, name: m.name }));
  return choices.flatMap(
    ({ value, name }) => typeof value === "string" ? [
      {
        id: value,
        label: typeof name === "string" ? name : value,
        isCurrent: value === current,
        efforts: value === current && effort ? effort.values.map((e) => e.value) : [],
        ...value === current && effort?.currentValue ? { defaultEffort: effort.currentValue } : {}
      }
    ] : []
  );
}
function createGrokSession(options) {
  return openSession4(options, false);
}
async function openSession4(options, discovering) {
  const { client, close, capabilities } = await connect(options);
  const abort = () => client.close();
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (options.signal?.aborted) throw new AbortError();
    const id = options.resumeSessionId;
    if (id && !capabilities.loadSession)
      throw new ProviderTurnError("grok", "This Grok version cannot resume sessions.", { kind: "unsupported" });
    const transports = capabilities.mcpCapabilities;
    for (const server of options.mcpServers ?? []) {
      if ("url" in server && (!isRecord(transports) || transports[server.type] !== true)) {
        throw new ProviderTurnError("grok", "Grok does not support the requested MCP transport.", {
          kind: "unsupported"
        });
      }
    }
    const opened = await client.request(id ? "session/load" : "session/new", {
      cwd: resolve9(options.cwd),
      mcpServers: acpMcpServers(options.mcpServers ?? []),
      ...id ? { sessionId: id } : {}
    }).catch((error) => {
      if (id && error instanceof Error && /session (?:not found|does not exist)/i.test(error.message)) {
        throw new ProviderTurnError("grok", "Grok session not found.", { code: "session_not_found", cause: error });
      }
      throw error;
    });
    if (!isRecord(opened)) throw new ProviderTurnError("grok", "Grok returned an invalid session response.");
    const sessionId = id ?? opened.sessionId;
    if (typeof sessionId !== "string" || !sessionId || opened.sessionId && sessionId !== opened.sessionId)
      throw new ProviderTurnError("grok", "Grok returned a missing or mismatched session ID.");
    const modelOption = findOption(parseConfigOptions(opened.configOptions) ?? [], "model");
    const models = discovering && modelOption?.values.length ? await discoverAcpModels(client, sessionId, opened.configOptions, {
      skipFailedModels: true,
      fail: (message) => new ProviderTurnError("grok", message)
    }) : modelsOf(opened);
    const selected = models.find((m) => m.isCurrent)?.id;
    if (options.model && options.model !== "default" && selected !== options.model)
      throw new ProviderTurnError("grok", "Grok did not select the requested model.");
    let closed = false, used = false;
    client.onClose(() => {
      closed = true;
    });
    return {
      sessionId,
      models,
      close,
      onClose: client.onClose,
      get closed() {
        return closed;
      },
      async runTurn(turn) {
        if (closed || used) throw new Error("Grok session already used");
        used = true;
        if (turn.signal?.aborted) throw new AbortError();
        const ended = new AbortController();
        const calls = /* @__PURE__ */ new Map();
        const completed = /* @__PURE__ */ new Set();
        let traceId = 0;
        let buffer = "", last = "", usage;
        const flush = () => {
          const text3 = buffer;
          buffer = "";
          if (text3) {
            last = text3;
            safeCallback(() => turn.onAssistantText?.(text3));
          }
        };
        const offStderr = turn.onStderr ? client.onStderr(turn.onStderr) : void 0;
        const offRequests = client.onServerRequest(async ({ method, params }) => {
          if (method !== "session/request_permission" || !isRecord(params) || params.sessionId !== sessionId || !isRecord(params.toolCall))
            return ACP_CANCELLED;
          const call = mergeAcpToolCall(calls.get(String(params.toolCall.toolCallId))?.call, params.toolCall);
          if (!call) return ACP_CANCELLED;
          return askAcpPermission({
            kind: "approval",
            toolCall: invocation(call),
            choices: permissionOptions(params.options),
            ended: ended.signal,
            ...turn.onPermissionRequest ? { callback: turn.onPermissionRequest } : {}
          });
        });
        const offNotifications = client.onNotification((method, params) => {
          if (method !== "session/update" || ended.signal.aborted || !isRecord(params) || params.sessionId !== sessionId || !isRecord(params.update))
            return;
          const u = params.update;
          switch (u.sessionUpdate) {
            case "agent_message_chunk": {
              const text3 = acpChunkText(u);
              buffer += text3;
              if (text3) safeCallback(() => turn.onAssistantTextDelta?.(text3));
              break;
            }
            case "agent_thought_chunk": {
              const text3 = acpChunkText(u);
              if (text3) {
                flush();
                safeCallback(() => turn.onThinkingDelta?.(text3));
              }
              break;
            }
            case "tool_call":
            case "tool_call_update": {
              const prev = calls.get(String(u.toolCallId));
              const call = mergeAcpToolCall(prev?.call, u);
              if (!call || completed.has(call.toolCallId)) break;
              const original = prev?.original ?? invocation(call);
              if (!prev) {
                if (original.name === "Edit" || original.name === "use_tool") original.traceId = ++traceId;
                flush();
                safeCallback(() => turn.onToolUse?.(original));
              }
              if (!isTerminalToolStatus(call.status)) {
                calls.set(call.toolCallId, { call, original });
                break;
              }
              completed.add(call.toolCallId);
              calls.delete(call.toolCallId);
              const result = acpToolResult(call);
              if (result && original.traceId !== void 0) {
                const { input: _input, ...final } = invocation(call);
                const resolved = original.name === "use_tool" && final.name.startsWith("mcp__");
                const morePaths = final.name === "Edit" && (final.filePaths?.length ?? 0) > (original.filePaths?.length ?? 0);
                if (resolved || morePaths) result.refinedUse = { ...final, traceId: original.traceId };
              }
              if (result) safeCallback(() => turn.onToolResult?.(result));
              break;
            }
            case "plan": {
              const plan = acpPlanToolUse(sessionId, u);
              if (plan) {
                flush();
                safeCallback(() => turn.onToolUse?.(plan));
              }
              break;
            }
            case "usage_update": {
              const snapshot = acpUsage(u, selected);
              usage = snapshot;
              safeCallback(() => turn.onUsage?.(snapshot));
              break;
            }
            case "turn_completed":
              usage = acpFinalUsage(usage, u.usage, selected);
              break;
          }
        });
        let forceClose;
        const cancel = () => {
          if (ended.signal.aborted) return;
          ended.abort();
          client.notify("session/cancel", { sessionId });
          forceClose = setTimeout(() => client.close(), 3e3).unref();
        };
        const timeout = turn.timeoutMs ? setTimeout(cancel, turn.timeoutMs) : void 0;
        turn.signal?.addEventListener("abort", cancel, { once: true });
        try {
          safeCallback(() => turn.onSessionId?.(sessionId));
          if (ended.signal.aborted) throw new AbortError();
          const result = await client.request(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text: turn.prompt }] },
            null
          );
          if (ended.signal.aborted) throw new AbortError();
          flush();
          if (!isRecord(result) || result.stopReason !== "end_turn")
            throw new ProviderTurnError("grok", "Grok stopped before completing the turn.");
          usage = acpFinalUsage(usage, result.usage, selected);
          if (usage) safeCallback(() => turn.onUsage?.(usage));
          return { text: last, exitCode: 0, sessionId, ...usage ? { usage } : {} };
        } catch (e) {
          if (ended.signal.aborted) throw turn.signal?.aborted ? new AbortError() : new TimeoutError();
          throw failure(e);
        } finally {
          ended.abort();
          clearTimeout(timeout);
          clearTimeout(forceClose);
          offStderr?.();
          offRequests();
          offNotifications();
          turn.signal?.removeEventListener("abort", cancel);
        }
      }
    };
  } catch (e) {
    await close();
    throw options.signal?.aborted ? new AbortError() : failure(e);
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}
async function runGrok(options) {
  const { signal, timeoutMs, ...rest } = options;
  if (signal?.aborted) throw new AbortError();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const deadline = timeoutMs === void 0 ? void 0 : setTimeout(abort, timeoutMs);
  let session;
  try {
    session = await createGrokSession({ ...rest, signal: controller.signal });
    return await session.runTurn({ ...rest, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) throw runTimedOut("grok", timeoutMs);
    throw error;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", abort);
    await session?.close();
  }
}
async function listGrokModels(options) {
  const { cwd, env = process.env, executablePath = "grok", spawnFn, signal } = options;
  const command = resolveExecutable(executablePath, env, { cwd }) ?? executablePath;
  const folder = await mkdtemp6(join8(tmpdir6(), "agent-cli-runner-grok-models-"));
  try {
    const session = await openSession4(
      {
        cwd: folder,
        env,
        executablePath: command,
        ...spawnFn ? { spawnFn } : {},
        ...signal ? { signal } : {}
      },
      true
    );
    try {
      return session.models;
    } finally {
      await session.close();
    }
  } finally {
    await rm6(folder, { recursive: true, force: true });
  }
}

// src/opencode-models.ts
import { resolve as resolve10 } from "node:path";
var DISCOVERY_TIMEOUT_MS3 = 3e4;
var CLOSE_TIMEOUT_MS5 = 5e3;
async function listOpencodeModels(executablePath, folder, options = {}) {
  const cwd = resolve10(folder);
  const env = opencodeChildEnv(options.env ?? process.env, opencodeLaunch({ role: "session" }));
  const launch = { executablePath, cwd, env, ...options.spawnFn ? { spawnFn: options.spawnFn } : {} };
  const start = (signal) => startOpencodeAcp({ ...launch, signal });
  const { client, whenExited, agent } = await startOpencodeAcp(launch);
  let alive = true;
  client.onClose(() => {
    alive = false;
  });
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    client.close();
  }, DISCOVERY_TIMEOUT_MS3);
  deadline.unref?.();
  let sessionId;
  try {
    const opened = await client.request("session/new", { cwd, mcpServers: [] }, DISCOVERY_TIMEOUT_MS3);
    const record2 = isRecord(opened) ? opened : {};
    if (typeof record2.sessionId !== "string") throw new OpencodeTurnError("OpenCode did not return a session id");
    sessionId = record2.sessionId;
    return await discoverAcpModels(client, sessionId, record2.configOptions, {
      fail: (message) => new OpencodeTurnError(message),
      skipFailedModels: true
    });
  } catch (error) {
    if (timedOut) throw new OpencodeTurnError("OpenCode model discovery timed out", { code: "timeout", cause: error });
    throw error;
  } finally {
    clearTimeout(deadline);
    if (sessionId) {
      if (hasCapability(agent.capabilities, "sessionCapabilities", "delete")) {
        await deleteOpencodeSessions({ ids: [sessionId], ...alive ? { client } : {}, start });
      } else if (alive) {
        await client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS5).catch(() => {
        });
      }
    }
    client.close();
    await whenExited;
  }
}

// src/model-catalog.ts
var MAX_CODEX_MODEL_PAGES = 50;
async function collectCodexModels(requestPage) {
  const models = [];
  let cursor;
  for (let page = 0; page < MAX_CODEX_MODEL_PAGES; page += 1) {
    const response = await requestPage(cursor ?? void 0);
    if (Array.isArray(response.data)) models.push(...response.data);
    cursor = response.nextCursor;
    if (!cursor) break;
  }
  return models;
}
var CLAUDE_FALLBACK_ALIASES = ["opus", "sonnet", "haiku"];
var CLAUDE_FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
function optionLabel(value) {
  if (value === "xhigh") return "Extra High";
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}
function optionBlock(help, option) {
  const start = help.indexOf(option);
  if (start < 0) return "";
  const remainder = help.slice(start);
  const nextOption = remainder.slice(option.length).search(/\n\s{2}--[a-z]/i);
  return nextOption < 0 ? remainder : remainder.slice(0, option.length + nextOption);
}
function uniqueValues(values) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
function parseClaudeCliHelp(help) {
  const modelHelp = optionBlock(help, "--model <model>");
  const aliasHelp = modelHelp.split(/\bor\s+a\s+model(?:'s)?\b/i)[0] ?? "";
  const aliases = uniqueValues(
    [...aliasHelp.matchAll(/'([^']+)'/g)].map((match) => match[1] ?? "")
  ).filter((alias) => /^[a-z0-9][a-z0-9._[\]-]*$/i.test(alias));
  const effortHelp = optionBlock(help, "--effort <level>");
  const effortList = effortHelp.match(/\(([^)]+)\)/)?.[1] ?? "";
  const efforts = uniqueValues(effortList.split(","));
  return { aliases, efforts };
}
async function readClaudeCliCapabilities(executablePath, cwd) {
  const { stdout, stderr, exitCode: exitCode3 } = await execCli(executablePath, ["--help"], {
    env: childEnv("claude"),
    cwd,
    timeoutMs: 5e3
  });
  if (exitCode3 !== 0) throw new Error(`${executablePath} --help exited with code ${exitCode3}`);
  return parseClaudeCliHelp(`${stdout}
${stderr}`);
}
function claudeModels(capabilities, defaultEffort) {
  const aliases = capabilities.aliases.length > 0 ? capabilities.aliases : CLAUDE_FALLBACK_ALIASES;
  const discoveredEfforts = capabilities.efforts.length > 0 ? capabilities.efforts : CLAUDE_FALLBACK_EFFORTS;
  const effortIds = uniqueValues([...discoveredEfforts, ...defaultEffort ? [defaultEffort] : []]);
  const efforts = () => effortIds.map((effort) => ({ id: effort, label: optionLabel(effort) }));
  return [
    {
      id: "default",
      label: "Default",
      description: "Use the model selected by Claude Code and your account",
      efforts: efforts(),
      serviceTiers: [],
      defaultEffort: defaultEffort ?? null,
      isDefault: true
    },
    ...aliases.filter((alias) => alias !== "default").map((alias) => ({
      id: alias,
      label: optionLabel(alias),
      description: `Latest model exposed by Claude Code's ${alias} alias`,
      efforts: efforts(),
      serviceTiers: [],
      defaultEffort: defaultEffort ?? null,
      isDefault: false
    }))
  ];
}
async function listCodexModels(executablePath, cwd, env) {
  const client = await createCodexAppServerClient({ executablePath, cwd, ...env ? { env } : {} });
  try {
    return await collectCodexModels(
      async (cursor) => client.request("model/list", cursor ? { cursor } : {})
    );
  } finally {
    client.close();
  }
}
function legacyAgyFamily(catalog, model) {
  if (catalog.provider !== "agy") return void 0;
  return catalog.models.find((candidate) => candidate.id !== "default" && model.startsWith(`${candidate.id}-`));
}
function createModelCatalogService(config = {}, deps = {}) {
  const discoverCodex = deps.listCodexModels ?? listCodexModels;
  const discoverClaude = deps.getClaudeCapabilities ?? readClaudeCliCapabilities;
  const discoverAgy = deps.listAgyModels ?? listAgyModels;
  const discoverGrok = deps.listGrokModels ?? listGrokModels;
  const discoverOpencode = deps.listOpencodeModels ?? listOpencodeModels;
  const discoverHermes = deps.listHermesModels ?? listHermesModels;
  const now = deps.now ?? (() => /* @__PURE__ */ new Date());
  const hostDefaultEffort = config.defaultEffort?.trim() || void 0;
  const claudeCatalog = async (cwd) => {
    let capabilities;
    let source = "claude-cli";
    try {
      capabilities = await discoverClaude(config.claudePath ?? "claude", cwd);
    } catch {
      source = "claude-fallback";
      capabilities = {
        aliases: [...CLAUDE_FALLBACK_ALIASES],
        efforts: [...CLAUDE_FALLBACK_EFFORTS]
      };
    }
    return {
      provider: "claude",
      source,
      fetchedAt: now().toISOString(),
      supportsCustomModel: true,
      models: claudeModels(capabilities, hostDefaultEffort)
    };
  };
  const codexCatalog = async (cwd) => {
    const configuredModel = config.codexModel?.trim() || void 0;
    let source = "codex-app-server";
    let discovered;
    try {
      discovered = await (config.codexEnv ? discoverCodex(config.codexPath ?? "codex", cwd, config.codexEnv) : discoverCodex(config.codexPath ?? "codex", cwd));
    } catch (error) {
      if (!configuredModel) throw error;
      source = "codex-config";
      discovered = [];
    }
    const visible = discovered.filter((model) => typeof model.model === "string").map((model) => ({ ...model, model: model.model.trim() })).filter((model) => !model.hidden && model.model);
    if (configuredModel && !visible.some((model) => model.model === configuredModel)) {
      visible.unshift({
        model: configuredModel,
        displayName: configuredModel,
        description: config.configuredModelDescription ?? "Configured model",
        isDefault: true,
        ...hostDefaultEffort ? {
          defaultReasoningEffort: hostDefaultEffort,
          supportedReasoningEfforts: [{ reasoningEffort: hostDefaultEffort }]
        } : {}
      });
    }
    return {
      provider: "codex",
      source,
      fetchedAt: now().toISOString(),
      supportsCustomModel: false,
      models: visible.map((model) => {
        const providerDefaultEffort = model.defaultReasoningEffort?.trim() || void 0;
        const defaultEffort = hostDefaultEffort ?? providerDefaultEffort ?? null;
        const efforts = uniqueValues([
          ...(model.supportedReasoningEfforts ?? []).map(({ reasoningEffort }) => reasoningEffort),
          ...providerDefaultEffort ? [providerDefaultEffort] : [],
          ...defaultEffort ? [defaultEffort] : []
        ]).map((reasoningEffort) => ({
          id: reasoningEffort,
          label: optionLabel(reasoningEffort)
        }));
        return {
          id: model.model,
          label: model.displayName?.trim() || model.model,
          ...model.description?.trim() ? { description: model.description.trim() } : {},
          efforts,
          serviceTiers: (model.serviceTiers ?? []).map((tier) => ({ ...tier })),
          defaultEffort,
          isDefault: configuredModel ? model.model === configuredModel : model.isDefault === true
        };
      })
    };
  };
  const acpCatalog = async (input3) => {
    const { configuredModel } = input3;
    const efforts = (ids) => ids.map((effort) => ({ id: effort, label: optionLabel(effort) }));
    const tiers = (model) => (model?.serviceTiers ?? []).map((tier) => ({ id: tier, name: optionLabel(tier), description: "" }));
    const defaultEffortFor = (model) => hostDefaultEffort && model.efforts.includes(hostDefaultEffort) ? hostDefaultEffort : model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : null;
    const configured = () => ({
      provider: input3.provider,
      source: input3.source.config,
      fetchedAt: now().toISOString(),
      supportsCustomModel: false,
      models: [{
        id: configuredModel,
        label: configuredModel,
        description: config.configuredModelDescription ?? "Configured model",
        efforts: efforts(hostDefaultEffort ? [hostDefaultEffort] : []),
        serviceTiers: [],
        defaultEffort: hostDefaultEffort ?? null,
        isDefault: true
      }]
    });
    let discovered;
    try {
      discovered = await input3.discover();
    } catch (error) {
      if (!configuredModel) throw error;
      return configured();
    }
    if (discovered.length === 0 && configuredModel) return configured();
    if (discovered.length === 0 && input3.requireModels) {
      throw new Error(`${input3.agent} offered no models: sign in to a provider, or set a configured model`);
    }
    const current = discovered.find((model) => model.isCurrent);
    const models = discovered.map((model) => ({
      id: model.id,
      label: model.label,
      efforts: efforts(model.efforts),
      serviceTiers: tiers(model),
      defaultEffort: defaultEffortFor(model),
      isDefault: false
    }));
    return {
      provider: input3.provider,
      source: input3.source.acp,
      fetchedAt: now().toISOString(),
      supportsCustomModel: input3.customModels === true,
      models: [
        {
          id: "default",
          label: current ? `Default (${current.label})` : "Default",
          description: `Keep the model ${input3.agent} selects for this account`,
          efforts: efforts(current?.efforts ?? []),
          serviceTiers: tiers(current),
          defaultEffort: current ? defaultEffortFor(current) : null,
          isDefault: true
        },
        ...models
      ]
    };
  };
  const agyCatalog = (cwd) => {
    const folders = {
      ...config.agyAppDataDir ? { appDataDir: config.agyAppDataDir } : {},
      ...config.agyGeminiDir ? { geminiDir: config.agyGeminiDir } : {},
      ...config.agyEnv ? { env: config.agyEnv } : {}
    };
    return acpCatalog({
      provider: "agy",
      agent: "agy",
      source: { acp: "agy-acp", config: "agy-config" },
      configuredModel: config.agyModel?.trim() || void 0,
      discover: () => Object.keys(folders).length > 0 ? discoverAgy(config.agyPath ?? "agy", cwd, folders) : discoverAgy(config.agyPath ?? "agy", cwd)
    });
  };
  const opencodeCatalog = (cwd) => acpCatalog({
    provider: "opencode",
    agent: "OpenCode",
    source: { acp: "opencode-acp", config: "opencode-config" },
    configuredModel: config.opencodeModel?.trim() || void 0,
    discover: () => discoverOpencode(config.opencodePath ?? "opencode", cwd),
    requireModels: true
  });
  const hermesCatalog = (cwd) => acpCatalog({
    provider: "hermes",
    agent: "Hermes",
    source: { acp: "hermes-acp", config: "hermes-config" },
    configuredModel: config.hermesModel?.trim() || void 0,
    discover: () => discoverHermes(
      config.hermesPath ?? "hermes",
      cwd,
      config.hermesProfile !== void 0 ? { profile: config.hermesProfile } : {}
    ),
    requireModels: true,
    // Hermes switches to any `provider:model` it can resolve.
    customModels: true
  });
  return {
    getCatalog(provider, cwd) {
      switch (provider) {
        case "claude":
          return claudeCatalog(cwd);
        case "codex":
          return codexCatalog(cwd);
        case "agy":
          return agyCatalog(cwd);
        case "opencode":
          return opencodeCatalog(cwd);
        case "grok":
          return acpCatalog({
            provider,
            agent: "Grok Build",
            source: { acp: "grok-acp", config: "grok-config" },
            configuredModel: void 0,
            requireModels: true,
            discover: () => discoverGrok({ cwd, executablePath: config.grokPath ?? "grok", env: config.grokEnv ?? process.env })
          });
        case "hermes":
          return hermesCatalog(cwd);
      }
    },
    validateSelection(catalog, input3) {
      const model = input3.model?.trim() || null;
      const markedDefault = catalog.models.find((candidate) => candidate.isDefault);
      const defaultOption = markedDefault ?? catalog.models[0];
      const option = model ? catalog.models.find((candidate) => candidate.id === model) ?? legacyAgyFamily(catalog, model) : defaultOption;
      if (model && !option && !catalog.supportsCustomModel) {
        throw new Error(`Model is not available: ${model}`);
      }
      const requestedEffort = input3.effort === void 0 ? (option ?? defaultOption)?.defaultEffort ?? null : input3.effort?.trim() || null;
      const supportedEfforts = (option ?? markedDefault)?.efforts.map((candidate) => candidate.id) ?? CLAUDE_FALLBACK_EFFORTS;
      if (requestedEffort && supportedEfforts.length > 0 && !supportedEfforts.includes(requestedEffort)) {
        throw new Error(`${model ?? "Default model"} does not support effort ${requestedEffort}`);
      }
      const requestedServiceTier = input3.serviceTier?.trim() || null;
      const supportedServiceTiers = option?.serviceTiers.map((candidate) => candidate.id) ?? [];
      if (requestedServiceTier && !supportedServiceTiers.includes(requestedServiceTier)) {
        throw new Error(
          `${model ?? "Default model"} does not support service tier ${requestedServiceTier}`
        );
      }
      return { model, effort: requestedEffort, serviceTier: requestedServiceTier };
    }
  };
}

// src/agy-release.ts
import { realpath as realpath2 } from "node:fs/promises";
import { homedir as homedir2 } from "node:os";
import { basename, dirname, join as join9 } from "node:path";

// src/homebrew.ts
import { realpath } from "node:fs/promises";
function homebrewCaskAt(path) {
  const match = path.match(/^(.+)\/Caskroom\/([^/]+)\/[^/]+\//);
  if (!match) return null;
  return { cask: match[2], brew: `${match[1]}/bin/brew` };
}
function homebrewFormulaAt(path) {
  const match = path.match(/^(.+)\/Cellar\/([^/]+)\/[^/]+\//);
  if (!match) return null;
  return { formula: match[2], brew: `${match[1]}/bin/brew` };
}
function homebrewFormulaApiUrl(formula) {
  return `https://formulae.brew.sh/api/formula/${formula}.json`;
}
async function resolveRealPath(executable, env) {
  if (process.platform === "win32") return null;
  const found = resolveExecutable(executable, env);
  if (!found) return null;
  return realpath(found).catch(() => null);
}
function homebrewCaskApiUrl(cask) {
  return `https://formulae.brew.sh/api/cask/${cask}.json`;
}
function createBrewQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => void 0);
    return run;
  };
}

// src/agy-release.ts
var AGY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
var RELEASE_URL_PREFIX = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";
function antigravityCliTarget(platform = process.platform, arch = process.arch, musl = false) {
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) return null;
  const os = platform === "win32" ? "windows" : platform;
  return `${os}_${arch === "x64" ? "amd64" : arch}${platform === "linux" && musl ? "_musl" : ""}`;
}
function isMusl() {
  if (process.platform !== "linux") return false;
  const report = process.report?.getReport?.();
  return !report?.header?.glibcVersionRuntime;
}
function agyManifestUrl() {
  const target = antigravityCliTarget(process.platform, process.arch, isMusl());
  return target ? `${AGY_MANIFEST_BASE}/${target}.json` : null;
}
function parseAgyManifest(text3) {
  let value;
  try {
    value = JSON.parse(text3);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { version: version2, url, sha512 } = value;
  if (typeof version2 !== "string" || !/^\d+\.\d+\.\d+$/.test(version2)) return null;
  if (typeof url !== "string" || !url.startsWith(`${RELEASE_URL_PREFIX}${version2}-`)) return null;
  if (typeof sha512 !== "string" || !/^[a-fA-F0-9]{128}$/.test(sha512)) return null;
  return version2;
}
async function resolveAgyInstall(executable, env) {
  const real = await resolveRealPath(executable, env);
  if (!real) return { kind: "unknown" };
  const cask = homebrewCaskAt(real);
  if (cask) return cask.cask === "antigravity-cli" ? { kind: "homebrew", ...cask } : { kind: "unknown" };
  const home = env.HOME ?? homedir2();
  const binDir = await realpath2(join9(home, ".local", "bin")).catch(() => void 0);
  if (binDir && basename(real) === "agy" && dirname(real) === binDir) return { kind: "native" };
  return { kind: "unknown" };
}

// src/claude-install.ts
import { realpath as realpath3 } from "node:fs/promises";
import { homedir as homedir3 } from "node:os";
import { join as join10 } from "node:path";

// src/npm-global.ts
function nonNpmGlobalManagerAt(rawPath) {
  const normalized = rawPath.replaceAll("\\", "/").toLowerCase();
  if (normalized.includes("/.bun/install/global/")) return "bun";
  if (/\/pnpm\/global\//.test(normalized)) return "pnpm";
  if (normalized.includes("/yarn/global/") || normalized.includes("/yarn/data/global/")) return "yarn";
  return null;
}
function globalNpmManagerAt(realPath, packageName) {
  const path = realPath.replaceAll("\\", "/");
  const pkg = `/node_modules/${packageName}/`;
  if (!path.includes(pkg)) return null;
  const nonNpm = nonNpmGlobalManagerAt(path);
  if (nonNpm) return nonNpm;
  if (path.includes(`/lib${pkg}`) || path.includes(`/npm${pkg}`)) return "npm";
  return null;
}

// src/claude-install.ts
var CLAUDE_CASKS = {
  "claude-code": "stable",
  "claude-code@latest": "latest"
};
function line(output, label) {
  const match = output.match(new RegExp(`^${label}:[ \\t]*(.+?)[ \\t]*$`, "im"));
  return match?.[1] ?? null;
}
function parseClaudeDoctor(output) {
  const running = line(output, "Running")?.split(/\s/)[0]?.toLowerCase() ?? null;
  const configInstallMethod = line(output, "Config install method")?.split(/\s/)[0]?.toLowerCase() ?? null;
  if (!running && !configInstallMethod) return null;
  const rawChannel = line(output, "Auto-update channel")?.toLowerCase();
  return {
    running,
    packageManager: line(output, "Package manager"),
    path: line(output, "Path"),
    invoked: line(output, "Invoked"),
    configInstallMethod,
    channel: rawChannel === "stable" || rawChannel === "latest" ? rawChannel : null
  };
}
function globalPackageManager(path) {
  const manager = nonNpmGlobalManagerAt(path);
  if (manager) return manager;
  if (path.replaceAll("\\", "/").toLowerCase().includes("/.pnpm/")) return "pnpm";
  return null;
}
function classifyClaudeInstall(realPath, doctor) {
  const paths = [realPath, doctor?.path, doctor?.invoked].filter((path) => Boolean(path));
  for (const path of paths) {
    const cask = homebrewCaskAt(path);
    if (!cask) continue;
    const channel2 = CLAUDE_CASKS[cask.cask];
    return channel2 ? { kind: "homebrew", ...cask, channel: channel2 } : { kind: "other", manager: "homebrew" };
  }
  for (const path of paths) {
    const manager = globalPackageManager(path);
    if (manager) return { kind: "other", manager };
  }
  if (!doctor) return { kind: "unknown" };
  const { channel } = doctor;
  switch (doctor.running) {
    case "native":
      return { kind: "native", channel };
    case "npm-global":
    case "npm-local":
      return { kind: "npm", channel };
    case "package-manager":
      return { kind: "other", manager: doctor.packageManager ?? "a package manager" };
    case "development":
      return { kind: "other", manager: "development" };
    case null:
      break;
    default:
      return { kind: "unknown" };
  }
  switch (doctor.configInstallMethod) {
    case "native":
      return { kind: "native", channel };
    case "global":
    case "local":
      return { kind: "npm", channel };
    default:
      return { kind: "unknown" };
  }
}
async function isNativeClaudePath(realPath, env) {
  const rawHome = env.HOME ?? env.USERPROFILE ?? homedir3();
  const versionsDir = await realpath3(join10(rawHome, ".local", "share", "claude", "versions")).catch(() => void 0);
  if (!versionsDir) return false;
  const normalizedReal = realPath.replaceAll("\\", "/");
  const normalizedDir = versionsDir.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalizedReal.startsWith(`${normalizedDir}/`);
}
async function resolveClaudeInstall(executable, env, doctorOutput) {
  const realPath = await resolveRealPath(executable, env);
  const classified = classifyClaudeInstall(realPath, doctorOutput === null ? null : parseClaudeDoctor(doctorOutput));
  if (doctorOutput === null && classified.kind === "unknown" && realPath && await isNativeClaudePath(realPath, env)) {
    return { kind: "unknown", likelyNative: true };
  }
  return classified;
}

// src/codex-install.ts
import { realpath as realpath4 } from "node:fs/promises";
import { homedir as homedir4 } from "node:os";
import { join as join11 } from "node:path";
var CODEX_GITHUB_LATEST_URL = "https://github.com/openai/codex/releases/latest";
var CODEX_NPM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
var CODEX_NPM_PACKAGE = "@openai/codex";
function parseCodexReleaseTag(location) {
  const match = /\/releases\/tag\/(?:rust-)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[/?#]|$)/.exec(location);
  return match?.[1] ?? null;
}
function codexInstallAt(real, codexHome) {
  const cask = homebrewCaskAt(real);
  if (cask) return cask.cask === "codex" ? { kind: "homebrew", ...cask } : { kind: "other" };
  const path = real.replaceAll("\\", "/");
  const normalizedHome = codexHome.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalizedHome && path.startsWith(`${normalizedHome}/packages/standalone/releases/`)) {
    return { kind: "standalone" };
  }
  const manager = globalNpmManagerAt(path, CODEX_NPM_PACKAGE);
  if (manager === "npm" || manager === "bun" || manager === "pnpm") return { kind: manager };
  return { kind: "other" };
}
async function resolveCodexInstall(executable, env) {
  const real = await resolveRealPath(executable, env);
  if (!real) return { kind: "other" };
  const rawHome = env.HOME ?? env.USERPROFILE ?? homedir4();
  const rawCodexHome = env.CODEX_HOME || join11(rawHome, ".codex");
  const codexHome = await realpath4(rawCodexHome).catch(() => rawCodexHome);
  return codexInstallAt(real, codexHome);
}

// src/opencode-install.ts
import { realpath as realpath5, stat as stat4 } from "node:fs/promises";
import { homedir as homedir5 } from "node:os";
import { dirname as dirname2, join as join12 } from "node:path";
var OPENCODE_NPM_PACKAGE = "@opencode/cli";
var OPENCODE_NPM_URL = `https://registry.npmjs.org/${OPENCODE_NPM_PACKAGE}`;
function opencodeInstallAt(real, home) {
  const formula = homebrewFormulaAt(real);
  if (formula) return formula.formula === "opencode" ? { kind: "homebrew", ...formula } : { kind: "unknown" };
  const path = real.replaceAll("\\", "/");
  if (path === `${home.replaceAll("\\", "/")}/.opencode/bin/opencode`) return { kind: "curl" };
  const manager = globalNpmManagerAt(path, OPENCODE_NPM_PACKAGE);
  return manager ? { kind: manager } : { kind: "unknown" };
}
var isDirectory = (path) => stat4(path).then((info) => info.isDirectory(), () => false);
async function windowsPackagePath(shim) {
  const dir = dirname2(shim);
  const beside = join12(dir, "node_modules", ...OPENCODE_NPM_PACKAGE.split("/"));
  if (await isDirectory(beside)) return join12(beside, "bin", "opencode");
  if (dir.replaceAll("\\", "/").endsWith("/.bun/bin")) {
    const global = join12(dir, "..", "install", "global", "node_modules", ...OPENCODE_NPM_PACKAGE.split("/"));
    if (await isDirectory(global)) return join12(global, "bin", "opencode");
  }
  return void 0;
}
async function resolveOpencodeInstall(executable, env, { platform = process.platform } = {}) {
  const rawHome = env.HOME ?? env.USERPROFILE ?? homedir5();
  const home = await realpath5(rawHome).catch(() => rawHome);
  if (platform === "win32") {
    const found = resolveExecutable(executable, env, { platform });
    if (!found) return { kind: "unknown" };
    const real2 = await realpath5(found).catch(() => found);
    const pkg = await windowsPackagePath(real2);
    return pkg ? opencodeInstallAt(await realpath5(pkg).catch(() => pkg), home) : { kind: "unknown" };
  }
  const real = await resolveRealPath(executable, env);
  if (!real) return { kind: "unknown" };
  const curlDir = await realpath5(join12(rawHome, ".opencode", "bin")).catch(() => void 0);
  if (curlDir && real === join12(curlDir, "opencode")) return { kind: "curl" };
  return opencodeInstallAt(real, home);
}
function stableVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : void 0;
}
function latestOpencode2(text3) {
  let document;
  try {
    document = JSON.parse(text3);
  } catch {
    return null;
  }
  if (!isRecord(document)) return null;
  const tags = isRecord(document["dist-tags"]) ? document["dist-tags"] : {};
  const latest = typeof tags.latest === "string" ? tags.latest : void 0;
  if (latest && stableVersion(latest)?.[0] === 2) return latest;
  const versions = isRecord(document.versions) ? Object.keys(document.versions) : [];
  let best;
  for (const version2 of versions) {
    const parts = stableVersion(version2);
    if (!parts || parts[0] !== 2) continue;
    if (!best || parts[1] > best.parts[1] || parts[1] === best.parts[1] && parts[2] > best.parts[2]) {
      best = { version: version2, parts };
    }
  }
  return best?.version ?? null;
}

// src/hermes-install.ts
var MANAGED = /* @__PURE__ */ new Set(["docker", "nix", "nixos", "home-manager", "apt", "termux"]);
function parseHermesInstall(output) {
  const method = /^Install method:\s*(\S+)/m.exec(output)?.[1]?.toLowerCase();
  const directory = /^Install directory:\s*(.+)$/m.exec(output)?.[1]?.trim();
  const where = directory ? { directory } : {};
  if (method === "git") return { kind: "git", ...where };
  if (method && MANAGED.has(method)) return { kind: "managed", method, ...where };
  return { kind: "unknown" };
}
function parseHermesVersion(output) {
  return /(\d+\.\d+\.\d+)/.exec(output)?.[1];
}
function parseHermesUpdateCheck(output) {
  const channel = /Update channel:\s*(\S+)/.exec(output)?.[1];
  const withChannel = channel ? { channel } : {};
  const version2 = (pattern) => {
    const found = pattern.exec(output)?.[1];
    return found ? { latest: found } : {};
  };
  const available = /Selected release available:\s*(?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (available.test(output)) return { state: "update_available", ...version2(available), ...withChannel };
  const upToDate = /Up to date with the latest release \((?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (upToDate.test(output)) return { state: "current", ...version2(upToDate), ...withChannel };
  const ahead = /newer than the selected release:\s*(?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (/newer than the selected release/.test(output)) return { state: "ahead", ...version2(ahead), ...withChannel };
  if (/No newer release|Holding at this build|Already up to date/.test(output)) {
    return { state: "current", ...withChannel };
  }
  if (/Update available/.test(output)) return { state: "update_available", ...withChannel };
  return { state: "unknown" };
}

// src/provider-updates.ts
var CHECK_TIMEOUT_MS = 5e3;
var CODEX_DOCTOR_TIMEOUT_MS = 3e4;
var APPLY_TIMEOUT_MS = 10 * 60 * 1e3;
var CLAUDE_RELEASE_BASE_URL = "https://downloads.claude.ai/claude-code-releases";
var CLAUDE_NPM_BASE_URL = "https://registry.npmjs.org/@anthropic-ai/claude-code";
var AGY_MANIFEST_TIMEOUT_MS = 1e4;
var HERMES_MANAGED_UPDATE = {
  docker: "docker pull nousresearch/hermes-agent:latest",
  apt: "pkg upgrade hermes-agent",
  nix: "your Nix configuration",
  nixos: "your NixOS configuration",
  "home-manager": "your Home Manager configuration"
};
async function defaultFetchRedirect(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(url, {
      method: "HEAD",
      redirect: "manual",
      signal: controller.signal
    });
    return response.headers.get("location");
  } finally {
    clearTimeout(timeout);
  }
}
async function defaultFetchText(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "text/plain" }
    });
    if (!response.ok) {
      throw new Error(`Provider update check returned HTTP ${response.status}`);
    }
    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}
function parseVersion2(value) {
  const match = value.match(
    /(?:^|[^\d])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=$|[^0-9A-Za-z.+-])/
  );
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = match[4]?.split(".") ?? [];
  return {
    major,
    minor,
    patch,
    prerelease,
    version: `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join(".")}` : ""}`
  };
}
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === void 0) return -1;
    if (rightPart === void 0) return 1;
    if (leftPart === rightPart) continue;
    const leftIsNumber = /^\d+$/.test(leftPart);
    const rightIsNumber = /^\d+$/.test(rightPart);
    if (leftIsNumber && rightIsNumber) {
      const normalizedLeft = leftPart.replace(/^0+(?=\d)/, "");
      const normalizedRight = rightPart.replace(/^0+(?=\d)/, "");
      if (normalizedLeft === normalizedRight) continue;
      if (normalizedLeft.length !== normalizedRight.length) {
        return normalizedLeft.length < normalizedRight.length ? -1 : 1;
      }
      return normalizedLeft < normalizedRight ? -1 : 1;
    }
    if (leftIsNumber) return -1;
    if (rightIsNumber) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}
function compareVersions(left, right) {
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}
function formatTimeout(timeoutMs) {
  if (timeoutMs % 6e4 === 0) {
    const minutes = timeoutMs / 6e4;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = timeoutMs / 1e3;
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}
function isTimeoutError(error) {
  if (!(error instanceof Error)) return false;
  const candidate = error;
  if (candidate.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return false;
  return candidate.killed === true || candidate.code === "ETIMEDOUT";
}
function partialOutput(error) {
  if (!(error instanceof Error)) return "";
  const { stdout, stderr } = error;
  return [stdout, stderr].filter((stream) => typeof stream === "string" && stream !== "").join("\n");
}
function combinedOutput(stdout, stderr) {
  return stderr ? `${stdout}
${stderr}` : stdout;
}
async function settle(promise) {
  try {
    return { ok: true, value: await promise };
  } catch {
    return { ok: false };
  }
}
function status(provider, checkedAt, fields) {
  return {
    provider,
    state: fields.state,
    installedVersion: fields.installedVersion ?? null,
    latestVersion: fields.latestVersion ?? null,
    channel: fields.channel ?? null,
    checkedAt,
    reason: fields.reason
  };
}
function unknownStatus(provider, checkedAt, reason, installedVersion = null) {
  return status(provider, checkedAt, { state: "unknown", reason, installedVersion });
}
function statusFromVersions(input3) {
  return status(input3.provider, input3.checkedAt, {
    state: compareVersions(input3.installed, input3.latest) < 0 ? "update_available" : "current",
    installedVersion: input3.installed.version,
    latestVersion: input3.latest.version,
    channel: input3.channel,
    reason: null
  });
}
function parseCodexDoctor(output) {
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    return { latest: null, updateAction: null };
  }
  if (!isRecord(parsed) || !isRecord(parsed.checks)) return { latest: null, updateAction: null };
  const updateCheck = parsed.checks["updates.status"];
  if (!isRecord(updateCheck) || !isRecord(updateCheck.details)) return { latest: null, updateAction: null };
  const latest = updateCheck.details["latest version"];
  const updateAction = updateCheck.details["update action"];
  return {
    latest: typeof latest === "string" ? parseVersion2(latest) : null,
    updateAction: typeof updateAction === "string" ? updateAction : null
  };
}
function jsonVersion(text3) {
  let parsed;
  try {
    parsed = JSON.parse(text3);
  } catch {
    return null;
  }
  return isRecord(parsed) && typeof parsed.version === "string" ? parseVersion2(parsed.version) : null;
}
function formulaVersion(text3) {
  let parsed;
  try {
    parsed = JSON.parse(text3);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.versions)) return null;
  const stable = parsed.versions.stable;
  return typeof stable === "string" ? parseVersion2(stable) : null;
}
function localFormulaVersion(text3) {
  let parsed;
  try {
    parsed = JSON.parse(text3);
  } catch {
    return null;
  }
  const formula = isRecord(parsed) && Array.isArray(parsed.formulae) ? parsed.formulae[0] : void 0;
  return isRecord(formula) ? formulaVersion(JSON.stringify(formula)) : null;
}
var BREW_INFO_TIMEOUT_MS = 3e4;
var OPENCODE_MAJOR = 2;
var CODEX_UNKNOWN_UPDATE_ACTION = "manual or unknown";
function createProviderUpdateService(config = {}, deps = {}) {
  const runCommand = deps.runCommand ?? execCli;
  const fetchText = deps.fetchText ?? defaultFetchText;
  const fetchRedirect = deps.fetchRedirect ?? defaultFetchRedirect;
  const now = deps.now ?? (() => /* @__PURE__ */ new Date());
  const baseEnv = config.env ?? process.env;
  const claudeInstall = deps.resolveClaudeInstall ?? resolveClaudeInstall;
  const codexInstall = deps.resolveCodexInstall ?? resolveCodexInstall;
  const agyInstall = deps.resolveAgyInstall ?? resolveAgyInstall;
  const opencodeInstall = deps.resolveOpencodeInstall ?? resolveOpencodeInstall;
  const brewQueue = createBrewQueue();
  async function resolved(resolve11, fallback) {
    try {
      return await resolve11();
    } catch {
      return fallback;
    }
  }
  async function latestFrom(url, parse, timeoutMs = CHECK_TIMEOUT_MS) {
    try {
      return parse(await fetchText(url, { timeoutMs }));
    } catch {
      return null;
    }
  }
  function latestClaude(install, channel) {
    switch (install.kind) {
      case "native":
        return latestFrom(`${CLAUDE_RELEASE_BASE_URL}/${channel}`, parseVersion2);
      case "npm":
        return latestFrom(`${CLAUDE_NPM_BASE_URL}/${channel}`, jsonVersion);
      case "homebrew":
        return latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion);
    }
  }
  async function installedVersion(provider, executable, env, checkedAt) {
    let command;
    try {
      command = await runCommand(executable, ["--version"], {
        env,
        timeoutMs: CHECK_TIMEOUT_MS
      });
    } catch (error) {
      if (isMissingExecutable(error)) {
        return status(provider, checkedAt, { state: "not_installed", reason: "cli_not_found" });
      }
      return unknownStatus(provider, checkedAt, "check_failed");
    }
    if (command.exitCode !== 0) return unknownStatus(provider, checkedAt, "check_failed");
    return parseVersion2(combinedOutput(command.stdout, command.stderr)) ?? unknownStatus(provider, checkedAt, "version_unavailable");
  }
  async function latestCodex(install) {
    switch (install.kind) {
      case "homebrew":
        return latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion);
      case "standalone":
        try {
          const location = await fetchRedirect(CODEX_GITHUB_LATEST_URL, { timeoutMs: CHECK_TIMEOUT_MS });
          const tag = location ? parseCodexReleaseTag(location) : null;
          return tag ? parseVersion2(tag) : null;
        } catch {
          return null;
        }
      case "npm":
      case "bun":
      case "pnpm":
        return latestFrom(CODEX_NPM_LATEST_URL, jsonVersion);
    }
  }
  function compared(provider, installed, latest, channel, checkedAt) {
    if (!latest) {
      return {
        ...unknownStatus(provider, checkedAt, "version_unavailable", installed.version),
        channel
      };
    }
    return statusFromVersions({ provider, installed, latest, channel, checkedAt });
  }
  async function checkClaude(checkedAt) {
    const executable = executableFor("claude");
    const env = childEnv("claude", baseEnv);
    const fast = await resolved(() => claudeInstall(executable, env, null), { kind: "unknown" });
    if (fast.kind === "other") {
      const installed2 = await installedVersion("claude", executable, env, checkedAt);
      if ("state" in installed2) return installed2;
      return unknownStatus("claude", checkedAt, "unsupported_installation", installed2.version);
    }
    if (fast.kind === "homebrew") {
      const installedPromise = installedVersion("claude", executable, env, checkedAt);
      const latestPromise = latestClaude(fast, fast.channel);
      const installed2 = await installedPromise;
      if ("state" in installed2) return installed2;
      return compared("claude", installed2, await latestPromise, fast.channel, checkedAt);
    }
    const speculativeLatest = fast.kind === "unknown" && fast.likelyNative === true;
    const prefetchedLatestPromise = speculativeLatest ? latestFrom(`${CLAUDE_RELEASE_BASE_URL}/latest`, parseVersion2) : null;
    const [installed, doctorResult] = await Promise.all([
      installedVersion("claude", executable, env, checkedAt),
      settle(runCommand(executable, ["doctor"], { env, timeoutMs: CHECK_TIMEOUT_MS }))
    ]);
    if ("state" in installed) return installed;
    const doctorOutput = doctorResult.ok ? combinedOutput(doctorResult.value.stdout, doctorResult.value.stderr) : null;
    const install = await resolved(() => claudeInstall(executable, env, doctorOutput), { kind: "unknown" });
    if (install.kind === "unknown") {
      return unknownStatus("claude", checkedAt, "check_failed", installed.version);
    }
    if (install.kind === "other") {
      return unknownStatus("claude", checkedAt, "unsupported_installation", installed.version);
    }
    const { channel } = install;
    if (!channel) {
      return unknownStatus("claude", checkedAt, "version_unavailable", installed.version);
    }
    const latest = install.kind === "native" && channel === "latest" && prefetchedLatestPromise ? await prefetchedLatestPromise : await latestClaude(install, channel);
    return compared("claude", installed, latest, channel, checkedAt);
  }
  async function checkCodex(checkedAt) {
    const executable = executableFor("codex");
    const env = childEnv("codex", baseEnv);
    const install = await resolved(() => codexInstall(executable, env), { kind: "other" });
    if (install.kind !== "other") {
      const installedPromise = installedVersion("codex", executable, env, checkedAt);
      const latestPromise = latestCodex(install);
      const installed2 = await installedPromise;
      if ("state" in installed2) return installed2;
      return compared("codex", installed2, await latestPromise, null, checkedAt);
    }
    const [installed, doctorResult] = await Promise.all([
      installedVersion("codex", executable, env, checkedAt),
      settle(runCommand(executable, ["doctor", "--json"], { env, timeoutMs: CODEX_DOCTOR_TIMEOUT_MS }))
    ]);
    if ("state" in installed) return installed;
    if (!doctorResult.ok) {
      return unknownStatus("codex", checkedAt, "check_failed", installed.version);
    }
    const { latest, updateAction } = parseCodexDoctor(doctorResult.value.stdout);
    if (updateAction === CODEX_UNKNOWN_UPDATE_ACTION) {
      return unknownStatus("codex", checkedAt, "unsupported_installation", installed.version);
    }
    return compared("codex", installed, latest, null, checkedAt);
  }
  async function latestAgy(install) {
    if (install.kind === "homebrew") {
      return latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion);
    }
    const url = agyManifestUrl();
    if (!url) return null;
    return latestFrom(url, (text3) => {
      const version2 = parseAgyManifest(text3);
      return version2 ? parseVersion2(version2) : null;
    }, AGY_MANIFEST_TIMEOUT_MS);
  }
  async function checkAgy(checkedAt) {
    const executable = executableFor("agy");
    const env = childEnv("agy", baseEnv);
    const install = await resolved(() => agyInstall(executable, env), { kind: "unknown" });
    const unsupported = install.kind === "unknown" && process.platform !== "win32";
    const installedPromise = installedVersion("agy", executable, env, checkedAt);
    const latestPromise = unsupported ? null : latestAgy(install);
    const installed = await installedPromise;
    if ("state" in installed) return installed;
    if (unsupported) {
      return unknownStatus("agy", checkedAt, "unsupported_installation", installed.version);
    }
    return compared("agy", installed, await latestPromise, null, checkedAt);
  }
  async function latestOpencode(install) {
    if (install.kind === "homebrew") {
      const latest = await latestFrom(homebrewFormulaApiUrl(install.formula), formulaVersion);
      return latest?.major === OPENCODE_MAJOR ? latest : null;
    }
    return latestFrom(OPENCODE_NPM_URL, (text3) => {
      const version2 = latestOpencode2(text3);
      return version2 ? parseVersion2(version2) : null;
    });
  }
  async function checkOpencode(checkedAt) {
    const executable = executableFor("opencode");
    const env = childEnv("opencode", baseEnv);
    const install = await resolved(() => opencodeInstall(executable, env), { kind: "unknown" });
    const installedPromise = installedVersion("opencode", executable, env, checkedAt);
    const latestPromise = install.kind === "unknown" ? null : latestOpencode(install);
    const installed = await installedPromise;
    if ("state" in installed) return installed;
    if (installed.major !== OPENCODE_MAJOR || install.kind === "unknown") {
      return unknownStatus("opencode", checkedAt, "unsupported_installation", installed.version);
    }
    return compared("opencode", installed, await latestPromise, null, checkedAt);
  }
  async function hermesVersion(executable, env, checkedAt) {
    let command;
    try {
      command = await runCommand(executable, ["acp", "--version"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch (error) {
      if (isMissingExecutable(error)) return status("hermes", checkedAt, { state: "not_installed", reason: "cli_not_found" });
      return unknownStatus("hermes", checkedAt, "check_failed");
    }
    if (command.exitCode !== 0) return unknownStatus("hermes", checkedAt, "check_failed");
    const version2 = parseHermesVersion(combinedOutput(command.stdout, command.stderr));
    return version2 && parseVersion2(version2) || unknownStatus("hermes", checkedAt, "version_unavailable");
  }
  async function hermesInstall(executable, env) {
    try {
      const command = await runCommand(executable, ["--version"], { env, timeoutMs: CHECK_TIMEOUT_MS });
      if (command.exitCode !== 0) return { kind: "unknown" };
      return parseHermesInstall(combinedOutput(command.stdout, command.stderr));
    } catch {
      return { kind: "unknown" };
    }
  }
  async function checkHermes(checkedAt) {
    const executable = executableFor("hermes");
    const env = childEnv("hermes", baseEnv);
    const installed = await hermesVersion(executable, env, checkedAt);
    if ("state" in installed) return installed;
    const install = await hermesInstall(executable, env);
    if (install.kind === "unknown") return unknownStatus("hermes", checkedAt, "check_failed", installed.version);
    if (install.kind !== "git") return unknownStatus("hermes", checkedAt, "unsupported_installation", installed.version);
    let command;
    try {
      command = await runCommand(executable, ["update", "--check"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch {
      return unknownStatus("hermes", checkedAt, "check_failed", installed.version);
    }
    if (command.exitCode === 2) return unknownStatus("hermes", checkedAt, "unsupported_installation", installed.version);
    if (command.exitCode !== 0) return unknownStatus("hermes", checkedAt, "check_failed", installed.version);
    const decided = parseHermesUpdateCheck(combinedOutput(command.stdout, command.stderr));
    if (decided.state === "unknown") return unknownStatus("hermes", checkedAt, "version_unavailable", installed.version);
    const state = decided.state === "ahead" ? "current" : decided.state;
    return status("hermes", checkedAt, {
      state,
      installedVersion: installed.version,
      latestVersion: decided.latest ?? (state === "current" ? installed.version : null),
      channel: decided.channel === "stable" ? "stable" : null,
      reason: null
    });
  }
  const check = async (provider) => {
    const checkedAt = now().toISOString();
    switch (provider) {
      case "claude":
        return checkClaude(checkedAt);
      case "codex":
        return checkCodex(checkedAt);
      case "agy":
        return checkAgy(checkedAt);
      case "opencode":
        return checkOpencode(checkedAt);
      case "grok": {
        const installed = await installedVersion(provider, executableFor(provider), childEnv(provider, config.grokEnv ?? baseEnv), checkedAt);
        if ("state" in installed) return installed;
        const latest = await latestFrom("https://x.ai/cli/unified/latest", parseVersion2);
        return compared(provider, installed, latest, "stable", checkedAt);
      }
      case "hermes":
        return checkHermes(checkedAt);
    }
  };
  function executableFor(provider) {
    switch (provider) {
      case "claude":
        return config.claudePath ?? "claude";
      case "codex":
        return config.codexPath ?? "codex";
      case "agy":
        return config.agyPath ?? "agy";
      case "opencode":
        return config.opencodePath ?? "opencode";
      case "hermes":
        return config.hermesPath ?? "hermes";
      case "grok":
        return config.grokPath ?? "grok";
    }
  }
  function refusal(provider, reason, error, output = "") {
    return { provider, ok: false, exitCode: null, output, error, reason };
  }
  function failureFromError(provider, executable, step, error) {
    const output = partialOutput(error);
    if (isMissingExecutable(error)) {
      return refusal(provider, "cli_not_found", `${executable} was not found.`, output);
    }
    if (isTimeoutError(error)) {
      return refusal(
        provider,
        "timed_out",
        `${executable} ${step.args} timed out after ${formatTimeout(step.timeoutMs)}.`,
        output
      );
    }
    return {
      provider,
      ok: false,
      exitCode: null,
      output,
      error: errorMessage(error),
      reason: null
    };
  }
  async function runInstaller(provider, executable, args, env) {
    let command;
    try {
      command = await runCommand(executable, args, { env, timeoutMs: APPLY_TIMEOUT_MS });
    } catch (error) {
      return failureFromError(
        provider,
        executable,
        { args: args.join(" "), timeoutMs: APPLY_TIMEOUT_MS },
        error
      );
    }
    return {
      provider,
      ok: command.exitCode === 0,
      exitCode: command.exitCode,
      output: combinedOutput(command.stdout, command.stderr),
      error: null,
      reason: null
    };
  }
  const upgradeCask = (provider, install, env) => brewQueue(() => runInstaller(provider, install.brew, ["upgrade", "--cask", install.cask], env));
  async function applyClaude(executable, env) {
    let doctorOutput = null;
    let doctorError = null;
    try {
      const doctor = await runCommand(executable, ["doctor"], { env, timeoutMs: CHECK_TIMEOUT_MS });
      doctorOutput = combinedOutput(doctor.stdout, doctor.stderr);
    } catch (error) {
      doctorError = { error };
    }
    const install = await resolved(() => claudeInstall(executable, env, doctorOutput), { kind: "unknown" });
    const output = doctorOutput ?? "";
    switch (install.kind) {
      case "unknown":
        if (doctorError) {
          return failureFromError(
            "claude",
            executable,
            { args: "doctor", timeoutMs: CHECK_TIMEOUT_MS },
            doctorError.error
          );
        }
        return refusal(
          "claude",
          "install_method_unknown",
          "Could not read how Claude Code was installed, so the updater was not run.",
          output
        );
      case "other":
        return refusal(
          "claude",
          "unsupported_installation",
          install.manager === "development" ? "This is a development build of Claude Code, which can't be updated." : `Claude Code was installed with ${install.manager}; update it with that package manager.`,
          output
        );
      case "homebrew":
        return upgradeCask("claude", install, env);
      case "native":
      case "npm":
        return runInstaller("claude", executable, ["update"], env);
    }
  }
  async function applyAgy(executable, env) {
    const install = await resolved(() => agyInstall(executable, env), { kind: "unknown" });
    switch (install.kind) {
      case "homebrew":
        return upgradeCask("agy", install, env);
      case "native":
        return runInstaller("agy", executable, ["update"], env);
      case "unknown":
        return refusal(
          "agy",
          "install_method_unknown",
          "Could not tell how agy was installed, so its updater was not run."
        );
    }
  }
  async function applyOpencode(executable, env) {
    let command;
    try {
      command = await runCommand(executable, ["--version"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch (error) {
      return failureFromError("opencode", executable, { args: "--version", timeoutMs: CHECK_TIMEOUT_MS }, error);
    }
    const installed = parseVersion2(combinedOutput(command.stdout, command.stderr));
    if (!installed || installed.major !== OPENCODE_MAJOR) {
      return refusal(
        "opencode",
        "unsupported_installation",
        `This is OpenCode ${installed?.version ?? "of an unknown version"}; this library updates OpenCode 2.x. Install it with \`npm install -g @opencode/cli\`.`
      );
    }
    const install = await resolved(() => opencodeInstall(executable, env), { kind: "unknown" });
    if (install.kind === "unknown") {
      return refusal("opencode", "install_method_unknown", "Could not tell how OpenCode was installed, so its updater was not run.");
    }
    let upgraded;
    let expected;
    if (install.kind === "homebrew") {
      let local = null;
      try {
        const info = await runCommand(install.brew, ["info", "--json=v2", install.formula], { env, timeoutMs: BREW_INFO_TIMEOUT_MS });
        local = localFormulaVersion(info.stdout);
      } catch (error) {
        return failureFromError("opencode", install.brew, { args: "info", timeoutMs: BREW_INFO_TIMEOUT_MS }, error);
      }
      if (!local || local.major !== OPENCODE_MAJOR) {
        return refusal(
          "opencode",
          "unsupported_installation",
          `brew would install OpenCode ${local?.version ?? "of an unknown version"}; this library updates OpenCode 2.x only.`
        );
      }
      expected = local;
      const brewEnv = { ...env, HOMEBREW_NO_AUTO_UPDATE: "1" };
      upgraded = await brewQueue(() => runInstaller("opencode", install.brew, ["upgrade", install.formula], brewEnv));
    } else {
      const target = await latestOpencode(install);
      if (!target) {
        return { provider: "opencode", ok: false, exitCode: null, output: "", error: "Could not read the newest OpenCode 2.x release.", reason: null };
      }
      if (compareVersions(installed, target) >= 0) {
        return {
          provider: "opencode",
          ok: true,
          exitCode: null,
          output: `OpenCode ${installed.version} is already at or past ${target.version}.`,
          error: null,
          reason: null
        };
      }
      expected = target;
      upgraded = await runInstaller("opencode", executable, ["upgrade", target.version, "--method", install.kind], env);
    }
    if (!upgraded.ok) return upgraded;
    const after = await installedVersion("opencode", executable, env, now().toISOString());
    if ("state" in after || compareVersions(after, expected) !== 0) {
      const seen = "state" in after ? "no version" : after.version;
      return { ...upgraded, ok: false, error: `OpenCode still reports ${seen} after upgrading to ${expected.version}.` };
    }
    return upgraded;
  }
  async function applyHermes(executable, env) {
    let probe;
    try {
      probe = await runCommand(executable, ["--version"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch (error) {
      return failureFromError("hermes", executable, { args: "--version", timeoutMs: CHECK_TIMEOUT_MS }, error);
    }
    const install = probe.exitCode === 0 ? parseHermesInstall(combinedOutput(probe.stdout, probe.stderr)) : { kind: "unknown" };
    if (install.kind === "unknown") {
      return refusal("hermes", "install_method_unknown", "Could not tell how Hermes was installed, so its updater was not run.");
    }
    if (install.kind === "managed") {
      const how = HERMES_MANAGED_UPDATE[install.method] ?? "its package manager";
      return refusal("hermes", "unsupported_installation", `Hermes was installed with ${install.method}; update it with ${how}.`);
    }
    let decided;
    try {
      decided = await runCommand(executable, ["update", "--check"], { env, timeoutMs: CHECK_TIMEOUT_MS });
    } catch (error) {
      return failureFromError("hermes", executable, { args: "update --check", timeoutMs: CHECK_TIMEOUT_MS }, error);
    }
    const checkOutput = combinedOutput(decided.stdout, decided.stderr);
    if (decided.exitCode === 2) {
      return refusal("hermes", "unsupported_installation", "Hermes says this install is updated by its package manager, not `hermes update`.", checkOutput);
    }
    const parsed = decided.exitCode === 0 ? parseHermesUpdateCheck(checkOutput) : { state: "unknown" };
    if (parsed.state === "unknown") {
      return {
        provider: "hermes",
        ok: false,
        exitCode: decided.exitCode,
        output: checkOutput,
        error: "Could not read Hermes's update check, so its updater was not run.",
        reason: null
      };
    }
    if (parsed.state === "ahead") {
      return refusal(
        "hermes",
        "unsupported_installation",
        `This Hermes checkout is newer than the ${parsed.latest ? `v${parsed.latest} ` : ""}release its channel selects, and \`hermes update\` would move it back, so it was not run.`,
        checkOutput
      );
    }
    if (parsed.state === "current") {
      return { provider: "hermes", ok: true, exitCode: null, output: checkOutput, error: null, reason: null };
    }
    const target = parsed.latest;
    const upgraded = await runInstaller("hermes", executable, ["update", "--yes"], env);
    if (!upgraded.ok) return upgraded;
    if (!target) {
      try {
        const again = await runCommand(executable, ["update", "--check"], { env, timeoutMs: CHECK_TIMEOUT_MS });
        if (again.exitCode === 0 && parseHermesUpdateCheck(combinedOutput(again.stdout, again.stderr)).state === "current") return upgraded;
      } catch {
      }
      return { ...upgraded, ok: false, error: "Hermes's update check still reports an update after `hermes update`." };
    }
    const after = await hermesVersion(executable, env, now().toISOString());
    const expected = parseVersion2(target);
    if ("state" in after || !expected || compareVersions(after, expected) < 0) {
      const seen = "state" in after ? "no version" : after.version;
      return { ...upgraded, ok: false, error: `Hermes still reports ${seen} after updating to ${target}.` };
    }
    return upgraded;
  }
  async function applyCodex(executable, env) {
    const install = await resolved(() => codexInstall(executable, env), { kind: "other" });
    return install.kind === "homebrew" ? upgradeCask("codex", install, env) : runInstaller("codex", executable, ["update"], env);
  }
  const apply = async (provider) => {
    const executable = executableFor(provider);
    const env = childEnv(provider, baseEnv);
    switch (provider) {
      case "claude":
        return applyClaude(executable, env);
      case "codex":
        return applyCodex(executable, env);
      case "agy":
        return applyAgy(executable, env);
      case "opencode":
        return applyOpencode(executable, env);
      case "hermes":
        return applyHermes(executable, env);
      case "grok":
        return refusal(provider, "unsupported_installation", "Update Grok through its installer.");
    }
  };
  return {
    check,
    checkAll: () => Promise.all([
      check("claude"),
      check("codex"),
      check("agy"),
      check("opencode"),
      check("hermes"),
      check("grok")
    ]),
    apply
  };
}
export {
  AGY_INTERRUPT_GRACE_MS,
  AGY_STRIPPED_ENV_VARS,
  AbortError,
  AgyAuthError,
  AgyTurnError,
  CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS,
  CLAUDE_CONTEXT_WINDOWS,
  CLAUDE_FOLLOW_UP_GRACE_MS,
  CLAUDE_INTERRUPT_GRACE_MS,
  CLAUDE_STRIPPED_ENV_VARS,
  CODEX_FORK_CONFIG,
  CODEX_STRIPPED_ENV_VARS,
  CodexTurnError,
  HERMES_INTERRUPT_GRACE_MS,
  HERMES_MIN_VERSION,
  HERMES_REPLY_QUIET_MS,
  HERMES_STRIPPED_ENV_VARS,
  HermesTurnError,
  KNOWN_CONTEXT_WINDOWS,
  MissingCliError,
  OPENCODE_INTERRUPT_GRACE_MS,
  OPENCODE_REPLY_QUIET_MS,
  OPENCODE_STRIPPED_ENV_VARS,
  OPENCODE_SUBAGENT_HOLD_MS,
  OpencodeTurnError,
  PROVIDER_CAPABILITIES,
  ProviderTurnError,
  SteerRejectedError,
  TimeoutError,
  UnsupportedServerRequestError,
  checkGrokLogin,
  collectCodexModels,
  contextWindowForModel,
  createAgySession,
  createClaudeSession,
  createClaudeSessionState,
  createClaudeTurnTranslator,
  createCodexAppServerClient,
  createCodexAppServerSession,
  createGrokSession,
  createHermesSession,
  createModelCatalogService,
  createOpencodeSession,
  createProviderUpdateService,
  deleteAgySession,
  deleteClaudeSession,
  deleteHermesSession,
  deleteOpencodeSession,
  forkAgySession,
  forkClaudeSession,
  forkCodexThread,
  forkHermesSession,
  forkOpencodeSession,
  listGrokModels,
  listHermesModels,
  parseClaudeCliHelp,
  runAgy,
  runClaude,
  runCodex,
  runGrok,
  runHermes,
  runOpencode,
  startAgyProcess
};
//# sourceMappingURL=index.js.map