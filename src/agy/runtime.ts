/** The parts of an agy session at work: how they are put together, and what the session does with
 * them as it runs and closes. */
import { createAcpCommands, instructed } from "../acp/commands.js";
import type { SessionPlace } from "../acp/lifecycle.js";
import { closeAcpSession, type SessionSource } from "../acp/open.js";
import { createAcpSession, type AcpSession, type AcpSessionHandlers } from "../acp/session.js";
import { isRecord } from "../internal.js";
import { agyRequestError, agyTurnError, type AgyAgentInfo, type StartedAgyAcp } from "./client.js";
import { createAgyConductor } from "./conductor.js";
import { createAgyContext } from "./context.js";
import type { CreateAgySessionOptions } from "./options.js";
import { createAgyPermissions } from "./permissions.js";
import type { AgyProcessLease } from "./process.js";
import { createAgyPrompts } from "./prompts.js";
import { newAgyState, newRun, type AgyOwnState, type Run } from "./run.js";
import { createAgySettings } from "./settings.js";
import { loadAgyStepLog } from "./step-log.js";
import { createAgySubagents } from "./subagents/subagents.js";
import { createAgyTools } from "./tools.js";
import { createAgyUpdates } from "./updates.js";

/** How long a cancelled prompt may take to answer before the process is
 * stopped. */
export const AGY_INTERRUPT_GRACE_MS = 15_000;
/** How long a held turn or continuation waits, after agy's usage update closes
 * a reply, before deciding it ended: agy sends a usage update mid-reply too. */
export const AGY_REPLY_QUIET_MS = 3_000;

/** What a session is opened with, and what undoes it. */
export interface AgySessionContext {
  options: CreateAgySessionOptions;
  source: SessionSource;
  root: string;
  started: StartedAgyAcp;
  /** Set when the process outlives the session. */
  lease: AgyProcessLease | undefined;
  place: SessionPlace<AgyAgentInfo>;
  /** Lets a fork under way finish before an abort closes the client. */
  holdFor: <T>(fork: Promise<T>) => Promise<T>;
}

/** Whether agy takes a system prompt of the host's with the session. */
function appendCapability(agent: AgyAgentInfo): boolean {
  const meta = isRecord(agent.capabilities._meta) ? agent.capabilities._meta : {};
  const antigravity = isRecord(meta.antigravity) ? meta.antigravity : {};
  return isRecord(antigravity.systemPrompt) && antigravity.systemPrompt.append === true;
}

/** Build the parts of a session on a process that has started, and have them
 * take in what it says. The conversation is still to be opened. */
export async function createAgyRuntime(context: AgySessionContext) {
  const { options, source, root, started, lease, place } = context;
  const { client, agent } = started;
  const isolated = options.isolated === true;
  const appendViaMeta = appendCapability(agent);
  const servers = (options.mcpServers ?? []).map((server) => server.name);
  const { diagnose } = place;

  const commands = createAcpCommands();
  const interruptGraceMs = options.interruptGraceMs ?? AGY_INTERRUPT_GRACE_MS;
  const replyQuietMs = options.replyQuietMs ?? AGY_REPLY_QUIET_MS;
  const stepLogOf = await loadAgyStepLog({
    root,
    reader: options.stepReader,
    pollDelaysMs: options.outcomePollDelaysMs,
    diagnose,
  });
  return createAcpSession(
    {
      provider: "agy",
      label: "agy",
      client,
      source,
      own: newAgyState(),
      conversation: place.conversation,
      interruptGraceMs,
      toError: (error) => agyRequestError(error, "agy turn failed"),
      fail: agyTurnError,
      diagnose,
      trailingOutputMs: replyQuietMs,
    },
    (session: AcpSession<Run, AgyOwnState>) => {
      const { state } = session;
      const sessionId = () => state.sessionId;

      const stepLog = stepLogOf(sessionId);
      const settings = createAgySettings({ client, session });
      const tools = createAgyTools(servers);
      const agents = createAgySubagents({
        root,
        sessionId,
        closed: () => state.phase === "closed",
        current: () => state.run,
        prompting: () => (state.run?.at.phase === "prompting" ? state.run : undefined),
      });
      const formatPrompt = (prompt: string): string =>
        instructed(appendViaMeta ? undefined : options.appendSystemPrompt, prompt, commands);
      const agyContext = createAgyContext({ model: settings.model });
      const conductor = createAgyConductor({
        session,
        tools,
        agents,
        formatPrompt,
        diagnose,
        context: agyContext,
        prompts: createAgyPrompts({ client, session, stepLog, mayRetry: !isolated && !options.ephemeral }),
        isolatedCwd: isolated ? place.cwd : undefined,
        limits: {
          interruptGraceMs,
          replyQuietMs,
          inactivityTimeoutMs: options.inactivityTimeoutMs,
          commandHoldMs: options.commandHoldMs,
          abandonedCommandHoldMs: options.abandonedCommandHoldMs,
        },
      });

      const startContinuation = (reason: "output" | "permission"): Run | undefined =>
        session.startContinuation(options.onContinuation, reason, (handlers) =>
          newRun("continuation", handlers, tools.newRun()),
        );

      const handleUpdate = createAgyUpdates({
        state,
        session,
        commands,
        settings,
        tools,
        agents,
        conductor,
        isolated,
        context: agyContext,
        startContinuation: () => startContinuation("output"),
      });

      const askPermission = createAgyPermissions({
        state,
        tools,
        conductor,
        isolated,
        allowAll: options.dangerouslySkipPermissions === true,
        startContinuation: () => startContinuation("permission"),
      });

      /** Whether nothing of the session is left at work once agy closes it. A
       * command or daemon would be stopped, but agy doesn't say so. A subagent is
       * a conversation of its own, which can go on after its report. */
      const idle = (): boolean => tools.idle && !state.launchedSubagent;

      const handlers: AcpSessionHandlers<Run> = {
        update: handleUpdate,
        askPermission,
        ending: {
          letGo(run, current) {
            if (current) conductor.stop();
            agents.forget(run);
          },
          tellRest: conductor.tellRest,
        },
        takenOver: conductor.takenOver,
        shutdown: {
          stopReporting: agents.interrupt,
          async putAway({ run, byHost, detach, settingsKnown }) {
            // agy can't be trusted with another session once it had to close this
            // one, or holds settings nobody knows.
            const keep = byHost && settingsKnown && lease !== undefined && !run && idle();
            const answered = !state.exited && (await closeAcpSession(client, agent.capabilities, state.sessionId));
            // agy may have said meanwhile that something runs.
            if (keep && answered && idle()) {
              detach();
              await lease.release(state.sessionId);
              return;
            }
            await place.putAway(started);
          },
        },
      };

      return {
        handlers,
        state,
        settings,
        tools,
        commands,
        stepLog,
        conductor,
        isolated,
        servers,
        appendViaMeta,
        formatPrompt,
      };
    },
  );
}

export type AgyRuntime = Awaited<ReturnType<typeof createAgyRuntime>>;
