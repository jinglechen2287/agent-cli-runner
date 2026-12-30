/**
 * Long-lived Codex sessions on one app-server thread, and one-off app-server
 * runs.
 */
import { resolve } from "node:path";
import { assertAdmissible } from "../admission.js";
import { invalidOptions, SteerRejectedError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import { copyPlain, ownEnv } from "../own-options.js";
import { openCodexAppServer, type CodexAppServerClient, type OpenedCodexAppServer } from "./client.js";
import {
  copyTurnOptions,
  plainOptions,
  type CodexAppServerSession,
  type CodexAppServerTurnOptions,
  type CreateCodexAppServerSessionOptions,
  type RunCodexOptions,
} from "./options.js";
import { codexHome } from "./home.js";
import { createThreadClaims, homeOfClient, threadVacated, type ThreadClaims } from "./registry.js";
import { createCodexSessionLife } from "./session-life.js";
import { createCodexSessionMcp, type CodexSessionMcp } from "./session-mcp.js";
import { openCodexThread, type CodexThreadRequest, type OpenedCodexThread } from "./thread.js";
import { runCodexAppServerTurn, type CodexClientOwnership } from "./turn.js";
import { checkLimits, limitsOf, type RunLimits } from "../run-limits.js";
import { runOneShot } from "../run-options.js";
import { refuseUnsupportedSessionOptions } from "../supported-options.js";
import { assertTimerMs } from "../timing.js";
import type { AgentCompactOptions, RunResult } from "../types.js";

/** Declared so Codex hands a full-access turn's MCP forms to the client. It also
 * needs the thread to be a user's, which `thread/start` states and a resumed
 * thread keeps. */
const FORM_INPUT_EXTENSION = "openai/standard-form-input";

export async function createCodexAppServerSession(
  options: CreateCodexAppServerSessionOptions,
): Promise<CodexAppServerSession> {
  refuseUnsupportedSessionOptions("codex", options);
  for (const name of ["requestTimeoutMs", "archiveTimeoutMs"] as const) {
    assertTimerMs(name, options[name], (message) => invalidOptions("codex", message));
  }
  // The caller's own object may change while the app-server starts.
  return openSession({
    ...plainOptions(options),
    env: ownEnv(options.env),
    cwd: resolve(options.cwd),
    ...(options.config ? { config: copyPlain("codex", "config", options.config) } : {}),
  });
}

type OpenedCodexSession = OpenedCodexAppServer<{ thread: OpenedCodexThread; mcp: CodexSessionMcp }>;

/** Whether opening a session asks for settings that its thread may not have. */
const changesSettings = (options: CreateCodexAppServerSessionOptions): boolean =>
  Boolean(
    options.model || options.appendSystemPrompt || options.config || options.dangerouslyBypassApprovalsAndSandbox,
  );

/** Wait for the thread to resume, and take it for a session that changes its
 * settings: they are not for a turn that runs there, nor for one that starts
 * before Codex has answered. Before an app-server is started, which would be
 * for nothing when the thread is busy. */
async function reserveThread(options: CreateCodexAppServerSessionOptions, claims: ThreadClaims): Promise<void> {
  const { resumeSessionId, env, signal } = options;
  if (!resumeSessionId) return;
  await threadVacated(codexHome(env), resumeSessionId, signal);
  if (changesSettings(options)) claims.claim(codexHome(env), resumeSessionId);
}

/** Start an app-server and open the session's thread on it. */
function openThread(options: CreateCodexAppServerSessionOptions): Promise<OpenedCodexSession> {
  return openCodexAppServer(
    {
      cwd: options.cwd,
      extensions: { [FORM_INPUT_EXTENSION]: {} },
      ...withoutUndefined({
        executablePath: options.executablePath,
        env: options.env,
        spawnFn: options.spawnFn,
        requestTimeoutMs: options.requestTimeoutMs,
        signal: options.signal,
      }),
    },
    async (client) => {
      const mcp = createCodexSessionMcp(client);
      const thread = await openCodexThread(client, {
        kind: "ordinary",
        cwd: options.cwd,
        model: options.model,
        developerInstructions: options.appendSystemPrompt,
        resumeSessionId: options.resumeSessionId,
        dangerouslyBypassApprovalsAndSandbox: options.dangerouslyBypassApprovalsAndSandbox,
        config: options.config,
        threadSource: "user",
      });
      mcp.threadOpened(thread.threadId);
      return { thread, mcp };
    },
  );
}

async function openSession(options: CreateCodexAppServerSessionOptions): Promise<CodexAppServerSession> {
  const claims = createThreadClaims();
  try {
    await reserveThread(options, claims);
    return await startSession(options, await openThread(options));
  } finally {
    claims.release();
  }
}

/** The session on a thread that has opened. */
async function startSession(
  options: CreateCodexAppServerSessionOptions,
  { client, stop, opened: { thread, mcp } }: OpenedCodexSession,
): Promise<CodexAppServerSession> {
  const { cwd, archive, archiveTimeoutMs, onArchiveError } = options;
  const { threadId } = thread;
  const life = createCodexSessionLife({
    client,
    threadId,
    stop,
    ...withoutUndefined({ archive, archiveTimeoutMs, onArchiveError }),
  });
  // It went right after its last answer: there is no session to hand out.
  if (life.told) {
    await stop();
    throw life.told;
  }

  const previousTurnIds = new Set<string>();
  /** Run what has been found admissible. */
  const run = async (turnOptions: CodexAppServerTurnOptions, start: "turn" | "compact"): Promise<RunResult> => {
    // Copied before anything can wait: the host may change its own meanwhile.
    const turn = copyTurnOptions(turnOptions, cwd);
    const running = life.begin(start);
    try {
      return await runCodexAppServerTurn(
        { ...turn, cwd },
        {
          client,
          thread,
          ownership: { kind: "owned", retire: life.retire },
          whyClosed: life.whyClosed,
          start,
          continuity: {
            previousTurnIds,
            onTurnId: (turnId) => {
              previousTurnIds.add(turnId);
            },
            onTurnStartSent: life.turnStartSent,
            onRunning: (now) => {
              running.turn = now;
              mcp.turnRunning(now);
            },
          },
        },
      );
    } finally {
      life.finish(running);
    }
  };

  return {
    sessionId: threadId,
    threadId,
    cwd,
    get closed() {
      return life.closed;
    },
    async runTurn(turnOptions) {
      assertAdmissible("codex", "turn", turnOptions, life.assertFree);
      return run(turnOptions, "turn");
    },
    async compact({ instructions, ...compactOptions }: AgentCompactOptions = {}) {
      assertAdmissible("codex", "compaction", compactOptions, life.assertFree);
      if (instructions?.trim()) throw invalidOptions("codex", "Codex compacts without instructions");
      return run({ ...compactOptions, prompt: "" }, "compact");
    },
    async steer({ prompt }) {
      if (life.closed) throw new SteerRejectedError("Codex app-server session is closed");
      const { turn, start } = life.running ?? {};
      if (!turn) throw new SteerRejectedError("Codex app-server session has no active turn");
      if (start === "compact") throw new SteerRejectedError("Codex is compacting the thread");
      return turn.steer(prompt);
    },
    onClose: life.onClose,
    close: life.close,
  };
}

/** Run one turn on the thread `thread` describes, over the caller's client or
 * an app-server started for this run alone, which has exited when it settles. */
export async function runCodexAppServer(opts: RunCodexOptions, thread: CodexThreadRequest): Promise<RunResult> {
  const { appServerClient } = opts;
  const env = ownEnv(opts.env);
  const claims = createThreadClaims();
  const runOn = (
    client: CodexAppServerClient,
    ownership: CodexClientOwnership,
    limits: RunLimits = {},
  ): Promise<RunResult> =>
    runCodexAppServerTurn(
      { ...opts, ...limits },
      {
        client,
        ownership,
        thread,
        claimThread: (threadId) => claims.claim(homeOfClient(client), threadId),
        start: "turn",
      },
    );
  try {
    if (appServerClient) {
      checkLimits("codex", opts);
      return await runOn(appServerClient, { kind: "borrowed" });
    }
    return await runOneShot({
      provider: "codex",
      limits: limitsOf(opts),
      open: async (signal) => {
        if (thread.kind === "ordinary" && thread.resumeSessionId) {
          // Before an app-server is started, which would be for nothing when the thread is busy.
          await threadVacated(codexHome(env), thread.resumeSessionId, signal);
          claims.claim(codexHome(env), thread.resumeSessionId);
        }
        const { client, stop } = await openCodexAppServer(
          {
            cwd: opts.cwd,
            signal,
            ...withoutUndefined({
              executablePath: opts.executablePath,
              env,
              spawnFn: opts.spawnFn,
            }),
          },
          async () => {},
        );
        return { client, close: stop };
      },
      runTurn: ({ client }, limits) => runOn(client, { kind: "owned", retire: client.close }, limits),
    });
  } finally {
    claims.release();
  }
}
