/** A Hermes session's model, effort, service tier and edit mode. */
import type { AcpSession } from "../acp/session.js";
import type { SessionSettings } from "../acp/session-settings.js";
import { assertOffered, type AcpSettings } from "../acp/settings.js";
import type { JsonRpcClient } from "../jsonrpc-process.js";
import { invalidHermesOptions, type HermesMode } from "./options.js";
import type { Run } from "./run.js";

/** A model switch may wait on the host to answer Hermes's warning card. */
const MODEL_SWITCH_TIMEOUT_MS = 5 * 60_000;

/** Hermes's modes and the edit policy each sets. */
const MODE_POLICIES: Readonly<Record<HermesMode, string>> = {
  default: "ask",
  accept_edits: "workspace_session",
  dont_ask: "session",
};
const policyOf = (mode: string): string | undefined =>
  Object.hasOwn(MODE_POLICIES, mode) ? MODE_POLICIES[mode as HermesMode] : undefined;

/** Hermes offers this effort only while the session follows its profile's. */
export const INHERITED_EFFORT = "default";

export interface HermesSettingsChange {
  model?: string | undefined;
  effort?: string | undefined;
  serviceTier?: string | undefined;
  mode?: HermesMode | undefined;
}

/** The settings as Hermes holds them: `policy` is what a mode sets. */
interface Held {
  model?: string | undefined;
  effort?: string | undefined;
  serviceTier?: string | undefined;
  policy?: string | undefined;
}

export type HermesSettings = SessionSettings<HermesSettingsChange, Run>;

export interface HermesSettingsOptions {
  client: JsonRpcClient;
  session: Pick<AcpSession<Run>, "state" | "keepSettings">;
  settings: AcpSettings;
  /** The effort the session was opened with, if it named one. */
  effort: string | undefined;
  /** The session took up or copied a conversation, which may have settings of its own. */
  continued: boolean;
  /** A model or effort change makes Hermes rebuild the session's agent,
   * whose token counts start again from zero. */
  agentRebuilt: () => void;
}

export function createHermesSettings(options: HermesSettingsOptions): HermesSettings {
  const { client, session, settings, agentRebuilt } = options;
  /** The effort that puts back the one before a change. Hermes reports the
   * effort in force, also when the session follows its profile, and setting
   * that value would pin it. Undefined on an open session that continues a
   * conversation without naming an effort: that may have pinned one, unknown. */
  let effortBack: string | undefined;

  const held = (): Held => ({
    model: settings.current("model"),
    effort: settings.current("thought_level"),
    serviceTier: settings.current("service_tier"),
    policy: settings.current("mode"),
  });

  const switchModel = async (model: string): Promise<void> => {
    const option = settings.option("model");
    if (option?.currentValue === model) return;
    // A listed model goes through the config option, whose answer carries the
    // options that follow it (such as a service tier); any other goes through
    // set_model, whose config_option_update arrives before its answer.
    if (option && settings.offered("model").includes(model)) await settings.set(option, model, MODEL_SWITCH_TIMEOUT_MS);
    else {
      await client.request(
        "session/set_model",
        { sessionId: session.state.sessionId, modelId: model },
        MODEL_SWITCH_TIMEOUT_MS,
      );
      // It may report the model under another name than it was asked by, but not the old one.
      const now = settings.current("model");
      if (now !== undefined && now === option?.currentValue)
        throw new Error(`Hermes was asked for the model "${model}" and still has "${now}"`);
    }
    // Only a switch Hermes made rebuilds its agent: a declined one keeps the counts.
    agentRebuilt();
  };

  const setEffort = async (effort: string): Promise<void> => {
    if (await settings.change("thought_level", effort)) agentRebuilt();
  };

  const lifecycle = session.keepSettings<Held>({
    settings: [
      { name: "model", send: switchModel },
      {
        // The tiers follow from the model, and one that can't be had is refused
        // before an effort rebuilds the agent.
        name: "serviceTier",
        async send(tier) {
          assertOffered(invalidHermesOptions, "service tier", tier, settings.offered("service_tier"));
          await settings.change("service_tier", tier);
        },
        undo: ({ serviceTier }) =>
          serviceTier !== undefined && settings.offered("service_tier").includes(serviceTier) ? serviceTier : undefined,
      },
      {
        name: "policy",
        grants: "mode",
        check(policy) {
          if (settings.offered("mode").includes(policy)) return;
          throw invalidHermesOptions(`This Hermes does not offer the edit policy "${policy}"`, "mode_unavailable");
        },
        send: (policy) => settings.change("mode", policy),
      },
      {
        name: "effort",
        check(effort) {
          if (effort !== INHERITED_EFFORT)
            assertOffered(invalidHermesOptions, "effort", effort, settings.offered("thought_level"));
        },
        send: setEffort,
        undo(before, wanted) {
          const moved = wanted.effort !== undefined && settings.current("thought_level") !== before.effort;
          const known =
            effortBack !== undefined &&
            (effortBack === INHERITED_EFFORT || settings.offered("thought_level").includes(effortBack));
          return moved && known ? effortBack : undefined;
        },
      },
    ],
    held,
    // Only what the turn names, since setting an effort rebuilds Hermes's agent.
    forTurn(own) {
      if (Object.values(own).every((value) => value === undefined)) return undefined;
      // Asked once the last turn's settings are back, since a tier comes and goes with the model.
      if (own.effort !== undefined && effortBack === undefined) {
        throw invalidHermesOptions(
          "A turn's effort can't be put back on a resumed or forked session that doesn't name its own: set the session's `effort`",
          "override_unrestorable",
        );
      }
      if (own.serviceTier !== undefined && settings.current("service_tier") === undefined) {
        throw invalidHermesOptions(
          "A turn's service tier can't be put back on a session with no tier: set the session's `serviceTier`",
          "override_unrestorable",
        );
      }
      return own;
    },
    // To what it was just before the turn, a `/model` switch made since the
    // session opened included.
    afterTurn({ wanted, before }) {
      const moved = (key: keyof Held): boolean => wanted[key] !== undefined && wanted[key] !== before[key];
      if (!(["model", "policy", "effort", "serviceTier"] as const).some(moved)) return undefined;
      return {
        model: moved("model") ? before.model : undefined,
        policy: moved("policy") ? before.policy : undefined,
        effort: moved("effort") ? effortBack : undefined,
        // A model switch can drop the tier with it: it goes back with the model.
        serviceTier: moved("serviceTier") || moved("model") ? before.serviceTier : undefined,
      };
    },
  });

  /** A change as Hermes takes it, checking that the mode is one there is. */
  const asHeld = ({ mode, ...change }: HermesSettingsChange): Held => {
    if (mode === undefined) return change;
    const policy = policyOf(mode);
    if (policy === undefined) {
      throw invalidHermesOptions(
        `Hermes mode "${mode}" is not one of ${Object.keys(MODE_POLICIES).join(", ")}`,
        "mode_unavailable",
      );
    }
    return { ...change, policy };
  };

  return {
    ...lifecycle,
    async open(own) {
      // The reset value is on offer only while the session follows its profile.
      effortBack = settings.offered("thought_level").includes(INHERITED_EFFORT)
        ? INHERITED_EFFORT
        : settings.current("thought_level");
      await lifecycle.open(asHeld(own));
      effortBack = options.effort ?? (options.continued ? undefined : INHERITED_EFFORT);
    },
    startTurn: async (own, run) => lifecycle.startTurn(asHeld(own), run),
  };
}
