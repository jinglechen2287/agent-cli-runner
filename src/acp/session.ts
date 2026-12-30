/**
 * The life of an ACP session, which agy, OpenCode, Hermes and Grok share:
 * opening, taking in what the process says, and closing, whether the host asks
 * for it, the session gives up on its process, or the process exits by itself.
 * Its runs are in runs.ts. What a provider stops, deletes and says at each of
 * those is its own.
 */
import { BACKLOG_LIMITS, createBacklog, type BacklogLimits } from "../backlog.js";
import { UnsupportedServerRequestError } from "../errors.js";
import { errorMessage, isRecord } from "../internal.js";
import type { JsonRpcClient, JsonRpcServerRequest, JsonRpcServerRequestHandler } from "../jsonrpc-process.js";
import type { AgentProvider } from "../providers.js";
import { createSessionLife } from "../session-life.js";
import type { SessionConversation } from "./conversation.js";
import { readAcpUpdate, type AcpUpdate } from "./items.js";
import type { OpenedAcpSession, OpeningClient, SessionSource } from "./open.js";
import type { AcpRun, OwnBeside } from "./run.js";
import {
  createAcpRuns,
  newSessionState,
  type AcpRunParts,
  type AcpRuns,
  type AcpSessionState,
  type RequestClose,
} from "./runs.js";
import {
  createSessionSettings,
  type SessionSettings,
  type SettingsPolicy,
  type SettingValues,
} from "./session-settings.js";

/** How a session came to close. */
export interface SessionClosing<Run> {
  /** The run the close cut short. */
  run: Run | undefined;
  /** The host asked for it, rather than the session giving up on its process. */
  byHost: boolean;
  /** Stop listening to the process, for a session that leaves it running. */
  detach: () => void;
}

export interface AcpSessionOptions<Own extends object> {
  provider: AgentProvider;
  /** Names the agent in errors, e.g. "OpenCode". */
  label: string;
  client: JsonRpcClient;
  source: SessionSource;
  /** What else the parts of the session share. */
  own: OwnBeside<AcpSessionState<AcpRun>, Own>;
  /** The session's hold on its conversation, where sessions are kept track of. */
  conversation?: SessionConversation;
  /** How long a cancelled prompt may take to answer before the process is stopped. */
  interruptGraceMs: number;
  /** The provider's typed error for a failure while the session runs. */
  toError: (error: unknown, sessionId: string) => Error;
  /** The provider's error for something the runner itself decided. */
  fail: (
    message: string,
    options: { kind?: "unsupported" | "invalid_request"; code: string },
    sessionId: string,
  ) => Error;
  diagnose: (message: string) => void;
  trailingOutputMs?: number | undefined;
  /** For tests, which can't send as much as is usually held until the session's id is known. */
  earlyLimits?: BacklogLimits;
}

/** What a provider does at each point of a session's life. */
export interface AcpSessionHandlers<Run extends AcpRun> extends AcpRunParts<Run> {
  /** One `session/update` of this session, and the `fields` it was read from. */
  update: (update: AcpUpdate, fields: Record<string, unknown>) => void;
  /** Any other notification. */
  notification?: (method: string, params: Record<string, unknown>) => void;
  /** Answer a permission request. */
  askPermission?: (params: Record<string, unknown>, request: JsonRpcServerRequest) => unknown;
  /** Answer whatever the agent asks, where that is more than permission. */
  request?: JsonRpcServerRequestHandler;
  /** What the run fails with when the process exits, if not `exit` itself. */
  exitOutcome?: (run: Run, exit: Error) => Error;
  shutdown: SessionShutdown<Run>;
}

/** What a provider does as its session closes, in the order it is asked. Each
 * step is taken though one before it failed.
 *
 * 1. `stopReporting`
 * 2. The run under way ends, as `RunEnding` in runs.ts says.
 * 3. `stopWork`
 * 4. A turn's settings go back.
 * 5. `putAway` */
export interface SessionShutdown<Run extends AcpRun> {
  /** Stop what reports beside the run, and tell the host so while the run can still hear it. */
  stopReporting?: () => void;
  /** Have the agent stop what it would go on with. Its settings can't go back before. */
  stopWork?: (closing: SessionClosing<Run>) => Promise<void>;
  /** Stop the process, and delete what the session made for itself. */
  putAway: (
    closing: SessionClosing<Run> & {
      /** The session's own settings are known to be in force. */
      settingsKnown: boolean;
    },
  ) => Promise<void>;
}

