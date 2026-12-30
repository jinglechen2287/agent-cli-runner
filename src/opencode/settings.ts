/** An OpenCode session's model, effort and mode. */
import type { AcpSession } from "../acp/session.js";
import { unlessInForce, type SessionSettings } from "../acp/session-settings.js";
import { assertOffered, type AcpSettings } from "../acp/settings.js";
import { invalidOpencodeOptions } from "./options.js";
import type { Run } from "./run.js";

export interface OpencodeSettingsChange {
  mode?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  /** The session's effort, on a turn that names none: left out on a model that lacks it. */
  inheritedEffort?: string | undefined;
}

export type OpencodeSettings = SessionSettings<OpencodeSettingsChange, Run>;

export function createOpencodeSettings(
  session: Pick<AcpSession<Run>, "keepSettings">,
  settings: AcpSettings,
): OpencodeSettings {
  const held = (): OpencodeSettingsChange => ({
    mode: settings.current("mode"),
    model: settings.current("model"),
    effort: settings.current("thought_level"),
  });

  const change = async (name: string, category: string, value: string): Promise<void> => {
    if (value === settings.current(category)) return;
    assertOffered(invalidOpencodeOptions, name, value, settings.offered(category));
    await settings.change(category, value);
  };

  return session.keepSettings<OpencodeSettingsChange>({
    // A mode can bring its own model, and a model its own efforts. What was in
    // force goes back though the change didn't name it: a model switch can
    // reset the effort.
    settings: [
      { name: "mode", grants: "mode", send: (value) => change("mode", "mode", value) },
      { name: "model", send: (value) => change("model", "model", value) },
      { name: "effort", send: (value) => change("effort", "thought_level", value) },
      {
        name: "inheritedEffort",
        send: async (value) =>
          settings.offered("thought_level").includes(value) && settings.change("thought_level", value),
      },
    ],
    held,
    forTurn(own, ofSession) {
      const mode = own.mode ?? ofSession.mode;
      const model = own.model ?? ofSession.model;
      const effort = own.effort ?? ofSession.effort;
      if (!unlessInForce({ mode, model, effort }, held())) return undefined;
      return {
        mode,
        model,
        ...(own.effort === undefined ? { inheritedEffort: ofSession.effort } : { effort: own.effort }),
      };
    },
  });
}
