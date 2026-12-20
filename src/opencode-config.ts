/**
 * The one place that decides what OpenCode config a session's process starts
 * with. OpenCode reads `OPENCODE_CONFIG_CONTENT` once at startup, so a
 * session's permission mode is fixed for its life.
 *
 * Modes that ask or allow write OpenCode `permissions` rules, which the user's
 * own agent rules can still override. Read-only modes write `policies`, which
 * only deny and apply after every rule and saved approval, and switch project
 * config off, because a repository's `opencode.json` policy can otherwise lift
 * a deny (OpenCode 2.4.4, tested).
 */
import { readFileSync } from "node:fs";
import { OpencodeTurnError } from "./errors.js";
import { isRecord } from "./internal.js";
import { childEnv } from "./process.js";

/** How much an OpenCode session may do without asking, in Claude's names. */
export type OpencodePermissionMode = "manual" | "acceptEdits" | "plan" | "bypassPermissions";

/** What a process is for: a session, a throwaway side fork of one, or a
 * one-off metadata run. */
export type OpencodeRole = "session" | "side-fork" | "isolated";

export interface OpencodeLaunchInput {
  role: OpencodeRole;
  permissionMode?: OpencodePermissionMode;
  /** Raw OpenCode config from the host, merged after the preset (before it,
   * for a side fork, so it cannot lift the fork's denies). */
  config?: Record<string, unknown>;
}

export interface OpencodeLaunch {
  /** Config merged into the child's `OPENCODE_CONFIG_CONTENT`. */
  config: Record<string, unknown>;
  /** Start the child with `OPENCODE_DISABLE_PROJECT_CONFIG=1`. */
  disableProjectConfig: boolean;
  /** The OpenCode mode (agent) the session starts in, when the preset picks one. */
  mode?: string;
  /** Answer every permission request with "allow once". */
  answerOnce: boolean;
}

type Rule = { action: string; resource: string; effect: "allow" | "deny" | "ask" };

const rule = (action: string, effect: Rule["effect"], resource = "*"): Rule => ({ action, resource, effect });
const policy = (resource: string, effect: "allow" | "deny", action = "tool.use"): Rule => ({ action, resource, effect });

/** OpenCode's own `question` tool can't reach the user here: the runner doesn't declare forms, so every call comes back unanswered. Left visible, its option format leaks into the questions a model writes in its reply. A permission deny takes the tool out of the model's list; a `tool.use` policy deny leaves it there (OpenCode 2.6.5, tested). It goes after every other rule, the host's too, since the last match wins. */
const NO_QUESTION_TOOL = rule("question", "deny");

/** Reads OpenCode may do in every mode that asks: the same `.env` caution
 * OpenCode's own defaults keep. */
const READS: Rule[] = [
  rule("read", "allow"),
  rule("glob", "allow"),
  rule("grep", "allow"),
  rule("skill", "allow"),
  rule("read", "ask", "*.env"),
  rule("read", "ask", "*.env.*"),
  rule("read", "allow", "*.env.example"),
];

const READ_ONLY_ACTIONS = ["read", "glob", "grep", "webfetch", "websearch", "skill", "subagent", "external_directory"];

function readOnlyPolicies(subagents: boolean): Rule[] {
  return [
    policy("*", "deny"),
    ...READ_ONLY_ACTIONS
      .filter((action) => subagents || action !== "subagent")
      .map((action) => policy(`${action}:*`, "allow")),
  ];
}

function preset(input: OpencodeLaunchInput): OpencodeLaunch {
  const plain = { config: {}, disableProjectConfig: false, answerOnce: false };
  if (input.role === "isolated") {
    return {
      config: { policies: [policy("*", "deny"), policy("*", "deny", "mcp.use"), policy("*", "deny", "plugin.use")] },
      disableProjectConfig: true,
      answerOnce: false,
    };
  }
  if (input.role === "side-fork") {
    return { config: { policies: readOnlyPolicies(false) }, disableProjectConfig: true, mode: "plan", answerOnce: false };
  }
  if (input.permissionMode === undefined) return plain;
  switch (input.permissionMode) {
    case "manual":
      return { ...plain, config: { permissions: [rule("*", "ask"), ...READS, rule("external_directory", "ask")] } };
    case "acceptEdits":
      return {
        ...plain,
        config: { permissions: [rule("*", "ask"), ...READS, rule("edit", "allow"), rule("external_directory", "ask")] },
      };
    case "bypassPermissions":
      return { config: { permissions: [rule("*", "allow")] }, disableProjectConfig: false, answerOnce: true };
    case "plan":
      return { config: { policies: readOnlyPolicies(true) }, disableProjectConfig: true, mode: "plan", answerOnce: false };
  }
}

