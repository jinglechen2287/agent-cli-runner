/**
 * Starting an Agent Client Protocol (ACP) server and initializing it: the
 * part every ACP provider shares. Each one says what it supports, checks the
 * agent's answer, and names its own failures.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { version } from "../../package.json";
import { AbortError } from "../errors.js";
import { isRecord, withoutUndefined } from "../internal.js";
import {
  startJsonRpcProcess,
  type JsonRpcClient,
  type JsonRpcConnection,
  type StartJsonRpcProcessOptions,
} from "../jsonrpc-process.js";
import { raceTimeout } from "../timing.js";
import type { SpawnFn } from "../types.js";

const CLIENT_INFO = { name: "agent-cli-runner", title: "Agent CLI Runner", version };

/** Runs one step of the handshake, giving up on it after `ms`. */
export type HandshakeStep = <T>(name: string, request: Promise<T>, ms: number) => Promise<T>;

export interface ConnectAcpOptions<Agent> extends Pick<
  StartJsonRpcProcessOptions,
  "cli" | "label" | "command" | "args" | "cwd" | "env" | "requestTimeoutMs" | "leavesDaemon"
> {
  spawnFn?: SpawnFn | undefined;
  /** Gives up on starting: closes the process and rejects with AbortError. */
  signal?: AbortSignal | undefined;
  protocolVersion: number;
  clientCapabilities: Record<string, unknown>;
  initializeTimeoutMs: number;
  /** Checks what the agent answered `initialize` with, and signs in if the
   * agent needs it. Answers what the session keeps of the agent. */
  handshake: (
    initialized: Record<string, unknown>,
    client: JsonRpcClient,
    step: HandshakeStep,
  ) => Agent | Promise<Agent>;
  /** Watches the process while it starts: `failed` rejects when something
   * outside the protocol says the start can't work. */
  watch?: (client: JsonRpcClient) => { failed: Promise<never>; dispose: () => void };
  timedOut: (step: string) => Error;
  /** The provider's typed error for a start that failed. */
  toError: (error: unknown) => Error;
}

export interface AcpConnection<Agent> extends JsonRpcConnection {
  agent: Agent;
}

function startAcpProcess<Agent>(options: ConnectAcpOptions<Agent>): JsonRpcConnection {
  try {
    return startJsonRpcProcess({
      cli: options.cli,
      label: options.label,
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      spawnFn: options.spawnFn ?? nodeSpawn,
      jsonrpcField: true,
      ...withoutUndefined({ requestTimeoutMs: options.requestTimeoutMs, leavesDaemon: options.leavesDaemon }),
    });
  } catch (error) {
    throw options.toError(error);
  }
}

/** Spawn an ACP server and initialize it. Any failure closes the process. */
export async function connectAcp<Agent>(options: ConnectAcpOptions<Agent>): Promise<AcpConnection<Agent>> {
  const { signal } = options;
  // Nothing starts for a caller that already gave up.
  if (signal?.aborted) throw new AbortError();
  const process = startAcpProcess(options);
  const { client } = process;
  const watcher = options.watch?.(client);
  const abort = (): void => client.close();
  signal?.addEventListener("abort", abort, { once: true });
  const step: HandshakeStep = (name, request, ms) =>
    raceTimeout(watcher ? [request, watcher.failed] : [request], ms, () => options.timedOut(name));
  try {
    const initialized = await step(
      "initialize",
      client.request(
        "initialize",
        {
          protocolVersion: options.protocolVersion,
          clientCapabilities: options.clientCapabilities,
          clientInfo: CLIENT_INFO,
        },
        null,
      ),
      options.initializeTimeoutMs,
    );
    const agent = await options.handshake(isRecord(initialized) ? initialized : {}, client, step);
    return { ...process, agent };
  } catch (error) {
    // Its folder may be deleted next.
    await process.stop();
    if (signal?.aborted) throw new AbortError();
    throw options.toError(error);
  } finally {
    signal?.removeEventListener("abort", abort);
    watcher?.dispose();
  }
}

/** The name and version an agent gave for itself at `initialize`. */
export function acpAgentInfo(initialized: Record<string, unknown>): { name?: string; version?: string } {
  const info = isRecord(initialized.agentInfo) ? initialized.agentInfo : {};
  return {
    ...(typeof info.name === "string" ? { name: info.name } : {}),
    ...(typeof info.version === "string" ? { version: info.version } : {}),
  };
}

/** The `agentCapabilities` an agent answered `initialize` with. */
export function acpCapabilities(initialized: Record<string, unknown>): Record<string, unknown> {
  return isRecord(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
}
