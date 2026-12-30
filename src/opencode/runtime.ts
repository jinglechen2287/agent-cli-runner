/** The parts of an OpenCode session at work: how they are put together, and what the session does
 * with them as it runs and closes. */
import { createAcpCommands } from "../acp/commands.js";
import { hasCapability } from "../acp/config.js";
import type { SessionPlace } from "../acp/lifecycle.js";
import { closeAcpSession, type SessionSource } from "../acp/open.js";
import { createAcpSession, type AcpSession, type AcpSessionHandlers } from "../acp/session.js";
import { createAcpSettings } from "../acp/settings.js";
import { OpencodeTurnError } from "../errors.js";
import { createOpencodeChildren } from "./children.js";
import { opencodeRequestError, opencodeTurnError, type OpencodeAgentInfo, type StartedOpencodeAcp } from "./client.js";
import type { OpencodeLaunch } from "./config.js";
import { createOpencodeEndings } from "./endings.js";
import type { CreateOpencodeSessionOptions } from "./options.js";
import { createOpencodePermissions } from "./permissions.js";
import type { Run } from "./run.js";
import { createOpencodeSettings } from "./settings.js";
import { createOpencodeTools } from "./tools.js";
import { createOpencodeUpdates } from "./updates.js";

/** How long a cancelled prompt may take to answer before the process is stopped. */
export const OPENCODE_INTERRUPT_GRACE_MS = 15_000;
/** How long a turn held for subagents waits, after the last of them finished
 * and the parent went quiet, before deciding the parent's reply is over. */
export const OPENCODE_REPLY_QUIET_MS = 3_000;
/** How long a held turn waits with no subagent or parent activity before timing out. */
export const OPENCODE_SUBAGENT_HOLD_MS = 10 * 60_000;
const CHILD_UPDATE = "opencode/session/child_update";

/** What a session is opened with, and what undoes it. */
export interface OpencodeSessionContext {
  options: CreateOpencodeSessionOptions;
  source: SessionSource;
  started: StartedOpencodeAcp;
  launch: OpencodeLaunch;
  place: SessionPlace<OpencodeAgentInfo>;
}

/** Build the parts of a session on a process that has started, and have them
 * take in what it says. The conversation is still to be opened. */
export function createOpencodeRuntime(context: OpencodeSessionContext) {
  const { options, source, started, launch, place } = context;
  const { cwd, conversation, diagnose: note } = place;
  const { client, agent } = started;
  const isolated = options.isolated === true;
  const can = (name: string) => hasCapability(agent.capabilities, "sessionCapabilities", name);

  if (conversation.throwaway && !can("delete")) {
    throw new OpencodeTurnError(
      "This OpenCode cannot delete sessions, so it cannot run an isolated, ephemeral or forked session",
      {
        kind: "unsupported",
        code: "delete_unsupported",
      },
    );
  }

  const commands = createAcpCommands();
  return createAcpSession(
    {
      provider: "opencode",
      label: "OpenCode",
      client,
      source,
      own: {},
      conversation,
      interruptGraceMs: options.interruptGraceMs ?? OPENCODE_INTERRUPT_GRACE_MS,
      toError: (error) => opencodeRequestError(error, "OpenCode turn failed"),
      fail: opencodeTurnError,
      diagnose: note,
    },
    (session: AcpSession<Run>) => {
      const { state } = session;
      const sessionId = () => state.sessionId;
      const acpSettings = createAcpSettings(client, sessionId);

      const children = createOpencodeChildren({
        sessionId,
        emit(info) {
          const target = state.run;
          if (target) target.callbacks.onBackgroundAgentUpdate?.(info);
        },
      });
      const tools = createOpencodeTools(cwd, children);
      const settings = createOpencodeSettings(session, acpSettings);
      const endings = createOpencodeEndings({
        state,
        session,
        tools,
        children,
        note,
        replyQuietMs: options.replyQuietMs ?? OPENCODE_REPLY_QUIET_MS,
        subagentHoldMs: options.subagentHoldMs ?? OPENCODE_SUBAGENT_HOLD_MS,
        model: () => acpSettings.current("model"),
      });
      const updates = createOpencodeUpdates({
        state,
        settings: acpSettings,
        commands,
        tools,
        children,
        session,
        isolated,
        heard: endings.heard,
      });

      const askPermission = createOpencodePermissions({
        state,
        children,
        cwd,
        isolated,
        answerOnce: launch.answerOnce,
        heard: endings.heard,
      });

      const handlers: AcpSessionHandlers<Run> = {
        update: updates.update,
        notification(method, params) {
          if (method === "$/cancel_request") {
            const { requestId } = params;
            if (typeof requestId === "number" || typeof requestId === "string")
              state.run?.permissionCancels.get(requestId)?.abort();
          } else if (method === CHILD_UPDATE && params.rootSessionId === state.sessionId) {
            updates.childUpdate(params);
          }
        },
        askPermission,
        fail: endings.fail,
        ending: { letGo: endings.letGo },
        shutdown: {
          stopReporting: children.interrupt,
          async putAway() {
            if (!conversation.throwaway && !state.exited)
              await closeAcpSession(client, agent.capabilities, state.sessionId);
            await place.putAway(started);
          },
        },
      };

      return { handlers, state, settings, acpSettings, commands, endings };
    },
  );
}

export type OpencodeRuntime = ReturnType<typeof createOpencodeRuntime>;
