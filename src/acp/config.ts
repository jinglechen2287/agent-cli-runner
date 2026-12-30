/**
 * Session settings and request shapes every Agent Client Protocol (ACP)
 * provider shares: the config options an agent advertises (model, effort,
 * mode) and the models among them, and MCP servers in ACP's wire form.
 */
import { isRecord } from "../internal.js";
import type { AcpMcpServer } from "../types.js";

/** One select option an ACP agent advertises, e.g. its models. */
export interface ConfigOption {
  id: string;
  category?: string;
  currentValue?: string;
  values: Array<{ value: string; name?: string }>;
}

/** Whether an agent advertised `name` in a `group` of its capabilities: true, or an object of its details. */
export function hasCapability(capabilities: Record<string, unknown>, group: string, name: string): boolean {
  const section = capabilities[group];
  return isRecord(section) && (section[name] === true || isRecord(section[name]));
}

/** The well-formed options of a `configOptions` list, or undefined when the
 * value is no list at all. */
export function parseConfigOptions(value: unknown): ConfigOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter(isRecord).flatMap((option) => {
    if (typeof option.id !== "string") return [];
    // ACP lets a select list its values flat or in named groups.
    const choices = Array.isArray(option.options)
      ? option.options
          .filter(isRecord)
          .flatMap((entry) => (Array.isArray(entry.options) ? entry.options.filter(isRecord) : [entry]))
      : [];
    const values = choices.flatMap((choice) =>
      typeof choice.value === "string"
        ? [{ value: choice.value, ...(typeof choice.name === "string" ? { name: choice.name } : {}) }]
        : [],
    );
    return [
      {
        id: option.id,
        ...(typeof option.category === "string" ? { category: option.category } : {}),
        ...(typeof option.currentValue === "string" ? { currentValue: option.currentValue } : {}),
        values,
      },
    ];
  });
}

/** Whether an option is the one of `category`, by that or by its id where it has none. */
export const isOptionOf = (option: ConfigOption, category: string): boolean =>
  (option.category ?? option.id) === category;

/** The option of `category`, or failing that the option whose id is it. */
export function findOption(options: readonly ConfigOption[], category: string): ConfigOption | undefined {
  return options.find((option) => option.category === category) ?? options.find((option) => option.id === category);
}

/** MCP servers in ACP's wire form: env and headers as name/value pairs. */
export function acpMcpServers(servers: readonly AcpMcpServer[]): Array<Record<string, unknown>> {
  const pairs = (record: Record<string, string> | undefined) =>
    Object.entries(record ?? {}).map(([name, value]) => ({ name, value }));
  return servers.map((server) => {
    if ("url" in server) {
      return { type: server.type, name: server.name, url: server.url, headers: pairs(server.headers) };
    }
    return { name: server.name, command: server.command, args: server.args ?? [], env: pairs(server.env) };
  });
}

export interface AcpModelDescriptor {
  /** The model option value the agent takes in `session/set_config_option`. */
  id: string;
  label: string;
  /** The model's thinking levels, empty when it has none. */
  efforts: string[];
  /** False when the agent did not say what thinking levels the model has. */
  effortsKnown?: boolean;
  /** The thinking level the agent selects for it. */
  defaultEffort?: string;
  /** The agent's current model for a new session. */
  isCurrent: boolean;
  /** Service tiers the model offers, where the agent says. */
  serviceTiers?: string[];
}