/** Arrays whose entries add up across config sources, as OpenCode's own
 * config layers do: rules and policies. Other arrays are replaced. */
const APPENDED_ARRAYS = new Set(["permissions", "policies"]);

/** `base` with `extra` merged in: objects recursively, rule and policy lists
 * appended, anything else replaced. */
export function mergeOpencodeConfig(
  base: Record<string, unknown>,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = merged[key];
    if (APPENDED_ARRAYS.has(key) && Array.isArray(current) && Array.isArray(value)) {
      merged[key] = [...current, ...value];
    } else if (isRecord(current) && isRecord(value)) {
      merged[key] = mergeOpencodeConfig(current, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/** The config, project flag, starting mode and answer policy for one
 * OpenCode process. */
export function opencodeLaunch(input: OpencodeLaunchInput): OpencodeLaunch {
  const chosen = preset(input);
  const host = input.role === "isolated" ? undefined : input.config;
  const config = !host
    ? chosen.config
    : input.role === "side-fork"
      ? mergeOpencodeConfig(host, chosen.config)
      : mergeOpencodeConfig(chosen.config, host);
  // A run with no tools or with no mode of ours keeps the config it has.
  const asks = input.role === "side-fork" || (input.role === "session" && input.permissionMode !== undefined);
  return { ...chosen, config: asks ? mergeOpencodeConfig(config, { permissions: [NO_QUESTION_TOOL] }) : config };
}

/** Parses JSON with comments and trailing commas, the JSONC OpenCode accepts
 * in its config files and `OPENCODE_CONFIG_CONTENT`. */
export function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      out += " ";
    } else if (char === ",") {
      const rest = /^[\s]*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|[\s])*[}\]]/.exec(text.slice(i + 1));
      if (!rest) out += char;
    } else {
      out += char;
    }
  }
  return JSON.parse(out);
}

const configError = (message: string) => new OpencodeTurnError(message, { kind: "invalid_request", code: "invalid_config" });

function configObject(text: string, source: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch (error) {
    throw configError(`OpenCode config from ${source} is not valid JSONC: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) throw configError(`OpenCode config from ${source} is not a JSON object.`);
  return parsed;
}

/** The environment for an OpenCode child: `base` without its nesting guards,
 * the host's own `OPENCODE_CONFIG_CONTENT` with the launch config merged on
 * top, and the project-config flags.
 *
 * In a read-only launch an inherited `OPENCODE_CONFIG` file is read here and
 * folded in underneath the launch config, because OpenCode would otherwise
 * apply that file's policies after ours. Throws when host config it has to
 * merge cannot be read. */
export function opencodeChildEnv(base: NodeJS.ProcessEnv, launch: OpencodeLaunch): Record<string, string> {
  const env = childEnv("opencode", base);
  let host: Record<string, unknown> = {};
  if (launch.disableProjectConfig && env.OPENCODE_CONFIG) {
    const file = env.OPENCODE_CONFIG;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      throw configError(`Cannot read the OpenCode config in OPENCODE_CONFIG (${file}): ${error instanceof Error ? error.message : String(error)}`);
    }
    host = configObject(text, `OPENCODE_CONFIG (${file})`);
    delete env.OPENCODE_CONFIG;
  }
  if (env.OPENCODE_CONFIG_CONTENT) {
    host = mergeOpencodeConfig(host, configObject(env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT"));
  }
  // With nothing to add, the host's own value passes through untouched.
  if (Object.keys(launch.config).length > 0) {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(mergeOpencodeConfig(host, launch.config));
  } else if (Object.keys(host).length > 0) {
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify(host);
  }
  if (launch.disableProjectConfig) {
    // OpenCode 2.4.4 reads both names, and `OPENCODE_CONFIG_PROJECT_DISABLE`
    // set to anything else wins over the other one (tested).
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
  }
  return env;
}
