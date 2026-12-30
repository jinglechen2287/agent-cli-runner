/**
 * Long-lived Hermes Agent sessions, each on its own `hermes acp` viewer. What
 * the session promises follows the other providers in this library: one turn
 * at a time, steering, compaction, typed failures.
 *
 * Hermes facts this relies on (0.23.6, read from its source and probed live):
 * the viewer forwards to a per-profile gateway that owns the session, so
 * closing the viewer leaves the conversation in place; ACP has no
 * `session/close`; a slash command's reply carries no `messageId` while model
 * prose does; a failed turn sends its error as prose and then fails the prompt
 * with `admitted_turn_failed`; a prompt's `usage` is the session's running
 * totals; the gateway can start a turn of its own (a finished background
 * command), whose output arrives with no prompt open.
 */
import { acpMcpServers } from "../acp/config.js";
import { createAcpHandle, steerableRun } from "../acp/handle.js";
import { openOwnedSession } from "../acp/lifecycle.js";
import { sessionSource } from "../acp/open.js";
import { ownOptions } from "../own-options.js";
import type { AcpSession } from "../acp/session.js";
import { HermesTurnError, runAborted, runTimedOut } from "../errors.js";
import { timeLeft, type RunLimits } from "../run-limits.js";
import { refuseUnsupportedSessionOptions } from "../supported-options.js";
import type { AgentSteerOptions } from "../types.js";
import { createDeferred, settledWithin } from "../timing.js";
import { hermesAccount } from "./account.js";
import { hermesRequestError, openHermesConversation, type HermesAgentInfo } from "./client.js";
import {
  checkHermesOptions,
  invalidHermesOptions,
  type CreateHermesSessionOptions,
  type HermesSession,
  type HermesTurnOptions,
} from "./options.js";
import type { HermesPrompts } from "./prompts.js";
import { newRun, type HermesSessionState, type Run } from "./run.js";
import { createHermesRuntime, type HermesRuntime, type HermesSessionContext } from "./runtime.js";

/** Opening may start the gateway, which can take most of a minute. */
const OPEN_TIMEOUT_MS = 90_000;

const NO_TOOLS = "No tools available.";
const MAX_IMAGES = 10;
/** How long an isolated run's `/tools` check may take. */
const TOOLS_CHECK_MS = 30_000;

export type * from "./options.js";
export { HERMES_INTERRUPT_GRACE_MS, HERMES_REPLY_QUIET_MS } from "./runtime.js";

export async function createHermesSession(given: CreateHermesSessionOptions): Promise<HermesSession> {
  refuseUnsupportedSessionOptions("hermes", given);
  const options = ownOptions(given);
  checkHermesOptions(options);
  const { signal, profile, spawnFn, exec, env } = options;
  const account = hermesAccount({ env, profile, spawnFn, exec });
  const source = sessionSource(options, () =>
    invalidHermesOptions("A Hermes session cannot both resume and fork a session"),
  );
  return openOwnedSession<HermesAgentInfo, HermesSession>({
    options,
    label: "Hermes",
    provider: "hermes",
    source,
    registry: account.registry,
    key: account.key,
    connect: ({ cwd, executablePath }) =>
      account.start({ cwd, executablePath, signal, yolo: options.dangerouslySkipPermissions }),
    open: (started, place) => openSession({ options, source, place, started }),
    removal: {
      while: account.removesWhile,
      remove: (sessionId, { executablePath }) => account.remove(sessionId, { executablePath }),
    },
  });
}

/** Refuses a profile that offers tools for an isolated run: one the gateway
 * runs can't be called back. `/tools` lists them. */
async function assertToolFree(
  state: HermesSessionState,
  prompts: HermesPrompts,
  session: AcpSession<Run>,
  profile: string | undefined,
): Promise<void> {
  const { sessionId } = state;
  const listing = newRun("turn", {});
  const listed = session.start(listing, {}, async () => prompts.send(listing, [{ type: "text", text: "/tools" }]));
  const deadline = setTimeout(
    () =>
      session.interrupt(
        listing,
        new HermesTurnError(`Hermes did not list the isolated run's tools within ${TOOLS_CHECK_MS}ms`, {
          code: "timeout",
          sessionId,
        }),
      ),
    TOOLS_CHECK_MS,
  );
  deadline.unref?.();
  let tools: string;
  try {
    tools = (await listed).text.trim();
  } catch (error) {
    throw hermesRequestError(error, "Hermes could not list the isolated run's tools", { phase: "open", sessionId });
  } finally {
    clearTimeout(deadline);
  }
  if (tools === NO_TOOLS) return;
  throw new HermesTurnError(
    `Hermes profile "${profile}" offers tools, so an isolated run is not possible on it: ${tools.split("\n")[0] ?? ""}`,
    { kind: "unsupported", code: "isolated_unsupported", sessionId },
  );
}

