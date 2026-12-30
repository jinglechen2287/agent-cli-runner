import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { vi, type Mock } from "vitest";
import type { SpawnFn } from "../../src/types.js";

/** A child process with real pipes, and a kill the test can watch. */
export interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: Mock;
  unref: Mock;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  /** The process goes away, though something else may still hold its pipes. */
  exit(code: number | null, signal?: NodeJS.Signals | null): void;
  /** Nothing holds its pipes any more. Always comes after the exit. */
  closePipes(): void;
}

/** With `exitOnKill`, kill() makes the child exit and close its pipes on the
 * next microtask, as a process that dies at once would. Without it, the test
 * drives the two apart. */
export function makeFakeChild({ exitOnKill = false }: { exitOnKill?: boolean } = {}): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.unref = vi.fn();
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.exit = (code, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit("exit", code, signal);
  };
  child.closePipes = () => void child.emit("close", child.exitCode, child.signalCode);
  child.kill = exitOnKill
    ? vi.fn(() => {
        queueMicrotask(() => {
          child.exit(null, "SIGTERM");
          child.closePipes();
        });
        return true;
      })
    : vi.fn();
  return child;
}

/** A spawnFn that starts `child`. The fake has the parts of a ChildProcess the
 * library uses, not all of them: this is the one place that says so. */
export function fakeSpawn(child: FakeChild): SpawnFn {
  return () => child as unknown as ChildProcess;
}

/** One JSON-RPC message, as either side writes it. */
export interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | undefined;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

/** Write a message to the child's stdout, as the app-server would. */
export function send(child: FakeChild, message: RpcMessage): void {
  child.stdout.write(`${JSON.stringify(message)}\n`);
}

/** Collect every message the runner writes to the child's stdin, in order,
 * handing each to `handle` as it arrives. */
export function captureRequests(child: FakeChild, handle: (message: RpcMessage) => void): RpcMessage[] {
  const requests: RpcMessage[] = [];
  let buffer = "";
  // Decoded by the stream, so a character split across writes arrives whole.
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const message = JSON.parse(line) as RpcMessage;
      requests.push(message);
      handle(message);
    }
  });
  return requests;
}
