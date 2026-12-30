/**
 * The life of a session's settings and its turns' own. An agent saves them with
 * the conversation, so what a turn changed goes back when the turn ends: a
 * continuation or a resume would inherit it otherwise.
 */
import { TimeoutError } from "../errors.js";
import { settledWithin } from "../timing.js";

/** `wanted`, if anything it names is not in force. */
export function unlessInForce<Values extends object>(wanted: Values, now: Values): Values | undefined {
  const names = Object.keys(wanted) as Array<keyof Values>;
  return names.some((name) => wanted[name] !== undefined && wanted[name] !== now[name]) ? wanted : undefined;
}

/** Settings by name, as the agent takes them. An undefined one stays as it is. */
export type SettingValues<Values> = { [Name in keyof Values]?: string | undefined } & { model?: string | undefined };

/** One of the settings in `Values`. */
export interface AgentSetting<Values> {
  name: keyof Values;
  /** It says what the agent may do without asking, under this name of the
   * host's options. A turn can't change it while the value to put back is unknown. */
  grants?: string;
  /** Refuse a value before anything changes, where that can be told. */
  check?(value: string): void;
  /** Have the agent take a value, unless it has it. `wanted` is the whole change. */
  send(value: string, wanted: Values): Promise<unknown>;
  /** The value that undoes a change of `wanted` that failed: the one before it,
   * unless given. Undefined leaves it alone. */
  undo?(before: Values, wanted: Values): string | undefined;
}

/** What of a session's settings is a provider's own. */
export interface SettingsPolicy<Values extends SettingValues<Values>> {
  /** In the order the agent needs them changed: one can bring the values of another with it. */
  settings: ReadonlyArray<AgentSetting<Values>>;
  /** What is in force now. */
  held(): Values;
  /** What a turn runs with, given its own and the session's. Undefined changes nothing. */
  forTurn(own: Values, session: Values): Values | undefined;
  /** What goes back once a turn is over, or undefined for nothing. The
   * session's own, unless given. */
  afterTurn?(turn: { wanted: Values; before: Values }): Values | undefined;
}

/** What of a session its settings depend on. */
export interface SettingsOwner {
  /** Throws while another session has a turn running on the conversation, whose
   * settings these are too. */
  assertWritable(): void;
  /** The provider's error for a change that can't be made. */
  refusal(message: string, code: string): Error;
  /** What the agent has is no longer known: a request timed out and may still
   * land, or the old values would not go back. */
  lost(error: unknown): void;
}

/** How long a closing session waits for a turn's settings to go back. */
const RESTORE_MS = 10_000;

export interface SessionSettings<Values, Run> {
  /** Whose request the agent is answering right now, so that what it asks about
   * the change goes to them, whichever turn runs by then. The session's own are
   * those it opens with, and a turn's going back. */
  changingFor(): Run | "session" | undefined;
  /** An ended turn's settings are still going back. */
  restoring(): boolean;
  /** Apply the session's own settings as it opens. */
  open(own: Values): Promise<void>;
  /** Apply a turn's settings, once the last turn's are back and unless the turn is over by then. */
  startTurn(own: Values, run: Run): Promise<void>;
  /** Put back what the turn changed, once `ready` settles. */
  endTurn(ready?: Promise<unknown>): void;
  /** Settles, never rejecting, once a turn's settings are back or can't be
   * waited for, as the session closes. Answers whether the session's own are
   * known to be in force. */
  settle(): Promise<boolean>;
  /** Fires once `settle` has: nothing changes a setting any more. */
  readonly settled: AbortSignal;
}

/** Send every change, though one of them fails, and then reject with the first
 * failure. One that got no answer is the last: the agent takes no more. */
async function sendAll(changes: ReadonlyArray<() => Promise<unknown>>): Promise<void> {
  let failure: { error: unknown } | undefined;
  for (const send of changes) {
    try {
      await send();
    } catch (error) {
      failure ??= { error };
      if (error instanceof TimeoutError) break;
    }
  }
  if (failure) throw failure.error;
}

