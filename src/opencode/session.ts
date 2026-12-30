/**
 * Long-lived OpenCode 2.x sessions on one `opencode acp` process. What the
 * session promises follows the other providers in this library: one turn at a
 * time, steering, compaction, typed failures, and a session that closes
 * itself when it can no longer tell which turn its output belongs to.
 *
 * OpenCode facts this relies on (2.4.4, probed live): a prompt answers with a
 * stop reason and token counts; `_session/steering` hands text to a running
 * prompt; subagents run in child sessions reported through
 * `opencode/session/child_update`; a subagent's prompt returns while it runs,
 * and when it finishes OpenCode makes the parent reply again with no end
 * marker, so that reply ends on quiet time.
 */
import { instructed } from "../acp/commands.js";
import { acpMcpServers } from "../acp/config.js";
import { createAcpHandle, steerableRun } from "../acp/handle.js";
import { openOwnedSession } from "../acp/lifecycle.js";
import { sessionSource } from "../acp/open.js";
import { copyPlain, ownOptions } from "../own-options.js";
import { SteerOutcomeUnknownError, SteerRejectedError } from "../errors.js";
import { errorMessage, isRecord, optionalString } from "../internal.js";
import { JsonRpcError } from "../jsonrpc-process.js";
import { refuseUnsupportedSessionOptions } from "../supported-options.js";
import type { AgentSteerOptions } from "../types.js";
import { opencodeAccount } from "./account.js";
import { opencodeRequestError, opencodeTurnError, openOpencodeConversation, type OpencodeAgentInfo } from "./client.js";
import { opencodeLaunch } from "./config.js";
import {
  checkOpencodeOptions,
  invalidOpencodeOptions,
  type CreateOpencodeSessionOptions,
  type OpencodeSession,
  type OpencodeTurnOptions,
} from "./options.js";
import { newRun, type Run } from "./run.js";
import { createOpencodeRuntime, type OpencodeRuntime, type OpencodeSessionContext } from "./runtime.js";

const OPEN_TIMEOUT_MS = 60_000;

export type * from "./options.js";
export { OPENCODE_INTERRUPT_GRACE_MS, OPENCODE_REPLY_QUIET_MS, OPENCODE_SUBAGENT_HOLD_MS } from "./runtime.js";

export async function createOpencodeSession(given: CreateOpencodeSessionOptions): Promise<OpencodeSession> {
  refuseUnsupportedSessionOptions("opencode", given);
  const options = ownOptions(given);
  checkOpencodeOptions(options);
  const source = sessionSource(options, () =>
    invalidOpencodeOptions("An OpenCode session cannot both resume and fork a session"),
  );
  const launch = opencodeLaunch({
    role: options.isolated ? "isolated" : source.kind === "fork" ? "side-fork" : "session",
    ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
    ...(options.config ? { config: copyPlain("opencode", "config", options.config) } : {}),
  });
  const account = opencodeAccount({ env: options.env, cwd: options.cwd, launch, spawnFn: options.spawnFn });
  return openOwnedSession<OpencodeAgentInfo, OpencodeSession>({
    options,
    label: "OpenCode",
    provider: "opencode",
    source,
    registry: account.registry,
    key: account.key,
    connect: (place) => account.start(place, options.signal),
    open: (started, place) => openSession({ options, source, started, launch, place }),
    removal: {
      while: account.removesWhile,
      remove: (sessionId, place, client) => account.remove({ sessionId, client, place, onDiagnostic: place.diagnose }),
    },
  });
}

async function openSession(context: OpencodeSessionContext): Promise<OpencodeSession> {
  const runtime = createOpencodeRuntime(context);
  await openConversation(context, runtime);
  return opencodeSession(context, runtime);
}

/** Have OpenCode open the session's conversation, with its settings. */
async function openConversation(context: OpencodeSessionContext, runtime: OpencodeRuntime): Promise<void> {
  const {
    options,
    source,
    started: { agent },
    launch,
    place: { cwd },
  } = context;
  const { session, settings, acpSettings } = runtime;
  await session.open(
    (client) =>
      openOpencodeConversation(
        client,
        agent,
        source,
        { cwd, mcpServers: acpMcpServers(options.mcpServers ?? []) },
        OPEN_TIMEOUT_MS,
      ),
    {
      snapshot: ({ configOptions }) => acpSettings.report(configOptions),
      ready: async () => {
        try {
          await settings.open({ model: options.model, effort: options.effort, mode: options.mode ?? launch.mode });
        } catch (error) {
          throw opencodeRequestError(error, "OpenCode could not apply the session's settings");
        }
      },
    },
  );
}

/** The session as the host drives it. */
function opencodeSession(context: OpencodeSessionContext, runtime: OpencodeRuntime): OpencodeSession {
  const {
    options,
    started: { client, agent },
    place: { cwd },
  } = context;
  const { state, session, settings, commands, endings } = runtime;
  const { handle, compaction } = createAcpHandle<Run, OpencodeTurnOptions>({
    provider: "opencode",
    label: "OpenCode",
    isolated: options.isolated === true,
    session,
    cwd,
    hostCwd: options.cwd,
    commands,
    newRun,
    settings: settings.startTurn,
    prompt: ({ prompt }) => ({
      text: instructed(options.appendSystemPrompt, prompt, commands),
      capabilities: agent.capabilities,
      fail: opencodeTurnError,
    }),
    send: (run, prompt) =>
      session.sendPrompt(run, prompt, (response, error) => endings.promptAnswered(run, response, error)),
  });

  return Object.assign(handle, {
    // A host that drives every provider alike can pass what the type leaves out.
    compact: compaction((instructions, own) => {
      if (instructions) throw invalidOpencodeOptions("OpenCode compacts without instructions");
      return { ...own, prompt: "/compact" };
    }),
    async steer({ prompt }: AgentSteerOptions) {
      if (!agent.steering) throw new SteerRejectedError("This OpenCode takes no steering");
      steerableRun(session, "OpenCode", (run) => run.outstanding > 0);
      let response: unknown;
      try {
        response = await client.request("_session/steering", {
          sessionId: state.sessionId,
          prompt: [{ type: "text", text: prompt }],
        });
      } catch (error) {
        if (error instanceof JsonRpcError) throw new SteerRejectedError(errorMessage(error));
        throw new SteerOutcomeUnknownError(`OpenCode never answered the steer: ${errorMessage(error)}`, {
          cause: error,
        });
      }
      const answer = isRecord(response) ? response : {};
      if (answer.outcome !== "injected") {
        throw new SteerRejectedError(
          `OpenCode did not take the steer: ${optionalString(answer.reason) ?? String(answer.outcome)}`,
        );
      }
    },
  });
}
