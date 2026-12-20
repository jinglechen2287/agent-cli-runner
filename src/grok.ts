import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  acpMcpServers,
  discoverAcpModels,
  parseConfigOptions,
  findOption,
  type AcpMcpServer,
  type AcpModelDescriptor,
} from "./acp-config.js";
import {
  acpChunkText,
  acpPaths,
  acpFinalUsage,
  acpPlanToolUse,
  acpToolResult,
  acpUsage,
  isTerminalToolStatus,
  mcpToolName,
  mergeAcpToolCall,
  permissionOptions,
  type AcpToolCall,
} from "./acp-items.js";
import { askAcpPermission, ACP_CANCELLED, type AcpPermissionCallback } from "./acp-permission.js";
import { AbortError, ProviderTurnError, TimeoutError, MissingCliError, runTimedOut } from "./errors.js";
import { isRecord, normalizeSummary, safeCallback } from "./internal.js";
import { startJsonRpcProcess } from "./jsonrpc-process.js";
import { childEnv, resolveExecutable } from "./process.js";
import type { CommonRunOptions, RunResult, ToolUseInfo } from "./types.js";
import type { TokenUsage } from "./usage.js";

export interface GrokOptions extends Pick<CommonRunOptions, "cwd" | "executablePath" | "spawnFn" | "env" | "signal"> {
  resumeSessionId?: string;
  appendSystemPrompt?: string;
  mcpServers?: AcpMcpServer[];
  model?: string;
  effort?: string;
}
export interface GrokTurn extends Omit<CommonRunOptions, "cwd" | "executablePath" | "env" | "spawnFn"> {
  onPermissionRequest?: AcpPermissionCallback;
}
export interface GrokSession {
  readonly sessionId: string;
  readonly closed: boolean;
  readonly models: AcpModelDescriptor[];
  runTurn(options: GrokTurn): Promise<RunResult>;
  close(): Promise<void>;
  onClose(handler: (error: Error) => void): () => void;
}

const tools: Record<string, string> = {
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
  tool_search: "ToolSearch",
};

function invocation(call: AcpToolCall): ToolUseInfo {
  const meta = call.meta?.["x.ai/tool"];
  const input = call.rawInput ?? call.args ?? {};
  const raw = isRecord(meta) && typeof meta.name === "string" ? meta.name : (call.name ?? call.kind ?? "Tool");
  if (raw === "use_tool" && typeof input.tool_name === "string") {
    const parts = input.tool_name.split("__");
    const id = parts.length === 2 ? mcpToolName(parts[0], parts[1]) : undefined;
    return { callId: call.toolCallId, name: id ?? raw };
  }
  const name = Object.hasOwn(tools, raw) ? tools[raw]! : raw;
  const path =
    input.target_file ?? input.file_path ?? input.path ?? input.target_directory ?? call.locations?.[0]?.path;
  const summary = normalizeSummary(
    name === "Bash" ? input.command : (path ?? input.query ?? input.pattern ?? input.url ?? input.description),
  );
  const filePaths = name === "Edit" ? acpPaths(call, [path]) : [];
  return {
    callId: call.toolCallId,
    name,
    input,
    ...(summary ? { summary } : {}),
    ...(filePaths.length ? { filePaths } : {}),
  };
}

function failure(error: unknown): Error {
  if (
    error instanceof ProviderTurnError ||
    error instanceof AbortError ||
    error instanceof TimeoutError ||
    error instanceof MissingCliError
  )
    return error;
  const code = isRecord(error) ? error.code : null;
  const message = error instanceof Error ? error.message : "";
  if (code === 429 || /quota|rate.?limit|usage limit/i.test(message))
    return new ProviderTurnError("grok", "Grok usage limit reached.", { kind: "usage_limit", cause: error });
  if (code === 401 || /authentication required|not logged in|unauthenticated/i.test(message)) return loginError(error);
  const retryable =
    (typeof code === "number" && [408, 500, 502, 503, 504].includes(code)) ||
    /temporarily unavailable|service unavailable|connection (?:reset|refused)|timed out/i.test(message);
  return new ProviderTurnError(
    "grok",
    retryable ? "Grok Build is temporarily unavailable. Try again." : "Grok Build could not complete the request.",
    {
      retryable,
      cause: error,
      ...(typeof code === "number" ? { code } : {}),
    },
  );
}
function loginError(cause?: unknown) {
  return new ProviderTurnError("grok", "Sign in to Grok Build.", { kind: "auth_required", cause });
}

