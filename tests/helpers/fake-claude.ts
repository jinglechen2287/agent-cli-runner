/** A scripted Claude CLI: the Agent SDK's `query()`, and the messages it streams. */
import { vi, type Mock } from "vitest";
import {
  createClaudeSession,
  createClaudeTurnTranslator,
  type AgentCallbacks,
  type ClaudeQuery,
  type ClaudeQueryFn,
  type CreateClaudeSessionOptions,
} from "../../src/index.js";
import { fakeSpawn, makeFakeChild } from "./fake-child.js";

/** A real executable for path resolution; the fake query never runs it. */
export const EXECUTABLE = process.execPath;

export interface FakeQuery {
  queryFn: ClaudeQueryFn;
  /** Options the session handed to query(). */
  options(): Parameters<ClaudeQueryFn>[0]["options"];
  /** Prompts the session sent, in order. */
  prompts: string[];
  /** The uuid stamped on each prompt the session sent, in order. */
  uuids: Array<string | undefined>;
  /** The priority on each prompt the session sent, in order. */
  priorities: Array<string | undefined>;
  /** Resolves once the session has sent its nth prompt (1-based). */
  waitForPrompt(count: number): Promise<void>;
  emit(message: unknown): void;
  /** End the message stream, as when the CLI exits. */
  end(): void;
  /** Make the message stream throw. */
  fail(error: Error): void;
  interrupt: Mock<() => Promise<unknown>>;
  close: Mock<() => void>;
  mcpServerStatus: Mock<NonNullable<ClaudeQuery["mcpServerStatus"]>>;
  getContextUsage: Mock<NonNullable<ClaudeQuery["getContextUsage"]>>;
}

export function makeFakeQuery(): FakeQuery {
  const messages: unknown[] = [];
  let ended = false;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  let captured: Parameters<ClaudeQueryFn>[0] | undefined;
  const prompts: string[] = [];
  const uuids: Array<string | undefined> = [];
  const priorities: Array<string | undefined> = [];
  const promptWaiters: Array<{ count: number; resolve: () => void }> = [];
  const notify = (): void => {
    wake?.();
    wake = undefined;
  };
  const fake: FakeQuery = {
    prompts,
    uuids,
    priorities,
    interrupt: vi.fn(async () => undefined),
    close: vi.fn(() => {
      ended = true;
      notify();
    }),
    mcpServerStatus: vi.fn(async () => []),
    getContextUsage: vi.fn(async () => ({
      totalTokens: 20_429,
      maxTokens: 1_000_000,
      rawMaxTokens: 1_000_000,
      model: "claude-opus-5-5",
    })),
    queryFn: (params) => {
      captured = params;
      void (async () => {
        for await (const message of params.prompt) {
          const content = message.message.content;
          prompts.push(typeof content === "string" ? content : JSON.stringify(content));
          uuids.push(message.uuid);
          priorities.push(message.priority);
          for (const waiter of [...promptWaiters]) {
            if (prompts.length >= waiter.count) {
              promptWaiters.splice(promptWaiters.indexOf(waiter), 1);
              waiter.resolve();
            }
          }
        }
      })();
      const runtime: ClaudeQuery = {
        interrupt: fake.interrupt,
        close: fake.close,
        mcpServerStatus: fake.mcpServerStatus,
        getContextUsage: fake.getContextUsage,
        async *[Symbol.asyncIterator]() {
          while (true) {
            const next = messages.shift();
            if (next !== undefined) {
              yield next;
              continue;
            }
            if (failure) throw failure;
            if (ended) return;
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        },
      };
      return runtime;
    },
    options() {
      if (!captured) throw new Error("query() was not called");
      return captured.options;
    },
    waitForPrompt(count) {
      if (prompts.length >= count) return Promise.resolve();
      return new Promise((resolve) => promptWaiters.push({ count, resolve }));
    },
    emit(message) {
      messages.push(message);
      notify();
    },
    end() {
      ended = true;
      notify();
    },
    fail(error) {
      failure = error;
      notify();
    },
  };
  return fake;
}

/** Overrides may set a default to undefined to drop it. */
type SessionOverrides = {
  [K in keyof CreateClaudeSessionOptions]?: CreateClaudeSessionOptions[K] | undefined;
};

export function startSession(fake: FakeQuery, overrides: SessionOverrides = {}) {
  const merged: SessionOverrides = {
    cwd: "/tmp/proj",
    executablePath: EXECUTABLE,
    newSessionId: "11111111-1111-4111-8111-111111111111",
    queryFn: fake.queryFn,
    ...overrides,
  };
  const options = Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value !== undefined),
  ) as unknown as CreateClaudeSessionOptions;
  return createClaudeSession(options);
}

/** A session that is closing, whose CLI takes until `exit()` to go. */
export async function closingSession(newSessionId?: string) {
  const query = makeFakeQuery();
  const child = makeFakeChild();
  const session = await startSession(query, { spawnFn: fakeSpawn(child), ...(newSessionId ? { newSessionId } : {}) });
  query.options().spawnClaudeCodeProcess!({
    command: EXECUTABLE,
    args: [],
    env: {},
    signal: new AbortController().signal,
  });
  const closed = session.close();
  return {
    sessionId: session.sessionId,
    async exit(): Promise<void> {
      child.exit(0);
      child.closePipes();
      await closed;
    },
  };
}

export const init = (sessionId = "11111111-1111-4111-8111-111111111111") => ({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  model: "claude-opus-5-5",
});
export const assistant = (text: string) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { content: [{ type: "text", text }] },
});
export const result = (text: string, extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: text,
  session_id: "11111111-1111-4111-8111-111111111111",
  ...extra,
});

/** One turn's translator, with `messages` already read. */
export function feed(callbacks: AgentCallbacks, messages: unknown[]) {
  const translator = createClaudeTurnTranslator(callbacks);
  for (const message of messages) translator.handle(message);
  return translator;
}
