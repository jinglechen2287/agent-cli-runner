/**
 * A CLI process that speaks newline-delimited JSON-RPC on stdio: its streams,
 * its exit, and stopping it. The conversation itself is in jsonrpc-peer.ts.
 * Shared by Codex's app-server and every ACP agent.
 */
import { runnerFailure } from "./errors.js";
import { createJsonRpcPeer, type JsonRpcPeer } from "./jsonrpc-peer.js";
import { tellEach } from "./listeners.js";
import { spawnCli, spawnFailure, superviseChild } from "./process.js";
import type { AgentProvider } from "./providers.js";
import { createChunkDecoder, createLineSplitter } from "./text-stream.js";
import type { SpawnFn } from "./types.js";

export { JsonRpcError } from "./jsonrpc-peer.js";
export type { JsonRpcServerRequest, JsonRpcServerRequestHandler } from "./jsonrpc-peer.js";

/** What a process's peer offers its user, and the process itself. */
export interface JsonRpcClient extends Pick<
  JsonRpcPeer,
  "request" | "notify" | "onNotification" | "onServerRequest" | "onStdoutNonJson" | "onClose"
> {
  onStderr(handler: (chunk: string) => void): () => void;
  close(): void;
}

export interface StartJsonRpcProcessOptions {
  /** Names the CLI in a MissingCliError. */
  cli: AgentProvider;
  /** Names the process in error messages, e.g. "Codex app-server". */
  label: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnFn: SpawnFn;
  requestTimeoutMs?: number;
  /** Adds `"jsonrpc": "2.0"` to every outgoing message. */
  jsonrpcField?: boolean;
  /** It may have started a daemon that others use too, which stopping it must leave. */
  leavesDaemon?: boolean;
}

/** How long a process whose input broke may take to be reported gone. */
const STDIN_ERROR_GRACE_MS = 1_000;

/** The process went away by itself. */
export class ProcessExitedError extends Error {
  override readonly name = "ProcessExitedError";
  /** Undefined when a signal ended it. */
  readonly exitCode: number | undefined;
  constructor(message: string, exitCode: number | undefined) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** What a provider's error says of the process going away, whose own error is `cause`. */
export function processExit(cause: Error): { code: "process_exited"; exitCode?: number; cause: Error } {
  const exitCode = cause instanceof ProcessExitedError ? cause.exitCode : undefined;
  return { code: "process_exited", ...(exitCode === undefined ? {} : { exitCode }), cause };
}

export interface JsonRpcConnection {
  client: JsonRpcClient;
  /** Settles once the process has exited or, after `close()`, once termination gave up waiting. */
  whenExited: Promise<void>;
  /** Stop the process, and wait until it is gone: its folder can't go before it on Windows. */
  stop(): Promise<void>;
}

/** Spawn a CLI that speaks JSON-RPC on stdio. `whenExited` settles once the
 * process has exited or, after `close()`, once termination gave up waiting:
 * the same promise for the life of the client. */
export function startJsonRpcProcess(options: StartJsonRpcProcessOptions): JsonRpcConnection {
  const { label } = options;
  const child = spawnCli({
    cli: options.cli,
    spawnFn: options.spawnFn,
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
  });

  const stderrHandlers = new Set<(chunk: string) => void>();
  let closed = false;
  let stderr = "";
  const peer = createJsonRpcPeer({
    label,
    requestTimeoutMs: options.requestTimeoutMs,
    jsonrpcField: options.jsonrpcField,
    write: (line) => void child.stdin?.write(`${line}\n`),
    onHandlerError: (what, error) => giveUp(runnerFailure(options.cli, what, error)),
  });
  const supervisor = superviseChild(child, {
    unref: true,
    leavesDaemon: options.leavesDaemon ?? false,
    onOutputError: peer.end,
  });
  /** End a conversation that can't go on, and the process, which lives on. */
  const giveUp = (error: Error): void => {
    supervisor.stop();
    peer.end(error);
  };
  // The line may have been an answer that a request without a timer waits for.
  const splitter = createLineSplitter(peer.receive, { onTooLong: giveUp });
  child.stdout?.on("data", (chunk: Buffer | string) => splitter.push(chunk));
  const stderrDecoder = createChunkDecoder((text) => {
    stderr = (stderr + text).slice(-4_000);
    tellEach(stderrHandlers, (handler) => {
      try {
        handler(text);
      } catch (error) {
        giveUp(runnerFailure(options.cli, "stderr", error));
      }
    });
  });
  child.stderr?.on("data", (chunk: Buffer | string) => stderrDecoder.push(chunk));
  let inputBroke: ReturnType<typeof setTimeout> | undefined;
  child.stdin?.on("error", (error: Error) => {
    // Its input breaks a moment before a process that died is reported gone,
    // with the exit code and stderr that say why. One that lives on is of no
    // use any more.
    inputBroke ??= setTimeout(() => giveUp(error), STDIN_ERROR_GRACE_MS);
    inputBroke.unref?.();
  });
  const whenExited = supervisor.ended.then((end) => {
    clearTimeout(inputBroke);
    if (end.kind === "failed") {
      const failure = spawnFailure(end.error, options.cli, options.cwd);
      peer.end(failure instanceof Error ? failure : end.error);
      return;
    }
    splitter.flush();
    stderrDecoder.flush();
    const code = end.kind === "exited" ? end.code : null;
    const detail = stderr.trim();
    peer.end(
      new ProcessExitedError(
        `${label} exited${typeof code === "number" ? ` with code ${code}` : ""}${detail ? `: ${detail}` : ""}`,
        code ?? undefined,
      ),
    );
  });

  const client: JsonRpcClient = {
    request: peer.request,
    notify: peer.notify,
    onNotification: peer.onNotification,
    onServerRequest: peer.onServerRequest,
    onStdoutNonJson: peer.onStdoutNonJson,
    onClose: peer.onClose,
    onStderr(handler) {
      stderrHandlers.add(handler);
      return () => stderrHandlers.delete(handler);
    },
    close() {
      if (closed || supervisor.over) return;
      closed = true;
      peer.end(new Error(`${label} was closed`));
      supervisor.stop();
    },
  };

  return {
    client,
    whenExited,
    stop() {
      client.close();
      return whenExited;
    },
  };
}
