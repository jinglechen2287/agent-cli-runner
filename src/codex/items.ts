/**
 * What Codex's items mean to a host: tool names, inputs, summaries and
 * results, and token usage. Shared by the app-server and `codex exec` paths,
 * so the two can never drift.
 */
import { isRecord, normalizeSummary, withoutUndefined } from "../internal.js";
import type { ToolResultInfo, ToolUseInfo } from "../types.js";
import { contextWindowForModel, tokenUsage, type TokenUsage } from "../usage.js";
import type { ToldItem } from "./item-tracker.js";
import type { CodexCounts } from "./stream.js";
import type { CodexCallItem, CodexTodoItem, CodexWebItem, Json } from "./stream-items.js";

export function toolName(item: CodexCallItem | CodexTodoItem): string {
  switch (item.type) {
    case "commandExecution":
      return "Bash";
    case "fileChange":
      return "Edit";
    case "mcpToolCall": {
      const { server, tool } = item;
      // The form Claude reports, so a host reads one name for an MCP tool. Not
      // checked as `mcpToolName` does: Codex names the server and the tool
      // apart, and its tools may well have `__` in their names.
      return tool && server ? `mcp__${server}__${tool}` : (tool ?? "MCP");
    }
    case "dynamicToolCall":
      return item.tool ?? "Tool";
    case "webSearch":
      return item.action === "search" ? "WebSearch" : "WebFetch";
    case "todoList":
      return "TodoWrite";
  }
}

function webInput(item: CodexWebItem): Json {
  const { raw, action, url, pattern, query } = item;
  const page = (known: Json): Json => {
    const input = { ...raw, ...known };
    delete input.query;
    return input;
  };
  if ((action === "openPage" || action === "other") && url) return page({ url });
  if (action === "findInPage" && (url || pattern)) {
    return page(withoutUndefined({ url, prompt: pattern && `Find ${pattern} in page` }));
  }
  return query ? { ...raw, query } : raw;
}

function webSummary({ action, url, pattern, query }: CodexWebItem): string | undefined {
  switch (action) {
    case "search":
      return query;
    case "findInPage":
      return pattern && url ? `${pattern} · ${url}` : (pattern ?? url ?? query);
    case "openPage":
    case "other":
      return url ?? query;
  }
}

/** A finished call's result. */
export function toolResult(callId: string, { exitCode, status, raw }: CodexCallItem): ToolResultInfo {
  const failed = (exitCode !== undefined && exitCode !== 0) || status === "failed";
  return { callId, content: raw, ...(failed ? { isError: true } : {}) };
}

/** What the host is told of a call beyond its id and name. */
function callDetails(item: CodexCallItem): Pick<ToolUseInfo, "summary" | "filePaths"> {
  switch (item.type) {
    case "commandExecution":
      return withoutUndefined({ summary: normalizeSummary(item.command) });
    case "fileChange": {
      const { paths } = item;
      const summary = paths.length > 1 ? `${paths.length} files` : normalizeSummary(paths[0]);
      return withoutUndefined({ summary, filePaths: paths.length > 0 ? paths : undefined });
    }
    case "webSearch":
      return withoutUndefined({ summary: webSummary(item) });
    case "mcpToolCall":
    case "dynamicToolCall":
      return {};
  }
}

/** A call as the host is told of it. */
export function toolUse(callId: string, item: CodexCallItem): ToolUseInfo {
  return {
    callId,
    name: toolName(item),
    ...callDetails(item),
    input: item.type === "webSearch" ? webInput(item) : item.raw,
  };
}

/** The same text for the same JSON value, whichever order the keys of its
 * objects came in. Each list and object says how much it holds, so no two values
 * read alike. It keeps what is left to read in a list of its own: a call can
 * nest deeper than a function may call itself. */
function jsonIdentity(value: unknown): string {
  const read: string[] = [];
  const left = [value];
  while (left.length > 0) {
    const next = left.pop();
    if (Array.isArray(next)) {
      read.push(`[${next.length}`);
      for (const entry of next) left.push(entry);
    } else if (isRecord(next)) {
      const keys = Object.keys(next).sort();
      read.push(`{${JSON.stringify(keys)}`);
      for (const key of keys) left.push(next[key]);
    } else {
      read.push(JSON.stringify(next));
    }
  }
  return read.join("\n");
}

/** All that a call acts on, however Codex ordered it. */
function callIdentity(item: CodexCallItem): string | undefined {
  switch (item.type) {
    case "commandExecution":
      return item.command;
    case "fileChange":
      return item.paths.length > 0 ? JSON.stringify(item.paths) : undefined;
    case "mcpToolCall":
    case "dynamicToolCall":
      return item.arguments == null ? undefined : jsonIdentity(item.arguments);
    // Without the kind of action, which Codex may give another name as the call ends.
    case "webSearch": {
      const { queries, url, pattern } = item;
      return queries.length > 0 || url || pattern ? JSON.stringify([queries, url, pattern]) : undefined;
    }
  }
}

/** What tells a call from the turn's others. A web call's name may change
 * between its start and its end, so it is no part of its kind. */
export function toldCall(item: CodexCallItem): ToldItem {
  return {
    id: item.id,
    kind: `${item.type}:${item.type === "webSearch" ? "web" : toolName(item)}`,
    identity: callIdentity(item),
    // As it starts or ends, Codex may give a web call only the line that sums it up.
    ...(item.type === "webSearch" ? { gist: webSummary(item) } : {}),
  };
}

/** A TokenUsage from Codex's counts, whose input includes its cached part.
 * Without a `contextWindow`, the model's usual one. */
export function codexTokenUsage(
  { input, cached, output, total }: CodexCounts,
  model: string | undefined,
  contextWindow: number | undefined,
): TokenUsage | undefined {
  if (total <= 0) return undefined;
  return tokenUsage(
    {
      // Input side only (cached included), per the TokenUsage contract, not the
      // total, which also counts output. A compaction sends no request: Codex
      // reports its estimate of the compacted history as a total with no input
      // behind it.
      contextTokens: input > 0 ? input : total,
      inputTokens: Math.max(0, input - cached),
      cachedInputTokens: cached,
      outputTokens: output,
    },
    model,
    contextWindow ?? contextWindowForModel(model),
  );
}
