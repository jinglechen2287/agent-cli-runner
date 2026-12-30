/**
 * Starts `agy acp` (Antigravity CLI's Agent Client Protocol server) and runs
 * its handshake: initialize, then sign-in.
 */
import { resolve } from "node:path";
import { acpAgentInfo, acpCapabilities, connectAcp, type AcpConnection } from "../acp/client.js";
import { acpRequestError } from "../acp/errors.js";
import { openAcpSession, type OpenedAcpSession, type SessionSource, type OpeningClient } from "../acp/open.js";
import { childEnv, envValue, removeEnv } from "../child-env.js";
import { AgyAuthError, AgyTurnError, type AgyTurnErrorOptions } from "../errors.js";
import { JsonRpcError, type JsonRpcClient } from "../jsonrpc-process.js";
import { versionAtLeast } from "../semver.js";
import { createLineSplitter } from "../text-stream.js";
import { settledWithin } from "../timing.js";
import type { CliLaunchOptions } from "../types.js";
import { isAgyId } from "./paths.js";

/** What agy is started with unless a host says otherwise. */
export const AGY_DEFAULTS = { executablePath: "agy", authMethod: "oauth-personal" } as const;

export interface StartAgyAcpOptions extends CliLaunchOptions {
  cwd: string;
  /** Gives up on starting: closes the process and rejects with AbortError. */
  signal?: AbortSignal;
  /** agy's `--gemini-dir`; also exported to agy as GEMINI_HOME. */
  geminiDir?: string;
  /** agy's `--app-data-dir`, joined beneath the gemini dir. */
  appDataDir?: string;
  /** The ACP auth method to sign in with. Defaults to "oauth-personal". */
  authMethod?: string;
  /** agy's `--dangerously-skip-permissions`: agy approves its own tool calls,
   * subagents' included, which never reach the host over ACP. */
  skipPermissions?: boolean;
}

export interface AgyAgentInfo {
  version?: string;
  /** initialize's `agentCapabilities`. */
  capabilities: Record<string, unknown>;
}

export type StartedAgyAcp = AcpConnection<AgyAgentInfo>;

const INITIALIZE_TIMEOUT_MS = 90_000;
const AUTHENTICATE_TIMEOUT_MS = 30_000;
export const AGY_MIN_VERSION = "1.5.0";
const AUTH_LINK_PREFIX = "Open the following link to authenticate the ACP server: ";
const NO_BROWSER_PREFIX = "No browser is available here";
const BROWSER_MARKER = "__AGENT_CLI_RUNNER_AGY_AUTH_URL__";
const SIGN_IN_MESSAGE = "agy needs you to sign in: run `agy` or `agy acp --login`";

// agy before 1.5.20 hands its sign-in link to $BROWSER. This helper prints the link to
// stderr with a marker instead of opening a browser on the host. Python-style
// BROWSER parsing splits on the path separator, so the command has none.
const BROWSER_HELPER_SOURCE =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** The BROWSER command that catches agy's sign-in link, or undefined when
 * this runtime's path can't be put in one safely. */
function agyBrowserCommand(platform: NodeJS.Platform, execPath: string = process.execPath): string | undefined {
  const helper = platform === "win32" ? execPath.replaceAll("\\", "/") : execPath;
  const command = [helper, "-e", BROWSER_HELPER_SOURCE, "--", "%s"].map(quoteBrowserArgument).join(" ");
  const separator = platform === "win32" ? ";" : ":";
  if (command.includes(separator) || /[\r\n\0]/.test(helper) || helper.includes("%s")) return undefined;
  return command;
}

