/**
 * A JSON-RPC connection to one `codex app-server --stdio` process: requests,
 * notifications, server-initiated requests, and the process's lifecycle.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { resolve } from "node:path";
import { version } from "../../package.json";
import { AbortError, invalidOptions } from "../errors.js";
import {
  startJsonRpcProcess,
  type JsonRpcClient,
  type JsonRpcServerRequest,
  type JsonRpcServerRequestHandler,
} from "../jsonrpc-process.js";
import { childEnv } from "../child-env.js";
import { safeCallback, withoutUndefined } from "../internal.js";
import { assertTimerMs } from "../timing.js";
import type { SpawnFn } from "../types.js";
import { withCodexErrors } from "./errors.js";
import { codexHome } from "./home.js";
import { homeOfClient, noteCodexHome } from "./registry.js";

export type CodexServerRequest = JsonRpcServerRequest;
export type CodexServerRequestHandler = JsonRpcServerRequestHandler;
export type CodexAppServerClient = JsonRpcClient;

export interface CreateCodexAppServerClientOptions {
  executablePath?: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  /** Limit for each request to the app-server. 10 s unless given, and 60 s to
   * start it, to open a thread and to start a turn. */
  requestTimeoutMs?: number;
  /** MCP extensions this client supports, declared at `initialize`. */
  extensions?: { [id: string]: CodexJsonValue };
  /** Gives up on starting: closes the app-server and, once it has exited,
   * rejects with `AbortError`. Only the start; close the client to stop it after. */
  signal?: AbortSignal;
}

/** app-server's `config` map: dotted or nested config.toml keys to values. */
export type CodexConfigOverrides = { [key: string]: CodexJsonValue };
export type CodexJsonValue = string | number | boolean | null | CodexJsonValue[] | { [key: string]: CodexJsonValue };

const CLIENT_INFO = {
  name: "agent_cli_runner",
  title: "Agent CLI Runner",
  version,
};

/** What gets far longer than other requests do, unless the client's maker chose a limit. */
const SLOW_REQUEST_TIMEOUTS_MS = {
  /** The answer takes the process's whole start, which a busy machine can draw out. */
  initialize: 60_000,
  /** Reads the thread's whole history, and may start its MCP servers. */
  "open a thread": 60_000,
  /** Acknowledged at once as a rule, but a busy app-server can be slow to
   * answer, which should fail no turn. */
  "start a turn": 60_000,
} as const;

/** The limit for each request that a client's maker chose, which holds for the slow ones too. */
const chosenRequestTimeouts = new WeakMap<CodexAppServerClient, number>();

/** How long a client waits for a slow request: as long as its maker chose, else
 * as long as such a request may take, and no longer than the run it is for has left. */
export function slowRequestTimeoutMs(
  client: CodexAppServerClient,
  request: keyof typeof SLOW_REQUEST_TIMEOUTS_MS,
  run?: { withinTimeout(ms: number): number },
): number {
  const limit = chosenRequestTimeouts.get(client) ?? SLOW_REQUEST_TIMEOUTS_MS[request];
  return run ? run.withinTimeout(limit) : limit;
}

/** An app-server that has started, and what was opened on it. */
export interface OpenedCodexAppServer<T> {
  client: CodexAppServerClient;
  opened: T;
  /** Stop the process, and wait until it is gone. */
  stop(): Promise<void>;
}

/** Start an app-server, initialize it, and `open` on it what it is for. A
 * failure or an abort until then stops it, and rejects with a typed error once
 * it has exited: on Windows its folder can't be deleted before. */
export function openCodexAppServer<T>(
  options: CreateCodexAppServerClientOptions,
  open: (client: CodexAppServerClient) => Promise<T>,
): Promise<OpenedCodexAppServer<T>> {
  return withCodexErrors(async () => {
    const { requestTimeoutMs, signal } = options;
    assertTimerMs("requestTimeoutMs", requestTimeoutMs, (message) => invalidOptions("codex", message));
    if (signal?.aborted) throw new AbortError();
    const { client, stop } = startJsonRpcProcess({
      cli: "codex",
      label: "Codex app-server",
      spawnFn: options.spawnFn ?? nodeSpawn,
      command: options.executablePath || "codex",
      args: ["app-server", "--stdio"],
      cwd: resolve(options.cwd),
      env: childEnv("codex", options.env ?? process.env),
      ...withoutUndefined({ requestTimeoutMs }),
    });
    if (requestTimeoutMs !== undefined) chosenRequestTimeouts.set(client, requestTimeoutMs);
    noteCodexHome(client, codexHome(options.env));
    signal?.addEventListener("abort", client.close, { once: true });
    try {
      await initialize(client, options.extensions);
      const opened = await open(client);
      // Aborted once the last answer was in, which no request was left to fail for.
      if (signal?.aborted) throw new AbortError();
      return { client, opened, stop };
    } catch (error) {
      const failure = signal?.aborted ? new AbortError() : error;
      await stop();
      throw failure;
    } finally {
      signal?.removeEventListener("abort", client.close);
    }
  });
}

/** Run one job on an app-server started for it alone. Settles, as
 * {@link openCodexAppServer} does, once that has exited. */
export async function withCodexAppServer<T>(
  options: CreateCodexAppServerClientOptions,
  use: (client: CodexAppServerClient) => Promise<T>,
): Promise<T> {
  const { opened, stop } = await openCodexAppServer(options, use);
  await stop();
  return opened;
}

async function initialize(
  client: CodexAppServerClient,
  extensions: CreateCodexAppServerClientOptions["extensions"],
): Promise<void> {
  await client.request(
    "initialize",
    {
      clientInfo: CLIENT_INFO,
      capabilities: {
        experimentalApi: true,
        ...withoutUndefined({ extensions }),
      },
    },
    slowRequestTimeoutMs(client, "initialize"),
  );
  client.notify("initialized", {});
}

/** A client as a host gets it: a handler of the host's that throws or rejects
 * breaks nothing, while one of the runner's own ends the connection. */
function forHost(client: CodexAppServerClient): CodexAppServerClient {
  const harmless =
    <Args extends unknown[]>(handler: (...args: Args) => unknown) =>
    (...args: Args): void =>
      safeCallback(() => handler(...args));
  return {
    ...client,
    onNotification: (handler) => client.onNotification(harmless(handler)),
    onStdoutNonJson: (handler) => client.onStdoutNonJson(harmless(handler)),
    onStderr: (handler) => client.onStderr(harmless(handler)),
  };
}

/** Start an app-server and initialize it, for a host to keep. */
export async function createCodexAppServerClient(
  options: CreateCodexAppServerClientOptions,
): Promise<CodexAppServerClient> {
  const { requestTimeoutMs } = options;
  const { client } = await openCodexAppServer(options, async () => {});
  const hosted = forHost(client);
  noteCodexHome(hosted, homeOfClient(client));
  if (requestTimeoutMs !== undefined) chosenRequestTimeouts.set(hosted, requestTimeoutMs);
  return hosted;
}
