/**
 * Session settings and request shapes every Agent Client Protocol (ACP)
 * provider shares: the config options an agent advertises (model, effort,
 * mode), MCP servers in ACP's wire form, image prompt blocks, and reading an
 * agent's models from a throwaway session.
 */
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { isRecord } from "./internal.js";
import type { JsonRpcClient } from "./jsonrpc-process.js";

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
      ? option.options.filter(isRecord).flatMap((entry) => Array.isArray(entry.options) ? entry.options.filter(isRecord) : [entry])
      : [];
    const values = choices.flatMap((choice) => typeof choice.value === "string"
      ? [{ value: choice.value, ...(typeof choice.name === "string" ? { name: choice.name } : {}) }]
      : []);
    return [{
      id: option.id,
      ...(typeof option.category === "string" ? { category: option.category } : {}),
      ...(typeof option.currentValue === "string" ? { currentValue: option.currentValue } : {}),
      values,
    }];
  });
}

/** The option of `category`, or failing that the option whose id is it. */
export function findOption(options: readonly ConfigOption[], category: string): ConfigOption | undefined {
  return options.find((option) => option.category === category)
    ?? options.find((option) => option.id === category);
}

/** An MCP server for a session, in this library's shape. */
export type AcpMcpServer =
  | { type?: "stdio"; name: string; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http" | "sse"; name: string; url: string; headers?: Record<string, string> };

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

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".bmp": "image/bmp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
};

/** A local image as an ACP prompt block. `fail` makes the provider's error
 * for an image it refuses, with a code: `unsupported_image` or
 * `image_too_large`. */
export async function imageBlock(
  path: string,
  fail: (message: string, code: string) => Error,
): Promise<Record<string, unknown>> {
  const mimeType = IMAGE_TYPES[extname(path).toLowerCase()];
  if (!mimeType) throw fail(`Images must be bmp, jpeg, png or webp, not ${path}`, "unsupported_image");
  const info = await stat(path);
  if (!info.isFile()) throw fail(`Image ${path} is not a file`, "unsupported_image");
  if (info.size > MAX_IMAGE_BYTES) throw fail(`Image ${path} is larger than 10 MiB`, "image_too_large");
  return { type: "image", mimeType, data: (await readFile(path)).toString("base64") };
}

export interface AcpModelDescriptor {
  /** The model option value the agent takes in `session/set_config_option`. */
  id: string;
  label: string;
  /** The model's thinking levels, empty when it has none. */
  efforts: string[];
  /** The thinking level the agent selects for it. */
  defaultEffort?: string;
  /** The agent's current model for a new session. */
  isCurrent: boolean;
  /** Service tiers the model offers, where the agent says. */
  serviceTiers?: string[];
}

export interface DiscoverAcpModelsOptions {
  /** The provider's error for a session that offers no model option. */
  fail: (message: string) => Error;
  /** List a model the agent refused to switch to without efforts, instead
   * of failing the whole list. A timeout or a closed client still fails it. */
  skipFailedModels?: boolean;
}

/** Every model an open session offers, with its thinking levels, read the way
 * T3 Code reads them: the agent reports thinking levels for the selected model
 * only, so each model is selected in turn. The session is left on the last. */
export async function discoverAcpModels(
  client: JsonRpcClient,
  sessionId: string,
  configOptions: unknown,
  options: DiscoverAcpModelsOptions,
): Promise<AcpModelDescriptor[]> {
  const modelOption = findOption(parseConfigOptions(configOptions) ?? [], "model");
  if (!modelOption) throw options.fail("The agent offered no model option");
  const current = modelOption.currentValue;
  const models: AcpModelDescriptor[] = [];
  for (const choice of modelOption.values) {
    const base = { id: choice.value, label: choice.name ?? choice.value, isCurrent: choice.value === current };
    let response: unknown;
    try {
      response = await client.request("session/set_config_option", {
        sessionId,
        configId: modelOption.id,
        value: choice.value,
      });
    } catch (error) {
      // Only the agent's own refusal (a JSON-RPC error, with its code) is
      // about this model; a timeout or a closed client ends discovery.
      const refused = error instanceof Error && typeof (error as Error & { code?: unknown }).code === "number";
      if (!options.skipFailedModels || !refused) throw error;
      models.push({ ...base, efforts: [] });
      continue;
    }
    const thought = findOption(parseConfigOptions(isRecord(response) ? response.configOptions : undefined) ?? [], "thought_level");
    models.push({
      id: base.id,
      label: base.label,
      efforts: thought?.values.map((level) => level.value) ?? [],
      ...(thought?.currentValue ? { defaultEffort: thought.currentValue } : {}),
      isCurrent: base.isCurrent,
    });
  }
  return models;
}