/** What every part of a session reads. Only this module and runs.ts write the shared part. */
export type AcpState<Run extends AcpRun, Own extends object = object> = Readonly<AcpSessionState<Run>> & Own;

export interface AcpSession<Run extends AcpRun, Own extends object = object> extends AcpRuns<Run> {
  readonly state: AcpState<Run, Own>;
  /** Have the agent open the conversation with `connect`. `snapshot` takes in
   * what it answered of its state, in its place among the updates that came
   * meanwhile, and `ready` does what else the session needs. Rejects with
   * whatever ended the process meanwhile, even when it exits just after its last answer. */
  open(
    connect: (client: OpeningClient) => Promise<OpenedAcpSession>,
    then?: { snapshot?: (opened: Record<string, unknown>) => void; ready?: () => Promise<void> },
  ): Promise<void>;
  requestClose: RequestClose;
  /** Have the session look after its settings: a turn's own go back as it ends,
   * and before the session closes. Called once, while its parts are built. */
  keepSettings<Values extends SettingValues<Values>>(policy: SettingsPolicy<Values>): SessionSettings<Values, Run>;
  /** Refuse an isolated run the tool it reached for. */
  refuseTool(): void;
  /** The error for a compaction the agent has no command for. */
  noCompactCommand(): Error;
  close(): Promise<void>;
  onClose(handler: (error: Error) => void): () => void;
}

/** A session on a process that has started. `build` makes the provider's parts,
 * which use the session and one another, and the `handlers` that take in what the
 * process says. Nothing reaches those before `build` has returned. */
export function createAcpSession<
  Run extends AcpRun,
  Own extends object,
  Built extends { handlers: AcpSessionHandlers<Run> },
