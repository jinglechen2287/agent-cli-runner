/**
 * Reading an ACP agent's models from a throwaway session: one opened only to
 * be read, on a process of its own, and gone afterwards however that went.
 */
import type { AcpConnection } from "./client.js";
import { findOption, parseConfigOptions, type AcpModelDescriptor } from "./config.js";
import { holdConversation, type SessionConversationOptions } from "./conversation.js";
import { openOnConnection, sessionFolder, stopAndDiscard, type Removal } from "./lifecycle.js";
import type { OpenedAcpSession } from "./open.js";
import { readChange, type AcpValueTaken } from "./settings.js";
import { AbortError, TimeoutError } from "../errors.js";
import { executableFrom } from "../executable.js";
import { withoutUndefined } from "../internal.js";
import { JsonRpcError, type JsonRpcClient } from "../jsonrpc-process.js";
import { startDeadline } from "../timing.js";

export interface ThrowawaySession extends OpenedAcpSession {
  client: JsonRpcClient;
  /** Stop the process and wait for it to exit. */
  close: () => Promise<void>;
}

/** What a provider starts its agent with. */
interface ThrowawayStart {
  /** The folder to run in. Removing it, when it is a temp one, is not the provider's to do. */
  cwd: string;
  /** Found from the caller's folder, wherever the agent runs. */
  executablePath: string;
  /** Fires at the deadline or on the caller's abort. */
  signal: AbortSignal;
}

/** The conversation an agent saves for a session. While it is being read, it
 * counts as open, as any other session's does. */
interface SavedConversation<Session> extends Pick<SessionConversationOptions, "label" | "registry" | "key"> {
  while: Removal["while"];
  /** Delete it. It stays if another session of this process has it open. */
  remove: (session: Session, start: ThrowawayStart) => Promise<void>;
}

export interface ReadThrowawaySessionOptions<Session extends ThrowawaySession, T> {
  /** The caller's folder. The session runs there unless `tempPrefix` is given. */
  cwd: string;
  executablePath: string;
  /** Run in a temp folder with this prefix, to keep out of the caller's project. */
  tempPrefix?: string;
  /** Bounds starting, opening and reading together. Cleaning up has its own limits. */
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  /** Start the agent and open a new session. One that fails leaves no process behind. */
  open: (start: ThrowawayStart) => Promise<Session>;
  read: (session: Session) => Promise<T>;
  /** Have the agent close the session. The process is stopped next. A failure is ignored. */
  closeSession?: (session: Session) => Promise<unknown>;
  /** What the agent saves of the session, which goes with it. */
  saved?: SavedConversation<Session>;
  /** The provider's typed error for whatever else went wrong. */
  toError: (error: unknown) => Error;
  /** The provider's error for the deadline, or for a request that timed out before it. */
  timedOut: (cause: unknown) => Error;
  /** Hears of what could not be deleted. */
  diagnose?: (message: string) => void;
}

/** Open a session, read something from it, and clean up: the session, the
 * process, what the agent saved, then the temp folder. Each step is taken once,
 * whether or not the one before it worked, and none decides the outcome. */
export async function readThrowawaySession<Session extends ThrowawaySession, T>(
  options: ReadThrowawaySessionOptions<Session, T>,
): Promise<T> {
  if (options.signal?.aborted) throw new AbortError();
  const executablePath = executableFrom(options.cwd, options.executablePath) ?? options.executablePath;
  const folder = await sessionFolder(options.cwd, options.tempPrefix, options.diagnose);
  const deadline = startDeadline(options.timeoutMs, options.signal);
  const { signal } = deadline;
  const start: ThrowawayStart = { cwd: folder.cwd, executablePath, signal };
  const { saved } = options;
  const conversation =
    saved &&
    holdConversation({
      ...saved,
      source: { kind: "new" },
      ephemeral: true,
      diagnose: (message) => options.diagnose?.(message),
    });
  let session: Session | undefined;
  try {
    session = await options.open(start);
    conversation?.opened(session.sessionId);
    const { client } = session;
    signal.addEventListener("abort", () => client.close(), { once: true });
    if (signal.aborted) throw new AbortError();
    return await options.read(session);
  } catch (error) {
    if (options.signal?.aborted) throw error instanceof AbortError ? error : new AbortError();
    // With no abort of the caller's, the signal fired for the deadline.
    if (signal.aborted || error instanceof TimeoutError) throw options.timedOut(error);
    throw options.toError(error);
  } finally {
    deadline.dispose();
    if (session) {
      const opened = session;
      await options.closeSession?.(opened).catch(() => {});
      await stopAndDiscard(
        () => opened.close().catch(() => {}),
        conversation,
        saved && {
          while: saved.while,
          remove: () => saved.remove(opened, start),
        },
      );
      conversation?.letGo();
    }
    await folder.remove();
  }
}

/** Start an agent and open a session on it, for a provider that does the two
 * apart. The session keeps what the agent said of itself. */
export async function openThrowaway<Agent>(
  { cwd, signal }: ThrowawayStart,
  connect: (cwd: string) => Promise<AcpConnection<Agent>>,
  open: (connection: AcpConnection<Agent>) => Promise<OpenedAcpSession>,
): Promise<ThrowawaySession & { agent: Agent }> {
  return openOnConnection({
    signal,
    // Of the caller's own making, which a failed open leaves alone.
    folder: await sessionFolder(cwd, undefined),
    connect,
    // The agent saved the session: its id is needed to delete it.
    outlivesAbort: true,
    open: async (connection) => ({
      ...(await open(connection)),
      client: connection.client,
      agent: connection.agent,
      close: connection.stop,
    }),
  });
}

interface DiscoverAcpModelsOptions {
  /** The provider's error for a session that offers no model option. */
  fail: (message: string) => Error;
  /** List a model the agent refused to switch to with its efforts unknown,
   * instead of failing the whole list. A timeout or a closed client still
   * fails it. */
  skipFailedModels?: boolean;
  /** For an agent that reports some models under another id than it lists. */
  taken?: AcpValueTaken;
}

/** Every model an open session offers, with its thinking levels, one
 * by one: the agent reports thinking levels for the selected model
 * only, so each model is selected in turn. The session is left on the last. */
export async function discoverAcpModels(
  client: JsonRpcClient,
  sessionId: string,
  configOptions: unknown,
  options: DiscoverAcpModelsOptions,
): Promise<AcpModelDescriptor[]> {
  const modelOption = findOption(parseConfigOptions(configOptions) ?? [], "model");
  if (!modelOption) throw options.fail("The agent offered no model option");
  const models: AcpModelDescriptor[] = [];
  for (const choice of modelOption.values) {
    const model = {
      id: choice.value,
      label: choice.name ?? choice.value,
      isCurrent: choice.value === modelOption.currentValue,
    };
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
      if (!options.skipFailedModels || !(error instanceof JsonRpcError)) throw error;
      models.push({ ...model, efforts: [], effortsKnown: false });
      continue;
    }
    // Levels reported with another model selected are not this one's.
    const answer = readChange(response, modelOption, choice.value, options.taken);
    const reported = answer.inForce === false ? undefined : answer.options;
    const thought = findOption(reported ?? [], "thought_level");
    models.push({
      ...model,
      efforts: thought?.values.map((level) => level.value) ?? [],
      ...withoutUndefined({
        effortsKnown: reported ? undefined : false,
        defaultEffort: thought?.currentValue || undefined,
      }),
    });
  }
  return models;
}
