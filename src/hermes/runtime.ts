/** The parts of a Hermes session at work: how they are put together, and what the session does with
 * them as it runs and closes. */
import { isOptionOf } from "../acp/config.js";
import type { SessionPlace } from "../acp/lifecycle.js";
import type { SessionSource } from "../acp/open.js";
import { createAcpSession, type AcpSession, type AcpSessionHandlers } from "../acp/session.js";
import { createAcpSettings } from "../acp/settings.js";
import { HermesTurnError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import { settledWithin } from "../timing.js";
import { hermesRequestError, type HermesAgentInfo, type StartedHermesAcp } from "./client.js";
import { NO_USAGE } from "./items.js";
import type { CreateHermesSessionOptions } from "./options.js";
import { createHermesPrompts } from "./prompts.js";
import { createHermesQuestions } from "./questions.js";
import { newRun, type HermesOwnState, type Run } from "./run.js";
import { createHermesSettings, INHERITED_EFFORT } from "./settings.js";
import { createHermesUpdates } from "./updates.js";

/** How long a cancelled prompt may take to answer before the viewer is stopped. */
export const HERMES_INTERRUPT_GRACE_MS = 15_000;
/** How long a continuation (output the gateway sent with no turn open) waits
 * after its last update, with nothing pending, before it ends. */
export const HERMES_REPLY_QUIET_MS = 3_000;

/** What a session is opened with, and what undoes it. */
export interface HermesSessionContext {
  options: CreateHermesSessionOptions;
  source: SessionSource;
  place: SessionPlace<HermesAgentInfo>;
  started: StartedHermesAcp;
}

/** Build the parts of a session on a viewer that has started, and have them
 * take in what it says. The conversation is still to be opened. */
export function createHermesRuntime(context: HermesSessionContext) {
  const { options, source, place, started } = context;
  const { client } = started;
  const isolated = options.isolated === true;
  const yolo = options.dangerouslySkipPermissions === true;
  const interruptGraceMs = options.interruptGraceMs ?? HERMES_INTERRUPT_GRACE_MS;
  const servers = (options.mcpServers ?? []).map((server) => server.name);
  const { diagnose: note } = place;

  return createAcpSession(
    {
      provider: "hermes",
      label: "Hermes",
      client,
      source,
      own: { settingUp: true, lastContext: undefined, totals: source.kind === "new" ? NO_USAGE : undefined },
      conversation: place.conversation,
      interruptGraceMs,
      toError: (error, sessionId) => hermesRequestError(error, "Hermes turn failed", { phase: "open", sessionId }),
      fail: (message, given, sessionId) =>
        new HermesTurnError(message, { ...given, ...withoutUndefined({ sessionId: sessionId || undefined }) }),
      diagnose: note,
      trailingOutputMs: 0,
    },
    (session: AcpSession<Run, HermesOwnState>) => {
      const { state } = session;
      const sessionId = (): string => state.sessionId;
      /** Ends approvals and questions asked outside any run. */
      const sessionEnded = new AbortController();
      // Hermes answers its reset value with the effort of its profile.
      const acpSettings = createAcpSettings(client, sessionId, {
        taken: (value, now, option) =>
          now === value || (value === INHERITED_EFFORT && isOptionOf(option, "thought_level")),
      });
      const settings = createHermesSettings({
        client,
        session,
        settings: acpSettings,
        effort: options.effort,
        continued: source.kind !== "new",
        agentRebuilt: () => {
          state.totals = NO_USAGE;
        },
      });
      const prompts = createHermesPrompts({
        state,
        client,
        session,
        interruptGraceMs,
        replyQuietMs: options.replyQuietMs ?? HERMES_REPLY_QUIET_MS,
        model: () => acpSettings.current("model"),
      });

      const startContinuation = (reason: "output" | "permission"): Run | undefined => {
        const run = session.startContinuation(options.onContinuation, reason, (handlers) =>
          newRun("continuation", handlers),
        );
        if (run) prompts.armQuiet(run);
        return run;
      };

      const handleUpdate = createHermesUpdates({
        state,
        session,
        settings: acpSettings,
        prompts,
        servers,
        isolated,
        startContinuation: () => startContinuation("output"),
      });
      const answerRequest = createHermesQuestions({
        state,
        prompts,
        servers,
        isolated,
        ofSession: {
          ...(options.onPermissionRequest ? { onPermissionRequest: options.onPermissionRequest } : {}),
          ...(options.onMcpElicitation ? { onMcpElicitation: options.onMcpElicitation } : {}),
        },
        allowAll: yolo,
        settingsChangingFor: settings.changingFor,
        sessionEnded: sessionEnded.signal,
        settingsEnded: settings.settled,
        startContinuation: () => startContinuation("permission"),
      });

      const handlers: AcpSessionHandlers<Run> = {
        update: handleUpdate,
        request: answerRequest,
        cancel: (run) => void prompts.cancel(run),
        ending: {
          letGo: prompts.letGo,
          // Hermes refuses mode and effort changes while a prompt runs: a turn
          // stopped early waits for its cancelled prompt to answer first.
          readyToRestore: ({ prompt }) => prompt && settledWithin(prompt.answered.promise, interruptGraceMs),
        },
        // A prompt Hermes took and never answered may still be running.
        exitOutcome: (run, exit) => {
          if (!run.prompt) return run.interruption ?? exit;
          const message = `hermes acp went away during the turn, whose outcome is unknown: ${exit.message}`;
          const code = "turn_outcome_unknown";
          return exit instanceof HermesTurnError
            ? exit.with({ message, code })
            : new HermesTurnError(message, { code, cause: exit, sessionId: state.sessionId });
        },
        shutdown: {
          stopReporting: () => sessionEnded.abort(),
          async stopWork({ run, byHost }) {
            // The gateway owns a turn and would run on without the viewer: cancel
            // it, and give Hermes the grace period to answer. A session that gives
            // up by itself has done so already.
            if (byHost && run) await prompts.cancel(run);
          },
          putAway: () => place.putAway(started),
        },
      };

      return { handlers, state, settings, acpSettings, prompts };
    },
  );
}

export type HermesRuntime = ReturnType<typeof createHermesRuntime>;