async function connect(options: GrokOptions) {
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
    cwd: resolve(options.cwd),
    command: options.executablePath ?? "grok",
    args,
    env: childEnv("grok", options.env),
    spawnFn: options.spawnFn ?? spawn,
    jsonrpcField: true,
    requestTimeoutMs: 30_000,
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
      clientCapabilities: { mcp: { http: true } },
    });
    if (!isRecord(response) || response.protocolVersion !== 1 || !isRecord(response.agentCapabilities)) {
      throw new ProviderTurnError("grok", "Unsupported Grok ACP version.", { kind: "unsupported" });
    }
    if (
      !Array.isArray(response.authMethods) ||
      !response.authMethods.some((method) => isRecord(method) && method.id === "cached_token")
    )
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

export async function checkGrokLogin(options: GrokOptions): Promise<boolean> {
  try {
    const connection = await connect(options);
    await connection.close();
    return true;
  } catch (e) {
    if (e instanceof ProviderTurnError && e.kind === "auth_required") return false;
    throw e;
  }
}

function modelsOf(session: Record<string, unknown>): AcpModelDescriptor[] {
  const config = parseConfigOptions(session.configOptions) ?? [];
  const model = findOption(config, "model");
  const effort = findOption(config, "thought_level");
  const models = isRecord(session.models) ? session.models : {};
  const current = model?.currentValue ?? models.currentModelId;
  const choices = model?.values.length
    ? model.values
    : (Array.isArray(models.availableModels) ? models.availableModels : [])
        .filter(isRecord)
        .map((m) => ({ value: m.modelId, name: m.name }));
  return choices.flatMap(({ value, name }) =>
    typeof value === "string"
      ? [
          {
            id: value,
            label: typeof name === "string" ? name : value,
            isCurrent: value === current,
            efforts: value === current && effort ? effort.values.map((e) => e.value) : [],
            ...(value === current && effort?.currentValue ? { defaultEffort: effort.currentValue } : {}),
          },
        ]
      : [],
  );
}

/** A fresh process for every prompt. Load replay ends before we subscribe to turn output. */
export function createGrokSession(options: GrokOptions): Promise<GrokSession> {
  return openSession(options, false);
}

