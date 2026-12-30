/**
 * One end of a JSON-RPC conversation: matching answers to requests, and handing
 * out what the other side sends. It knows nothing of the process behind it,
 * which gives it lines and takes the lines it writes.
 */
import { TimeoutError, UnsupportedServerRequestError } from "./errors.js";
import { isRecord, safeCallback } from "./internal.js";
import { tellEach } from "./listeners.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

interface JsonRpcMessage {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

interface PendingRequest {
  onAnswer: ((result: unknown) => void) | undefined;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface JsonRpcServerRequest {
  id: number | string;
  method: string;
  params: unknown;
}

/** Answers a request, now or as a promise. */
export type JsonRpcServerRequestHandler = (request: JsonRpcServerRequest) => unknown;

/** The other side's own error answer to a request, as opposed to the request
 * never reaching it (a closed client, a timeout). */
export class JsonRpcError extends Error {
  override readonly name = "JsonRpcError";
  readonly code?: number | string;
  readonly data?: unknown;
  constructor(message: string, { code, data }: { code?: unknown; data?: unknown } = {}) {
    super(message);
    if (typeof code === "number" || typeof code === "string") this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** A JSON-RPC error object as an Error, keeping its `code` and `data`. */
function rpcError(value: unknown, fallback: string): JsonRpcError {
  if (!isRecord(value)) return new JsonRpcError(fallback);
  return new JsonRpcError(typeof value.message === "string" ? value.message : fallback, value);
}

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

export interface JsonRpcPeer {
  /** `timeoutMs` null sends the request with no timer at all (a request that
   * stays open for a whole turn); undefined uses the default. `onAnswer` takes
   * the result in as it is received. Whoever awaits the request only gets it
   * after what the other side sent right behind it has been handed out. */
  request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number | null,
    onAnswer?: (result: unknown) => void,
  ): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  onNotification(handler: (method: string, params: unknown) => void): () => void;
  /** Register the single handler that answers the other side's requests. Only
   * one registration may be active at a time: a second call throws while the
   * first is live, and the slot reopens once the returned disposer runs. */
  onServerRequest(handler: JsonRpcServerRequestHandler): () => void;
  /** A line that is not JSON, e.g. a sign-in link a CLI prints. */
  onStdoutNonJson(handler: (line: string) => void): () => void;
  onClose(handler: (error: Error) => void): () => void;
  /** Take in a line the other side wrote. Nothing is, once the conversation is over. */
  receive(line: string): void;
  /** The conversation is over, for the first reason given: every open request fails with it. */
  end(error: Error): void;
  readonly ended: boolean;
}

export interface JsonRpcPeerOptions {
  /** A handler threw on `what` it was handed, and left its work half done:
   * end the conversation. The handlers are the runner's own. A host's are
   * wrapped where it registers them. */
  onHandlerError: (what: string, error: unknown) => void;
  /** Names the other side in error messages, e.g. "Codex app-server". */
  label: string;
  write: (line: string) => void;
  requestTimeoutMs?: number | undefined;
  /** Adds `"jsonrpc": "2.0"` to every outgoing message. */
  jsonrpcField?: boolean | undefined;
}

export function createJsonRpcPeer(options: JsonRpcPeerOptions): JsonRpcPeer {
  const { label } = options;
  const pending = new Map<number, PendingRequest>();
  const notificationHandlers = new Set<(method: string, params: unknown) => void>();
  // Exactly one handler can answer a server request; registering a second one
  // while the first is live throws rather than silently ignoring it. Each
  // registration gets its own token so a stale disposer (from a disposed
  // registration of the same handler instance) can never clear a newer one.
  let serverRequestRegistration: { handler: JsonRpcServerRequestHandler } | undefined;
  const nonJsonHandlers = new Set<(line: string) => void>();
  const closeHandlers = new Set<(error: Error) => void>();
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let nextId = 1;
  let closed = false;
  let closeError: Error | undefined;

  const send = (message: Record<string, unknown>): void => {
    if (closed) return;
    options.write(JSON.stringify(options.jsonrpcField ? { jsonrpc: "2.0", ...message } : message));
  };

  /** Hand something to each of `handlers`, until one ends the conversation. */
  const tell = <Args extends unknown[]>(
    what: string,
    handlers: ReadonlySet<(...args: Args) => void>,
    ...args: Args
  ): void => {
    tellEach(handlers, (handler) => {
      if (closed) return;
      try {
        handler(...args);
      } catch (error) {
        options.onHandlerError(what, error);
      }
    });
  };

  const respondToServerRequest = async (message: JsonRpcMessage): Promise<void> => {
    const id = message.id;
    const method = message.method;
    if ((typeof id !== "number" && typeof id !== "string") || typeof method !== "string") return;
    const handler = serverRequestRegistration?.handler;
    if (!handler) {
      send({
        id,
        error: { code: -32601, message: `Unsupported server request: ${method}` },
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
          message: error instanceof Error ? error.message : "Server request handler failed",
        },
      });
    }
  };

  const handleLine = (line: string): void => {
    if (closed) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      if (line.trim()) tell("a line that is not JSON", nonJsonHandlers, line);
      return;
    }
    if (!isRecord(message)) return;

    if (typeof message.method === "string" && message.id !== undefined) {
      void respondToServerRequest(message);
      return;
    }
    if (typeof message.method === "string") {
      tell(message.method, notificationHandlers, message.method, message.params);
      return;
    }
    if (typeof message.id !== "number") return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error !== undefined) {
      request.reject(rpcError(message.error, `${label} request failed`));
      return;
    }
    try {
      request.onAnswer?.(message.result);
      request.resolve(message.result);
    } catch (error) {
      request.reject(toError(error));
    }
  };

  return {
    request(method, params = {}, requestTimeoutMs, onAnswer) {
      if (closed) return Promise.reject(closeError ?? new Error(`${label} is closed`));
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        const limit = requestTimeoutMs === undefined ? timeoutMs : requestTimeoutMs;
        const timer =
          limit === null
            ? undefined
            : setTimeout(() => {
                pending.delete(id);
                reject(new TimeoutError(`${label} request timed out: ${method}`));
              }, limit);
        pending.set(id, { resolve, reject, timer, onAnswer });
        try {
          send({ id, method, params });
        } catch (error) {
          // Params that can't be written as JSON: nothing went out to be answered.
          clearTimeout(timer);
          pending.delete(id);
          reject(toError(error));
        }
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
        throw new Error(`${label} client already has a server request handler — remove it first`);
      }
      const registration = { handler };
      serverRequestRegistration = registration;
      return () => {
        if (serverRequestRegistration === registration) serverRequestRegistration = undefined;
      };
    },
    onStdoutNonJson(handler) {
      nonJsonHandlers.add(handler);
      return () => nonJsonHandlers.delete(handler);
    },
    onClose(handler) {
      if (closed) {
        safeCallback(() => handler(closeError ?? new Error(`${label} is closed`)));
        return () => {};
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    receive: handleLine,
    end(error) {
      if (closed) return;
      closed = true;
      closeError = error;
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      pending.clear();
      // Nothing is left to end for one that throws, and the rest must hear of it.
      tellEach(closeHandlers, (handler) => safeCallback(() => handler(error)));
      closeHandlers.clear();
    },
    get ended() {
      return closed;
    },
  };
}