/** agy's argv and environment for one `agy acp` process. */
export function agyAcpLaunch(
  options: Pick<StartAgyAcpOptions, "env" | "geminiDir" | "appDataDir" | "skipPermissions">,
  platform: NodeJS.Platform = process.platform,
): {
  args: string[];
  env: Record<string, string>;
} {
  const args = ["acp"];
  // Whole: agy runs in the session's folder, and the runner reads the same files from its own.
  const geminiDir = options.geminiDir && resolve(options.geminiDir);
  if (geminiDir) args.push("--gemini-dir", geminiDir);
  if (options.appDataDir) args.push("--app-data-dir", options.appDataDir);
  if (options.skipPermissions) args.push("--dangerously-skip-permissions");
  const env = childEnv("agy", options.env ?? process.env, platform);
  /** Sets a variable in place of the host's, which Windows may spell in another case. */
  const set = (name: string, value: string): void => {
    removeEnv(env, name, platform);
    env[name] = value;
  };
  set("AGY_CLI_DISABLE_AUTO_UPDATE", "1");
  // From 1.5.20 a signed-out agy opens its sign-in page on this machine with
  // `open`, not through BROWSER, and prints no link, so the handshake would
  // wait out its timeout while a browser pops up on the host. When it believes
  // it is in an SSH session it opens nothing and answers authenticate at once
  // with "No browser is available here", which isAgyAuthError reads as a
  // sign-in. The variable reaches the shells agy runs for its tools too, so it
  // is set in the form ssh gives it, and a caller's real one is kept.
  if (!envValue(env, "SSH_CONNECTION", platform)) set("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 22");
  const home = geminiDir || envValue(env, "GEMINI_HOME", platform);
  if (home) set("GEMINI_HOME", resolve(home));
  const browser = agyBrowserCommand(platform);
  if (browser) set("BROWSER", browser);
  return { args, env };
}