export function createSessionSettings<Values extends SettingValues<Values>, Run extends { readonly over: boolean }>(
  policy: SettingsPolicy<Values>,
  owner: SettingsOwner,
): SessionSettings<Values, Run> {
  /** What the agent chose when the session opened, for the model id "default". */
  let defaultModel: string | undefined;
  /** What the session runs with, which its turns return to. */
  let session = {} as Values;
  /** `refused`: the change failed, so what it had done is already back. */
  let turn: { wanted: Values; before: Values; refused: boolean } | undefined;
  let changingFor: Run | "session" | undefined;
  let restoring = 0;
  let known = true;
  const ended = new AbortController();
  /** Settles when nothing queued so far is left. Requests go one at a time. */
  let settled: Promise<unknown> = Promise.resolve();

  const lose = (error: unknown): void => {
    known = false;
    owner.lost(error);
  };

  const named = (own: Values): Values => (own.model === "default" ? { ...own, model: defaultModel } : own);

  /** What sends each setting that `values` names, in order. `sent` hears of each that went through. */
  const sending = (values: Values, sent: (setting: AgentSetting<Values>) => void): Array<() => Promise<unknown>> =>
    policy.settings.flatMap((setting) => {
      const value = values[setting.name];
      return value === undefined
        ? []
        : [
            async () => {
              await setting.send(value, values);
              sent(setting);
            },
          ];
    });

  /** What undoes `wanted`, whatever of it the agent has taken. */
  const undoing = (
    before: Values,
    wanted: Values,
    sent: (setting: AgentSetting<Values>) => void,
  ): Array<() => Promise<unknown>> =>
    policy.settings.map((setting) => async () => {
      // Asked in turn: what can go back may follow from what just did.
      const value = setting.undo ? setting.undo(before, wanted) : before[setting.name];
      if (value === undefined) return;
      await setting.send(value, before);
      sent(setting);
    });

  /** Watches the settings that say what the agent may do, over a change of
   * several: a later one can bring another value of an earlier one with it.
   * One that isn't sent has to stay as `expected`. */
  const watchGrants = (
    expected = policy.held(),
  ): { sent: (setting: AgentSetting<Values>) => void; assertKept: () => void } => {
    const granting = policy.settings.filter(({ grants }) => grants !== undefined);
    const meant = { ...expected };
    return {
      // As the agent reports it, which can be under another name than it was sent.
      sent({ name, grants }) {
        if (grants !== undefined) meant[name] = policy.held()[name];
      },
      assertKept() {
        const now = policy.held();
        for (const { name, grants } of granting) {
          if (meant[name] === undefined || now[name] === undefined || now[name] === meant[name]) continue;
          throw new Error(
            `The agent changed the ${grants} from "${meant[name]}" to "${now[name]}" along with another setting`,
          );
        }
      },
    };
  };

  const goingBack = (last: { wanted: Values; before: Values }): Values | undefined => {
    if (policy.afterTurn) return policy.afterTurn(last);
    const back = { ...session };
    // The agent may have said only after the session opened what it had in
    // force: then that is what the turn found, and what goes back.
    for (const { name } of policy.settings) if (last.wanted[name] !== undefined) back[name] ??= last.before[name];
    return unlessInForce(back, policy.held());
  };

  const changeFor = async (whose: Run | "session", work: () => Promise<void>): Promise<void> => {
    changingFor = whose;
    try {
      await work();
    } finally {
      changingFor = undefined;
    }
  };

  const undo = async (before: Values, wanted: Values): Promise<void> => {
    const grants = watchGrants(before);
    await sendAll(undoing(before, wanted, grants.sent));
    grants.assertKept();
  };

  /** Make a change that holds as a whole or not at all, unless its turn ends first. */
  const apply = async (wanted: Values, whose: Run | "session"): Promise<void> => {
    for (const { name, check } of policy.settings) {
      const value = wanted[name];
      if (value !== undefined) check?.(value);
    }
    const before = policy.held();
    await changeFor(whose, async () => {
      try {
        const grants = watchGrants();
        for (const send of sending(wanted, grants.sent)) {
          if (whose !== "session" && whose.over) break;
          await send();
        }
        // For a turn that has ended too: what a change brought with it isn't
        // among what the turn asked for, so ending the turn doesn't undo it.
        grants.assertKept();
      } catch (error) {
        if (error instanceof TimeoutError) lose(error);
        else await changeFor("session", () => undo(before, wanted)).catch(lose);
        throw error;
      }
    });
  };

  /** Put a turn's settings back. Each that goes back stays so, whatever becomes
   * of the others: the turn's may let the agent do more than the session's. */
  const restore = (back: Values): Promise<void> =>
    changeFor("session", async () => {
      const grants = watchGrants();
      await sendAll(sending(back, grants.sent));
      grants.assertKept();
    });

  return {
    settled: ended.signal,
    changingFor: () => changingFor,
    restoring: () => restoring > 0,
    async open(own) {
      defaultModel = policy.held().model;
      const wanted = unlessInForce(named(own), policy.held());
      if (wanted) {
        owner.assertWritable();
        await apply(wanted, "session");
      }
      session = policy.held();
    },
    async startTurn(own, run) {
      await settled;
      if (run.over) return;
      const wanted = policy.forTurn(named(own), session);
      if (!wanted) return;
      const now = policy.held();
      for (const { name, grants } of policy.settings) {
        if (!grants || wanted[name] === undefined || now[name] !== undefined) continue;
        throw owner.refusal(
          `A turn's ${grants} can't be put back while the agent doesn't say which one is in force: set the session's \`${grants}\``,
          "override_unrestorable",
        );
      }
      // Noted first: the turn may end while its settings are still being applied.
      const noted = { wanted, before: now, refused: false };
      turn = noted;
      const applied = apply(wanted, run).catch((error: unknown) => {
        // A request that got no answer undid nothing: what went through still goes back.
        noted.refused = !(error instanceof TimeoutError);
        throw error;
      });
      settled = applied.catch(() => {});
      await applied;
    },
    endTurn(ready = Promise.resolve()) {
      if (!turn) return;
      const last = turn;
      turn = undefined;
      if (last.refused || (changingFor === undefined && !goingBack(last))) return;
      restoring += 1;
      settled = settled
        .then(async () => {
          await ready;
          // The turn may have ended before the agent answered its change.
          const back = last.refused ? undefined : goingBack(last);
          if (back) await restore(back);
        })
        .catch(lose)
        .finally(() => {
          restoring -= 1;
        });
    },
    async settle() {
      await settledWithin(settled, RESTORE_MS);
      if (restoring > 0) lose(new TimeoutError(`A turn's settings did not go back within ${RESTORE_MS}ms`));
      ended.abort();
      return known && restoring === 0;
    },
  };
}