async function openSession(options: GrokOptions, discovering: boolean): Promise<GrokSession> {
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
          kind: "unsupported",
        });
      }
    }
    const opened = await client
      .request(id ? "session/load" : "session/new", {
        cwd: resolve(options.cwd),
        mcpServers: acpMcpServers(options.mcpServers ?? []),
        ...(id ? { sessionId: id } : {}),
      })
      .catch((error) => {
        if (id && error instanceof Error && /session (?:not found|does not exist)/i.test(error.message)) {
          throw new ProviderTurnError("grok", "Grok session not found.", { code: "session_not_found", cause: error });
        }
        throw error;
      });
    if (!isRecord(opened)) throw new ProviderTurnError("grok", "Grok returned an invalid session response.");
    const sessionId = id ?? opened.sessionId;
    if (typeof sessionId !== "string" || !sessionId || (opened.sessionId && sessionId !== opened.sessionId))
      throw new ProviderTurnError("grok", "Grok returned a missing or mismatched session ID.");
    const modelOption = findOption(parseConfigOptions(opened.configOptions) ?? [], "model");
    const models =
      discovering && modelOption?.values.length
        ? await discoverAcpModels(client, sessionId, opened.configOptions, {
            skipFailedModels: true,
            fail: (message) => new ProviderTurnError("grok", message),
          })
        : modelsOf(opened);
    const selected = models.find((m) => m.isCurrent)?.id;
    if (options.model && options.model !== "default" && selected !== options.model)
      throw new ProviderTurnError("grok", "Grok did not select the requested model.");
    let closed = false,
      used = false;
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
        const calls = new Map<string, { call: AcpToolCall; original: ToolUseInfo }>();
        const completed = new Set<string>();
        let traceId = 0;
        let buffer = "",
          last = "",
          usage: TokenUsage | undefined;
        const flush = () => {
          const text = buffer;
          buffer = "";
          if (text) {
            last = text;
            safeCallback(() => turn.onAssistantText?.(text));
          }
        };
        const offStderr = turn.onStderr ? client.onStderr(turn.onStderr) : undefined;
        const offRequests = client.onServerRequest(async ({ method, params }) => {
          if (
            method !== "session/request_permission" ||
            !isRecord(params) ||
            params.sessionId !== sessionId ||
            !isRecord(params.toolCall)
          )
            return ACP_CANCELLED;
          const call = mergeAcpToolCall(calls.get(String(params.toolCall.toolCallId))?.call, params.toolCall);
          if (!call) return ACP_CANCELLED;
          return askAcpPermission({
            kind: "approval",
            toolCall: invocation(call),
            choices: permissionOptions(params.options),
            ended: ended.signal,
            ...(turn.onPermissionRequest ? { callback: turn.onPermissionRequest } : {}),
          });
        });
        const offNotifications = client.onNotification((method, params) => {
          if (
            method !== "session/update" ||
            ended.signal.aborted ||
            !isRecord(params) ||
            params.sessionId !== sessionId ||
            !isRecord(params.update)
          )
            return;
          const u = params.update;
          switch (u.sessionUpdate) {
            case "agent_message_chunk": {
              const text = acpChunkText(u);
              buffer += text;
              if (text) safeCallback(() => turn.onAssistantTextDelta?.(text));
              break;
            }
            case "agent_thought_chunk": {
              const text = acpChunkText(u);
              if (text) {
                flush();
                safeCallback(() => turn.onThinkingDelta?.(text));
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
              if (result && original.traceId !== undefined) {
                const { input: _input, ...final } = invocation(call);
                const resolved = original.name === "use_tool" && final.name.startsWith("mcp__");
                const morePaths =
                  final.name === "Edit" && (final.filePaths?.length ?? 0) > (original.filePaths?.length ?? 0);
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
        let forceClose: ReturnType<typeof setTimeout> | undefined;
        const cancel = () => {
          if (ended.signal.aborted) return;
          ended.abort();
          client.notify("session/cancel", { sessionId });
          forceClose = setTimeout(() => client.close(), 3_000).unref();
        };
        const timeout = turn.timeoutMs ? setTimeout(cancel, turn.timeoutMs) : undefined;
        turn.signal?.addEventListener("abort", cancel, { once: true });
        try {
          safeCallback(() => turn.onSessionId?.(sessionId));
          if (ended.signal.aborted) throw new AbortError();
          const result = await client.request(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text: turn.prompt }] },
            null,
          );
          if (ended.signal.aborted) throw new AbortError();
          flush();
          if (!isRecord(result) || result.stopReason !== "end_turn")
            throw new ProviderTurnError("grok", "Grok stopped before completing the turn.");
          usage = acpFinalUsage(usage, result.usage, selected);
          if (usage) safeCallback(() => turn.onUsage?.(usage!));
          return { text: last, exitCode: 0, sessionId, ...(usage ? { usage } : {}) };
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
      },
    };
  } catch (e) {
    await close();
    throw options.signal?.aborted ? new AbortError() : failure(e);
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

export async function runGrok(options: GrokOptions & GrokTurn): Promise<RunResult> {
  const { signal, timeoutMs, ...rest } = options;
  if (signal?.aborted) throw new AbortError();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const deadline = timeoutMs === undefined ? undefined : setTimeout(abort, timeoutMs);
  let session: GrokSession | undefined;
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

/** Grok 2.0.25 does not persist unprompted sessions. Keep discovery out of the project and leave user sessions untouched. */
export async function listGrokModels(
  options: Pick<GrokOptions, "cwd" | "env" | "executablePath" | "spawnFn" | "signal">,
): Promise<AcpModelDescriptor[]> {
  const { cwd, env = process.env, executablePath = "grok", spawnFn, signal } = options;
  const command = resolveExecutable(executablePath, env, { cwd }) ?? executablePath;
  const folder = await mkdtemp(join(tmpdir(), "agent-cli-runner-grok-models-"));
  try {
    const session = await openSession(
      {
        cwd: folder,
        env,
        executablePath: command,
        ...(spawnFn ? { spawnFn } : {}),
        ...(signal ? { signal } : {}),
      },
      true,
    );
    try {
      return session.models;
    } finally {
      await session.close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