/** The sign-in link in a line agy printed, when it is one. */
function agyAuthLink(line: string): string | undefined {
  const trimmed = line.trim();
  if (trimmed.startsWith(AUTH_LINK_PREFIX)) return trimmed.slice(AUTH_LINK_PREFIX.length).trim() || undefined;
  const marker = trimmed.indexOf(BROWSER_MARKER);
  if (marker === -1) return undefined;
  try {
    const url: unknown = JSON.parse(trimmed.slice(marker + BROWSER_MARKER.length));
    return typeof url === "string" && url ? url : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a JSON-RPC error means agy needs the user to sign in. */
function isAgyAuthError(error: unknown): error is JsonRpcError & { code: number } {
  if (!(error instanceof JsonRpcError)) return false;
  return error.code === -32000 || (error.code === -32603 && error.message.startsWith(NO_BROWSER_PREFIX));
}

/** An agy RPC failure as the session's typed error. */
export function agyRequestError(error: unknown, fallback: string): Error {
  if (isAgyAuthError(error)) {
    const { data } = error;
    // agy's "No browser is available here" speaks of the SSH session agyAcpLaunch
    // made up, so a local user gets the runner's own words instead.
    const noBrowser = error.message.startsWith(NO_BROWSER_PREFIX);
    return new AgyAuthError(noBrowser ? SIGN_IN_MESSAGE : error.message || "agy needs you to sign in", {
      code: error.code,
      cause: error,
      ...(data !== undefined ? { data } : {}),
    });
  }
  return acpRequestError(error, { fallback, create: agyTurnError });
}

export const agyTurnError = (message: string, options?: AgyTurnErrorOptions) => new AgyTurnError(message, options);

/** How long an aborted fork waits for agy to name the copy it is making: a copy takes it 1 to 2 seconds. */
const FORK_ABORT_WAIT_MS = 5_000;

/** What an abort does while agy opens a session: closes `client`, which rejects whatever request is
 * pending. A fork passed through `holdFor` may finish first, for a few seconds, so the caller
 * learns which copy to delete. */
export function closeOnAbort(client: JsonRpcClient): {
  holdFor<T>(fork: Promise<T>): Promise<T>;
  abort(): void;
} {
  let held: Promise<unknown> | undefined;
  return {
    holdFor(fork) {
      held = fork;
      return fork.finally(() => {
        held = undefined;
      });
    },
    abort() {
      if (held) void settledWithin(held, FORK_ABORT_WAIT_MS).then(() => client.close());
      else client.close();
    },
  };
}

/** Open an agy conversation: a new one, a saved one, or a copy of a saved one. */
export async function openAgySession(
  { client, agent }: { client: OpeningClient } & Pick<StartedAgyAcp, "agent">,
  source: SessionSource,
  params: Record<string, unknown>,
  timeoutMs: number | null,
): Promise<OpenedAcpSession> {
  const opened = await openAcpSession(client, {
    source,
    label: "agy",
    capabilities: agent.capabilities,
    params,
    timeoutMs,
    resumeMethod: "session/resume",
    // agy is asked to resume whatever it advertised: only its forks are optional.
    canResume: true,
    fail: agyTurnError,
    toError: (error) =>
      agyRequestError(
        error,
        source.kind === "fork" ? "agy could not fork the session" : "agy could not open the session",
      ),
  });
  // The id names files to delete, so it must be one that can't climb anywhere.
  if (source.kind === "fork" && !isAgyId(opened.sessionId)) {
    throw new AgyTurnError("agy did not return a session id of the fork's own", { code: "fork_failed" });
  }
  return opened;
}

/** False when agy didn't say its version. */
export function agyAtLeast(agent: AgyAgentInfo, minimum: string): boolean {
  return versionAtLeast(agent.version, minimum);
}

/** Watches what agy prints for a sign-in link: a signed-out agy before 1.5.20
 * prints one instead of answering, so the start fails with that link rather
 * than waiting out a timeout. */
function watchSignIn(client: JsonRpcClient): { failed: Promise<never>; dispose: () => void } {
  let fail!: (error: Error) => void;
  const failed = new Promise<never>((_resolve, reject) => {
    fail = reject;
  });
  failed.catch(() => {});
  const onLine = (line: string): void => {
    const url = agyAuthLink(line);
    if (url) fail(new AgyAuthError(SIGN_IN_MESSAGE, { url }));
  };
  const printed = createLineSplitter(onLine);
  const stops = [client.onStdoutNonJson(onLine), client.onStderr(printed.push)];
  return { failed, dispose: () => stops.forEach((stop) => stop()) };
}

/** Spawn `agy acp`, initialize it and sign in. Any failure closes the process. */
export async function startAgyAcp(options: StartAgyAcpOptions): Promise<StartedAgyAcp> {
  return connectAcp({
    ...agyAcpLaunch(options),
    cli: "agy",
    label: "agy acp",
    command: options.executablePath || "agy",
    cwd: options.cwd,
    spawnFn: options.spawnFn,
    signal: options.signal,
    protocolVersion: 2,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { notices: {}, compaction: {} },
    },
    initializeTimeoutMs: INITIALIZE_TIMEOUT_MS,
    watch: watchSignIn,
    timedOut: (step) => new AgyTurnError(`agy acp ${step} timed out`, { code: "timeout" }),
    toError: (error) => agyRequestError(error, "agy acp failed to start"),
    handshake: async (initialized, client, step) => {
      const protocolVersion = typeof initialized.protocolVersion === "number" ? initialized.protocolVersion : 0;
      if (protocolVersion !== 1 && protocolVersion !== 2) {
        throw new AgyTurnError(`agy acp speaks ACP protocol ${protocolVersion}, not 1 or 2`, {
          kind: "unsupported",
          code: "unsupported_protocol",
        });
      }
      const { version } = acpAgentInfo(initialized);
      // An agy that doesn't say its version is given the benefit of the doubt.
      if (version && !versionAtLeast(version, AGY_MIN_VERSION)) {
        throw new AgyTurnError(`agy ${version} is too old: this library needs agy ${AGY_MIN_VERSION} or newer`, {
          kind: "unsupported",
          code: "unsupported_version",
        });
      }
      await step(
        "authenticate",
        client.request("authenticate", { methodId: options.authMethod || AGY_DEFAULTS.authMethod }, null),
        AUTHENTICATE_TIMEOUT_MS,
      );
      return { ...(version ? { version } : {}), capabilities: acpCapabilities(initialized) };
    },
  });
}