>(
  options: AcpSessionOptions<Own>,
  build: (session: AcpSession<Run, Own>) => Built,
): Omit<Built, "handlers"> & { session: AcpSession<Run, Own> } {
  const { label, client, source, conversation, earlyLimits = BACKLOG_LIMITS } = options;
  const own: Own = options.own;
  const state = Object.assign(newSessionState<Run>(source.kind === "resume" ? source.sessionId : ""), own);
  const toError = (error: unknown): Error => options.toError(error, state.sessionId);
  const fail = (message: string, given: { kind?: "unsupported" | "invalid_request"; code: string }): Error =>
    options.fail(message, given, state.sessionId);
  const closedError = (): Error => fail(`${label} session closed`, { code: "session_closed" });
  const subscriptions: Array<() => void> = [];
  let handlers: AcpSessionHandlers<Run> | undefined;
  /** What the process said of any session before this one's id was known. One
   * that is kept for several may still speak of the last. Past the limits the
   * oldest is let go, and the open goes on: an agent may replay a long history as
   * it copies a session, and what counts of an update this early, such as the
   * settings or the commands, is only the last word on it. */
  const early = createBacklog<{ sessionId: unknown; update: Record<string, unknown>; answered: boolean }>({
    ...earlyLimits,
    dropOldest: true,
  });
  /** The agent has answered the request that opens the session. */
  let answered = false;
  let settings: Pick<SessionSettings<never, Run>, "restoring" | "endTurn" | "settle"> | undefined;

  const handled = (): AcpSessionHandlers<Run> => {
    if (!handlers) throw new Error(`${label} session used while its parts were being built`);
    return handlers;
  };

  const detach = (): void => {
    for (const stop of subscriptions.splice(0)) stop();
  };

  /** Do one part of closing. Its failure is only told of: the rest has to be done all the same. */
  const attempt = async <T>(work: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (failure) {
      options.diagnose(`${label} session close failed: ${errorMessage(failure)}`);
      return undefined;
    }
  };

  /** End everything the session has under way. */
  const cut = (error: Error): void => {
    // At once, up to where it waits, which this never does.
    void attempt(() => handled().shutdown.stopReporting?.());
    if (state.run) runs.finish(state.run, { error });
  };

  /** What the run under way ends with when the process exits. */
  const cutByExit = (run: Run, exit: Error): Error => handled().exitOutcome?.(run, exit) ?? run.interruption ?? exit;

  const life = createSessionLife({
    name: `${label} session`,
    // While a turn's settings go back too: they are the conversation's.
    busy: () => state.phase === "opening" || runs.busy() || settings?.restoring() === true,
    async shut({ reason, byHost }) {
      state.phase = "closed";
      const { run } = state;
      // A run already being stopped keeps the reason it was stopped for.
      const runError = byHost ? (run?.interruption ?? reason) : reason;
      cut(run && state.exited ? cutByExit(run, reason) : runError);
      const how = { run, byHost, detach };
      await attempt(() => handled().shutdown.stopWork?.(how));
      // A turn's settings go back first, so a resume starts from the session's own.
      const settingsKnown = (await settings?.settle()) ?? true;
      await attempt(() => handled().shutdown.putAway({ ...how, settingsKnown }));
      // Held until now, so nothing copies or deletes a session still being put away.
      conversation?.letGo();
    },
  });
  conversation?.serve(life.handle);

  const requestClose: RequestClose = (reason = closedError()) => {
    if (life.closed) return;
    if (state.phase !== "opening") {
      void life.close(reason);
      return;
    }
    // The open fails with the process, and what called it cleans up.
    life.because(reason);
    cut(reason);
    client.close();
  };

  const runs = createAcpRuns<Run>({
    ...options,
    toError,
    state,
    parts: handled,
    requestClose,
    assertOpen: life.assertFree,
    restoreSettings: (run) => settings?.endTurn(handled().ending?.readyToRestore?.(run)),
  });

  const exited = (error: Error): void => {
    state.exited = true;
    const exit = toError(error);
    life.because(exit);
    if (state.phase === "opening") cut(state.run ? cutByExit(state.run, exit) : exit);
    else void life.close(exit);
    life.tell(exit);
  };

  /** Take in what the process says from here on. */
  const listen = (given: AcpSessionHandlers<Run>): void => {
    subscriptions.push(
      client.onNotification((method, params) => {
        if (!isRecord(params)) return;
        if (method !== "session/update") {
          given.notification?.(method, params);
        } else if (isRecord(params.update)) {
          const { sessionId, update } = params;
          if (state.sessionId) {
            if (sessionId === state.sessionId) given.update(readAcpUpdate(state.sessionId, update), update);
            return;
          }
          early.add({ sessionId, update, answered });
        }
      }),
      client.onServerRequest(
        given.request ??
          ((request) => {
            if (request.method !== "session/request_permission" || !given.askPermission)
              throw new UnsupportedServerRequestError(request.method);
            return given.askPermission(isRecord(request.params) ? request.params : {}, request);
          }),
      ),
      client.onStderr((chunk) => {
        const { run } = state;
        if (run) run.callbacks.onStderr?.(chunk);
      }),
      client.onClose(exited),
    );
  };

  const session: AcpSession<Run, Own> = {
    ...runs,
    state,

    async open(connect, { snapshot, ready } = {}) {
      try {
        const { sessionId, opened } = await connect({
          request: (method, params, timeoutMs) =>
            client.request(method, params, timeoutMs, () => {
              answered = true;
            }),
        });
        state.sessionId = sessionId;
        conversation?.opened(sessionId);
        const updates = early.takeAll().filter((entry) => entry.sessionId === sessionId);
        const replay = (after: boolean): void => {
          for (const entry of updates)
            if (entry.answered === after) handled().update(readAcpUpdate(sessionId, entry.update), entry.update);
        };
        // In the order they came: what the agent said right behind its answer is newer.
        replay(false);
        snapshot?.(opened);
        replay(true);
        await ready?.();
        // It may have exited just after its last answer.
        if (life.told) throw life.told;
      } catch (error) {
        throw life.told ?? error;
      }
      state.phase = "open";
    },

    requestClose,
    refuseTool: () => runs.refuse(fail(`The isolated ${label} run tried to use a tool`, { code: "tool_used" })),
    noCompactCommand: () =>
      fail(`This ${label} session offers no /compact command`, { kind: "unsupported", code: "compaction_unsupported" }),
    keepSettings<Values extends SettingValues<Values>>(policy: SettingsPolicy<Values>) {
      // The first ones would no longer go back.
      if (settings) throw new Error(`${label} session already keeps its settings`);
      const kept = createSessionSettings<Values, Run>(policy, {
        assertWritable: () => conversation?.assertFree(),
        refusal: (message, code) => fail(message, { kind: "invalid_request", code }),
        // The process is no use to another turn.
        lost(cause) {
          const error = toError(cause);
          if (state.phase !== "opening") options.diagnose(error.message);
          requestClose(error);
        },
      });
      settings = kept;
      return kept;
    },
    close: () => life.close(closedError(), { byHost: true }),
    onClose: life.onClose,
  };

  const { handlers: built, ...parts } = build(session);
  handlers = built;
  listen(built);
  return { ...parts, session };
}