/** Refuse images that Hermes doesn't take. */
function checkImages({ imagePaths = [] }: HermesTurnOptions): void {
  if (imagePaths.length > MAX_IMAGES)
    throw invalidHermesOptions(`Hermes takes at most ${MAX_IMAGES} images per prompt`, "too_many_images");
  const bmp = imagePaths.find((path) => path.toLowerCase().endsWith(".bmp"));
  if (bmp) throw invalidHermesOptions(`Hermes takes png, jpeg and webp images, not ${bmp}`, "unsupported_image");
}

async function openSession(context: HermesSessionContext): Promise<HermesSession> {
  const runtime = createHermesRuntime(context);
  await openConversation(context, runtime);
  return hermesSession(context, runtime);
}

/** Have Hermes open the session's conversation, with its settings. */
async function openConversation(context: HermesSessionContext, runtime: HermesRuntime): Promise<void> {
  const {
    options,
    source,
    started: { agent },
    place: { cwd },
  } = context;
  const { state, session, settings, acpSettings, prompts } = runtime;
  await session.open(
    (client) =>
      openHermesConversation(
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
          // Approvals asked while the settings apply (a model-switch warning) still
          // go to the session's callback.
          await settings.open({
            model: options.model,
            effort: options.effort,
            serviceTier: options.serviceTier,
            mode: options.mode ?? (options.dangerouslySkipPermissions ? "dont_ask" : undefined),
          });
        } catch (error) {
          throw hermesRequestError(error, "Hermes could not apply the session's settings", {
            phase: "open",
            sessionId: state.sessionId,
          });
        } finally {
          state.settingUp = false;
        }
        if (options.isolated) await assertToolFree(state, prompts, session, options.profile);
      },
    },
  );
}

/** The session as the host drives it. */
function hermesSession(
  { options, started: { agent }, place: { cwd } }: HermesSessionContext,
  runtime: HermesRuntime,
): HermesSession {
  const { state, session, settings, prompts } = runtime;

  /** Let output the gateway started on its own finish first. The turn's signal
   * and timeout still apply, and leave the continuation alone. */
  const continuationOver = async (continuation: Run, limits: RunLimits): Promise<void> => {
    await settledWithin(continuation.ended, timeLeft(limits), limits.signal);
    if (limits.signal?.aborted) throw runAborted("hermes");
    if (timeLeft(limits) === 0) throw runTimedOut("hermes", limits.timeoutMs);
  };

  const { handle, compaction } = createAcpHandle<Run, HermesTurnOptions>({
    provider: "hermes",
    label: "Hermes",
    isolated: options.isolated === true,
    session,
    cwd,
    hostCwd: options.cwd,
    check: checkImages,
    obstacle: (limits) => (state.run?.kind === "continuation" ? continuationOver(state.run, limits) : undefined),
    newRun(kind, turn) {
      const run = newRun(kind, turn);
      if (state.lastContext) run.contextBefore = state.lastContext.used;
      return run;
    },
    settings: ({ model, mode, effort, serviceTier }, run) =>
      settings.startTurn({ model, mode, effort, serviceTier }, run),
    prompt: ({ prompt: text }) => ({
      text,
      capabilities: agent.capabilities,
      fail: (message, errorOptions) => new HermesTurnError(message, { ...errorOptions, sessionId: state.sessionId }),
    }),
    send(run, prompt) {
      if (run.kind === "compact") run.callbacks.onCompactionStart?.({ trigger: "manual" });
      // The callback may have stopped the turn.
      if (!run.over) prompts.send(run, prompt);
    },
  });

  return Object.assign(handle, {
    compact: compaction((focus, own) => {
      if (/^here\b/i.test(focus) || /(^|\s)--\S/.test(focus)) {
        throw invalidHermesOptions(
          "Compaction focus text can't start with `here` or hold a `--` word, which Hermes reads as options",
        );
      }
      return { ...own, prompt: focus ? `/compress ${focus}` : "/compress" };
    }),
    async steer({ prompt }: AgentSteerOptions) {
      const target = steerableRun(session, "Hermes", (run) => run.prompt !== undefined);
      const steer = target.steer ?? { text: "", sent: createDeferred<void>() };
      steer.text = steer.text ? `${steer.text}\n\n${prompt}` : prompt;
      target.steer = steer;
      void prompts.cancel(target);
      await steer.sent.promise;
    },
  });
}
