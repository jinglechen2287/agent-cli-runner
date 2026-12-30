/**
 * Each CLI's child environment: the host's, without the variables that would
 * make the CLI think it runs inside another session. Windows ignores the case
 * of a variable's name, so names are matched here and nowhere else.
 */
import type { AgentProvider } from "./providers.js";

/** Nesting-guard variables the Claude CLI uses to refuse running inside
 * another Claude Code session. Stripped so hosts launched by Claude Code
 * (or exposing it, like a bot) can still spawn turns. */
export const CLAUDE_STRIPPED_ENV_VARS = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
] as const);

/** Stripped so a Codex turn spawned from within another Codex session does
 * not inherit the parent's thread. */
export const CODEX_STRIPPED_ENV_VARS = Object.freeze(["CODEX_THREAD_ID"] as const);

/** agy sets this inside its own tool shells; stripped so an agy session
 * started from within another agy session does not inherit its conversation. */
export const AGY_STRIPPED_ENV_VARS = Object.freeze(["ANTIGRAVITY_CONVERSATION_ID"] as const);

/** OpenCode sets these inside the shells it runs for its tools; stripped so
 * an OpenCode session started from within another one does not inherit its
 * session or client. */
export const OPENCODE_STRIPPED_ENV_VARS = Object.freeze([
  "OPENCODE",
  "OPENCODE_CLIENT",
  "OPENCODE_SESSION_ID",
  "OPENCODE_TERMINAL",
] as const);

/** The Hermes gateway sets these in its own environment, which the shells it
 * runs for its tools inherit; stripped so a Hermes session started from
 * within one does not inherit its session, quiet mode or tool sockets.
 * `HERMES_HOME` (which profile) is kept. */
export const HERMES_STRIPPED_ENV_VARS = Object.freeze([
  "HERMES_SESSION_ID",
  "HERMES_SESSION_KEY",
  "HERMES_GATEWAY_SESSION",
  "HERMES_AGENT",
  "HERMES_EXEC_ASK",
  "HERMES_QUIET",
  "HERMES_RPC_SOCKET",
  "HERMES_RPC_TOKEN",
  "HERMES_KERNEL_SENTINEL",
  "HERMES_KERNEL_PARENT_PROCESS_HANDLE",
] as const);

/** API keys and other logins, server addresses and the default model, which
 * Grok would take over its cached login and its own settings; stripped so a
 * run uses the login `checkGrokLogin` sees. Only `CURSOR_AGENT` is a nesting
 * guard, for a host started from an agent's shell. `GROK_HOME` (which
 * profile) is kept. */
export const GROK_STRIPPED_ENV_VARS = Object.freeze([
  "XAI_API_KEY",
  "GROK_AUTH",
  "GROK_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "CURSOR_AUTH_TOKEN_FILE",
  "CURSOR_SERVICE_ACCOUNT_KEY",
  "GROK_XAI_API_BASE_URL",
  "GROK_MODELS_BASE_URL",
  "GROK_MODELS_LIST_URL",
  "GROK_DEFAULT_MODEL",
  "CURSOR_AGENT",
] as const);

function strippedEnvVars(cli: AgentProvider): readonly string[] {
  switch (cli) {
    case "claude":
      return CLAUDE_STRIPPED_ENV_VARS;
    case "codex":
      return CODEX_STRIPPED_ENV_VARS;
    case "agy":
      return AGY_STRIPPED_ENV_VARS;
    case "opencode":
      return OPENCODE_STRIPPED_ENV_VARS;
    case "grok":
      return GROK_STRIPPED_ENV_VARS;
    case "hermes":
      return HERMES_STRIPPED_ENV_VARS;
  }
}

/** The spellings of `name` that `env` holds, the one a child would get first:
 * of several, Node hands a Windows child the first in sorted order. A plain
 * object keeps whatever case it was built with, unlike `process.env` there. */
function spellings(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return env[name] === undefined ? [] : [name];
  const upper = name.toUpperCase();
  return Object.keys(env)
    .filter((key) => key.toUpperCase() === upper && env[key] !== undefined)
    .sort();
}

/** A variable's value, whatever its case on Windows. */
export function envValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const [key] = spellings(env, name, platform);
  return key === undefined ? undefined : env[key];
}

/** Take a variable out of `env`, on Windows in every case it is spelled in. */
export function removeEnv(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): void {
  for (const key of spellings(env, name, platform)) delete env[key];
}

/** The environment for a CLI child: `base` without that CLI's nesting guards. */
export function childEnv(
  cli: AgentProvider,
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  for (const name of strippedEnvVars(cli)) removeEnv(env, name, platform);
  return env;
}
