/**
 * The settings an ACP agent keeps for a session (model, effort, mode): what it
 * last reported of them, and one change of one of them.
 */
import { isRecord } from "../internal.js";
import type { JsonRpcClient } from "../jsonrpc-process.js";
import { findOption, parseConfigOptions, type ConfigOption } from "./config.js";

export interface AcpSettings {
  /** The option of a category such as `model`, as last reported. */
  option(category: string): ConfigOption | undefined;
  current(category: string): string | undefined;
  /** The values the agent offers for a category. */
  offered(category: string): string[];
  /** Take in a `configOptions` list the agent sent; anything else is ignored. */
  report(configOptions: unknown): void;
  /** Send a change, taking in the options the agent answers with. Rejects when
   * they still have another value in force: an answer alone doesn't say that the
   * agent took the change, and a mode it kept may let it do more. */
  set(option: ConfigOption, value: string, timeoutMs?: number): Promise<void>;
  /** Send a change unless the category has that value. Answers whether anything
   * was sent. Rejects when the agent offers no such setting, which may hold any value. */
  change(category: string, value: string): Promise<boolean>;
}

/** What the agent's answer to a change of one option says of it. */
type AcpChange =
  | { inForce: boolean; now: string; options: ConfigOption[] }
  /** It doesn't name the option. It may still name others. */
  | { inForce: undefined; options: ConfigOption[] | undefined };

/** Whether a value of `option` counts as in force once the agent reports `now`. */
export type AcpValueTaken = (value: string, now: string, option: ConfigOption) => boolean;
const isSame: AcpValueTaken = (value, now) => value === now;

/** Read the answer to a `session/set_config_option`. An answer alone doesn't
 * say that the agent made the change: what it reports does. */
export function readChange(
  response: unknown,
  option: ConfigOption,
  value: string,
  taken: AcpValueTaken = isSame,
): AcpChange {
  const options = isRecord(response) ? parseConfigOptions(response.configOptions) : undefined;
  const now = options?.find(({ id }) => id === option.id)?.currentValue;
  return options && now !== undefined
    ? { inForce: taken(value, now, option), now, options }
    : { inForce: undefined, options };
}

export interface AcpSettingsOptions {
  /** Whether a value is in force once the agent reports another, for an agent
   * that reports some under another name. */
  taken?: AcpValueTaken;
  /** Runs each time the agent has said what is in force, also as it refuses a change. */
  onReport?: () => void;
}

export function createAcpSettings(
  client: JsonRpcClient,
  sessionId: () => string,
  { taken = isSame, onReport }: AcpSettingsOptions = {},
): AcpSettings {
  let options: ConfigOption[] = [];
  /** The agent's reports so far, and the last of them that named each option. */
  let reports = 0;
  const reportOf = new Map<string, number>();
  const take = (reported: ConfigOption[]): void => {
    options = reported;
    onReport?.();
  };
  const settings: AcpSettings = {
    option: (category) => findOption(options, category),
    current: (category) => settings.option(category)?.currentValue,
    offered: (category) => settings.option(category)?.values.map((choice) => choice.value) ?? [],
    report(configOptions) {
      const reported = parseConfigOptions(configOptions);
      if (!reported) return;
      reports += 1;
      for (const { id } of reported) reportOf.set(id, reports);
      take(reported);
    },
    async set(option, value, timeoutMs) {
      const before = reportOf.get(option.id);
      const params = { sessionId: sessionId(), configId: option.id, value };
      /** What the answer has in force, which stands until a report names the option. */
      let answered: string | undefined;
      await client.request("session/set_config_option", params, timeoutMs, (response) => {
        const answer = readChange(response, option, value, taken);
        if (answer.inForce !== undefined) {
          answered = answer.now;
          take(answer.options);
          return;
        }
        // It says nothing of the option: what it was sent, and what was known of
        // the others it doesn't name, is all there is to put them back by.
        const named = new Set(answer.options?.map(({ id }) => id));
        const known = options.find(({ id }) => id === option.id);
        const others = options.filter(({ id }) => !named.has(id));
        // Unless it has reported the option since it was asked, be it at its old value.
        const now = (reportOf.get(option.id) === before ? undefined : known?.currentValue) ?? value;
        take([
          ...(answer.options ?? []),
          ...others.map((other) => (other === known ? { ...other, currentValue: now } : other)),
        ]);
      });
      // The agent may have reported another value right behind its answer.
      const now = options.find(({ id }) => id === option.id)?.currentValue ?? answered;
      if (now === undefined || taken(value, now, option)) return;
      throw new Error(`The agent was asked for the ${option.category ?? option.id} "${value}" and has "${now}"`);
    },
    async change(category, value) {
      const option = settings.option(category);
      if (!option) throw new Error(`The agent offers no ${category} to set to "${value}"`);
      if (option.currentValue === value) return false;
      await settings.set(option, value);
      return true;
    },
  };
  return settings;
}

/** Refuse a value the agent doesn't offer. `invalid` makes the provider's error. */
export function assertOffered(
  invalid: (message: string, code: string) => Error,
  name: string,
  value: string,
  offered: readonly string[],
): void {
  if (offered.includes(value)) return;
  throw invalid(
    `${name} "${value}" is not available; ${offered.length > 0 ? `choose one of ${offered.join(", ")}` : "the agent offers none"}`,
    `${name.replaceAll(" ", "_")}_unavailable`,
  );
}
