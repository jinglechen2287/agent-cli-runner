/**
 * Grok Build sessions, each a private `grok agent stdio` process that runs
 * one turn. The conversation is Grok's: a later process resumes it by id.
 */
import { acpMcpServers, hasCapability } from "../acp/config.js";
import { promptFailure } from "../acp/errors.js";
import { createAcpHandle } from "../acp/handle.js";
import { openOwnedSession, type SessionPlace } from "../acp/lifecycle.js";
import type { SessionSource } from "../acp/open.js";
import { ownOptions } from "../own-options.js";
import { flushText } from "../acp/output.js";
import { runResult } from "../acp/run.js";
import { outputRun } from "../acp/runs.js";
import { createAcpSession, type AcpSession, type AcpSessionHandlers } from "../acp/session.js";
import { GrokTurnError } from "../errors.js";
import { optionalRecord, withoutUndefined } from "../internal.js";
import { refuseUnsupportedSessionOptions } from "../supported-options.js";
import {
  grokRequestError,
  grokTurnError,
  openGrokConversation,
  startGrokAcp,
  type GrokAgentInfo,
  type StartedGrokAcp,
} from "./client.js";
import { grokSessionModels } from "./models.js";
import {
  checkGrokOptions,
  invalidGrokOptions,
  type CreateGrokSessionOptions,
  type GrokLoginOptions,
  type GrokSession,
  type GrokTurnOptions,
} from "./options.js";
import { grokSessionKey, grokSessions } from "./registry.js";
import { currentModel, newRun, type GrokOwnState, type Run } from "./run.js";
import { createGrokUpdates } from "./updates.js";

export type * from "./options.js";

/** How long a cancelled prompt may take to answer before the process is stopped, unless the options say. */
export const GROK_INTERRUPT_GRACE_MS = 3_000;

/** Whether grok has a cached login to run with. */
export async function checkGrokLogin({
  cwd,
  env,
  executablePath,
  spawnFn,
  signal,
}: GrokLoginOptions): Promise<boolean> {
  try {
    // Only what the login depends on: a model or a system prompt could fail the start.
    const { stop } = await startGrokAcp({ cwd, ...withoutUndefined({ env, executablePath, spawnFn, signal }) });
    await stop();
    return true;
  } catch (error) {
    if (error instanceof GrokTurnError && error.kind === "auth_required") return false;
    throw error;
  }
}

/** Open a session on a fresh process, which runs one turn. */
export async function createGrokSession(given: CreateGrokSessionOptions): Promise<GrokSession> {
  refuseUnsupportedSessionOptions("grok", given);
  const options = ownOptions(given);
  checkGrokOptions(options);
  const { spawnFn, signal, model, effort, appendSystemPrompt, resumeSessionId, env } = options;
  const source: SessionSource = resumeSessionId ? { kind: "resume", sessionId: resumeSessionId } : { kind: "new" };
  return openOwnedSession<GrokAgentInfo, GrokSession>({
    options,
    label: "Grok",
    provider: "grok",
    source,
    registry: grokSessions,
    key: (id) => grokSessionKey(id, env),
    connect: ({ cwd, executablePath }) =>
      startGrokAcp({
        cwd,
        ...withoutUndefined({ env, spawnFn, signal, model, effort, appendSystemPrompt, executablePath }),
      }),
    open: (started, place) => openSession({ options, source, started, place }),
  });
}

interface GrokSessionContext {
  /** No longer shared with the caller. */
  options: CreateGrokSessionOptions;
  source: SessionSource;
  started: StartedGrokAcp;
  place: SessionPlace<GrokAgentInfo>;
}

async function openSession({ options, source, started, place }: GrokSessionContext): Promise<GrokSession> {
  const { client, agent } = started;
  const { mcpServers = [] } = options;
  if (
    mcpServers.some((server) => "url" in server && !hasCapability(agent.capabilities, "mcpCapabilities", server.type))
  ) {
    throw grokTurnError("Grok does not support the requested MCP transport.", {
      kind: "unsupported",
      code: "mcp_transport_unsupported",
    });
  }

  const { session, state, updates } = createAcpSession(
    {
      provider: "grok",
      label: "Grok",
      client,
      source,
      own: { models: [] },
      conversation: place.conversation,
      interruptGraceMs: options.interruptGraceMs ?? GROK_INTERRUPT_GRACE_MS,
      toError: grokRequestError,
      fail: grokTurnError,
      diagnose: place.diagnose,
    },
    ({ state }: AcpSession<Run, GrokOwnState>) => {
      const updates = createGrokUpdates(state);
      const handlers: AcpSessionHandlers<Run> = {
        // A saved conversation is replayed as it opens, when there is no run to take it.
        update(update) {
          const run = outputRun(state);
          if (run) updates.update(run, update);
        },
        askPermission: (params) => updates.askPermission(outputRun(state), params),
        shutdown: { putAway: () => place.putAway(started) },
      };
      return { handlers, state, updates };
    },
  );
  await session.open(
    (client) =>
      openGrokConversation({ client, agent: started.agent }, source, {
        cwd: place.cwd,
        mcpServers: acpMcpServers(mcpServers),
      }),
    {
      snapshot(opened) {
        state.models = grokSessionModels(opened);
      },
      async ready() {
        const { model } = options;
        if (model && model !== "default" && currentModel(state) !== model) {
          throw invalidGrokOptions("Grok did not select the requested model.", "model_unavailable");
        }
      },
    },
  );

  const promptAnswered = (run: Run, response: unknown, error?: unknown): void => {
    flushText(run);
    const failure = promptFailure(
      run,
      { response, error },
      { label: "Grok", create: grokTurnError, toError: grokRequestError },
    );
    if (failure) {
      session.finish(run, { error: failure });
      return;
    }
    updates.answered(run, optionalRecord(response)?.usage);
    session.finish(run, { result: runResult(run, state.sessionId, run.usage) });
  };

  const { handle } = createAcpHandle<Run, GrokTurnOptions>({
    provider: "grok",
    label: "Grok",
    isolated: false,
    session,
    cwd: place.cwd,
    hostCwd: options.cwd,
    singleTurn: true,
    newRun: (_kind, turn) => newRun(turn),
    prompt: ({ prompt }) => ({ text: prompt, capabilities: {}, fail: grokTurnError }),
    send: (run, prompt) => session.sendPrompt(run, prompt, (response, error) => promptAnswered(run, response, error)),
  });
  return Object.assign(handle, { models: structuredClone(state.models) });
}
