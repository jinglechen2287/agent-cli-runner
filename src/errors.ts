import { errorMessage, withoutUndefined } from "./internal.js";
import type { AgentProvider } from "./providers.js";

export class AbortError extends Error {
  override readonly name = "AbortError";
  constructor(message = "Aborted") {
    super(message);
  }
}

export class TimeoutError extends Error {
  override readonly name = "TimeoutError";
  constructor(message = "Timed out") {
    super(message);
  }
}

export class MissingCliError extends Error {
  override readonly name = "MissingCliError";
  readonly cli: string;
  constructor(cli: string) {
    super(`\`${cli}\` CLI not found. Install it and make sure it is on your PATH.`);
    this.cli = cli;
  }
}

/** The folder a CLI was to run in is not there. */
export class MissingFolderError extends Error {
  override readonly name = "MissingFolderError";
  readonly cwd: string;
  constructor(cwd: string) {
    super(`The working folder ${cwd} does not exist or is not a folder.`);
    this.cwd = cwd;
  }
}

/** A session was asked for something it can't do as it stands: it has closed,
 * or a turn is already running. */
export class SessionStateError extends Error {
  override readonly name = "SessionStateError";
  readonly code: "closed" | "busy";
  constructor(code: "closed" | "busy", message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

export type ProviderTurnErrorKind =
  "usage_limit" | "provider_error" | "auth_required" | "unsupported" | "invalid_request";

export interface ProviderTurnErrorOptions {
  /** Defaults to "provider_error". */
  kind?: ProviderTurnErrorKind;
  /** The provider's own code, e.g. "RESOURCE_EXHAUSTED" or -32000. */
  code?: string | number;
  /** Whether the same turn may succeed later. Defaults to true for a usage
   * limit and false for the rest. */
  retryable?: boolean;
  /** ISO time when a usage limit resets, when the provider says. */
  resetAt?: string;
  exitCode?: number;
  /** The stop reason the prompt ended with, when it ended with one. */
  stopReason?: string;
  /** What the agent last said in the turn. */
  text?: string;
  cause?: unknown;
}

/** What a copy of a turn error has otherwise than its original. */
export type ProviderTurnErrorChanges<Options extends ProviderTurnErrorOptions = ProviderTurnErrorOptions> = Options & {
  message?: string;
};

/** A turn a provider failed, or options it was given that it can't take, in
 * one shape for every provider, so a host can handle every failure in one
 * place. */
export class ProviderTurnError extends Error {
  override name: string = "ProviderTurnError";
  readonly provider: AgentProvider;
  readonly kind: ProviderTurnErrorKind;
  readonly code?: string | number;
  /** Whether sending the same turn again may succeed: for a usage limit, once
   * it resets (`resetAt`, when the provider says). */
  readonly retryable: boolean;
  readonly resetAt?: string;
  /** Exit code of the provider's process, when that is how the turn failed. */
  readonly exitCode?: number;
  readonly stopReason?: string;
  readonly text?: string;

  constructor(provider: AgentProvider, message: string, options: ProviderTurnErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.provider = provider;
    this.kind = options.kind ?? "provider_error";
    this.retryable = options.retryable ?? this.kind === "usage_limit";
    if (options.code !== undefined) this.code = options.code;
    if (options.resetAt !== undefined) this.resetAt = options.resetAt;
    if (options.exitCode !== undefined) this.exitCode = options.exitCode;
    if (options.stopReason !== undefined) this.stopReason = options.stopReason;
    if (options.text !== undefined) this.text = options.text;
  }

  /** A copy of this error with `changes`, everything else kept. Its cause is
   * this error when this one has none. Every subclass answers with its own
   * class, and one with fields of its own keeps those too. */
  with({ message = this.message, ...changes }: ProviderTurnErrorChanges): ProviderTurnError {
    return new ProviderTurnError(this.provider, message, { ...madeWith(this, changes), ...changes });
  }
}

/** The options every turn error has, as `error` was made with them. Whether it
 * is `retryable` follows from its kind, so a new kind doesn't keep the old answer. */
function madeWith(error: ProviderTurnError, changes: ProviderTurnErrorChanges): ProviderTurnErrorOptions {
  const { kind, code, resetAt, exitCode, stopReason, text } = error;
  const retryable = changes.kind === undefined || changes.kind === kind ? error.retryable : undefined;
  return {
    ...withoutUndefined({ code, resetAt, exitCode, stopReason, text, retryable }),
    kind,
    cause: error.cause ?? error,
  };
}

/** An error of the provider's own class. Only Hermes's keeps a `sessionId`. */
function turnError(
  provider: AgentProvider,
  message: string,
  options: ProviderTurnErrorOptions & { sessionId?: string },
): ProviderTurnError {
  switch (provider) {
    case "codex":
      return new CodexTurnError(message, options);
    case "agy":
      return new AgyTurnError(message, options);
    case "opencode":
      return new OpencodeTurnError(message, options);
    case "hermes":
      return new HermesTurnError(message, options);
    case "grok":
      return new GrokTurnError(message, options);
    // Claude has no error class of its own.
    case "claude":
      return new ProviderTurnError(provider, message, options);
  }
}

/** The error for options a provider can't take, or that don't go together. */
export function invalidOptions(provider: AgentProvider, message: string, code = "invalid_options"): ProviderTurnError {
  return turnError(provider, message, { kind: "invalid_request", code });
}

/** Makes the error for a saved session that is in use. `what` names the
 * provider's kind of session, such as "Codex thread". */
export function busyError(provider: AgentProvider, what: string): (sessionId: string) => ProviderTurnError {
  return (sessionId) =>
    turnError(provider, `${what} ${sessionId} is busy`, { kind: "invalid_request", code: "session_busy", sessionId });
}

/** The error for a failure of the runner's own code, as it took in `what` from
 * a CLI. Its state is half changed then, and can't be relied on. */
export function runnerFailure(provider: AgentProvider, what: string, cause: unknown): ProviderTurnError {
  return turnError(provider, `The runner failed on ${what}: ${errorMessage(cause)}`, { code: "internal_error", cause });
}

export type CodexTurnErrorOptions = ProviderTurnErrorOptions;

export class CodexTurnError extends ProviderTurnError {
  override name = "CodexTurnError";
  constructor(message: string, options?: ProviderTurnErrorOptions) {
    super("codex", message, options);
  }

  override with({ message = this.message, ...changes }: ProviderTurnErrorChanges): CodexTurnError {
    return new CodexTurnError(message, { ...madeWith(this, changes), ...changes });
  }
}

export interface AgyTurnErrorOptions extends ProviderTurnErrorOptions {
  /** agy's saved conversation can no longer be sent to the model: start a
   * fresh session. Such an error is never `retryable`. */
  broken?: boolean;
}

/** A failed agy turn: an error agy logged, a stop reason other than
 * `end_turn`, or a request the session refused. */
export class AgyTurnError extends ProviderTurnError {
  override name = "AgyTurnError";
  readonly broken: boolean;
  constructor(message: string, options: AgyTurnErrorOptions = {}) {
    super("agy", message, options.broken ? { ...options, retryable: false } : options);
    this.broken = options.broken ?? false;
  }

  override with({ message = this.message, ...changes }: ProviderTurnErrorChanges<AgyTurnErrorOptions>): AgyTurnError {
    return new AgyTurnError(message, { ...madeWith(this, changes), broken: this.broken, ...changes });
  }
}

/** Its `kind` is always "auth_required". */
export interface AgyAuthErrorOptions extends Omit<ProviderTurnErrorOptions, "kind"> {
  url?: string;
  data?: unknown;
}

/** agy needs the user to sign in (`agy`, or `agy acp --login`). */
export class AgyAuthError extends AgyTurnError {
  override name = "AgyAuthError";
  /** The sign-in link agy printed, when it printed one. */
  readonly url?: string;
  readonly data?: unknown;
  constructor(message: string, options: AgyAuthErrorOptions = {}) {
    super(message, { ...options, kind: "auth_required" });
    if (options.url !== undefined) this.url = options.url;
    if (options.data !== undefined) this.data = options.data;
  }

  override with({ message = this.message, ...changes }: ProviderTurnErrorChanges<AgyAuthErrorOptions>): AgyAuthError {
    const { url, data } = this;
    return new AgyAuthError(message, { ...madeWith(this, changes), ...withoutUndefined({ url, data }), ...changes });
  }
}

export type OpencodeTurnErrorOptions = ProviderTurnErrorOptions;

/** A failed OpenCode turn: a stop reason other than `end_turn`, an error
 * OpenCode answered a request with, or a request the session refused. */
export class OpencodeTurnError extends ProviderTurnError {
  override name = "OpencodeTurnError";
  constructor(message: string, options: OpencodeTurnErrorOptions = {}) {
    super("opencode", message, options);
  }

  override with({ message = this.message, ...changes }: ProviderTurnErrorChanges): OpencodeTurnError {
    return new OpencodeTurnError(message, { ...madeWith(this, changes), ...changes });
  }
}

export type GrokTurnErrorOptions = ProviderTurnErrorOptions;

/** A failed Grok turn, or a request Grok or the session refused. */
export class GrokTurnError extends ProviderTurnError {
  override name = "GrokTurnError";
  constructor(message: string, options: GrokTurnErrorOptions = {}) {
    super("grok", message, options);
  }

  override with({ message = this.message, ...changes }: ProviderTurnErrorChanges): GrokTurnError {
    return new GrokTurnError(message, { ...madeWith(this, changes), ...changes });
  }
}

export interface HermesTurnErrorOptions extends ProviderTurnErrorOptions {
  /** The session the failure belongs to, kept so a host can resume it or
   * clear a lost turn (`/discard`) after `turn_outcome_unknown`. */
  sessionId?: string;
}

/** A failed Hermes turn or a request Hermes refused, with its `code`, such as
 * `session_not_found`, `model_refused` or `turn_outcome_unknown`. */
export class HermesTurnError extends ProviderTurnError {
  override name = "HermesTurnError";
  readonly sessionId?: string;
  constructor(message: string, options: HermesTurnErrorOptions = {}) {
    super("hermes", message, options);
    if (options.sessionId !== undefined) this.sessionId = options.sessionId;
  }

  override with({
    message = this.message,
    ...changes
  }: ProviderTurnErrorChanges<HermesTurnErrorOptions>): HermesTurnError {
    return new HermesTurnError(message, {
      ...madeWith(this, changes),
      ...withoutUndefined({ sessionId: this.sessionId }),
      ...changes,
    });
  }
}

/** Thrown by a {@link CodexServerRequestHandler} for a method it does not
 * take: the server gets "method not found", as if nothing were registered. */
export class UnsupportedServerRequestError extends Error {
  constructor(method: string) {
    super(`Unsupported server request: ${method}`);
    this.name = "UnsupportedServerRequestError";
  }
}

/** A steer the session could not hand to the running turn: none is running,
 * or the turn is past the point of taking more input. The host can send the
 * same words as the next turn instead. */
export class SteerRejectedError extends Error {
  override readonly name = "SteerRejectedError";
}

/** A steer that went out and was never answered: the turn may have taken it or
 * not. Sending the same words again could have them carried out twice. */
export class SteerOutcomeUnknownError extends Error {
  override readonly name = "SteerOutcomeUnknownError";
}

/** Whether an error is one of the library's own, which a host already knows how to take. */
export function isTypedError(error: unknown): error is Error {
  return [
    ProviderTurnError,
    AbortError,
    TimeoutError,
    SessionStateError,
    SteerRejectedError,
    SteerOutcomeUnknownError,
    MissingCliError,
    MissingFolderError,
  ].some((known) => error instanceof known);
}

/** The error a run stopped by its signal rejects with, e.g. "codex run aborted". */
export function runAborted(cli: string): AbortError {
  return new AbortError(`${cli} run aborted`);
}

/** The error a run stopped by its timeout rejects with. */
export function runTimedOut(cli: string, timeoutMs: number | undefined): TimeoutError {
  return new TimeoutError(`${cli} run timed out after ${timeoutMs}ms`);
}
