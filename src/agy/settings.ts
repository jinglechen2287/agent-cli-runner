/** An agy session's model, thinking level and mode. */
import { isOptionOf } from "../acp/config.js";
import type { AcpSession } from "../acp/session.js";
import { unlessInForce, type SessionSettings } from "../acp/session-settings.js";
import { assertOffered, createAcpSettings, type AcpValueTaken } from "../acp/settings.js";
import { isRecord } from "../internal.js";
import type { JsonRpcClient } from "../jsonrpc-process.js";
import { invalidAgyOptions } from "./options.js";
import type { Run } from "./run.js";

export interface AgySettingsChange {
  model?: string | undefined;
  effort?: string | undefined;
  mode?: string | undefined;
}

export interface AgySettings extends SessionSettings<AgySettingsChange, Run> {
  /** The model in use, under the id it was asked for by. */
  model(): string | undefined;
  reportOptions(configOptions: unknown): void;
  /** Take in the `modes` agy answers with as a session opens. */
  reportModes(modes: unknown): void;
  reportMode(mode: unknown): void;
}

export interface AgySettingsOptions {
  client: JsonRpcClient;
  session: Pick<AcpSession<Run>, "state" | "keepSettings">;
}

const isFamilyOf = (family: string, model: string): boolean => model.startsWith(`${family}-`);

/** Whether agy has a value once it reports `now`. For a legacy model id, which
 * names a family and a level and isn't listed, it may report the family. */
export const agyTook: AcpValueTaken = (value, now, option) =>
  now === value ||
  (isOptionOf(option, "model") && !option.values.some((listed) => listed.value === value) && isFamilyOf(now, value));

export function createAgySettings({ client, session }: AgySettingsOptions): AgySettings {
  const sessionId = (): string => session.state.sessionId;
  /** Values as they were sent, by option id. */
  const sent = new Map<string, string>();
  let currentMode: string | undefined;
  /** How often agy has said by itself which mode it is in. */
  let modeReports = 0;
  let modes: string[] = [];
  const settings = createAcpSettings(client, sessionId, { taken: agyTook, onReport: reported });

  const currentModel = (): string | undefined => {
    const option = settings.option("model");
    return sent.get(option?.id ?? "model") ?? option?.currentValue;
  };

  /** Bring what is kept here in line with the options agy last reported. */
  function reported(): void {
    // The sent value stands only while agy still reports it, or its family.
    for (const [id, value] of sent) {
      const option = settings.option(id);
      if (option?.currentValue && !agyTook(value, option.currentValue, option)) sent.delete(id);
    }
    const mode = settings.option("mode");
    if (mode?.currentValue) currentMode = mode.currentValue;
    if (mode && modes.length === 0) modes = settings.offered("mode");
  }

  const set = async (category: string, value: string): Promise<void> => {
    const option = settings.option(category);
    if (!option) throw invalidAgyOptions(`agy offers no ${category} to set to "${value}"`, `${category}_unavailable`);
    await settings.set(option, value);
    sent.set(option.id, value);
  };

  const checkMode = (mode: string): void => {
    if (modes.length > 0) assertOffered(invalidAgyOptions, "mode", mode, modes);
  };

  const applyMode = async (mode: string): Promise<void> => {
    if (mode === currentMode) return;
    if (settings.option("mode")) {
      await set("mode", mode);
      return;
    }
    const before = modeReports;
    await client.request("session/set_mode", { sessionId: sessionId(), modeId: mode });
    // The answer has no mode in it. agy may have reported one since it was asked.
    if (modeReports !== before && currentMode !== mode)
      throw new Error(`agy was asked for the mode "${mode}" and has "${currentMode}"`);
    currentMode = mode;
  };

  const checkModel = (model: string): void => {
    const listed = settings.offered("model");
    if (!listed.some((family) => isFamilyOf(family, model))) assertOffered(invalidAgyOptions, "model", model, listed);
  };

  const applyModel = async (model: string): Promise<void> => {
    if (model !== currentModel()) await set("model", model);
  };

  const applyEffort = async (effort: string): Promise<void> => {
    if (!settings.option("thought_level")) return;
    assertOffered(invalidAgyOptions, "effort", effort, settings.offered("thought_level"));
    if (effort !== settings.current("thought_level")) await set("thought_level", effort);
  };

  const held = (): AgySettingsChange => ({
    mode: currentMode,
    model: currentModel(),
    effort: settings.current("thought_level"),
  });

  const lifecycle = session.keepSettings<AgySettingsChange>({
    settings: [
      { name: "mode", grants: "mode", check: checkMode, send: applyMode },
      { name: "model", check: checkModel, send: applyModel },
      {
        // The levels follow from the model.
        name: "effort",
        send: applyEffort,
        undo: ({ effort }) =>
          effort !== undefined && settings.offered("thought_level").includes(effort) ? effort : undefined,
      },
    ],
    held,
    forTurn: (own, ofSession) =>
      unlessInForce(
        {
          mode: own.mode ?? ofSession.mode,
          model: own.model ?? ofSession.model,
          // The session's effort may not exist on another model.
          effort:
            own.effort ?? (own.model === undefined || own.model === ofSession.model ? ofSession.effort : undefined),
        },
        held(),
      ),
  });

  return {
    ...lifecycle,
    model: currentModel,
    reportOptions: settings.report,
    reportModes(value) {
      if (!isRecord(value)) return;
      if (typeof value.currentModeId === "string") currentMode = value.currentModeId;
      if (Array.isArray(value.availableModes)) {
        modes = value.availableModes.filter(isRecord).flatMap((mode) => (typeof mode.id === "string" ? [mode.id] : []));
      }
    },
    reportMode(mode) {
      if (typeof mode !== "string") return;
      currentMode = mode;
      modeReports += 1;
    },
  };
}
