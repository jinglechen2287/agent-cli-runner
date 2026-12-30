/**
 * Codex's web calls: a webSearch item is held until the raw response items,
 * which may name the page it opened, have had their say.
 */
import { withoutUndefined } from "../internal.js";
import { toolName } from "./items.js";
import type { CodexRawItem } from "./stream.js";
import type { CodexWebItem } from "./stream-items.js";

function firstHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const start = value.search(/https?:\/\//u);
  if (start < 0) return undefined;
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
  return value.slice(start, end).replace(/[.,;:]$/u, "") || undefined;
}

function rawWebOutputUrl(output: string | undefined): string | undefined {
  if (!output) return undefined;
  for (const line of output.split("\n")) {
    const headerStart = line.search(/\(\s*https?:\/\//u);
    if (headerStart < 0 || !line.trimEnd().endsWith(")")) continue;
    const url = firstHttpUrl(line.slice(headerStart + 1));
    if (url) return url;
  }
  return undefined;
}

/** The page a raw call names, when it is a single `web__run` call. */
function singleRawWebCall({ callId, name, input }: CodexRawItem & { type: "customToolCall" }):
  | {
      callId: string;
      inputUrl?: string;
    }
  | undefined {
  if (name !== "exec" || !input || !callId) return undefined;
  if (!/^\s*(?:(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*)?await\s+tools\.web__run\s*\(/u.test(input)) {
    return undefined;
  }
  const matches = input.match(/tools\.web__run\s*\(/gu);
  if (matches?.length !== 1) return undefined;
  const inputUrl = firstHttpUrl(input);
  return { callId, ...withoutUndefined({ inputUrl }) };
}

function withWebUrl(item: CodexWebItem, url: string | undefined): CodexWebItem {
  if (!url || item.url) return item;
  return { ...item, url, raw: { ...item.raw, url } };
}

interface PendingCodexWebTool {
  item: CodexWebItem;
  completed: boolean;
  rawCallId?: string;
}

interface RawCodexWebCall {
  callId: string;
  inputUrl?: string;
  outputUrl?: string;
  outputCompleted: boolean;
  webItemId?: string;
}

interface WebToolTracker {
  /** A webSearch item started or completed, under the id its call goes by. */
  onWebItem(id: string, item: CodexWebItem, completed: boolean): void;
  /** A raw response item, which may be the `web__run` call behind one. */
  onRawResponseItem(item: CodexRawItem): void;
  /** Hand over every web item still held, with what is known of it. */
  flush(): void;
}

/** Holds each webSearch item until the single raw `web__run` call behind it,
 * when there is one, has supplied the page URL the item itself leaves out. */
export function createWebToolTracker(emit: {
  toolUse(id: string, item: CodexWebItem): void;
  toolResult(id: string, item: CodexWebItem): void;
}): WebToolTracker {
  const pendingWebTools = new Map<string, PendingCodexWebTool>();
  const rawWebCalls = new Map<string, RawCodexWebCall>();
  const unassignedRawWebCalls: string[] = [];

  const assignRawWebCall = (id: string, pending: PendingCodexWebTool): void => {
    if (pending.rawCallId) return;
    for (let index = unassignedRawWebCalls.length - 1; index >= 0; index -= 1) {
      const call = rawWebCalls.get(unassignedRawWebCalls[index] as string);
      if (!call || call.webItemId) unassignedRawWebCalls.splice(index, 1);
    }
    if (unassignedRawWebCalls.length !== 1) return;
    const callId = unassignedRawWebCalls.shift();
    if (!callId) return;
    const call = rawWebCalls.get(callId);
    if (!call) return;
    call.webItemId = id;
    pending.rawCallId = callId;
  };

  const emitPendingWebTool = (id: string, force: boolean): void => {
    const pending = pendingWebTools.get(id);
    if (!pending) return;
    const rawCall = pending.rawCallId ? rawWebCalls.get(pending.rawCallId) : undefined;
    const item = withWebUrl(pending.item, rawCall?.inputUrl ?? rawCall?.outputUrl);
    const needsUrl = toolName(item) === "WebFetch" && !item.url;
    if (!force && needsUrl && rawCall && !rawCall.outputCompleted) return;
    emit.toolUse(id, item);
    if (pending.completed) emit.toolResult(id, item);
    if (pending.completed || force) pendingWebTools.delete(id);
  };

  return {
    onWebItem(id, item, completed) {
      const pending = pendingWebTools.get(id) ?? {
        item,
        completed: false,
      };
      pending.item = item;
      pending.completed = completed;
      assignRawWebCall(id, pending);
      pendingWebTools.set(id, pending);
      if (pending.completed) emitPendingWebTool(id, false);
    },
    onRawResponseItem(item) {
      if (item.type === "customToolCall") {
        const rawCall = singleRawWebCall(item);
        if (!rawCall) return;
        rawWebCalls.set(rawCall.callId, {
          ...rawCall,
          outputCompleted: false,
        });
        unassignedRawWebCalls.push(rawCall.callId);
        return;
      }
      const call = item.callId === undefined ? undefined : rawWebCalls.get(item.callId);
      if (!call) return;
      call.outputCompleted = true;
      const outputUrl = rawWebOutputUrl(item.output);
      if (outputUrl) call.outputUrl = outputUrl;
      if (call.webItemId) {
        emitPendingWebTool(call.webItemId, false);
      }
    },
    flush() {
      for (const id of [...pendingWebTools.keys()]) emitPendingWebTool(id, true);
    },
  };
}
