// src/claude/session.ts
import { randomUUID } from "node:crypto";

// src/internal.ts
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function optionalString(value) {
  return typeof value === "string" ? value : void 0;
}
function trimmedText(value) {
  return optionalString(value)?.trim() || void 0;
}
function optionalNumber(value) {
  return typeof value === "number" ? value : void 0;
}
function optionalBoolean(value) {
  return typeof value === "boolean" ? value : void 0;
}
function optionalRecord(value) {
  return isRecord(value) ? value : void 0;
}
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
function withoutUndefined(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== void 0));
}
function safeCallback(use) {
  try {
    const result = use();
    if (result !== null && typeof result === "object" && typeof result.then === "function") {
      void Promise.resolve(result).catch(() => {
      });
    }
  } catch {
  }
}
function normalizeSummary(value) {
  if (typeof value !== "string") return void 0;
  const summary = value.replace(/\s+/g, " ").trim();
  return summary || void 0;
}

// src/errors.ts
var AbortError = class extends Error {
  name = "AbortError";
  constructor(message = "Aborted") {
    super(message);
  }
};
var TimeoutError = class extends Error {
  name = "TimeoutError";
  constructor(message = "Timed out") {
    super(message);
  }
};
var MissingCliError = class extends Error {
  name = "MissingCliError";
  cli;
  constructor(cli) {
    super(`\`${cli}\` CLI not found. Install it and make sure it is on your PATH.`);
    this.cli = cli;
  }
};
var MissingFolderError = class extends Error {
  name = "MissingFolderError";
  cwd;
  constructor(cwd) {
    super(`The working folder ${cwd} does not exist or is not a folder.`);
    this.cwd = cwd;
  }
};
var SessionStateError = class extends Error {
  name = "SessionStateError";
  code;
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
};
var ProviderTurnError = class _ProviderTurnError extends Error {
  name = "ProviderTurnError";
  provider;
  kind;
  code;
  /** Whether sending the same turn again may succeed: for a usage limit, once
   * it resets (`resetAt`, when the provider says). */
  retryable;
  resetAt;
  /** Exit code of the provider's process, when that is how the turn failed. */
  exitCode;
  stopReason;
  text;
  constructor(provider, message, options = {}) {
    super(message, options.cause === void 0 ? void 0 : { cause: options.cause });
    this.provider = provider;
    this.kind = options.kind ?? "provider_error";
    this.retryable = options.retryable ?? this.kind === "usage_limit";
    if (options.code !== void 0) this.code = options.code;
    if (options.resetAt !== void 0) this.resetAt = options.resetAt;
    if (options.exitCode !== void 0) this.exitCode = options.exitCode;
    if (options.stopReason !== void 0) this.stopReason = options.stopReason;
    if (options.text !== void 0) this.text = options.text;
  }
  /** A copy of this error with `changes`, everything else kept. Its cause is
   * this error when this one has none. Every subclass answers with its own
   * class, and one with fields of its own keeps those too. */
  with({ message = this.message, ...changes }) {
    return new _ProviderTurnError(this.provider, message, { ...madeWith(this, changes), ...changes });
  }
};
function madeWith(error, changes) {
  const { kind, code, resetAt, exitCode, stopReason, text } = error;
  const retryable = changes.kind === void 0 || changes.kind === kind ? error.retryable : void 0;
  return {
    ...withoutUndefined({ code, resetAt, exitCode, stopReason, text, retryable }),
    kind,
    cause: error.cause ?? error
  };
}
function turnError(provider, message, options) {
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
function invalidOptions(provider, message, code = "invalid_options") {
  return turnError(provider, message, { kind: "invalid_request", code });
}
function busyError(provider, what) {
  return (sessionId) => turnError(provider, `${what} ${sessionId} is busy`, { kind: "invalid_request", code: "session_busy", sessionId });
}
function runnerFailure(provider, what, cause) {
  return turnError(provider, `The runner failed on ${what}: ${errorMessage(cause)}`, { code: "internal_error", cause });
}
var CodexTurnError = class _CodexTurnError extends ProviderTurnError {
  name = "CodexTurnError";
  constructor(message, options) {
    super("codex", message, options);
  }
  with({ message = this.message, ...changes }) {
    return new _CodexTurnError(message, { ...madeWith(this, changes), ...changes });
  }
};
var AgyTurnError = class _AgyTurnError extends ProviderTurnError {
  name = "AgyTurnError";
  broken;
  constructor(message, options = {}) {
    super("agy", message, options.broken ? { ...options, retryable: false } : options);
    this.broken = options.broken ?? false;
  }
  with({ message = this.message, ...changes }) {
    return new _AgyTurnError(message, { ...madeWith(this, changes), broken: this.broken, ...changes });
  }
};
var AgyAuthError = class _AgyAuthError extends AgyTurnError {
  name = "AgyAuthError";
  /** The sign-in link agy printed, when it printed one. */
  url;
  data;
  constructor(message, options = {}) {
    super(message, { ...options, kind: "auth_required" });
    if (options.url !== void 0) this.url = options.url;
    if (options.data !== void 0) this.data = options.data;
  }
  with({ message = this.message, ...changes }) {
    const { url, data } = this;
    return new _AgyAuthError(message, { ...madeWith(this, changes), ...withoutUndefined({ url, data }), ...changes });
  }
};
var OpencodeTurnError = class _OpencodeTurnError extends ProviderTurnError {
  name = "OpencodeTurnError";
  constructor(message, options = {}) {
    super("opencode", message, options);
  }
  with({ message = this.message, ...changes }) {
    return new _OpencodeTurnError(message, { ...madeWith(this, changes), ...changes });
  }
};
var GrokTurnError = class _GrokTurnError extends ProviderTurnError {
  name = "GrokTurnError";
  constructor(message, options = {}) {
    super("grok", message, options);
  }
  with({ message = this.message, ...changes }) {
    return new _GrokTurnError(message, { ...madeWith(this, changes), ...changes });
  }
};
var HermesTurnError = class _HermesTurnError extends ProviderTurnError {
  name = "HermesTurnError";
  sessionId;
  constructor(message, options = {}) {
    super("hermes", message, options);
    if (options.sessionId !== void 0) this.sessionId = options.sessionId;
  }
  with({
    message = this.message,
    ...changes
  }) {
    return new _HermesTurnError(message, {
      ...madeWith(this, changes),
      ...withoutUndefined({ sessionId: this.sessionId }),
      ...changes
    });
  }
};
var UnsupportedServerRequestError = class extends Error {
  constructor(method) {
    super(`Unsupported server request: ${method}`);
    this.name = "UnsupportedServerRequestError";
  }
};
var SteerRejectedError = class extends Error {
  name = "SteerRejectedError";
};
var SteerOutcomeUnknownError = class extends Error {
  name = "SteerOutcomeUnknownError";
};
function isTypedError(error) {
  return [
    ProviderTurnError,
    AbortError,
    TimeoutError,
    SessionStateError,
    SteerRejectedError,
    SteerOutcomeUnknownError,
    MissingCliError,
    MissingFolderError
  ].some((known2) => error instanceof known2);
}
function runAborted(cli) {
  return new AbortError(`${cli} run aborted`);
}
function runTimedOut(cli, timeoutMs) {
  return new TimeoutError(`${cli} run timed out after ${timeoutMs}ms`);
}

// src/timing.ts
function createDeferred() {
  let settled = false;
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve17, reject) => {
    resolvePromise = resolve17;
    rejectPromise = reject;
  });
  return {
    promise,
    get settled() {
      return settled;
    },
    resolve(value) {
      settled = true;
      resolvePromise(value);
    },
    reject(error) {
      settled = true;
      rejectPromise(error);
    }
  };
}
function raceTimeout(contenders, ms, onTimeout, { unref = false } = {}) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
    if (unref) timer.unref?.();
  });
  const race = Promise.race([...contenders, timeout]);
  const clear = () => clearTimeout(timer);
  race.then(clear, clear);
  return race;
}
var MAX_TIMER_MS = 2147483647;
function assertTimerMs(name, value, fail) {
  if (value !== void 0 && !(Number.isFinite(value) && value > 0 && value <= MAX_TIMER_MS)) {
    throw fail(`${name} must be a positive number of milliseconds, at most ${MAX_TIMER_MS}`);
  }
}
function assertTimeoutMs(value, fail) {
  if (value !== void 0 && !(Number.isFinite(value) && value >= 0 && value <= MAX_TIMER_MS)) {
    throw fail(`timeoutMs must be from 0 to ${MAX_TIMER_MS} milliseconds; leave it out for no limit`);
  }
}
function sleep(ms, signal, { unref = false } = {}) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve17) => {
    const settle = (passed) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve17(passed);
    };
    const onAbort = () => settle(false);
    const timer = setTimeout(() => settle(true), ms);
    if (unref) timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function startDeadline(ms, signal) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = setTimeout(stop, ms);
  timer.unref?.();
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  };
}
async function settledWithin(work, ms, signal) {
  const settled = new AbortController();
  const stop = () => settled.abort();
  work.then(stop, stop);
  if (signal?.aborted) return;
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await new Promise((resolve17) => {
      settled.signal.addEventListener("abort", () => resolve17(), { once: true });
      if (ms !== void 0) void sleep(ms, settled.signal, { unref: true }).then(() => resolve17());
    });
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
function createClock(expired) {
  let timer;
  const stop = () => {
    clearTimeout(timer);
    timer = void 0;
  };
  return {
    get running() {
      return timer !== void 0;
    },
    start(ms) {
      stop();
      timer = setTimeout(() => {
        timer = void 0;
        expired();
      }, ms);
      timer.unref?.();
    },
    stop
  };
}
function isoTime(ms) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : void 0;
}

// src/run-limits.ts
var STARTED_AT = /* @__PURE__ */ Symbol("startedAt");
function startedNow(options) {
  return { [STARTED_AT]: Date.now(), ...options };
}
function limitsOf(options) {
  const { signal, timeoutMs, [STARTED_AT]: startedAt } = options;
  return {
    ...withoutUndefined({ signal, timeoutMs }),
    ...startedAt === void 0 ? {} : { [STARTED_AT]: startedAt }
  };
}
function checkLimits(provider, limits) {
  const { signal, timeoutMs } = limits;
  assertTimeoutMs(timeoutMs, (message) => invalidOptions(provider, message));
  if (signal?.aborted) throw runAborted(provider);
  if (timeLeft(limits) === 0) throw runTimedOut(provider, timeoutMs);
}
function timeLeft({ timeoutMs, [STARTED_AT]: startedAt }, now = Date.now()) {
  return timeoutMs === void 0 ? void 0 : Math.max(0, timeoutMs - (startedAt === void 0 ? 0 : now - startedAt));
}
function watchLimits(provider, limits, stop) {
  const started = startedNow(limits);
  const { signal, timeoutMs } = started;
  const left = () => timeLeft(started);
  let timer;
  const dispose = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };
  const stopFor = (reason) => {
    dispose();
    stop(reason);
  };
  const onAbort = () => stopFor(runAborted(provider));
  const onTimeout = () => stopFor(runTimedOut(provider, timeoutMs));
  const ms = left();
  if (signal?.aborted) onAbort();
  else if (ms === 0) onTimeout();
  else {
    signal?.addEventListener("abort", onAbort, { once: true });
    if (ms !== void 0) timer = setTimeout(onTimeout, ms);
  }
  return { left, dispose };
}
async function openWithin(provider, limits, open) {
  checkLimits(provider, limits);
  const started = startedNow(limits);
  const opening = new AbortController();
  let gaveUp;
  const watch = watchLimits(provider, started, (reason) => {
    gaveUp = reason;
    opening.abort();
  });
  try {
    const opened = await open(opening.signal);
    return { opened, limits: started, gaveUp };
  } catch (error) {
    throw gaveUp ?? error;
  } finally {
    watch.dispose();
  }
}

// src/providers.ts
function frozen(capabilities) {
  return Object.freeze(capabilities);
}
var PROVIDER_CAPABILITIES = Object.freeze({
  claude: frozen({
    serviceTiers: false,
    multiTurn: true,
    steering: true,
    compaction: true,
    compactionFocus: true,
    sideFork: true,
    lastingFork: true,
    deleteSession: true,
    mcpStatus: true,
    mcpElicitation: true,
    toolHooks: true,
    permissionCallback: false,
    readOnlyTurns: true,
    images: false,
    turnSettings: false
  }),
  codex: frozen({
    serviceTiers: true,
    multiTurn: true,
    steering: true,
    compaction: true,
    compactionFocus: false,
    sideFork: true,
    lastingFork: true,
    deleteSession: false,
    mcpStatus: true,
    mcpElicitation: true,
    toolHooks: false,
    permissionCallback: false,
    readOnlyTurns: true,
    images: true,
    turnSettings: true
  }),
  grok: frozen({
    serviceTiers: false,
    multiTurn: false,
    steering: false,
    compaction: false,
    compactionFocus: false,
    sideFork: false,
    lastingFork: false,
    deleteSession: false,
    mcpStatus: false,
    mcpElicitation: false,
    toolHooks: false,
    permissionCallback: true,
    readOnlyTurns: false,
    images: false,
    turnSettings: false
  }),
  agy: frozen({
    serviceTiers: false,
    multiTurn: true,
    steering: true,
    compaction: true,
    compactionFocus: true,
    sideFork: true,
    lastingFork: true,
    deleteSession: true,
    mcpStatus: false,
    mcpElicitation: false,
    toolHooks: false,
    permissionCallback: true,
    readOnlyTurns: false,
    images: true,
    turnSettings: true
  }),
  opencode: frozen({
    serviceTiers: false,
    multiTurn: true,
    steering: true,
    compaction: true,
    compactionFocus: false,
    sideFork: true,
    lastingFork: true,
    deleteSession: true,
    mcpStatus: false,
    mcpElicitation: false,
    toolHooks: false,
    permissionCallback: true,
    readOnlyTurns: true,
    images: true,
    turnSettings: true
  }),
  hermes: frozen({
    serviceTiers: true,
    multiTurn: true,
    steering: true,
    compaction: true,
    compactionFocus: true,
    sideFork: true,
    lastingFork: true,
    deleteSession: true,
    mcpStatus: false,
    mcpElicitation: true,
    toolHooks: false,
    permissionCallback: true,
    readOnlyTurns: false,
    images: true,
    turnSettings: true
  })
});

// src/supported-options.ts
var LISTED = {
  isolated: { session: ["claude", "agy", "opencode", "hermes"], turn: [], codexRun: true },
  ephemeral: { session: ["agy", "opencode", "hermes"], turn: [] },
  forkSessionId: { session: ["claude", "agy", "opencode", "hermes"], turn: [], codexRun: true },
  appendSystemPrompt: { session: ["claude", "codex", "agy", "opencode", "grok"], turn: [] },
  mcpServers: { session: ["claude", "agy", "opencode", "hermes", "grok"], turn: [] },
  permissionMode: { session: ["claude", "opencode"], turn: [] },
  mode: { session: ["agy", "opencode", "hermes"], turn: ["agy", "opencode", "hermes"] },
  sandboxPolicy: { session: [], turn: ["codex"], codexRun: true },
  tools: { session: ["claude"], turn: [], emptyAsks: true },
  allowedTools: { session: ["claude"], turn: [] },
  disallowedTools: { session: ["claude"], turn: [] },
  dangerouslySkipPermissions: { session: ["agy", "hermes"], turn: [] },
  dangerouslyBypassApprovalsAndSandbox: { session: ["codex"], turn: [] },
  hooks: { session: ["claude"], turn: [] },
  serviceTier: { session: ["hermes"], turn: ["codex", "hermes"], codexRun: true, emptyAsks: true },
  config: { session: ["codex", "opencode"], turn: [], codexRun: false },
  settings: { session: ["claude"], turn: [] },
  settingSources: { session: ["claude"], turn: [], emptyAsks: true },
  strictMcpConfig: { session: ["claude"], turn: [] },
  newSessionId: { session: ["claude"], turn: [] },
  resumeSessionId: { session: ["claude", "codex", "agy", "opencode", "hermes", "grok"], turn: [] },
  model: {
    session: ["claude", "codex", "agy", "opencode", "hermes", "grok"],
    turn: ["codex", "agy", "opencode", "hermes"]
  },
  // A Codex session has none of its own: each turn says its effort.
  effort: {
    session: ["claude", "agy", "opencode", "hermes", "grok"],
    turn: ["codex", "agy", "opencode", "hermes"],
    codexRun: true
  },
  turnCwd: { session: [], turn: ["codex"], codexRun: true },
  forkConfig: { session: [], turn: [], codexRun: true },
  profile: { session: ["hermes"], turn: [] },
  geminiDir: { session: ["agy"], turn: [] },
  appDataDir: { session: ["agy"], turn: [] },
  authMethod: { session: ["agy"], turn: [] },
  eagerMcpServers: { session: ["agy"], turn: [] },
  // A CLI that runs already, with an account, permissions or a conversation of its own.
  process: { session: ["agy"], turn: [] },
  appServerClient: { session: [], turn: [], codexRun: true },
  appServerSession: { session: [], turn: [], codexRun: true }
};
var BOUNDARIES = LISTED;
function asks(value, { emptyAsks = false }) {
  if (value === void 0 || value === false || value === "" || value === null && !emptyAsks) return false;
  return emptyAsks || value === null || typeof value !== "object" || Object.keys(value).length > 0;
}
var RENAMED = /* @__PURE__ */ new Map([
  ["developerInstructions", "appendSystemPrompt"],
  ["reasoningEffort", "effort"]
]);
function refuse(provider, what, options, takes) {
  const given = new Map(Object.entries(options));
  for (const [name, now] of RENAMED) {
    if (asks(given.get(name), {}))
      throw invalidOptions(provider, `\`${name}\` is now \`${now}\``, "option_unsupported");
  }
  for (const [name, takers2] of Object.entries(BOUNDARIES)) {
    if (takes(takers2) || !asks(given.get(name), takers2)) continue;
    const instead = what === "turn" && takers2.session.includes(provider) ? ": set it on the session" : "";
    throw invalidOptions(provider, `A ${provider} ${what} takes no \`${name}\`${instead}`, "option_unsupported");
  }
}
function refuseImages(provider, what, options) {
  const { imagePaths } = options;
  if (imagePaths?.length) throw invalidOptions(provider, `A ${provider} ${what} takes no images`, "option_unsupported");
}
function refuseUnsupportedSessionOptions(provider, options) {
  refuse(provider, "session", options, ({ session }) => session.includes(provider));
  const servers = "mcpServers" in options ? options.mcpServers : void 0;
  const named = provider === "claude";
  if (asks(servers, BOUNDARIES.mcpServers) && Array.isArray(servers) === named) {
    throw invalidOptions(
      provider,
      `${provider} takes \`mcpServers\` as ${named ? "an object with a server under each name" : "a list of servers, each with its `name`"}`
    );
  }
}
var refuseUnsupportedCodexRunOptions = (options) => refuse("codex", "run", options, ({ session, codexRun }) => codexRun ?? session.includes("codex"));
function refuseUnsupportedCompactOptions(provider, options) {
  refuse(provider, "compaction", options, () => false);
  refuseImages(provider, "compaction", options);
}
function refuseUnsupportedTurnOptions(provider, options) {
  refuse(provider, "turn", options, ({ turn }) => turn.includes(provider));
  if (!PROVIDER_CAPABILITIES[provider].images) refuseImages(provider, "turn", options);
}

// src/admission.ts
function assertAdmissible(provider, what, options, assertFree) {
  assertFree();
  checkLimits(provider, options);
  (what === "turn" ? refuseUnsupportedTurnOptions : refuseUnsupportedCompactOptions)(provider, options);
}

// src/callbacks.ts
var copied = (told) => [structuredClone(told)];
function guarded(over, given) {
  const tell = (callback, handOver = (...args) => args) => callback && ((...args) => {
    if (over()) return;
    const own = handOver(...args);
    safeCallback(() => callback.apply(given, own));
  });
  return {
    onSessionId: tell(given.onSessionId),
    onAssistantText: tell(given.onAssistantText),
    onAssistantTextDelta: tell(given.onAssistantTextDelta),
    onThinkingDelta: tell(given.onThinkingDelta),
    onThinkingStart: tell(given.onThinkingStart),
    onThinkingEnd: tell(given.onThinkingEnd),
    onToolUse: tell(given.onToolUse, copied),
    // Made for the host alone: the runner is done with a call once it has its result.
    onToolResult: tell(given.onToolResult),
    onBackgroundAgentUpdate: tell(given.onBackgroundAgentUpdate, copied),
    onStderr: tell(given.onStderr),
    onUsage: tell(given.onUsage, copied),
    onCompaction: tell(given.onCompaction),
    onCompactionStart: tell(given.onCompactionStart),
    onCompactionFailed: tell(given.onCompactionFailed),
    onMcpStatus: tell(given.onMcpStatus, copied),
    onMcpElicitation: given.onMcpElicitation
  };
}
var callbacksUntil = (over, given) => withoutUndefined(guarded(over, given));

// src/executable.ts
import { accessSync, constants, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { extname, posix, resolve as resolvePath, win32 } from "node:path";

// src/child-env.ts
var CLAUDE_STRIPPED_ENV_VARS = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN"
]);
var CODEX_STRIPPED_ENV_VARS = Object.freeze(["CODEX_THREAD_ID"]);
var AGY_STRIPPED_ENV_VARS = Object.freeze(["ANTIGRAVITY_CONVERSATION_ID"]);
var OPENCODE_STRIPPED_ENV_VARS = Object.freeze([
  "OPENCODE",
  "OPENCODE_CLIENT",
  "OPENCODE_SESSION_ID",
  "OPENCODE_TERMINAL"
]);
var HERMES_STRIPPED_ENV_VARS = Object.freeze([
  "HERMES_SESSION_ID",
  "HERMES_SESSION_KEY",
  "HERMES_GATEWAY_SESSION",
  "HERMES_AGENT",
  "HERMES_EXEC_ASK",
  "HERMES_QUIET",
  "HERMES_RPC_SOCKET",
  "HERMES_RPC_TOKEN",
  "HERMES_KERNEL_SENTINEL",
  "HERMES_KERNEL_PARENT_PROCESS_HANDLE"
]);
var GROK_STRIPPED_ENV_VARS = Object.freeze([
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
  "CURSOR_AGENT"
]);
function strippedEnvVars(cli) {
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
function spellings(env, name, platform) {
  if (platform !== "win32") return env[name] === void 0 ? [] : [name];
  const upper = name.toUpperCase();
  return Object.keys(env).filter((key) => key.toUpperCase() === upper && env[key] !== void 0).sort();
}
function envValue(env, name, platform = process.platform) {
  const [key] = spellings(env, name, platform);
  return key === void 0 ? void 0 : env[key];
}
function removeEnv(env, name, platform = process.platform) {
  for (const key of spellings(env, name, platform)) delete env[key];
}
function childEnv(cli, base = process.env, platform = process.platform) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== void 0) env[key] = value;
  }
  for (const name of strippedEnvVars(cli)) removeEnv(env, name, platform);
  return env;
}

// src/executable.ts
function resolveExecutable(name, env, { cwd = process.cwd(), platform = process.platform } = {}) {
  if (platform === "win32") return resolveWindowsExecutable(name, env, cwd);
  const isExecutable = (candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  if (name.includes("/")) {
    const candidate = resolvePath(cwd, name);
    return isExecutable(candidate) ? candidate : void 0;
  }
  for (const dir of (env.PATH ?? "").split(posix.delimiter)) {
    if (!dir) continue;
    const candidate = resolvePath(cwd, dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return void 0;
}
async function resolveRealPath(executable, env, options = {}) {
  if ((options.platform ?? process.platform) === "win32") return null;
  const found = resolveExecutable(executable, env, options);
  if (!found) return null;
  return realpath(found).catch(() => null);
}
function resolveWindowsExecutable(name, env, cwd) {
  const extensions = (envValue(env, "PATHEXT", "win32") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((extension) => extension.toLowerCase());
  const candidates = (base) => [
    ...extname(base) ? [base] : [],
    ...extensions.map((extension) => base + extension)
  ];
  const isFile = (candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  if (/[\\/]/.test(name)) return candidates(resolvePath(cwd, name)).find(isFile);
  for (const entry of (envValue(env, "PATH", "win32") ?? "").split(win32.delimiter)) {
    const dir = entry.replace(/"/g, "");
    if (!dir) continue;
    const found = candidates(resolvePath(cwd, dir, name)).find(isFile);
    if (found) return found;
  }
  return void 0;
}
var CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;
function escapeBatchArgument(arg) {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(CMD_META_CHARS, "^$1").replace(CMD_META_CHARS, "^$1");
}
function systemProgram(name) {
  return win32.join(envValue(process.env, "SystemRoot", "win32") ?? "C:\\Windows", "System32", name);
}
function executableFrom(cwd, executablePath) {
  return executablePath && /[\\/]/.test(executablePath) ? resolvePath(cwd, executablePath) : executablePath;
}
function launchCommand(command, args, env, {
  cwd = process.cwd(),
  platform = process.platform,
  replacedSpawn = false
} = {}) {
  if (platform !== "win32") return { command, args: [...args], options: {} };
  const found = resolveWindowsExecutable(command, env, cwd);
  if (!found && !replacedSpawn && !/[\\/]/.test(command)) {
    throw Object.assign(new Error(`spawn ${command} ENOENT`), {
      code: "ENOENT",
      syscall: `spawn ${command}`,
      path: command
    });
  }
  const resolved2 = found ?? command;
  if (!/\.(cmd|bat)$/i.test(resolved2)) return { command: resolved2, args: [...args], options: {} };
  if (args.some((arg) => /[\r\n]/.test(arg))) {
    throw new Error(`cmd.exe cannot pass a line break in an argument to ${resolved2}`);
  }
  const line2 = [win32.normalize(resolved2).replace(CMD_META_CHARS, "^$1"), ...args.map(escapeBatchArgument)].join(" ");
  return {
    command: envValue(env, "ComSpec", "win32") || envValue(process.env, "ComSpec", "win32") || systemProgram("cmd.exe"),
    args: ["/d", "/s", "/c", `"${line2}"`],
    options: { windowsVerbatimArguments: true }
  };
}

// src/process.ts
import { spawn as nodeSpawn } from "node:child_process";
import { statSync as statSync2 } from "node:fs";
var SIGTERM_GRACE_MS = 2e3;
var hasCode = (error, code) => error instanceof Error && "code" in error && error.code === code;
var isMissingExecutable = (error) => hasCode(error, "ENOENT");
function spawnFailure(error, cli, cwd) {
  return isMissingExecutable(error) ? missingCli(cli, cwd) : error;
}
function missingCli(cli, cwd) {
  return statSync2(cwd, { throwIfNoEntry: false })?.isDirectory() ? new MissingCliError(cli) : new MissingFolderError(cwd);
}
var launchFor = (spawnFn, command, args, env, cwd) => launchCommand(command, args, env, { cwd, replacedSpawn: spawnFn !== nodeSpawn });
function spawnCli(options) {
  try {
    const launch = launchFor(options.spawnFn, options.command, options.args, options.env, options.cwd);
    return options.spawnFn(launch.command, launch.args, {
      ...launch.options,
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      // A host with no console of its own would flash one on Windows.
      windowsHide: true
    });
  } catch (error) {
    throw spawnFailure(error, options.cli, options.cwd);
  }
}
var EXIT_DRAIN_MS = 500;
function releaseOutput(child) {
  for (const stream of [child.stdout, child.stderr]) {
    stream?.push(null);
    stream?.destroy();
  }
}
var GROUP_POLL_MS = 20;
function groupLives(child) {
  if (child.pid === void 0 || process.platform === "win32") return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
}
function superviseChild(child, {
  onOutputError,
  ownGroup = true,
  leavesDaemon = false,
  unref = false
}) {
  const ended = createDeferred();
  let stopping = false;
  let killed = false;
  let drain;
  const end = (how) => {
    if (ended.settled) return;
    clearTimeout(drain);
    ended.resolve(how);
  };
  const kill = (signal) => {
    killed ||= signal === "SIGKILL";
    if (process.platform === "win32" ? !leavesDaemon : ownGroup) signalProcessTree(child, signal);
    else child.kill(signal);
  };
  const stop = (first) => {
    if (stopping || ended.settled) return;
    stopping = true;
    void terminateTree(kill, ended, { unref, ...first ? { first } : {} }).then(() => {
      if (ended.settled) return;
      releaseOutput(child);
      child.unref();
      end({ kind: "abandoned" });
    });
  };
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("error", (error) => {
      if (stopping || ended.settled) return;
      stop();
      onOutputError(error);
    });
  }
  child.on("error", (error) => {
    if (child.pid === void 0) end({ kind: "failed", error });
  });
  child.once("exit", (code, signal) => {
    drain = setTimeout(
      () => setImmediate(() => {
        if (ended.settled || stopping) return;
        releaseOutput(child);
        end({ kind: "exited", code, signal });
      }),
      EXIT_DRAIN_MS
    );
    if (unref) drain.unref?.();
  });
  child.once("close", (code, signal) => {
    const endWithGroup = () => {
      if (stopping && !killed && ownGroup && groupLives(child)) setTimeout(endWithGroup, GROUP_POLL_MS);
      else end({ kind: "exited", code, signal });
    };
    endWithGroup();
  });
  return {
    ended: ended.promise,
    get over() {
      return ended.settled;
    },
    stop
  };
}
function writePrompt(child, prompt) {
  const stdin = child.stdin;
  if (!stdin) return;
  stdin.on("error", () => {
  });
  stdin.end(prompt);
}
function terminateTree(kill, exited, {
  first = "SIGTERM",
  graceMs = SIGTERM_GRACE_MS,
  unref = false
} = {}) {
  let timer;
  const afterGrace = (next) => {
    timer = setTimeout(next, graceMs);
    if (unref) timer.unref?.();
  };
  const send = (signal) => {
    try {
      kill(signal);
    } catch {
    }
  };
  const gaveUp = new Promise((resolve17) => {
    const killForGood = () => {
      send("SIGKILL");
      afterGrace(resolve17);
    };
    if (first === "SIGKILL") return killForGood();
    send(first);
    afterGrace(() => {
      if (!exited.settled) killForGood();
    });
  });
  const stopped = Promise.race([exited.promise.then(() => {
  }), gaveUp]);
  const clear = () => clearTimeout(timer);
  stopped.then(clear, clear);
  return stopped;
}
function signalProcessTree(child, signal) {
  if (child.pid && process.platform === "win32") {
    void killWindowsTree(child, signal);
    return;
  }
  if (child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
    }
  }
  signalChild(child, signal);
}
function signalChild(child, signal) {
  try {
    child.kill(signal);
  } catch {
  }
}
var runTaskkill = (args) => new Promise((resolve17, reject) => {
  const killer = nodeSpawn(systemProgram("taskkill.exe"), args, { stdio: "ignore", windowsHide: true });
  killer.once("error", reject);
  killer.once("exit", (code) => resolve17(code === 0));
});
async function killWindowsTree(child, signal, taskkill = runTaskkill) {
  const stopTree = async (...force) => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    return taskkill(["/pid", String(child.pid), "/T", ...force]).catch(() => false);
  };
  if (signal !== "SIGKILL" && await stopTree()) return;
  if (!await stopTree("/F")) signalChild(child, signal);
}

// src/listeners.ts
function tellEach(listeners, tell) {
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) tell(listener);
  }
}

// src/close-notice.ts
function createCloseNotice() {
  const handlers = /* @__PURE__ */ new Set();
  let reason;
  let told;
  return {
    because(error) {
      reason ??= error;
    },
    tell(error) {
      if (told) return;
      const why = reason ?? error;
      told = why;
      tellEach(handlers, (handler) => safeCallback(() => handler(why)));
      handlers.clear();
    },
    get reason() {
      return reason;
    },
    get told() {
      return told;
    },
    onClose(handler) {
      const why = told;
      if (why) {
        safeCallback(() => handler(why));
        return () => {
        };
      }
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    }
  };
}

// src/session-life.ts
function createSessionLife({ name, busy, shut }) {
  const notice = createCloseNotice();
  let gone;
  let closedOver;
  const putAway = async (close) => {
    try {
      await shut(close);
    } finally {
      notice.tell(close.reason);
    }
  };
  return {
    get closed() {
      return gone !== void 0;
    },
    get told() {
      return notice.told;
    },
    handle: {
      busy: () => gone !== void 0 || busy(),
      leaving: () => gone
    },
    assertFree(active) {
      if (gone) {
        const why = closedOver ? `: ${closedOver.message}` : "";
        throw new SessionStateError("closed", `${name} is closed${why}`, withoutUndefined({ cause: closedOver }));
      }
      if (active) throw new SessionStateError("busy", `${name} already has an active turn`);
    },
    because: notice.because,
    tell: notice.tell,
    onClose: notice.onClose,
    close(reason, { byHost = false } = {}) {
      if (gone) return gone;
      const done = createDeferred();
      gone = done.promise;
      void gone.catch(() => {
      });
      notice.because(reason);
      const why = notice.reason ?? reason;
      if (!byHost) closedOver = why;
      putAway({ reason: why, byHost }).then(done.resolve, done.reject);
      return done.promise;
    }
  };
}

// src/claude/input.ts
function userMessage(prompt, uuid, priority) {
  return {
    type: "user",
    message: { role: "user", content: prompt },
    parent_tool_use_id: null,
    uuid,
    ...priority ? { priority } : {}
  };
}
function createInputQueue() {
  const pending = [];
  let ended = false;
  let wake;
  const upcoming = () => {
    let read;
    const take = () => (read ??= { message: pending.shift() }).message;
    return {
      get done() {
        return take() === void 0;
      },
      get value() {
        return take();
      }
    };
  };
  return {
    push(message) {
      pending.push(message);
      wake?.();
    },
    withdraw: () => pending.splice(0),
    end() {
      pending.length = 0;
      ended = true;
      wake?.();
    },
    iterable: {
      [Symbol.asyncIterator]: () => ({
        async next() {
          while (pending.length === 0 && !ended) {
            await new Promise((resolve17) => {
              wake = resolve17;
            });
          }
          return upcoming();
        }
      })
    }
  };
}

// src/claude/process.ts
import { spawn as nodeSpawn2 } from "node:child_process";

// src/text-stream.ts
import { StringDecoder } from "node:string_decoder";
var MAX_LINE_CHARS = 128 * 1024 * 1024;
function createLineSplitter(onLine, { onTooLong, maxChars = MAX_LINE_CHARS } = {}) {
  let partial = "";
  let unread = "";
  let skipping = false;
  let draining = false;
  const tooLong = () => onTooLong?.(new Error(`The CLI wrote a line of more than ${maxChars} characters`));
  const decoder = createChunkDecoder((text) => {
    unread += text;
    if (draining) return;
    draining = true;
    let start = 0;
    try {
      for (let newline = unread.indexOf("\n"); newline !== -1; newline = unread.indexOf("\n", start)) {
        if (!skipping && partial.length + newline - start > maxChars) tooLong();
        else if (!skipping) onLine(partial + unread.slice(start, newline));
        partial = "";
        skipping = false;
        start = newline + 1;
      }
      if (!skipping) partial += unread.slice(start);
      start = unread.length;
    } finally {
      draining = false;
      unread = unread.slice(start);
    }
    if (partial.length <= maxChars) return;
    partial = "";
    skipping = true;
    tooLong();
  });
  return {
    push: decoder.push,
    flush() {
      decoder.flush();
      const rest = partial + unread;
      if (rest) onLine(rest);
      partial = "";
      unread = "";
    }
  };
}
function createChunkDecoder(onText) {
  const decoder = new StringDecoder("utf8");
  return {
    push(chunk) {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (text) onText(text);
    },
    flush() {
      const rest = decoder.end();
      if (rest) onText(rest);
    }
  };
}

// src/claude/process.ts
var STDERR_TAIL_CHARS = 2e3;
function toSpawnedProcess(child) {
  if (!child.stdin || !child.stdout) {
    throw new Error("Claude process was spawned without stdio pipes");
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  return {
    stdin,
    stdout,
    get killed() {
      return child.killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill(signal) {
      signalProcessTree(child, signal);
      return true;
    },
    on: child.on.bind(child),
    once: child.once.bind(child),
    off: child.off.bind(child)
  };
}
function createClaudeProcess(options) {
  let current;
  let startFailure;
  let outputError;
  let stderrTail = "";
  return {
    get started() {
      return current !== void 0 && startFailure === void 0;
    },
    spawn(spawnOptions) {
      const cwd = spawnOptions.cwd ?? options.cwd;
      let child;
      try {
        child = spawnCli({
          cli: "claude",
          spawnFn: options.spawnFn ?? nodeSpawn2,
          command: spawnOptions.command,
          args: spawnOptions.args,
          cwd,
          env: spawnOptions.env
        });
      } catch (error) {
        startFailure = error;
        throw error;
      }
      const supervisor = superviseChild(child, {
        unref: true,
        onOutputError(error) {
          outputError = error;
        }
      });
      current = { child, supervisor };
      startFailure = void 0;
      outputError = void 0;
      child.on("error", (error) => {
        if (child.pid === void 0) startFailure = spawnFailure(error, "claude", cwd);
      });
      const stderr = createChunkDecoder((text) => {
        stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
        options.onStderr(text);
      });
      child.stderr?.on("data", (chunk) => stderr.push(chunk));
      child.stderr?.on("end", () => stderr.flush());
      const { signal } = spawnOptions;
      const stop = () => supervisor.stop();
      if (signal.aborted) stop();
      signal.addEventListener("abort", stop, { once: true });
      void supervisor.ended.then(() => signal.removeEventListener("abort", stop));
      return toSpawnedProcess(child);
    },
    exitError(cause) {
      const why = startFailure ?? outputError ?? cause;
      if (isTypedError(why)) return why;
      const detail = why instanceof Error ? why.message : "Claude process exited";
      const tail = stderrTail.trim();
      const exitCode = current?.child.exitCode ?? void 0;
      return new ProviderTurnError("claude", tail && !detail.includes(tail) ? `${detail}: ${tail}` : detail, {
        ...withoutUndefined({ exitCode, cause: why }),
        code: "process_exited"
      });
    },
    async kill() {
      current?.supervisor.stop();
      await current?.supervisor.ended;
    }
  };
}

// src/claude/connection.ts
var messageName = (message) => isRecord(message) && typeof message.type === "string" ? `${message.type} message` : "message";
function createClaudeConnection(options) {
  const input = createInputQueue();
  const cli = createClaudeProcess({ cwd: options.cwd, spawnFn: options.spawnFn, onStderr: options.onStderr });
  let runtime;
  const stopped = new AbortController();
  let explaining;
  const readMessages = async (messages, listeners) => {
    const end = (error, started = cli.started) => {
      if (!stopped.signal.aborted) listeners.end(error, started);
    };
    let heard = false;
    const exited = async (cause) => {
      const exit = cli.exitError(cause);
      if (heard || stopped.signal.aborted || !options.explainExit) return end(exit);
      explaining = options.explainExit(exit, stopped.signal);
      end(await explaining);
    };
    try {
      for await (const message of messages) {
        if (stopped.signal.aborted) return;
        heard = true;
        try {
          listeners.message(message);
        } catch (error) {
          return end(runnerFailure("claude", `Claude's ${messageName(message)}`, error), true);
        }
      }
    } catch (error) {
      return exited(error);
    }
    return exited();
  };
  return {
    start() {
      try {
        runtime = options.queryFn({ prompt: input.iterable, options: options.queryOptions(cli.spawn) });
        return runtime;
      } catch (error) {
        throw cli.exitError(error);
      }
    },
    listen(listeners) {
      if (runtime) void readMessages(runtime, listeners);
    },
    send: input.push,
    withdraw: input.withdraw,
    async stop() {
      stopped.abort();
      input.end();
      try {
        runtime?.close();
      } catch {
      }
      await Promise.all([cli.kill(), explaining]);
    }
  };
}

// src/ask-host.ts
async function askHost(callback, signals) {
  const cancelled = { outcome: "cancelled" };
  if (signals.some((signal) => signal.aborted)) return cancelled;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  for (const signal of signals) signal.addEventListener("abort", cancel, { once: true });
  try {
    const answer = await new Promise((resolve17) => {
      controller.signal.addEventListener("abort", () => resolve17(cancelled), { once: true });
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return callback({ signal: controller.signal });
      }).then(
        (value) => resolve17({ outcome: "answered", value }),
        (error) => resolve17({ outcome: "threw", error })
      );
    });
    return controller.signal.aborted ? cancelled : answer;
  } finally {
    for (const signal of signals) signal.removeEventListener("abort", cancel);
  }
}

// src/mcp-elicitation.ts
async function answerMcpElicitation(callback, request, signals) {
  if (!callback) return { action: "decline" };
  const answer = await askHost((context) => callback(request, context), signals);
  return answer.outcome === "answered" ? answer.value : { action: "cancel" };
}
var formSchema = (given) => isRecord(given) && Object.keys(given).length > 0 ? given : { type: "object", properties: {} };

// src/claude/elicitation.ts
function claudeElicitationRequest(request) {
  const { serverName, message } = request;
  if (request.mode === "url") {
    return request.url ? { serverName, message, mode: "url", url: request.url } : void 0;
  }
  return {
    serverName,
    message,
    mode: "form",
    requestedSchema: formSchema(request.requestedSchema)
  };
}
function claudeElicitationHandler(activeTurn) {
  return (request, { signal }) => {
    const turn = activeTurn();
    const elicitation = claudeElicitationRequest(request);
    if (!turn || !elicitation) return Promise.resolve({ action: "decline" });
    return answerMcpElicitation(turn.callbacks.onMcpElicitation, elicitation, [
      signal,
      turn.stopped
    ]);
  };
}

// src/usage.ts
function tokenUsage(counts, model, contextWindow) {
  return {
    contextTokens: counts.contextTokens,
    inputTokens: counts.inputTokens,
    cachedInputTokens: counts.cachedInputTokens,
    outputTokens: counts.outputTokens,
    ...model ? { model } : {},
    ...contextWindow !== void 0 ? { contextWindow } : {}
  };
}
var GPT_5_CONTEXT_WINDOW = 272e3;
var GPT_5_6_CONTEXT_WINDOW = 372e3;
var KNOWN_CONTEXT_WINDOWS = Object.freeze({
  "gpt-5.2": GPT_5_CONTEXT_WINDOW,
  "gpt-5.4": GPT_5_CONTEXT_WINDOW,
  "gpt-5.4-mini": GPT_5_CONTEXT_WINDOW,
  "gpt-5.5": GPT_5_CONTEXT_WINDOW,
  "gpt-5.6-luna": GPT_5_6_CONTEXT_WINDOW,
  "gpt-5.6-sol": GPT_5_6_CONTEXT_WINDOW,
  "gpt-5.6-terra": GPT_5_6_CONTEXT_WINDOW,
  "codex-auto-review": GPT_5_CONTEXT_WINDOW
});
var CLAUDE_DEFAULT_CONTEXT_WINDOW = 2e5;
var CLAUDE_1M_CONTEXT_WINDOW = 1e6;
var CLAUDE_CONTEXT_WINDOWS = Object.freeze({
  "claude-opus-4-7": CLAUDE_1M_CONTEXT_WINDOW,
  "claude-opus-4-8": CLAUDE_1M_CONTEXT_WINDOW
});
var CLAUDE_MODEL_ID = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?!\d)/;
function claudeContextWindow(id) {
  if (/\[1m\]|[-_]1m\b/.test(id)) return CLAUDE_1M_CONTEXT_WINDOW;
  const match = CLAUDE_MODEL_ID.exec(id);
  if (!match) {
    return /fable|mythos/.test(id) ? CLAUDE_1M_CONTEXT_WINDOW : CLAUDE_DEFAULT_CONTEXT_WINDOW;
  }
  const [, family, major, minor] = match;
  const canonical = `claude-${family}-${major}${minor !== void 0 ? `-${minor}` : ""}`;
  if (Object.hasOwn(CLAUDE_CONTEXT_WINDOWS, canonical)) {
    return CLAUDE_CONTEXT_WINDOWS[canonical];
  }
  if (family === "fable" || family === "mythos") return CLAUDE_1M_CONTEXT_WINDOW;
  return Number(major) >= 5 ? CLAUDE_1M_CONTEXT_WINDOW : CLAUDE_DEFAULT_CONTEXT_WINDOW;
}
function contextWindowForModel(model) {
  if (!model) return void 0;
  const id = model.trim().toLowerCase().replace(/^.*\//, "").replace(/^[a-z0-9_.-]+:(?=[a-z])/, "");
  if (!id) return void 0;
  if (Object.hasOwn(KNOWN_CONTEXT_WINDOWS, id)) {
    return KNOWN_CONTEXT_WINDOWS[id];
  }
  if (id.includes("claude")) return claudeContextWindow(id);
  if (id.startsWith("gpt-5.6")) return GPT_5_6_CONTEXT_WINDOW;
  if (id.startsWith("gpt-5")) return GPT_5_CONTEXT_WINDOW;
  return void 0;
}
function toTokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
function toContextWindow(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : void 0;
}

// src/claude/usage.ts
function createClaudeSessionState() {
  return { contextWindows: /* @__PURE__ */ new Map() };
}
function knownContextWindow(session, model, reported) {
  return (model !== void 0 ? session.contextWindows.get(model) : void 0) ?? reported ?? contextWindowForModel(model);
}
function toClaudeUsage(usage, model, contextWindow) {
  const input = toTokenCount(usage.input_tokens);
  const cacheRead = toTokenCount(usage.cache_read_input_tokens);
  const cacheCreation = toTokenCount(usage.cache_creation_input_tokens);
  return tokenUsage(
    {
      contextTokens: input + cacheRead + cacheCreation,
      inputTokens: input,
      cachedInputTokens: cacheRead,
      outputTokens: toTokenCount(usage.output_tokens)
    },
    model,
    contextWindow
  );
}
function baseModelId(model) {
  return model.replace(/\[[^\]]*\]$/, "");
}
function qualifyModel(model, sessionModel) {
  if (!model) return sessionModel;
  if (!sessionModel) return model;
  return baseModelId(sessionModel) === baseModelId(model) ? sessionModel : model;
}
function pickPrimaryModel(modelUsage, preferred, allowFallback) {
  const entries = Object.entries(modelUsage);
  if (preferred) {
    const base = baseModelId(preferred);
    const match = entries.find(([key]) => key === preferred) ?? entries.find(([key]) => baseModelId(key) === base);
    if (match) return { model: match[0], contextWindow: toContextWindow(match[1].contextWindow) };
  }
  let best = entries[0];
  if (!allowFallback || !best) return void 0;
  for (const entry of entries) {
    if ((toContextWindow(entry[1].contextWindow) ?? 0) > (toContextWindow(best[1].contextWindow) ?? 0)) {
      best = entry;
    }
  }
  return { model: best[0], contextWindow: toContextWindow(best[1].contextWindow) };
}
function countsTokens(usage) {
  return (usage.input_tokens ?? 0) > 0 || (usage.output_tokens ?? 0) > 0 || (usage.cache_read_input_tokens ?? 0) > 0 || (usage.cache_creation_input_tokens ?? 0) > 0;
}
function createClaudeUsageMeter(session, onUsage) {
  let lastAssistantModel;
  let lastMessageUsage;
  let last;
  let totalsSpanCompaction = false;
  const emit = (usage) => {
    last = usage;
    onUsage(usage);
  };
  return {
    get last() {
      return last;
    },
    message(message) {
      if (message.model === "<synthetic>") return;
      const model = qualifyModel(message.model, session.model);
      if (model) lastAssistantModel = model;
      if (!message.usage) return;
      lastMessageUsage = message.usage;
      emit(toClaudeUsage(message.usage, model, knownContextWindow(session, model)));
    },
    compacted() {
      totalsSpanCompaction = true;
      lastMessageUsage = void 0;
      last = void 0;
    },
    result(line2, isError) {
      for (const [key, entry] of Object.entries(line2.modelUsage)) {
        const window = toContextWindow(entry.contextWindow);
        if (window !== void 0) session.contextWindows.set(key, window);
      }
      const preferred = lastAssistantModel ?? session.model;
      const primary = pickPrimaryModel(line2.modelUsage, preferred, !isError);
      const totalsUsable = !totalsSpanCompaction && (!isError || primary !== void 0);
      const occupancy = lastMessageUsage ?? (totalsUsable && line2.usage && countsTokens(line2.usage) ? line2.usage : void 0);
      if (!occupancy) return;
      const model = primary?.model ?? (isError ? preferred : lastAssistantModel);
      emit(toClaudeUsage(occupancy, model, primary?.contextWindow ?? knownContextWindow(session, model)));
    }
  };
}

// src/claude/context.ts
var CONTEXT_MEASURE_TIMEOUT_MS = 1e4;
async function measureClaudeContext(runtime, session) {
  if (!runtime.getContextUsage) return void 0;
  try {
    const measured = await raceTimeout(
      [runtime.getContextUsage({ detail: "full" })],
      CONTEXT_MEASURE_TIMEOUT_MS,
      () => new Error("timed out"),
      { unref: true }
    );
    const total = measured.totalTokens;
    if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return void 0;
    const model = session.model ?? measured.model;
    return tokenUsage(
      { contextTokens: Math.round(total), inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      model,
      knownContextWindow(session, model, toContextWindow(measured.maxTokens))
    );
  } catch {
    return void 0;
  }
}

// src/claude/options.ts
import { resolve as resolve2 } from "node:path";

// src/own-options.ts
import { resolve } from "node:path";
var TEXTS = [
  "executablePath",
  "model",
  "effort",
  "mode",
  "serviceTier",
  "profile",
  "turnCwd",
  "appendSystemPrompt",
  "resumeSessionId",
  "forkSessionId",
  "newSessionId"
];
function withoutBlank(given) {
  const own = { ...given };
  for (const name of TEXTS) if (own[name] === "") delete own[name];
  return own;
}
var ownEnv = (given) => ({ ...given ?? process.env });
function ownOptions(given) {
  const lists = Object.fromEntries(
    Object.entries(given).flatMap(
      ([name, value]) => Array.isArray(value) ? [[name, [...value]]] : []
    )
  );
  const own = {
    ...withoutBlank(given),
    ...lists,
    ...given.cwd === void 0 ? {} : { cwd: resolve(given.cwd) },
    env: ownEnv(given.env)
  };
  if (!Array.isArray(given.mcpServers)) {
    delete own.mcpServers;
    return own;
  }
  const mcpServers = given.mcpServers.map(
    (server) => "url" in server ? { ...server, ...server.headers ? { headers: { ...server.headers } } : {} } : {
      ...server,
      ...server.args ? { args: [...server.args] } : {},
      ...server.env ? { env: { ...server.env } } : {}
    }
  );
  return { ...own, mcpServers };
}
function ownTurn(given, cwd) {
  return {
    ...withoutBlank(given),
    ...given.imagePaths ? { imagePaths: given.imagePaths.map((path) => resolve(cwd, path)) } : {}
  };
}
function copyPlain(provider, name, value) {
  try {
    const copy = structuredClone(value);
    JSON.stringify(copy);
    return copy;
  } catch (error) {
    throw invalidOptions(provider, `${name} must be plain data: ${errorMessage(error)}`);
  }
}

// src/claude/options.ts
var CLAUDE_INTERRUPT_GRACE_MS = 5e3;
var CLAUDE_FOLLOW_UP_GRACE_MS = 6e4;
var CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS = 5e3;
var CLAUDE_STEER_GRACE_MS = 6e4;
function isPlainObject(value) {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}
function copyConfig(value, within = /* @__PURE__ */ new Set()) {
  const isList = Array.isArray(value);
  if (!isList && !isPlainObject(value)) return value;
  if (within.has(value))
    throw invalidOptions("claude", "an option of a Claude session refers to itself, which its settings can't");
  const inside = /* @__PURE__ */ new Set([...within, value]);
  if (isList) return value.map((entry) => copyConfig(entry, inside));
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, copyConfig(entry, inside)]));
}
function snapshotClaudeSessionOptions(opts) {
  const { cwd, mcpServers, ...others } = withoutBlank(opts);
  return {
    ...others,
    cwd: resolve2(cwd),
    ...withoutUndefined({
      mcpServers: mcpServers && Object.keys(mcpServers).length > 0 ? copyConfig(mcpServers) : void 0,
      env: ownEnv(opts.env),
      tools: copyConfig(opts.tools),
      allowedTools: copyConfig(opts.allowedTools),
      disallowedTools: copyConfig(opts.disallowedTools),
      settingSources: copyConfig(opts.settingSources),
      settings: copyConfig(opts.settings),
      hooks: copyConfig(opts.hooks)
    })
  };
}
function validateClaudeSessionOptions(opts) {
  for (const name of ["interruptGraceMs", "followUpGraceMs", "absorbedFollowUpGraceMs", "steerGraceMs"]) {
    assertTimerMs(name, opts[name], (message) => invalidOptions("claude", message));
  }
  if (opts.newSessionId && opts.resumeSessionId) {
    throw invalidOptions("claude", "newSessionId and resumeSessionId are mutually exclusive \u2014 pass one or the other");
  }
  if (opts.forkSessionId && (opts.newSessionId || opts.resumeSessionId)) {
    throw invalidOptions("claude", "forkSessionId is mutually exclusive with newSessionId and resumeSessionId");
  }
  if (opts.isolated && opts.resumeSessionId) {
    throw invalidOptions("claude", "isolated Claude runs cannot resume a session");
  }
  if (opts.isolated && opts.permissionMode) {
    throw invalidOptions("claude", "isolated Claude runs cannot set a permission mode");
  }
  if (opts.isolated && opts.tools) {
    throw invalidOptions("claude", "isolated Claude runs cannot set tools \u2014 isolated already disables them all");
  }
  if (opts.isolated && opts.allowedTools?.length) {
    throw invalidOptions("claude", "isolated Claude runs cannot allow tools: isolated already disables them all");
  }
  if (opts.isolated && opts.mcpServers) {
    throw invalidOptions("claude", "isolated Claude runs cannot set MCP servers \u2014 isolated already disables MCP");
  }
}
var DENY_EVERY_TOOL = {
  matcher: "*",
  hooks: [
    async () => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "A forked side run may not use tools."
      }
    })
  ]
};
function sdkTools(tools) {
  if (!tools) return void 0;
  if (tools.length === 1 && tools[0] === "default") return { type: "preset", preset: "claude_code" };
  return tools;
}
function claudeSessionQueryOptions(opts, sessionId, executablePath, spawnClaudeCodeProcess) {
  const permissionMode = opts.permissionMode === "manual" ? "default" : opts.permissionMode;
  const tools = opts.isolated ? [] : sdkTools(opts.tools);
  return {
    cwd: opts.cwd,
    env: childEnv("claude", opts.env ?? process.env),
    pathToClaudeCodeExecutable: executablePath,
    spawnClaudeCodeProcess,
    // A fork names its own id alongside the session it copies.
    ...opts.forkSessionId ? { resume: opts.forkSessionId, forkSession: true, sessionId } : opts.resumeSessionId ? { resume: opts.resumeSessionId } : { sessionId },
    // Omitting systemPrompt sends an empty one, not Claude Code's.
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      ...opts.appendSystemPrompt ? { append: opts.appendSystemPrompt } : {}
    },
    includePartialMessages: true,
    ...withoutUndefined({
      model: opts.model,
      effort: opts.effort,
      permissionMode,
      allowDangerouslySkipPermissions: permissionMode === "bypassPermissions" || void 0,
      tools,
      allowedTools: opts.allowedTools?.length ? opts.allowedTools : void 0,
      disallowedTools: opts.disallowedTools?.length ? opts.disallowedTools : void 0,
      settingSources: opts.settingSources,
      settings: opts.settings,
      mcpServers: opts.mcpServers
    }),
    // Over stdin: on the command line any process could read them. This is what
    // needs CLAUDE_MIN_VERSION.
    settingsDelivery: "initialize",
    // An isolated fork has no tools, and refuses any it reaches for anyway; a
    // guarded fork keeps the caller's tools and guard as they are.
    ...opts.forkSessionId && opts.isolated ? { hooks: { ...opts.hooks, PreToolUse: [DENY_EVERY_TOOL, ...opts.hooks?.PreToolUse ?? []] } } : opts.hooks ? { hooks: opts.hooks } : {},
    ...opts.strictMcpConfig ? { strictMcpConfig: true } : {},
    ...opts.isolated ? { strictMcpConfig: true, persistSession: false, extraArgs: { "safe-mode": null } } : opts.forkSessionId ? { persistSession: false } : {}
  };
}

// src/claude/standing.ts
var allAnswered = (turn) => turn.resultSeen && !turn.inputOwed && !turn.agents && turn.reports === "answered";
var STEPS = {
  read(turn) {
    if (turn.measuring) return "leave";
    if (allAnswered(turn) || turn.stopping && turn.resultSeen && !turn.answering) return "settle";
    if (turn.stopping) return "leave";
    if (!turn.resultSeen || turn.agents) return "hold";
    if (turn.answering) return "hold";
    if (turn.inputOwed) return "await-steer";
    return turn.reports === "perhaps-answered" ? "await-absorbed" : "await-answer";
  },
  silent: (turn) => turn.measuring ? "leave" : "settle",
  stopped(turn) {
    if (turn.measuring) return "end";
    if (turn.unread) return "close";
    return turn.resultSeen && !turn.answering ? "interrupt-and-close" : "interrupt";
  },
  settled(turn) {
    if (turn.stopping) return "interrupted";
    if (turn.inputOwed) return "steer-lost";
    return turn.tasks ? "end-and-close" : "end";
  }
};
var nextStep = (occasion, turn) => STEPS[occasion](turn);

// src/claude/endings.ts
var INTERRUPTED = "Claude session closed after an interrupted turn";
function createClaudeEndings(options) {
  const { runtime, session, graces, active, release, closeBecause, failed } = options;
  const interruptGraceMs = graces.interruptGraceMs ?? CLAUDE_INTERRUPT_GRACE_MS;
  const followUpGraceMs = graces.followUpGraceMs ?? CLAUDE_FOLLOW_UP_GRACE_MS;
  const absorbedFollowUpGraceMs = graces.absorbedFollowUpGraceMs ?? CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS;
  const steerGraceMs = graces.steerGraceMs ?? CLAUDE_STEER_GRACE_MS;
  const standingOf = (turn, unread = false) => ({
    ...turn.translator.progress,
    stopping: turn.interruption !== void 0,
    measuring: turn.measuring,
    unread
  });
  const finish = (turn, outcome, measured) => {
    const step = nextStep("settled", standingOf(turn));
    switch (step) {
      case "interrupted":
        closeBecause(INTERRUPTED);
        return;
      case "steer-lost":
        release();
        turn.end({
          error: new ProviderTurnError("claude", "Claude never answered the input sent with steer()", {
            code: "steer_unanswered",
            ...outcome.text ? { text: outcome.text } : {}
          })
        });
        closeBecause("Claude session closed with a steer unanswered");
        return;
      case "end":
      case "end-and-close":
        release();
        turn.end(
          outcome.failure ? { error: outcome.failure } : {
            result: {
              // The CLI's words on a compaction that worked are no answer to anything.
              text: turn.compact ? "" : outcome.text,
              exitCode: 0,
              ...withoutUndefined({ sessionId: outcome.sessionId, usage: measured ?? outcome.usage })
            }
          }
        );
        if (step === "end-and-close") closeBecause("Claude left background tasks running at the end of a turn");
        return;
      default:
        step;
    }
  };
  const settle = (turn) => void settling(turn).catch(failed);
  const settling = async (turn) => {
    if (active() !== turn || turn.measuring) return;
    const outcome = turn.translator.finish();
    const unmeasured = turn.compact && turn.translator.compacted && !outcome.isError && !outcome.usage;
    if (turn.interruption || !unmeasured) return finish(turn, outcome);
    turn.measuring = true;
    const usage = await measureClaudeContext(runtime, session);
    if (active() !== turn) return;
    if (usage) turn.callbacks.onUsage?.(usage);
    if (active() === turn) finish(turn, outcome, usage);
  };
  return {
    check(turn) {
      if (turn.over) return;
      const step = nextStep("read", standingOf(turn));
      switch (step) {
        case "settle":
          settle(turn);
          return;
        case "hold":
          turn.followUp.stop();
          return;
        // Any message shows that the CLI is still at it, so each one starts the
        // wait again: only silence ends it.
        case "await-steer":
          turn.followUp.start(steerGraceMs);
          return;
        case "await-answer":
          turn.followUp.start(followUpGraceMs);
          return;
        case "await-absorbed":
          turn.followUp.start(absorbedFollowUpGraceMs);
          return;
        case "leave":
          return;
        default:
          step;
      }
    },
    stop(turn, error, unread) {
      const step = nextStep("stopped", standingOf(turn, unread));
      switch (step) {
        case "end":
          release();
          turn.end({ error });
          return;
        case "close":
          closeBecause(INTERRUPTED);
          return;
        case "interrupt-and-close":
          runtime.interrupt().catch(() => {
          });
          closeBecause(INTERRUPTED);
          return;
        case "interrupt":
          runtime.interrupt().catch(() => {
          });
          turn.followUp.stop();
          turn.interruptGrace.start(interruptGraceMs);
          return;
        default:
          step;
      }
    },
    silent(turn) {
      if (nextStep("silent", standingOf(turn)) === "settle") settle(turn);
    }
  };
}

// src/claude/mcp-status.ts
import { isDeepStrictEqual } from "node:util";
var MCP_STATUS_TIMEOUT_MS = 5e3;
var MCP_STATUS_POLL_MS = 2e3;
var MCP_STATUS_POLL_LIMIT_MS = 3e4;
var CLAUDE_MCP_STATUSES = {
  pending: "connecting",
  connected: "connected",
  failed: "failed",
  "needs-auth": "needs-auth",
  disabled: "disabled"
};
function claudeMcpStatuses(servers, known2 = []) {
  return servers.flatMap((server) => {
    if (!isRecord(server) || typeof server.name !== "string" || typeof server.status !== "string") {
      return [];
    }
    if (!Object.hasOwn(CLAUDE_MCP_STATUSES, server.status)) return [];
    const status2 = CLAUDE_MCP_STATUSES[server.status];
    if (!status2) return [];
    const stated = typeof server.error === "string" && server.error ? server.error : void 0;
    const previous = known2.find((entry) => entry.name === server.name && entry.status === status2);
    const error = stated ?? previous?.error;
    return [{ name: server.name, status: status2, ...error ? { error } : {} }];
  });
}
function createClaudeMcpStatus(runtime, activeTurn) {
  let mcpStatuses;
  let mcpStatusInFlight = false;
  let mcpPollTimer;
  const emitMcpStatus = () => {
    const callbacks = activeTurn()?.callbacks;
    const snapshot = mcpStatuses;
    if (!callbacks?.onMcpStatus || !snapshot) return;
    callbacks.onMcpStatus?.(snapshot);
  };
  const updateMcpStatus = (next) => {
    if (isDeepStrictEqual(next, mcpStatuses)) return;
    mcpStatuses = next;
    emitMcpStatus();
  };
  const stopPoll = () => {
    if (mcpPollTimer) clearTimeout(mcpPollTimer);
    mcpPollTimer = void 0;
  };
  const refreshMcpStatus = async () => {
    const turn = activeTurn();
    if (!turn?.callbacks.onMcpStatus || !runtime.mcpServerStatus || mcpStatusInFlight) return;
    mcpStatusInFlight = true;
    try {
      const servers = await raceTimeout(
        [runtime.mcpServerStatus()],
        MCP_STATUS_TIMEOUT_MS,
        () => new Error("timed out"),
        { unref: true }
      );
      if (activeTurn() === turn) updateMcpStatus(claudeMcpStatuses(servers, mcpStatuses));
    } catch {
    } finally {
      mcpStatusInFlight = false;
    }
    const active = activeTurn();
    if (active && active !== turn) {
      void refreshMcpStatus();
      return;
    }
    if (active === turn && Date.now() < turn.mcpPollDeadline && mcpStatuses?.some(({ status: status2 }) => status2 === "connecting")) {
      stopPoll();
      mcpPollTimer = setTimeout(() => void refreshMcpStatus(), MCP_STATUS_POLL_MS);
      mcpPollTimer.unref?.();
    }
  };
  return {
    fromInit(servers) {
      updateMcpStatus(claudeMcpStatuses(servers, mcpStatuses));
      void refreshMcpStatus();
    },
    turnStarted() {
      if (!mcpStatuses) return;
      emitMcpStatus();
      void refreshMcpStatus();
    },
    stopPoll
  };
}

// src/claude/compaction.ts
function optionalTokenCount(value) {
  const count = toTokenCount(value);
  return count > 0 ? count : void 0;
}
function createClaudeCompactions(callbacks, turnTrigger) {
  let compacted = false;
  let compacting = false;
  let failure;
  return {
    get compacted() {
      return compacted;
    },
    get failure() {
      return failure;
    },
    status(line2) {
      if (line2.status === "compacting") {
        if (compacting) return;
        compacting = true;
        const info2 = { trigger: turnTrigger };
        callbacks.onCompactionStart?.(info2);
        return;
      }
      if (line2.status !== null || !compacting) return;
      compacting = false;
      if (line2.compact_result === "success") return;
      const error = line2.compact_error;
      failure = error || "Claude ended the compaction without compacting";
      const info = { trigger: turnTrigger, ...error ? { error } : {} };
      callbacks.onCompactionFailed?.(info);
    },
    boundary({ compact_metadata: metadata2 }) {
      const preTokens = optionalTokenCount(metadata2.pre_tokens);
      const postTokens = optionalTokenCount(metadata2.post_tokens);
      compacted = true;
      compacting = false;
      failure = void 0;
      const info = {
        // The CLI names it; when it doesn't, the turn does, as the start did.
        trigger: metadata2.trigger === "auto" || metadata2.trigger === "manual" ? metadata2.trigger : turnTrigger,
        ...withoutUndefined({ preTokens, postTokens })
      };
      callbacks.onCompaction?.(info);
    }
  };
}

// src/failure-kind.ts
function readFailure(message, { kind: known2, status: status2, name } = {}) {
  const kind = known2 ?? failureKind(message, status2);
  if (kind !== void 0 && kind !== "provider_error") return { kind, retryable: kind === "usage_limit" };
  return { kind, retryable: isTransient(message, status2, name) };
}
function failureKind(message, status2) {
  if (status2 === 429) return "usage_limit";
  if (status2 === 401 || status2 === 403) return "auth_required";
  const said = message.replace(PATHS, " ");
  if (USAGE_LIMIT.test(said)) return "usage_limit";
  return AUTH_REQUIRED.test(said) ? "auth_required" : void 0;
}
function isTransient(message, status2, name) {
  if (status2 !== void 0 && status2 >= 400 && status2 < 600) return status2 === 408 || status2 >= 500;
  return name !== void 0 && TRANSIENT_NAMES.has(name) || TRANSIENT.test(message.replace(PATHS, " "));
}
var TRANSIENT_NAMES = /* @__PURE__ */ new Set([
  // Claude Code's, as of 2.1.327.
  "overloaded",
  "server_error",
  // Codex's, as of 0.180.
  "serverOverloaded",
  "internalServerError",
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts"
]);
var PATHS = /(?<![^\s"'`()<>{},=])[^\s"'`()<>{},=/\\]*[/\\][^\s"'`()<>{},]*|(?<![\w-])[\w-]+\.[a-z]{1,4}\b(?::\d+)*/g;
var statusCode = (codes) => String.raw`(?:\b(?:status|code|https?)\s+(?:${codes})\b|(?:^\s*|[:=(\[]\s*"?|\b(?:error|got|returned|received|with)\s+)(?:${codes})\b(?!\s+[a-z]{2,}[^\Wsu]s\b))(?!\s*m?s\b)`;
var anyOf = (...patterns) => new RegExp(patterns.join("|"), "i");
var USAGE_LIMIT = anyOf(
  statusCode("429"),
  String.raw`too many requests|usage limit`,
  String.raw`rate limit|rate[-_]?limit(?:ed|[-_]?(?:error|exceeded|reached))`,
  String.raw`quota[ _](?:limit )?(?:(?:is|was|has been) )?(?:exceeded|reached|exhausted|used up)|quota (?:will )?resets?`,
  String.raw`(?:exceed(?:ed|s)?|reached|exhausted|hit|out of) (?:\w+ ){0,3}quota\b|insufficient[ _]quota|check quota`,
  String.raw`billing[ _](?:error|issue|(?:hard[ _])?limit)|billing details|plans & billing|with your billing`,
  String.raw`credits? (?:are )?exhausted|credit balance is too low|insufficient (?:credits|balance|funds)`
);
var AUTH_REQUIRED = anyOf(
  statusCode("401|403"),
  String.raw`unauthori[sz]ed|unauthenticated|not logged in|auth login`,
  String.raw`sign(?:ing)? in again|log ?in again|refresh token`,
  String.raw`(?:invalid|incorrect|missing|expired|no|valid) (?:x-)?api[ _-]?key`,
  String.raw`api[ _-]?key (?:is |was |has )?(?:not |invalid|incorrect|missing|expired|required|revoked)`,
  String.raw`auth(?:entication|enticate)? (?:failed|required)|credentials? (?:are )?(?:missing|invalid|expired)`
);
var TRANSIENT = anyOf(
  statusCode(String.raw`408|50[0234]|52\d`),
  String.raw`overloaded|(?:temporarily|service|server) unavailable|internal server error|bad gateway`,
  String.raw`connection (?:reset|refused|error|closed)|timed out|network error|fetch failed|socket hang up`,
  // What Node calls a host it can't reach.
  String.raw`\b(?:ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH)\b`
);

// src/claude/errors.ts
var API_ERROR_KINDS = /* @__PURE__ */ new Map([
  ["rate_limit", "usage_limit"],
  ["billing_error", "usage_limit"],
  ["authentication_failed", "auth_required"],
  ["oauth_org_not_allowed", "auth_required"],
  ["cloud_credential_error", "auth_required"],
  ["invalid_request", "invalid_request"],
  ["model_not_found", "invalid_request"]
]);
function claudeTurnFailure(report) {
  const { result, errors, subtype, apiStatus, limitResetsAt, said } = report;
  const apiError = report.apiError === "unknown" ? void 0 : report.apiError;
  const unexplained = subtype === void 0 || subtype === "error_during_execution";
  const message = unexplained ? errors.join("\n") || result : void 0;
  const read = readFailure(message ?? "", { kind: API_ERROR_KINDS.get(apiError), status: apiStatus, name: apiError });
  const kind = read.kind ?? (apiStatus === 400 ? "invalid_request" : "provider_error");
  const resetsAt = kind === "usage_limit" && limitResetsAt !== void 0 ? limitResetsAt * 1e3 : 0;
  const code = apiError ?? subtype ?? apiStatus;
  const reason = errors.join("\n").trim() || result?.trim();
  return new ProviderTurnError("claude", reason || `Claude Code failed the turn${code ? `: ${code}` : ""}`, {
    kind,
    retryable: read.retryable,
    ...withoutUndefined({
      code,
      // One in the past is a limit's that has reset since.
      resetAt: resetsAt > Date.now() ? isoTime(resetsAt) : void 0,
      text: said
    })
  });
}
function claudeCompactionFailure(reason) {
  const { kind = "provider_error", retryable } = readFailure(reason);
  return new ProviderTurnError("claude", reason, { kind, retryable, code: "compaction_failed" });
}

// src/claude/stream.ts
function fields(value) {
  return isRecord(value) ? value : {};
}
function strings(value) {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}
function decodeBlock(block) {
  if (!isRecord(block)) return void 0;
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? { type: "text", text: block.text } : void 0;
    case "tool_use":
      return typeof block.name === "string" ? {
        type: "tool_use",
        id: optionalString(block.id),
        name: block.name,
        input: isRecord(block.input) ? block.input : void 0
      } : void 0;
    case "tool_result":
      return typeof block.tool_use_id === "string" ? {
        type: "tool_result",
        tool_use_id: block.tool_use_id,
        content: block.content,
        is_error: optionalBoolean(block.is_error)
      } : void 0;
    default:
      return void 0;
  }
}
function decodeContent(content) {
  if (!Array.isArray(content)) return [];
  return content.map(decodeBlock).filter((block) => block !== void 0);
}
function decodeUsage(usage) {
  if (!isRecord(usage)) return void 0;
  return {
    input_tokens: optionalNumber(usage.input_tokens),
    output_tokens: optionalNumber(usage.output_tokens),
    cache_read_input_tokens: optionalNumber(usage.cache_read_input_tokens),
    cache_creation_input_tokens: optionalNumber(usage.cache_creation_input_tokens)
  };
}
function decodeStreamEvent(line2) {
  const event = fields(line2.event);
  const delta = fields(event.delta);
  return {
    type: "stream_event",
    parent_tool_use_id: optionalString(line2.parent_tool_use_id),
    event: {
      type: optionalString(event.type),
      blockType: optionalString(fields(event.content_block).type),
      delta: {
        type: optionalString(delta.type),
        text: optionalString(delta.text),
        thinking: optionalString(delta.thinking)
      }
    }
  };
}
function decodeAssistant(line2) {
  const message = fields(line2.message);
  return {
    type: "assistant",
    parent_tool_use_id: optionalString(line2.parent_tool_use_id),
    error: optionalString(line2.error),
    message: message.content ? {
      content: decodeContent(message.content),
      usage: decodeUsage(message.usage),
      model: optionalString(message.model)
    } : void 0
  };
}
function decodeTaskLine(line2) {
  const task_id = optionalString(line2.task_id);
  if (task_id === void 0) return void 0;
  const base = { type: "system", parent_tool_use_id: optionalString(line2.parent_tool_use_id), task_id };
  switch (line2.subtype) {
    case "task_started":
      return {
        ...base,
        subtype: line2.subtype,
        tool_use_id: optionalString(line2.tool_use_id),
        description: optionalString(line2.description),
        task_type: optionalString(line2.task_type),
        subagent_type: optionalString(line2.subagent_type)
      };
    case "task_progress": {
      const usage = fields(line2.usage);
      return {
        ...base,
        subtype: line2.subtype,
        tool_use_id: optionalString(line2.tool_use_id),
        description: optionalString(line2.description),
        subagent_type: optionalString(line2.subagent_type),
        last_tool_name: optionalString(line2.last_tool_name),
        summary: optionalString(line2.summary),
        usage: {
          total_tokens: optionalNumber(usage.total_tokens),
          tool_uses: optionalNumber(usage.tool_uses),
          duration_ms: optionalNumber(usage.duration_ms)
        }
      };
    }
    case "task_updated": {
      const { patch } = line2;
      if (!isRecord(patch)) return void 0;
      return {
        ...base,
        subtype: line2.subtype,
        patch: {
          status: optionalString(patch.status),
          description: optionalString(patch.description),
          end_time: optionalNumber(patch.end_time),
          error: optionalString(patch.error)
        }
      };
    }
    case "task_notification":
      return {
        ...base,
        subtype: line2.subtype,
        status: optionalString(line2.status),
        run_id: optionalString(line2.run_id)
      };
    default:
      return void 0;
  }
}
function decodeSystem(line2) {
  const base = { type: "system", parent_tool_use_id: optionalString(line2.parent_tool_use_id) };
  switch (line2.subtype) {
    case "init":
      return {
        ...base,
        subtype: line2.subtype,
        session_id: optionalString(line2.session_id),
        model: optionalString(line2.model),
        mcp_servers: Array.isArray(line2.mcp_servers) ? line2.mcp_servers : void 0
      };
    case "compact_boundary": {
      const metadata2 = fields(line2.compact_metadata);
      return {
        ...base,
        subtype: line2.subtype,
        compact_metadata: {
          trigger: optionalString(metadata2.trigger),
          pre_tokens: optionalNumber(metadata2.pre_tokens),
          post_tokens: optionalNumber(metadata2.post_tokens)
        }
      };
    }
    case "status":
      return {
        ...base,
        subtype: line2.subtype,
        status: line2.status === null ? null : optionalString(line2.status),
        compact_result: optionalString(line2.compact_result),
        compact_error: optionalString(line2.compact_error)
      };
    default:
      return decodeTaskLine(line2) ?? { ...base, subtype: "unknown" };
  }
}
function decodeResult(line2) {
  const origin = fields(line2.origin);
  const models = Object.entries(fields(line2.modelUsage)).filter(([, entry]) => isRecord(entry));
  return {
    type: "result",
    subtype: optionalString(line2.subtype),
    session_id: optionalString(line2.session_id),
    result: optionalString(line2.result),
    is_error: optionalBoolean(line2.is_error),
    api_error_status: optionalNumber(line2.api_error_status),
    errors: strings(line2.errors),
    origin: { kind: optionalString(origin.kind), runId: optionalString(origin.runId) },
    user_message_uuid: optionalString(line2.user_message_uuid),
    user_message_uuids: strings(line2.user_message_uuids),
    usage: decodeUsage(line2.usage),
    modelUsage: Object.fromEntries(
      models.map(([model, entry]) => [model, { contextWindow: optionalNumber(fields(entry).contextWindow) }])
    )
  };
}
function decodeClaudeLine(message) {
  if (!isRecord(message)) return void 0;
  switch (message.type) {
    // First: with --include-partial-messages these outnumber every other
    // line type by an order of magnitude.
    case "stream_event":
      return decodeStreamEvent(message);
    case "system":
      return decodeSystem(message);
    case "assistant":
      return decodeAssistant(message);
    case "user":
      return {
        type: "user",
        parent_tool_use_id: optionalString(message.parent_tool_use_id),
        content: decodeContent(fields(message.message).content),
        tool_use_result: message.tool_use_result
      };
    case "result":
      return decodeResult(message);
    case "rate_limit_event": {
      const { status: status2, resetsAt } = fields(message.rate_limit_info);
      return {
        type: "rate_limit_event",
        rate_limit_info: { status: optionalString(status2), resetsAt: optionalNumber(resetsAt) }
      };
    }
    default:
      return void 0;
  }
}
function resultFailed(line2) {
  return line2.is_error === true || line2.subtype !== void 0 && line2.subtype !== "success";
}
var TURN_MESSAGE_TYPES = /* @__PURE__ */ new Set(["assistant", "user", "stream_event", "result"]);
function isTurnMessage(message) {
  return isRecord(message) && typeof message.type === "string" && TURN_MESSAGE_TYPES.has(message.type);
}

// src/claude/outcome.ts
function createClaudeOutcomeReader() {
  let lastResult;
  let lastApiError;
  let lastAssistantText;
  let said;
  let resultText;
  return {
    message(text, apiError) {
      lastApiError = apiError;
      lastAssistantText = text ?? lastAssistantText;
      if (apiError === void 0) said = text ?? said;
    },
    result(line2) {
      if (line2.result !== void 0 && (!lastResult || line2.result)) resultText = line2.result;
      lastResult = line2;
    },
    read({ sessionId, usage, limitResetsAt, notCompacted }) {
      const failed = lastResult && resultFailed(lastResult) ? lastResult : void 0;
      if (!failed && notCompacted !== void 0) {
        return {
          text: notCompacted,
          ...withoutUndefined({ sessionId, usage }),
          isError: true,
          errors: [notCompacted],
          failure: claudeCompactionFailure(notCompacted)
        };
      }
      const errors = lastResult?.errors ?? [];
      const text = (failed && errors.length > 0 ? errors.join("\n") : resultText ?? lastAssistantText ?? "").trim();
      const failure = failed && claudeTurnFailure({
        result: failed.result,
        errors,
        subtype: failed.subtype === "success" ? void 0 : failed.subtype,
        apiError: lastApiError,
        apiStatus: failed.api_error_status,
        limitResetsAt,
        said
      });
      return {
        text,
        ...withoutUndefined({ sessionId, usage, failure }),
        isError: failed !== void 0,
        errors
      };
    }
  };
}

// src/claude/prompts.ts
function namedPromptUuids(line2) {
  const { user_message_uuid: uuid, user_message_uuids: uuids } = line2;
  const named = uuid === void 0 ? uuids : [uuid, ...uuids];
  return named.length > 0 ? named : void 0;
}
function createClaudePromptLedger(promptUuid, cliEchoes) {
  const expected = promptUuid !== void 0 ? [promptUuid] : [];
  let answeredCount = 0;
  let echoed = false;
  const isForeign = (line2, named, turn) => {
    if (promptUuid === void 0) return false;
    if (named) return !named.some((uuid) => expected.includes(uuid));
    if (turn.resultSeen) return false;
    if (cliEchoes || echoed) return true;
    return !resultFailed(line2) && !turn.outputSeen && !line2.result;
  };
  return {
    get echoed() {
      return echoed;
    },
    get allAnswered() {
      return answeredCount >= expected.length;
    },
    expect(uuid) {
      expected.push(uuid);
    },
    answer(line2, turn) {
      const named = namedPromptUuids(line2);
      if (named) echoed = true;
      if (isForeign(line2, named, turn)) return false;
      if (named) {
        const last = Math.max(...named.map((uuid) => expected.indexOf(uuid)));
        answeredCount = Math.max(answeredCount, last + 1);
      } else if (cliEchoes || echoed) {
        answeredCount = Math.max(answeredCount, 1);
      } else {
        answeredCount = expected.length;
      }
      return true;
    }
  };
}

// src/claude/streaming.ts
function createClaudeStreaming(callbacks) {
  let thinking = false;
  return ({ event, parent_tool_use_id: parent }) => {
    if (parent) return;
    switch (event.type) {
      // A message's blocks stream one at a time, so a stop ends the block
      // that started last.
      case "content_block_start":
        thinking = event.blockType === "thinking" || event.blockType === "redacted_thinking";
        if (thinking) callbacks.onThinkingStart?.();
        return;
      case "content_block_stop":
        if (thinking) callbacks.onThinkingEnd?.();
        thinking = false;
        return;
      case "content_block_delta": {
        const { type, text, thinking: thought } = event.delta;
        if (type === "text_delta" && text) {
          callbacks.onAssistantTextDelta?.(text);
        } else if (type === "thinking_delta" && thought) {
          callbacks.onThinkingDelta?.(thought);
        }
        return;
      }
      // Such as the start of a message, which the host isn't told of.
      default:
        return;
    }
  };
}

// src/background-agents.ts
function isTerminalAgentStatus(status2) {
  return status2 === "completed" || status2 === "failed" || status2 === "interrupted";
}

// src/claude/tasks.ts
var AGENT_TOOL_NAMES = /* @__PURE__ */ new Set(["Agent", "Task"]);
function claudeTaskStatus(status2) {
  switch (status2) {
    case "pending":
    case "running":
    case "completed":
    case "failed":
      return status2;
    case "killed":
    case "stopped":
      return "interrupted";
    default:
      return void 0;
  }
}
function createNotificationAnswers() {
  const owedTasks = /* @__PURE__ */ new Set();
  const owedRuns = /* @__PURE__ */ new Set();
  let owedUnnamed = false;
  let answeringQueued = false;
  const notifiedMidAnswer = /* @__PURE__ */ new Set();
  const reports = () => {
    if (owedUnnamed || owedTasks.size > 0) return "owed";
    if (owedRuns.size === 0) return "answered";
    return !answeringQueued && [...owedRuns].every((runId) => notifiedMidAnswer.has(runId)) ? "perhaps-answered" : "owed";
  };
  return {
    get progress() {
      return { reports: reports(), answering: answeringQueued };
    },
    agentEnded(taskId) {
      owedTasks.add(taskId);
    },
    notified(taskId, runId) {
      if (!owedTasks.delete(taskId)) return;
      if (!runId) {
        owedUnnamed = true;
        return;
      }
      owedRuns.add(runId);
      if (answeringQueued) notifiedMidAnswer.add(runId);
    },
    opened() {
      answeringQueued = true;
    },
    answered({ origin }) {
      owedUnnamed = false;
      answeringQueued = false;
      if (origin.kind !== "task-notification" || origin.runId === void 0) return;
      owedRuns.delete(origin.runId);
      notifiedMidAnswer.delete(origin.runId);
    }
  };
}
function createClaudeTaskTracker(callbacks, resultSeen) {
  const agentToolCallIds = /* @__PURE__ */ new Set();
  const agents = /* @__PURE__ */ new Map();
  const liveTaskIds = /* @__PURE__ */ new Set();
  const liveAgentTaskIds = /* @__PURE__ */ new Set();
  const answers = createNotificationAnswers();
  const show = (agent) => {
    agents.set(agent.id, agent);
    callbacks.onBackgroundAgentUpdate?.(agent);
  };
  const update = (taskId, status2, details2 = {}, endTime) => {
    if (status2 && isTerminalAgentStatus(status2)) {
      liveTaskIds.delete(taskId);
      if (liveAgentTaskIds.delete(taskId) && resultSeen()) answers.agentEnded(taskId);
    }
    const current = agents.get(taskId);
    if (!current) return;
    const shown = isTerminalAgentStatus(current.status) ? current.status : status2 ?? current.status;
    const now = Date.now();
    show({
      ...current,
      ...details2,
      status: shown,
      updatedAt: now,
      ...isTerminalAgentStatus(shown) ? { endedAt: current.endedAt ?? endTime ?? now } : {}
    });
  };
  const started = (line2) => {
    const taskId = line2.task_id;
    liveTaskIds.add(taskId);
    const isAgent = line2.task_type === "local_agent" || line2.task_type === "remote_agent" || line2.tool_use_id !== void 0 && agentToolCallIds.has(line2.tool_use_id);
    if (!isAgent) return;
    liveAgentTaskIds.add(taskId);
    const now = Date.now();
    show({
      id: taskId,
      provider: "claude",
      ...withoutUndefined({
        parentToolCallId: line2.tool_use_id,
        description: line2.description,
        agentType: line2.subagent_type ?? line2.task_type
      }),
      status: "running",
      startedAt: now,
      updatedAt: now
    });
  };
  const progressed = (line2) => {
    const taskId = line2.task_id;
    const progress = {
      ...agents.get(taskId)?.progress,
      ...withoutUndefined({
        totalTokens: line2.usage.total_tokens,
        toolUses: line2.usage.tool_uses,
        durationMs: line2.usage.duration_ms,
        lastToolName: line2.last_tool_name
      })
    };
    update(taskId, "running", {
      ...withoutUndefined({
        parentToolCallId: line2.tool_use_id,
        description: line2.description,
        agentType: line2.subagent_type,
        summary: line2.summary
      }),
      ...Object.keys(progress).length > 0 ? { progress } : {}
    });
  };
  const patched = ({ patch, task_id: taskId }) => {
    update(
      taskId,
      claudeTaskStatus(patch.status),
      withoutUndefined({
        description: patch.description,
        error: patch.error
      }),
      patch.end_time
    );
  };
  const notified = (line2) => {
    const taskId = line2.task_id;
    const status2 = claudeTaskStatus(line2.status);
    if (!status2 || !isTerminalAgentStatus(status2)) return;
    if (liveTaskIds.has(taskId)) update(taskId, status2);
    answers.notified(taskId, line2.run_id);
  };
  return {
    liveTaskIds,
    get progress() {
      return { agents: liveAgentTaskIds.size > 0, tasks: liveTaskIds.size > 0, ...answers.progress };
    },
    toolCalled(name, callId) {
      if (callId !== void 0 && AGENT_TOOL_NAMES.has(name)) agentToolCallIds.add(callId);
    },
    handle(line2) {
      switch (line2.subtype) {
        case "task_started":
          return started(line2);
        case "task_progress":
          return progressed(line2);
        case "task_updated":
          return patched(line2);
        case "task_notification":
          return notified(line2);
        default:
          line2;
      }
    },
    opened() {
      if (resultSeen()) answers.opened();
    },
    resultArrived: answers.answered
  };
}

// src/plan-items.ts
function planCompletionSummary(planItems) {
  const completed = planItems.filter((item) => item.status === "completed").length;
  return `${completed}/${planItems.length} steps completed`;
}
function planToolUse(callId, planItems, input) {
  return { callId, name: "TodoWrite", summary: planCompletionSummary(planItems), planItems, input };
}
function todoToolUse(callId, input) {
  if (!input || input.merge === true) return void 0;
  const items = toPlanItems(input.todos, (todo) => planItem(todo.content, todo.status));
  return items && planToolUse(callId, items, input);
}
function normalizePlanStatus(value) {
  if (typeof value !== "string") return void 0;
  const status2 = value.trim();
  if (!status2) return void 0;
  return status2.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().replace(/\s+/g, "_");
}
function planItem(text, status2) {
  const itemText = normalizeSummary(text);
  const itemStatus = normalizePlanStatus(status2);
  return itemText && itemStatus ? { text: itemText, status: itemStatus } : void 0;
}
function toPlanItems(values, toItem) {
  if (!Array.isArray(values)) return void 0;
  const items = [];
  for (const value of values) {
    const item = isRecord(value) ? toItem(value) : void 0;
    if (!item) return void 0;
    items.push(item);
  }
  return items.length > 0 ? items : void 0;
}

// src/claude/tools.ts
function summarizeClaudeTool(name, input) {
  if (!input) return void 0;
  const str = (key) => normalizeSummary(input[key]);
  switch (name) {
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
      return str("file_path");
    case "NotebookEdit":
      return str("notebook_path") ?? str("file_path");
    case "Bash":
      return str("command");
    case "Grep":
    case "Glob":
      return str("pattern");
    case "WebFetch":
      return str("url");
    case "WebSearch":
      return str("query");
    case "Task":
    case "Agent":
      return str("description");
    case "TaskCreate":
      return str("subject");
    case "TaskUpdate": {
      const taskId = str("taskId");
      const status2 = str("status")?.replace(/_/g, " ");
      if (taskId && status2) return `Task #${taskId} \xB7 ${status2}`;
      return taskId ? `Task #${taskId}` : status2;
    }
    case "Skill": {
      const skill = str("skill");
      const skillArgs = str("args");
      if (skill && skillArgs) return `${skill} \xB7 ${skillArgs}`;
      return skill;
    }
    default:
      return void 0;
  }
}
function editedFiles(name, input) {
  if (name !== "Edit" && name !== "MultiEdit") return void 0;
  const path = input?.file_path;
  return typeof path === "string" && path ? [path] : void 0;
}
function claudeTodoPlanItems(name, input) {
  if (name !== "TodoWrite" || !input) return void 0;
  return toPlanItems(
    input.todos,
    (todo) => planItem(normalizeSummary(todo.content) ?? normalizeSummary(todo.activeForm), todo.status)
  );
}
function claudeToolUse({ id, name, input }, parentToolCallId) {
  const planItems = claudeTodoPlanItems(name, input);
  return {
    name,
    ...withoutUndefined({
      callId: id,
      summary: planItems ? planCompletionSummary(planItems) : summarizeClaudeTool(name, input),
      input,
      filePaths: editedFiles(name, input),
      planItems,
      parentToolCallId: parentToolCallId || void 0
    })
  };
}
function claudeToolResults(line2) {
  const results = line2.content.filter((block) => block.type === "tool_result");
  const structured = results.length === 1 ? line2.tool_use_result : void 0;
  return results.map((block) => ({
    callId: block.tool_use_id,
    content: block.content,
    ...withoutUndefined({
      isError: block.is_error,
      structured,
      parentToolCallId: line2.parent_tool_use_id || void 0
    })
  }));
}

// src/tool-calls.ts
function createToolCallLedger() {
  const used = /* @__PURE__ */ new Set();
  const finished = /* @__PURE__ */ new Set();
  const isNew = (seen, id) => {
    if (id === void 0) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
  return {
    use: (id) => isNew(used, id),
    known: (id) => used.has(id),
    result: (id) => isNew(finished, id),
    finished: (id) => id !== void 0 && finished.has(id)
  };
}

// src/claude/messages.ts
function createClaudeTurnTranslator(callbacks, options = {}) {
  return createClaudeTurnReader(
    callbacksUntil(() => false, callbacks),
    options
  );
}
function createClaudeTurnReader(callbacks, options) {
  const session = options.session ?? createClaudeSessionState();
  const prompts = createClaudePromptLedger(options.promptUuid, options.cliEchoesPromptUuid === true);
  const compactions = createClaudeCompactions(callbacks, options.compact === true ? "manual" : "auto");
  const usage = createClaudeUsageMeter(session, (snapshot) => {
    callbacks.onUsage?.(snapshot);
  });
  const calls = createToolCallLedger();
  let resultSeen = false;
  const tasks = createClaudeTaskTracker(callbacks, () => resultSeen);
  let outputSeen = false;
  const stream = createClaudeStreaming(callbacks);
  const outcome = createClaudeOutcomeReader();
  let sessionId;
  let toldSessionId = options.sessionId;
  const notCompacted = () => options.compact ? compactions.failure : void 0;
  const emitSessionId = (id) => {
    sessionId = id;
    if (toldSessionId === id) return;
    toldSessionId = id;
    callbacks.onSessionId?.(id);
  };
  const handleSystem = (line2) => {
    switch (line2.subtype) {
      case "compact_boundary":
        if (line2.parent_tool_use_id) return;
        outputSeen = true;
        usage.compacted();
        compactions.boundary(line2);
        return;
      case "status":
        if (line2.parent_tool_use_id) return;
        compactions.status(line2);
        if (notCompacted() !== void 0) outputSeen = true;
        return;
      case "init":
        tasks.opened();
        if (line2.model) session.model = line2.model;
        if (line2.session_id) emitSessionId(line2.session_id);
        if (line2.mcp_servers) options.onMcpServers?.(line2.mcp_servers);
        return;
      case "task_started":
      case "task_progress":
      case "task_updated":
      case "task_notification":
        tasks.handle(line2);
        return;
      case "unknown":
        return;
      default:
        line2;
    }
  };
  const handleAssistant = ({ message, error, parent_tool_use_id: parent }) => {
    if (!message) return;
    const texts = [];
    for (const block of message.content) {
      if (block.type === "text") {
        texts.push(block.text);
      } else if (block.type === "tool_use") {
        if (!calls.use(block.id)) continue;
        const info = claudeToolUse(block, parent);
        tasks.toolCalled(info.name, info.callId);
        callbacks.onToolUse?.(info);
      }
    }
    if (parent) return;
    outputSeen = true;
    const text = texts.length > 0 ? texts.join("") : void 0;
    outcome.message(text, error);
    if (text !== void 0) callbacks.onAssistantText?.(text);
    usage.message(message);
  };
  const handleResult = (line2) => {
    if (!prompts.answer(line2, { resultSeen, outputSeen })) return;
    resultSeen = true;
    tasks.resultArrived(line2);
    if (line2.session_id) emitSessionId(line2.session_id);
    outcome.result(line2);
    usage.result(line2, resultFailed(line2));
  };
  const progress = () => ({ resultSeen, inputOwed: !prompts.allAnswered, ...tasks.progress });
  return {
    handle(message) {
      const line2 = decodeClaudeLine(message);
      switch (line2?.type) {
        case "stream_event":
          return stream(line2);
        case "system":
          return handleSystem(line2);
        case "assistant":
          return handleAssistant(line2);
        case "user":
          for (const result of claudeToolResults(line2)) {
            if (calls.result(result.callId)) callbacks.onToolResult?.(result);
          }
          return;
        case "result":
          return handleResult(line2);
        case "rate_limit_event": {
          const { status: status2, resetsAt } = line2.rate_limit_info;
          session.limitResetsAt = status2 === "rejected" ? resetsAt : void 0;
          return;
        }
        // A kind of line this library has no use for.
        case void 0:
          return;
        default:
          line2;
      }
    },
    expectUserMessage: prompts.expect,
    get done() {
      return allAnswered(progress());
    },
    get progress() {
      return progress();
    },
    get echoedPromptUuid() {
      return prompts.echoed;
    },
    get compacted() {
      return compactions.compacted;
    },
    liveTaskIds: tasks.liveTaskIds,
    finish: () => outcome.read({
      sessionId,
      usage: usage.last,
      limitResetsAt: session.limitResetsAt,
      notCompacted: notCompacted()
    })
  };
}

// src/session-registry.ts
var sessionKey = (sessionId, scope = [], named = sessionId) => ({
  sessionId,
  text: JSON.stringify([...scope, named])
});
function createSessionRegistry(busyError2) {
  const open = /* @__PURE__ */ new Map();
  const held = /* @__PURE__ */ new Map();
  const handles = ({ text }, except) => [...open.get(text) ?? []].filter((handle) => handle !== except);
  const hold = ({ text }, purpose) => {
    held.set(text, purpose);
    return () => {
      held.delete(text);
    };
  };
  const registry = {
    register(key, handle) {
      const { text, sessionId } = key;
      if (held.get(text) === "delete") throw busyError2(sessionId);
      const all = open.get(text) ?? /* @__PURE__ */ new Set();
      all.add(handle);
      open.set(text, all);
      return () => {
        all.delete(handle);
        if (all.size === 0 && open.get(text) === all) open.delete(text);
      };
    },
    async vacated(key, { own, signal } = {}) {
      const waited = /* @__PURE__ */ new Set();
      const leaving = () => handles(key, own).flatMap((handle) => handle.leaving?.() ?? []).filter((gone) => !waited.has(gone));
      for (let next = leaving(); next.length > 0 && !signal?.aborted; next = leaving()) {
        for (const gone of next) waited.add(gone);
        await settledWithin(Promise.allSettled(next), void 0, signal);
      }
      if (signal?.aborted) throw new AbortError();
    },
    busy: (key, except) => held.has(key.text) || handles(key, except).some((handle) => handle.busy()),
    assertFree(key, except) {
      if (registry.busy(key, except)) throw busyError2(key.sessionId);
    },
    claimUnopened: (key, own) => handles(key, own).length > 0 || held.has(key.text) ? void 0 : hold(key, "delete"),
    async reserve(key, purpose, signal) {
      await registry.vacated(key, { signal });
      if (signal?.aborted) throw new AbortError();
      registry.assertFree(key);
      return hold(key, purpose);
    }
  };
  return registry;
}

// src/claude/registry.ts
var claudeSessionKey = (sessionId) => sessionKey(sessionId, [], sessionId.toLowerCase());
var claudeSessions = createSessionRegistry(busyError("claude", "Claude session"));

// src/claude/sdk.ts
async function loadClaudeSdk() {
  try {
    return await import("@anthropic-ai/claude-agent-sdk");
  } catch (error) {
    throw new ProviderTurnError("claude", `The Claude Agent SDK could not be loaded: ${errorMessage(error)}`, {
      cause: error
    });
  }
}

// src/turn-life.ts
function createTurnLife() {
  const done = createDeferred();
  const stopped = new AbortController();
  let interruption;
  let decided;
  let watched;
  const decide = (outcome) => {
    if (decided) return false;
    decided = outcome;
    return true;
  };
  const spoil = (error) => {
    if (decided && !decided.error && !done.settled) decided = { error };
  };
  const stopWaiting = () => stopped.abort();
  const settle = () => {
    if (!decided || done.settled) return;
    watched?.dispose();
    stopWaiting();
    if (decided.error) done.reject(decided.error);
    else done.resolve(decided.result);
  };
  return {
    turn: {
      get over() {
        return done.settled;
      },
      ended: done.promise,
      stopped: stopped.signal,
      get interruption() {
        return interruption;
      }
    },
    controls: {
      get outcome() {
        return decided;
      },
      interrupt(reason) {
        if (decided || interruption) return false;
        interruption = reason;
        stopWaiting();
        return true;
      },
      decide,
      spoil,
      stopWaiting,
      settle,
      end(outcome) {
        if (!decide(outcome)) return false;
        settle();
        return true;
      },
      watch(provider, limits, stop) {
        const watch = watchLimits(provider, limits, stop);
        watched = watch;
        if (done.settled) watch.dispose();
        return watch;
      }
    }
  };
}

// src/claude/turn.ts
function createClaudeTurn(params) {
  const { translator, callbacks, compact, limits, onInterrupt, onSettle } = params;
  const { turn, controls } = createTurnLife();
  const followUp = createClock(params.onSilence);
  const interruptGrace = createClock(params.onGraceOver);
  return Object.assign(turn, {
    translator,
    callbacks,
    compact,
    measuring: false,
    mcpPollDeadline: Date.now() + MCP_STATUS_POLL_LIMIT_MS,
    watchLimits() {
      controls.watch("claude", limits, (error) => {
        if (controls.interrupt(error)) onInterrupt(error);
      });
    },
    followUp,
    interruptGrace,
    end(outcome) {
      if (!controls.decide(outcome)) return false;
      followUp.stop();
      interruptGrace.stop();
      onSettle();
      controls.settle();
      return true;
    }
  });
}

// src/exec-cli.ts
import { spawn as nodeSpawn3 } from "node:child_process";
var OUTPUT_TOO_LONG = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
var ExecCliError = class extends Error {
  name = "ExecCliError";
  /** What it printed first. */
  stdout;
  stderr;
  /** It ran out of time. */
  killed;
  /** The signal that ended it, if one did. */
  signal;
  /** The system's or Node's own code, such as ENOENT for a program that isn't there. */
  code;
  constructor(message, output, {
    killed = false,
    signal = null,
    code,
    cause
  }) {
    super(message, cause && { cause });
    this.stdout = output.stdout;
    this.stderr = output.stderr;
    this.killed = killed;
    this.signal = signal;
    this.code = code;
  }
};
function isTimeoutError(error) {
  if (error instanceof ExecCliError) return error.killed;
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? error.code : void 0;
  if (code === OUTPUT_TOO_LONG) return false;
  return code === "ETIMEDOUT" || "killed" in error && error.killed === true;
}
function printedBefore(error) {
  if (!(error instanceof Error)) return [];
  const streams = error instanceof ExecCliError ? [error.stdout, error.stderr] : ["stdout" in error ? error.stdout : "", "stderr" in error ? error.stderr : ""];
  return streams.filter((stream) => typeof stream === "string" && stream !== "");
}
var MAX_OUTPUT = 1e6;
async function execCli(executable, args, options) {
  const { cwd, env, signal, timeoutMs, spawnFn = nodeSpawn3, keepsEnd = false } = options;
  if (signal?.aborted) throw new AbortError();
  const launch = launchFor(spawnFn, executable, args, env, cwd);
  const ownGroup = signal !== void 0 && process.platform !== "win32";
  const child = spawnFn(launch.command, launch.args, {
    ...launch.options,
    cwd,
    env,
    // Nothing is ever written to it, and a CLI that reads it must not wait. One
    // that asks for a password opens the terminal itself.
    stdio: ["ignore", "pipe", "pipe"],
    detached: ownGroup,
    windowsHide: true
  });
  let outputError;
  const supervisor = superviseChild(child, {
    ownGroup,
    onOutputError(error) {
      outputError = error;
    }
  });
  const output = { stdout: "", stderr: "" };
  let stopReason;
  const stop = (reason) => {
    if (stopReason) return;
    stopReason = reason;
    supervisor.stop(reason === "output" ? "SIGKILL" : "SIGTERM");
  };
  for (const name of ["stdout", "stderr"]) {
    child[name]?.setEncoding("utf8").on("data", (chunk) => {
      const printed = output[name] + chunk;
      if (keepsEnd) {
        output[name] = printed.slice(-MAX_OUTPUT);
        return;
      }
      output[name] = printed.slice(0, MAX_OUTPUT);
      if (stopReason || printed.length <= MAX_OUTPUT) return;
      stop("output");
      releaseOutput(child);
    });
  }
  const deadline = setTimeout(() => stop("timeout"), timeoutMs);
  const onAbort = () => stop("abort");
  signal?.addEventListener("abort", onAbort, { once: true });
  child.once("exit", () => clearTimeout(deadline));
  const end = await supervisor.ended;
  clearTimeout(deadline);
  signal?.removeEventListener("abort", onAbort);
  if (stopReason === "abort") throw new AbortError();
  if (end.kind === "failed") {
    const { error } = end;
    const code2 = "code" in error && typeof error.code === "string" ? error.code : void 0;
    throw new ExecCliError(error.message, output, { code: code2, cause: error });
  }
  if (outputError) {
    throw new ExecCliError(`Could not read what ${executable} printed: ${outputError.message}`, output, {
      cause: outputError
    });
  }
  if (stopReason === "output")
    throw new ExecCliError(`${executable} printed too much`, output, { code: OUTPUT_TOO_LONG });
  const { code, signal: endedBy } = end.kind === "exited" ? end : { code: null, signal: child.signalCode };
  if (stopReason === void 0 && code !== null) return { ...output, exitCode: code };
  throw new ExecCliError(stopReason ? `${executable} timed out` : `${executable} was killed by ${endedBy}`, output, {
    killed: stopReason === "timeout",
    signal: endedBy
  });
}

// src/semver.ts
function parseVersion(value) {
  const match = value.match(
    /(?:^|[^\d])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=$|[^0-9A-Za-z.+-])/
  );
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = match[4]?.split(".") ?? [];
  return {
    major,
    minor,
    patch,
    prerelease,
    version: `${major}.${minor}.${patch}${prerelease.length > 0 ? `-${prerelease.join(".")}` : ""}`
  };
}
function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === void 0) return -1;
    if (rightPart === void 0) return 1;
    if (leftPart === rightPart) continue;
    const leftIsNumber = /^\d+$/.test(leftPart);
    const rightIsNumber = /^\d+$/.test(rightPart);
    if (leftIsNumber && rightIsNumber) {
      const normalizedLeft = leftPart.replace(/^0+(?=\d)/, "");
      const normalizedRight = rightPart.replace(/^0+(?=\d)/, "");
      if (normalizedLeft === normalizedRight) continue;
      if (normalizedLeft.length !== normalizedRight.length) {
        return normalizedLeft.length < normalizedRight.length ? -1 : 1;
      }
      return normalizedLeft < normalizedRight ? -1 : 1;
    }
    if (leftIsNumber) return -1;
    if (rightIsNumber) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}
function compareVersions(left, right) {
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}
function versionAtLeast(value, minimum) {
  const have = value === void 0 ? null : parseVersion(value);
  const want = parseVersion(minimum);
  if (!have || !want) return false;
  return compareVersions({ ...have, prerelease: [] }, { ...want, prerelease: [] }) >= 0;
}

// src/claude/version.ts
var CLAUDE_MIN_VERSION = "2.1.327";
var VERSION_TIMEOUT_MS = 3e3;
async function claudeStartFailure(exit, { executablePath, cwd, env }, signal) {
  if (!(exit instanceof ProviderTurnError) || !exit.exitCode) return exit;
  try {
    const { stdout } = await execCli(executablePath, ["--version"], {
      cwd,
      env: childEnv("claude", env),
      timeoutMs: VERSION_TIMEOUT_MS,
      signal
    });
    const version2 = parseVersion(stdout)?.version;
    if (!version2 || versionAtLeast(version2, CLAUDE_MIN_VERSION)) return exit;
    return new ProviderTurnError(
      "claude",
      `Claude Code ${version2} is not supported: this library needs Claude Code ${CLAUDE_MIN_VERSION} or newer (run \`claude update\`)`,
      {
        kind: "unsupported",
        code: "unsupported_version",
        ...withoutUndefined({ exitCode: exit.exitCode }),
        cause: exit
      }
    );
  } catch {
    return exit;
  }
}

// src/claude/session.ts
function steerRefusal(turn) {
  if (turn.interruption) return "Claude turn is being interrupted";
  if (turn.compact) return "Claude is compacting the conversation";
  if (turn.translator.progress.resultSeen) return "Claude turn is already finishing";
  return void 0;
}
async function createClaudeSession(given) {
  refuseUnsupportedSessionOptions("claude", given);
  const options = snapshotClaudeSessionOptions(given);
  validateClaudeSessionOptions(options);
  const { cwd, signal, env = process.env } = options;
  if (signal?.aborted) throw new AbortError();
  const { executablePath: named = "claude", spawnFn } = options;
  const executablePath = resolveExecutable(named, env, { cwd }) ?? (spawnFn && named);
  if (!executablePath) throw missingCli("claude", cwd);
  const sessionId = options.resumeSessionId || options.newSessionId || randomUUID();
  const work = { opening: true, active: void 0 };
  let connection;
  const putAway = async () => {
    try {
      await connection?.stop();
    } finally {
      untrack();
    }
  };
  const life = createSessionLife({
    name: "Claude session",
    busy: () => work.opening || work.active !== void 0,
    shut({ reason }) {
      const turn = work.active;
      work.active = void 0;
      turn?.end({ error: turn.interruption ?? reason });
      life.tell(reason);
      return putAway();
    }
  });
  const key = claudeSessionKey(sessionId);
  const untrack = claudeSessions.register(key, life.handle);
  let runtime;
  try {
    if (options.resumeSessionId) await claudeSessions.vacated(key, { own: life.handle, signal });
    const queryFn = options.queryFn ?? (await loadClaudeSdk()).query;
    if (signal?.aborted) throw new AbortError();
    connection = createClaudeConnection({
      queryFn,
      cwd,
      spawnFn: options.spawnFn,
      queryOptions: (spawn2) => ({
        ...claudeSessionQueryOptions(options, sessionId, executablePath, spawn2),
        ...options.isolated ? {} : { onElicitation: claudeElicitationHandler(() => work.active) }
      }),
      onStderr: (text) => work.active?.callbacks.onStderr?.(text),
      // A host that starts the CLI its own way may not have this one at all.
      ...options.spawnFn || options.queryFn ? {} : {
        explainExit: (exit, stopped) => claudeStartFailure(exit, { executablePath, cwd, env }, stopped)
      }
    });
    runtime = connection.start();
  } catch (error) {
    await putAway();
    throw error;
  }
  work.opening = false;
  const assertFree = () => {
    life.assertFree(work.active);
    claudeSessions.assertFree(key, life.handle);
  };
  return claudeSession({ options, sessionId, work, life, connection, runtime, assertFree });
}
function claudeSession(opened) {
  const { options, sessionId, work, life, connection, runtime, assertFree } = opened;
  let cliEchoesPromptUuid = false;
  const sessionState = createClaudeSessionState();
  let neverRan;
  const closeBecause = (reason, how) => life.close(new ProviderTurnError("claude", reason, { code: "session_closed" }), how);
  const mcpStatus = createClaudeMcpStatus(runtime, () => work.active);
  const endings = createClaudeEndings({
    runtime,
    session: sessionState,
    graces: options,
    active: () => work.active,
    release: () => {
      work.active = void 0;
    },
    closeBecause: (reason) => void closeBecause(reason),
    failed: (error) => void life.close(runnerFailure("claude", "the end of a Claude turn", error))
  });
  const handleTurnMessage = (turn, message) => {
    turn.translator.handle(message);
    if (turn.translator.echoedPromptUuid) cliEchoesPromptUuid = true;
    endings.check(turn);
  };
  connection.listen({
    message(message) {
      if (work.active) handleTurnMessage(work.active, message);
      else if (isTurnMessage(message)) void closeBecause("Claude produced output outside a turn");
    },
    end(error, started) {
      if (!started) neverRan = error;
      void life.close(error);
    }
  });
  const startTurn = (turnOptions, compact) => {
    const limits = limitsOf(turnOptions);
    try {
      if (neverRan) throw neverRan;
      assertAdmissible("claude", compact ? "compaction" : "turn", turnOptions, assertFree);
    } catch (error) {
      return Promise.reject(error);
    }
    const promptUuid = randomUUID();
    const message = userMessage(turnOptions.prompt, promptUuid);
    const callbacks = callbacksUntil(() => turn.over, turnOptions);
    const turn = createClaudeTurn({
      translator: createClaudeTurnReader(callbacks, {
        promptUuid,
        cliEchoesPromptUuid,
        session: sessionState,
        compact,
        sessionId,
        onMcpServers: mcpStatus.fromInit
      }),
      callbacks,
      compact,
      limits,
      // A steer that is still unread goes too, or it would follow the interrupt.
      onInterrupt: (error) => endings.stop(turn, error, connection.withdraw().includes(message)),
      onSettle: mcpStatus.stopPoll,
      onSilence: () => endings.silent(turn),
      onGraceOver: () => void closeBecause("Claude did not stop after an interrupt")
    });
    work.active = turn;
    connection.send(message);
    turn.watchLimits();
    callbacks.onSessionId?.(sessionId);
    mcpStatus.turnStarted();
    return turn.ended;
  };
  return {
    sessionId,
    cwd: options.cwd,
    get closed() {
      return life.closed;
    },
    runTurn: (turnOptions) => startTurn(turnOptions, false),
    compact({ instructions, ...turnOptions } = {}) {
      const focus = instructions?.trim();
      return startTurn({ ...turnOptions, prompt: focus ? `/compact ${focus}` : "/compact" }, true);
    },
    async steer({ prompt }) {
      if (life.closed) throw new SteerRejectedError("Claude session is closed");
      const turn = work.active;
      if (!turn) throw new SteerRejectedError("Claude session has no active turn");
      const refusal2 = steerRefusal(turn);
      if (refusal2) throw new SteerRejectedError(refusal2);
      const uuid = randomUUID();
      turn.translator.expectUserMessage(uuid);
      connection.send(userMessage(prompt, uuid, "next"));
    },
    onClose: life.onClose,
    close: () => closeBecause("Claude session closed", { byHost: true })
  };
}

// src/run-options.ts
async function runOneShot(run) {
  const { opened: session, limits, gaveUp } = await openWithin(run.provider, run.limits, run.open);
  try {
    if (gaveUp) throw gaveUp;
    if (timeLeft(limits) === 0) throw runTimedOut(run.provider, limits.timeoutMs);
    return await run.runTurn(session, limits);
  } finally {
    await session.close();
  }
}
var TAKERS = {
  prompt: "turn",
  imagePaths: "turn",
  model: "session",
  effort: "session",
  signal: "run",
  timeoutMs: "run",
  onPermissionRequest: "both",
  onMcpElicitation: "both",
  onSessionId: "turn",
  onAssistantText: "turn",
  onAssistantTextDelta: "turn",
  onThinkingDelta: "turn",
  onThinkingStart: "turn",
  onThinkingEnd: "turn",
  onToolUse: "turn",
  onToolResult: "turn",
  onBackgroundAgentUpdate: "turn",
  onStderr: "turn",
  onUsage: "turn",
  onCompaction: "turn",
  onCompactionStart: "turn",
  onCompactionFailed: "turn",
  onMcpStatus: "turn"
};
var takers = new Map(Object.entries(TAKERS));
async function runOnOwnSession(provider, options, open) {
  const given = Object.entries(options).filter(([, value]) => value !== void 0).map(([name, value]) => [name, Array.isArray(value) ? [...value] : value]);
  const takenBy = (...by) => Object.fromEntries(given.filter(([name]) => by.includes(takers.get(name) ?? "session")));
  const turn = takenBy("turn", "both");
  const session = takenBy("session", "both");
  return runOneShot({
    provider,
    limits: takenBy("run"),
    open(opening) {
      refuseUnsupportedTurnOptions(provider, turn);
      return open({ ...session, signal: opening });
    },
    runTurn: (opened, limits) => opened.runTurn({ ...turn, ...limits })
  });
}

// src/claude/one-shot.ts
async function runClaude(opts) {
  return runOnOwnSession("claude", opts, createClaudeSession);
}

// src/claude/fork.ts
import { resolve as resolve3 } from "node:path";
async function withClaudeErrors(work) {
  try {
    return await work();
  } catch (error) {
    throw isTypedError(error) ? error : new ProviderTurnError("claude", errorMessage(error), { cause: error });
  }
}
async function forkClaudeSession(sessionId, options) {
  const dir = resolve3(options.cwd);
  const { sessionId: forked } = await withClaudeErrors(
    async () => (await loadClaudeSdk()).forkSession(sessionId, { dir })
  );
  return forked;
}
async function deleteClaudeSession(sessionId, options) {
  const { signal } = options;
  const dir = resolve3(options.cwd);
  const release = await claudeSessions.reserve(claudeSessionKey(sessionId), "delete", signal);
  try {
    await withClaudeErrors(async () => {
      const { deleteSession } = await loadClaudeSdk();
      if (signal?.aborted) throw new AbortError();
      await deleteSession(sessionId, { dir });
    });
  } finally {
    release();
  }
}

// src/codex/fork.ts
import { resolve as resolve6 } from "node:path";

// src/codex/client.ts
import { spawn as nodeSpawn4 } from "node:child_process";
import { resolve as resolve5 } from "node:path";

// package.json
var version = "0.12.1";

// src/jsonrpc-peer.ts
var DEFAULT_REQUEST_TIMEOUT_MS = 1e4;
var JsonRpcError = class extends Error {
  name = "JsonRpcError";
  code;
  data;
  constructor(message, { code, data } = {}) {
    super(message);
    if (typeof code === "number" || typeof code === "string") this.code = code;
    if (data !== void 0) this.data = data;
  }
};
function rpcError(value, fallback) {
  if (!isRecord(value)) return new JsonRpcError(fallback);
  return new JsonRpcError(typeof value.message === "string" ? value.message : fallback, value);
}
var toError = (error) => error instanceof Error ? error : new Error(String(error));
function createJsonRpcPeer(options) {
  const { label } = options;
  const pending = /* @__PURE__ */ new Map();
  const notificationHandlers = /* @__PURE__ */ new Set();
  let serverRequestRegistration;
  const nonJsonHandlers = /* @__PURE__ */ new Set();
  const closeHandlers = /* @__PURE__ */ new Set();
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  let nextId = 1;
  let closed = false;
  let closeError;
  const send = (message) => {
    if (closed) return;
    options.write(JSON.stringify(options.jsonrpcField ? { jsonrpc: "2.0", ...message } : message));
  };
  const tell = (what, handlers, ...args) => {
    tellEach(handlers, (handler) => {
      if (closed) return;
      try {
        handler(...args);
      } catch (error) {
        options.onHandlerError(what, error);
      }
    });
  };
  const respondToServerRequest = async (message) => {
    const id = message.id;
    const method = message.method;
    if (typeof id !== "number" && typeof id !== "string" || typeof method !== "string") return;
    const handler = serverRequestRegistration?.handler;
    if (!handler) {
      send({
        id,
        error: { code: -32601, message: `Unsupported server request: ${method}` }
      });
      return;
    }
    try {
      const result = await handler({ id, method, params: message.params });
      send({ id, result: result ?? null });
    } catch (error) {
      if (error instanceof UnsupportedServerRequestError) {
        send({ id, error: { code: -32601, message: error.message } });
        return;
      }
      send({
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : "Server request handler failed"
        }
      });
    }
  };
  const handleLine = (line2) => {
    if (closed) return;
    let message;
    try {
      message = JSON.parse(line2);
    } catch {
      if (line2.trim()) tell("a line that is not JSON", nonJsonHandlers, line2);
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.method === "string" && message.id !== void 0) {
      void respondToServerRequest(message);
      return;
    }
    if (typeof message.method === "string") {
      tell(message.method, notificationHandlers, message.method, message.params);
      return;
    }
    if (typeof message.id !== "number") return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error !== void 0) {
      request.reject(rpcError(message.error, `${label} request failed`));
      return;
    }
    try {
      request.onAnswer?.(message.result);
      request.resolve(message.result);
    } catch (error) {
      request.reject(toError(error));
    }
  };
  return {
    request(method, params = {}, requestTimeoutMs, onAnswer) {
      if (closed) return Promise.reject(closeError ?? new Error(`${label} is closed`));
      const id = nextId++;
      return new Promise((resolve17, reject) => {
        const limit = requestTimeoutMs === void 0 ? timeoutMs : requestTimeoutMs;
        const timer = limit === null ? void 0 : setTimeout(() => {
          pending.delete(id);
          reject(new TimeoutError(`${label} request timed out: ${method}`));
        }, limit);
        pending.set(id, { resolve: resolve17, reject, timer, onAnswer });
        try {
          send({ id, method, params });
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(toError(error));
        }
      });
    },
    notify(method, params) {
      send({ method, params: params ?? {} });
    },
    onNotification(handler) {
      notificationHandlers.add(handler);
      return () => notificationHandlers.delete(handler);
    },
    onServerRequest(handler) {
      if (serverRequestRegistration) {
        throw new Error(`${label} client already has a server request handler \u2014 remove it first`);
      }
      const registration = { handler };
      serverRequestRegistration = registration;
      return () => {
        if (serverRequestRegistration === registration) serverRequestRegistration = void 0;
      };
    },
    onStdoutNonJson(handler) {
      nonJsonHandlers.add(handler);
      return () => nonJsonHandlers.delete(handler);
    },
    onClose(handler) {
      if (closed) {
        safeCallback(() => handler(closeError ?? new Error(`${label} is closed`)));
        return () => {
        };
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    receive: handleLine,
    end(error) {
      if (closed) return;
      closed = true;
      closeError = error;
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(error);
      }
      pending.clear();
      tellEach(closeHandlers, (handler) => safeCallback(() => handler(error)));
      closeHandlers.clear();
    },
    get ended() {
      return closed;
    }
  };
}

// src/jsonrpc-process.ts
var STDIN_ERROR_GRACE_MS = 1e3;
var ProcessExitedError = class extends Error {
  name = "ProcessExitedError";
  /** Undefined when a signal ended it. */
  exitCode;
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
};
function processExit(cause) {
  const exitCode = cause instanceof ProcessExitedError ? cause.exitCode : void 0;
  return { code: "process_exited", ...exitCode === void 0 ? {} : { exitCode }, cause };
}
function startJsonRpcProcess(options) {
  const { label } = options;
  const child = spawnCli({
    cli: options.cli,
    spawnFn: options.spawnFn,
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env
  });
  const stderrHandlers = /* @__PURE__ */ new Set();
  let closed = false;
  let stderr = "";
  const peer = createJsonRpcPeer({
    label,
    requestTimeoutMs: options.requestTimeoutMs,
    jsonrpcField: options.jsonrpcField,
    write: (line2) => void child.stdin?.write(`${line2}
`),
    onHandlerError: (what, error) => giveUp(runnerFailure(options.cli, what, error))
  });
  const supervisor = superviseChild(child, {
    unref: true,
    leavesDaemon: options.leavesDaemon ?? false,
    onOutputError: peer.end
  });
  const giveUp = (error) => {
    supervisor.stop();
    peer.end(error);
  };
  const splitter = createLineSplitter(peer.receive, { onTooLong: giveUp });
  child.stdout?.on("data", (chunk) => splitter.push(chunk));
  const stderrDecoder = createChunkDecoder((text) => {
    stderr = (stderr + text).slice(-4e3);
    tellEach(stderrHandlers, (handler) => {
      try {
        handler(text);
      } catch (error) {
        giveUp(runnerFailure(options.cli, "stderr", error));
      }
    });
  });
  child.stderr?.on("data", (chunk) => stderrDecoder.push(chunk));
  let inputBroke;
  child.stdin?.on("error", (error) => {
    inputBroke ??= setTimeout(() => giveUp(error), STDIN_ERROR_GRACE_MS);
    inputBroke.unref?.();
  });
  const whenExited = supervisor.ended.then((end) => {
    clearTimeout(inputBroke);
    if (end.kind === "failed") {
      const failure = spawnFailure(end.error, options.cli, options.cwd);
      peer.end(failure instanceof Error ? failure : end.error);
      return;
    }
    splitter.flush();
    stderrDecoder.flush();
    const code = end.kind === "exited" ? end.code : null;
    const detail = stderr.trim();
    peer.end(
      new ProcessExitedError(
        `${label} exited${typeof code === "number" ? ` with code ${code}` : ""}${detail ? `: ${detail}` : ""}`,
        code ?? void 0
      )
    );
  });
  const client = {
    request: peer.request,
    notify: peer.notify,
    onNotification: peer.onNotification,
    onServerRequest: peer.onServerRequest,
    onStdoutNonJson: peer.onStdoutNonJson,
    onClose: peer.onClose,
    onStderr(handler) {
      stderrHandlers.add(handler);
      return () => stderrHandlers.delete(handler);
    },
    close() {
      if (closed || supervisor.over) return;
      closed = true;
      peer.end(new Error(`${label} was closed`));
      supervisor.stop();
    }
  };
  return {
    client,
    whenExited,
    stop() {
      client.close();
      return whenExited;
    }
  };
}

// src/jsonrpc-errors.ts
var KINDS = /* @__PURE__ */ new Map([
  [-32601, "unsupported"],
  [-32602, "invalid_request"]
]);
function jsonRpcErrorKind(code) {
  return KINDS.get(code);
}

// src/codex/stream-items.ts
var camel = (name) => name?.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
var either = (record, name) => record[name] ?? record[name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)];
var list = (value) => Array.isArray(value) ? value : [];
function editedPaths(changes) {
  return [
    ...new Set(
      list(changes).flatMap((change) => {
        const path = optionalString(optionalRecord(change)?.path);
        return path?.trim() ? [path] : [];
      })
    )
  ];
}
function webItem(raw, call) {
  const action = optionalRecord(raw.action) ?? {};
  const kind = camel(trimmedText(action.type));
  const queries = list(action.queries);
  return {
    ...call,
    type: "webSearch",
    action: kind === "openPage" || kind === "findInPage" || kind === "other" ? kind : "search",
    url: trimmedText(action.url) ?? trimmedText(raw.url),
    pattern: trimmedText(action.pattern) ?? trimmedText(raw.pattern),
    query: [raw.query, action.query, ...queries].map(normalizeSummary).find((query) => query !== void 0),
    queries: [...new Set([...queries, action.query].map(trimmedText).filter((query) => query !== void 0))]
  };
}
function collabItem(raw, base) {
  const states = optionalRecord(either(raw, "agentsStates")) ?? {};
  const receivers = list(either(raw, "receiverThreadIds")).filter((id) => typeof id === "string");
  return {
    ...base,
    type: "collabAgentToolCall",
    spawns: camel(trimmedText(raw.tool)) === "spawnAgent",
    prompt: trimmedText(raw.prompt),
    agents: [.../* @__PURE__ */ new Set([...receivers, ...Object.keys(states)])].map((id) => {
      const state = optionalRecord(states[id]);
      return { id, status: camel(optionalString(state?.status)), message: trimmedText(state?.message) };
    })
  };
}
var todoItems = (raw) => toPlanItems(
  Array.isArray(raw.items) ? raw.items : raw.plan,
  (entry) => planItem(
    normalizeSummary(entry.text) ?? normalizeSummary(entry.step),
    typeof entry.completed === "boolean" ? entry.completed ? "completed" : "pending" : entry.status
  )
);
function decodeCodexItem(raw) {
  if (!isRecord(raw)) return void 0;
  const kind = trimmedText(raw.type);
  if (!kind) return void 0;
  const base = { id: trimmedText(raw.id), raw };
  const call = {
    ...base,
    status: trimmedText(raw.status),
    exitCode: optionalNumber(either(raw, "exitCode"))
  };
  const type = camel(kind);
  switch (type) {
    case "userMessage":
    case "reasoning":
    case "plan":
    case "contextCompaction":
      return { ...base, type };
    case "agentMessage":
      return { ...base, type, text: optionalString(raw.text) };
    case "commandExecution":
      return { ...call, type, command: trimmedText(raw.command) };
    case "fileChange":
      return { ...call, type, paths: editedPaths(raw.changes) };
    case "mcpToolCall":
      return { ...call, type, server: trimmedText(raw.server), tool: trimmedText(raw.tool), arguments: raw.arguments };
    case "dynamicToolCall":
      return { ...call, type, tool: trimmedText(raw.tool), arguments: raw.arguments };
    case "webSearch":
      return webItem(raw, call);
    case "todoList":
    case "planUpdate":
      return { ...base, type: "todoList", planItems: todoItems(raw) };
    case "collabAgentToolCall":
    case "collabToolCall":
      return collabItem(raw, base);
    default:
      return { ...base, type: "unknown", kind };
  }
}

// src/codex/stream.ts
var fields2 = (value) => optionalRecord(value) ?? {};
function decodeCodexFailure(value) {
  const { message, codexErrorInfo: info } = fields2(value);
  const code = trimmedText(info) ?? Object.keys(fields2(info))[0];
  const detail = code === void 0 ? {} : fields2(fields2(info)[code]);
  return { message: trimmedText(message), code, httpStatus: optionalNumber(detail.httpStatusCode) };
}
function decodeTurn(value) {
  const { id, status: status2, error, items } = fields2(value);
  return {
    id: trimmedText(id),
    status: camel(trimmedText(status2)),
    error: decodeCodexFailure(error),
    items: Array.isArray(items) ? items.map(decodeCodexItem).filter((item) => item !== void 0) : []
  };
}
var turnEnded = ({ status: status2 }) => status2 !== void 0 && status2 !== "inProgress";
var answeredTurn = (answer) => decodeTurn(fields2(answer).turn);
function answeredThread(answer) {
  const { thread, model } = fields2(answer);
  return { id: trimmedText(fields2(thread).id), model: trimmedText(model) };
}
function answeredMcpServers(answer) {
  const config = optionalRecord(fields2(answer).config);
  const servers = config && (config.mcp_servers === void 0 ? {} : optionalRecord(config.mcp_servers));
  return servers && Object.keys(servers);
}
function decodeCounts(value) {
  if (!isRecord(value)) return void 0;
  const count = (name) => toTokenCount(either(value, name));
  return {
    input: count("inputTokens"),
    cached: count("cachedInputTokens"),
    output: count("outputTokens"),
    total: count("totalTokens")
  };
}
function rawOutputText(output) {
  if (!Array.isArray(output)) return trimmedText(output);
  const parts = output.map((part) => trimmedText(optionalRecord(part)?.text)).filter((text) => text !== void 0);
  return parts.length > 0 ? parts.join("\n") : void 0;
}
function decodeRawItem(value) {
  const item = fields2(value);
  const callId = trimmedText(item.call_id) ?? trimmedText(item.callId);
  switch (camel(trimmedText(item.type))) {
    case "customToolCall":
      return { type: "customToolCall", callId, name: trimmedText(item.name), input: trimmedText(item.input) };
    case "customToolCallOutput":
      return { type: "customToolCallOutput", callId, output: rawOutputText(item.output) };
    default:
      return void 0;
  }
}
function decodeCodexTurnEvent(method, params) {
  if (!isRecord(params)) return void 0;
  const scope = { threadId: optionalString(params.threadId), turnId: trimmedText(params.turnId) };
  switch (method) {
    case "item/agentMessage/delta":
      return { ...scope, method, delta: optionalString(params.delta) };
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
      return { ...scope, method: "item/reasoning/delta", delta: optionalString(params.delta) };
    case "turn/started":
    case "turn/completed": {
      const turn = decodeTurn(params.turn);
      return { ...scope, method, turn, turnId: turn.id };
    }
    case "item/started":
    case "item/completed":
      return {
        ...scope,
        method,
        item: decodeCodexItem(params.item),
        atMs: optionalNumber(params.startedAtMs) ?? optionalNumber(params.completedAtMs)
      };
    case "rawResponseItem/completed":
      return { ...scope, method, item: decodeRawItem(params.item) };
    case "turn/plan/updated":
      return {
        ...scope,
        method,
        planItems: toPlanItems(params.plan, (step) => planItem(step.step ?? step.text, step.status)),
        raw: params
      };
    case "thread/tokenUsage/updated": {
      const { last, modelContextWindow } = fields2(params.tokenUsage);
      return { ...scope, method, last: decodeCounts(last), contextWindow: toContextWindow(modelContextWindow) };
    }
    case "error":
      return { ...scope, method, willRetry: params.willRetry === true, error: decodeCodexFailure(params.error) };
    default:
      return void 0;
  }
}
function decodeCodexMcpEvent(method, params) {
  if (!isRecord(params)) return void 0;
  const threadId = trimmedText(params.threadId);
  if (method === "serverRequest/resolved") {
    const { requestId } = params;
    return typeof requestId === "string" || typeof requestId === "number" ? { method: "resolved", threadId, requestId } : void 0;
  }
  const name = trimmedText(params.name);
  if (method !== "mcpServer/startupStatus/updated" || !name) return void 0;
  return {
    method: "status",
    threadId,
    name,
    status: optionalString(params.status),
    error: trimmedText(params.error),
    needsAuth: params.failureReason === "reauthenticationRequired"
  };
}
function elicitationRequest(params) {
  const serverName = trimmedText(params.serverName);
  const message = optionalString(params.message);
  if (!serverName || message === void 0) return void 0;
  if (params.mode === "form") {
    const requestedSchema = optionalRecord(params.requestedSchema);
    return requestedSchema ? { serverName, message, mode: "form", requestedSchema } : void 0;
  }
  if (params.mode === "url") {
    const url = trimmedText(params.url);
    return url ? { serverName, message, mode: "url", url } : void 0;
  }
  return void 0;
}
function decodeCodexElicitation(value) {
  const params = fields2(value);
  return {
    threadId: optionalString(params.threadId),
    turnId: trimmedText(params.turnId),
    request: elicitationRequest(params)
  };
}
function decodeCodexExecLine(line2) {
  let event;
  try {
    event = JSON.parse(line2);
  } catch {
    return void 0;
  }
  if (!isRecord(event)) return void 0;
  switch (event.type) {
    case "thread.started":
      return typeof event.thread_id === "string" ? { type: event.type, threadId: event.thread_id } : void 0;
    case "item.started":
    case "item.updated":
    case "item.completed": {
      const item = decodeCodexItem(event.item);
      return item && { type: event.type, item };
    }
    case "turn.completed": {
      const counts = decodeCounts(event.usage);
      return { type: event.type, counts: counts && { ...counts, total: counts.input + counts.output } };
    }
    case "error":
    case "turn.failed": {
      const error = decodeCodexFailure(event.error);
      return {
        type: event.type,
        error: { ...error, message: trimmedText(event.message) ?? trimmedText(event.error) ?? error.message }
      };
    }
    default:
      return void 0;
  }
}

// src/codex/errors.ts
var ERROR_INFO = {
  usageLimitExceeded: { kind: "usage_limit" },
  rateLimitExceeded: { kind: "usage_limit" },
  apiKeySpendLimitExceeded: { kind: "usage_limit" },
  projectSpendLimitExceeded: { kind: "usage_limit" },
  organizationSpendLimitExceeded: { kind: "usage_limit" },
  gatewaySpendLimitExceeded: { kind: "usage_limit" },
  // The session's own budget, which waiting doesn't refill.
  sessionBudgetExceeded: { kind: "usage_limit", retryable: false },
  unauthorized: { kind: "auth_required" }
};
function classify(message, { code, httpStatus }, rpcCode) {
  const known2 = code !== void 0 && Object.hasOwn(ERROR_INFO, code) ? ERROR_INFO[code] : void 0;
  const read = readFailure(message, { kind: known2?.kind ?? jsonRpcErrorKind(rpcCode), status: httpStatus, name: code });
  return {
    ...code !== void 0 ? { code } : {},
    // After the message: a spent budget can come back as a bad request too.
    ...read.kind === void 0 && code === "badRequest" ? { kind: "invalid_request" } : withoutUndefined({ ...read }),
    ...known2
  };
}
function codexTurnFailure(message, report, options = {}) {
  return new CodexTurnError(message, { ...classify(message, report, options.code), ...options });
}
function codexUnfinishedTurn({ error, status: status2 }) {
  return codexTurnFailure(error.message ?? `Codex turn ${status2 ?? "failed"}`, error);
}
function codexExit(error) {
  const { message } = error;
  return isTypedError(error) ? error : new CodexTurnError(message, processExit(error));
}
function codexRequestError(error) {
  if (isTypedError(error)) return error;
  if (error instanceof ProcessExitedError) return codexExit(error);
  const message = errorMessage(error);
  const code = optionalRecord(error)?.code;
  const options = {
    ...typeof code === "string" || typeof code === "number" ? { code } : {},
    cause: error
  };
  return error instanceof JsonRpcError ? codexTurnFailure(message, decodeCodexFailure(error.data), options) : new CodexTurnError(message, options);
}
async function withCodexErrors(work) {
  try {
    return await work();
  } catch (error) {
    throw codexRequestError(error);
  }
}

// src/folders.ts
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve as resolve4 } from "node:path";
function homeFolder(env, platform) {
  return envValue(env, "HOME", platform) ?? envValue(env, "USERPROFILE", platform) ?? homedir();
}
function dataFolder(env, name, fallback, platform) {
  return realFolder(envValue(env, name, platform) || join(homeFolder(env, platform), ...fallback));
}
function withAbsoluteFolder(env, name, platform = process.platform) {
  const copy = { ...env };
  const folder = envValue(copy, name, platform);
  if (!folder) return copy;
  removeEnv(copy, name, platform);
  copy[name] = resolve4(folder);
  return copy;
}
function realFolder(folder) {
  const absolute = resolve4(folder);
  try {
    return realpathSync.native(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realFolder(parent), basename(absolute));
  }
}

// src/codex/home.ts
var codexHome = (env = process.env, platform = process.platform) => dataFolder(env, "CODEX_HOME", [".codex"], platform);

// src/codex/registry.ts
var codexThreadKey = (home, threadId) => sessionKey(threadId, [home], threadId.toLowerCase());
var homes = /* @__PURE__ */ new WeakMap();
var unknownHomes = 0;
function noteCodexHome(client, home) {
  homes.set(client, home);
}
function homeOfClient(client) {
  const known2 = homes.get(client);
  if (known2 !== void 0) return known2;
  const unknown = `unknown ${unknownHomes += 1}`;
  homes.set(client, unknown);
  return unknown;
}
var codexThreads = createSessionRegistry(busyError("codex", "Codex thread"));
function threadVacated(home, threadId, signal) {
  return codexThreads.vacated(codexThreadKey(home, threadId), { signal });
}
function createThreadClaims() {
  const handle = { busy: () => true };
  const held = /* @__PURE__ */ new Map();
  return {
    claim(home, threadId) {
      const key = codexThreadKey(home, threadId);
      if (held.has(key.text)) return;
      codexThreads.assertFree(key, handle);
      held.set(key.text, codexThreads.register(key, handle));
    },
    release() {
      for (const release of held.values()) release();
      held.clear();
    }
  };
}

// src/codex/client.ts
var CLIENT_INFO = {
  name: "agent_cli_runner",
  title: "Agent CLI Runner",
  version
};
var SLOW_REQUEST_TIMEOUTS_MS = {
  /** The answer takes the process's whole start, which a busy machine can draw out. */
  initialize: 6e4,
  /** Reads the thread's whole history, and may start its MCP servers. */
  "open a thread": 6e4,
  /** Acknowledged at once as a rule, but a busy app-server can be slow to
   * answer, which should fail no turn. */
  "start a turn": 6e4
};
var chosenRequestTimeouts = /* @__PURE__ */ new WeakMap();
function slowRequestTimeoutMs(client, request, run) {
  const limit = chosenRequestTimeouts.get(client) ?? SLOW_REQUEST_TIMEOUTS_MS[request];
  return run ? run.withinTimeout(limit) : limit;
}
function openCodexAppServer(options, open) {
  return withCodexErrors(async () => {
    const { requestTimeoutMs, signal } = options;
    assertTimerMs("requestTimeoutMs", requestTimeoutMs, (message) => invalidOptions("codex", message));
    if (signal?.aborted) throw new AbortError();
    const { client, stop } = startJsonRpcProcess({
      cli: "codex",
      label: "Codex app-server",
      spawnFn: options.spawnFn ?? nodeSpawn4,
      command: options.executablePath || "codex",
      args: ["app-server", "--stdio"],
      cwd: resolve5(options.cwd),
      env: childEnv("codex", options.env ?? process.env),
      ...withoutUndefined({ requestTimeoutMs })
    });
    if (requestTimeoutMs !== void 0) chosenRequestTimeouts.set(client, requestTimeoutMs);
    noteCodexHome(client, codexHome(options.env));
    signal?.addEventListener("abort", client.close, { once: true });
    try {
      await initialize(client, options.extensions);
      const opened = await open(client);
      if (signal?.aborted) throw new AbortError();
      return { client, opened, stop };
    } catch (error) {
      const failure = signal?.aborted ? new AbortError() : error;
      await stop();
      throw failure;
    } finally {
      signal?.removeEventListener("abort", client.close);
    }
  });
}
async function withCodexAppServer(options, use) {
  const { opened, stop } = await openCodexAppServer(options, use);
  await stop();
  return opened;
}
async function initialize(client, extensions) {
  await client.request(
    "initialize",
    {
      clientInfo: CLIENT_INFO,
      capabilities: {
        experimentalApi: true,
        ...withoutUndefined({ extensions })
      }
    },
    slowRequestTimeoutMs(client, "initialize")
  );
  client.notify("initialized", {});
}
function forHost(client) {
  const harmless = (handler) => (...args) => safeCallback(() => handler(...args));
  return {
    ...client,
    onNotification: (handler) => client.onNotification(harmless(handler)),
    onStdoutNonJson: (handler) => client.onStdoutNonJson(harmless(handler)),
    onStderr: (handler) => client.onStderr(harmless(handler))
  };
}
async function createCodexAppServerClient(options) {
  const { requestTimeoutMs } = options;
  const { client } = await openCodexAppServer(options, async () => {
  });
  const hosted = forHost(client);
  noteCodexHome(hosted, homeOfClient(client));
  if (requestTimeoutMs !== void 0) chosenRequestTimeouts.set(hosted, requestTimeoutMs);
  return hosted;
}

// src/codex/items.ts
function toolName(item) {
  switch (item.type) {
    case "commandExecution":
      return "Bash";
    case "fileChange":
      return "Edit";
    case "mcpToolCall": {
      const { server, tool } = item;
      return tool && server ? `mcp__${server}__${tool}` : tool ?? "MCP";
    }
    case "dynamicToolCall":
      return item.tool ?? "Tool";
    case "webSearch":
      return item.action === "search" ? "WebSearch" : "WebFetch";
    case "todoList":
      return "TodoWrite";
  }
}
function webInput(item) {
  const { raw, action, url, pattern, query } = item;
  const page = (known2) => {
    const input = { ...raw, ...known2 };
    delete input.query;
    return input;
  };
  if ((action === "openPage" || action === "other") && url) return page({ url });
  if (action === "findInPage" && (url || pattern)) {
    return page(withoutUndefined({ url, prompt: pattern && `Find ${pattern} in page` }));
  }
  return query ? { ...raw, query } : raw;
}
function webSummary({ action, url, pattern, query }) {
  switch (action) {
    case "search":
      return query;
    case "findInPage":
      return pattern && url ? `${pattern} \xB7 ${url}` : pattern ?? url ?? query;
    case "openPage":
    case "other":
      return url ?? query;
  }
}
function toolResult(callId, { exitCode, status: status2, raw }) {
  const failed = exitCode !== void 0 && exitCode !== 0 || status2 === "failed";
  return { callId, content: raw, ...failed ? { isError: true } : {} };
}
function callDetails(item) {
  switch (item.type) {
    case "commandExecution":
      return withoutUndefined({ summary: normalizeSummary(item.command) });
    case "fileChange": {
      const { paths } = item;
      const summary = paths.length > 1 ? `${paths.length} files` : normalizeSummary(paths[0]);
      return withoutUndefined({ summary, filePaths: paths.length > 0 ? paths : void 0 });
    }
    case "webSearch":
      return withoutUndefined({ summary: webSummary(item) });
    case "mcpToolCall":
    case "dynamicToolCall":
      return {};
  }
}
function toolUse(callId, item) {
  return {
    callId,
    name: toolName(item),
    ...callDetails(item),
    input: item.type === "webSearch" ? webInput(item) : item.raw
  };
}
function jsonIdentity(value) {
  const read = [];
  const left = [value];
  while (left.length > 0) {
    const next = left.pop();
    if (Array.isArray(next)) {
      read.push(`[${next.length}`);
      for (const entry of next) left.push(entry);
    } else if (isRecord(next)) {
      const keys = Object.keys(next).sort();
      read.push(`{${JSON.stringify(keys)}`);
      for (const key of keys) left.push(next[key]);
    } else {
      read.push(JSON.stringify(next));
    }
  }
  return read.join("\n");
}
function callIdentity(item) {
  switch (item.type) {
    case "commandExecution":
      return item.command;
    case "fileChange":
      return item.paths.length > 0 ? JSON.stringify(item.paths) : void 0;
    case "mcpToolCall":
    case "dynamicToolCall":
      return item.arguments == null ? void 0 : jsonIdentity(item.arguments);
    // Without the kind of action, which Codex may give another name as the call ends.
    case "webSearch": {
      const { queries, url, pattern } = item;
      return queries.length > 0 || url || pattern ? JSON.stringify([queries, url, pattern]) : void 0;
    }
  }
}
function toldCall(item) {
  return {
    id: item.id,
    kind: `${item.type}:${item.type === "webSearch" ? "web" : toolName(item)}`,
    identity: callIdentity(item),
    // As it starts or ends, Codex may give a web call only the line that sums it up.
    ...item.type === "webSearch" ? { gist: webSummary(item) } : {}
  };
}
function codexTokenUsage({ input, cached, output, total }, model, contextWindow) {
  if (total <= 0) return void 0;
  return tokenUsage(
    {
      // Input side only (cached included), per the TokenUsage contract, not the
      // total, which also counts output. A compaction sends no request: Codex
      // reports its estimate of the compacted history as a total with no input
      // behind it.
      contextTokens: input > 0 ? input : total,
      inputTokens: Math.max(0, input - cached),
      cachedInputTokens: cached,
      outputTokens: output
    },
    model,
    contextWindow ?? contextWindowForModel(model)
  );
}

// src/codex/thread.ts
var CODEX_FORK_CONFIG = Object.freeze({
  web_search: "disabled",
  features: Object.freeze({
    multi_agent: false,
    multi_agent_v2: false,
    goals: false,
    shell_tool: false,
    unified_exec: false,
    apps: false,
    image_generation: false,
    view_image: false,
    sleep_tool: false,
    browser_use: false,
    computer_use: false
  })
});
function forbiddenForkItem(item) {
  switch (item.type) {
    case "userMessage":
    case "agentMessage":
    case "reasoning":
    case "plan":
    case "contextCompaction":
      return void 0;
    case "unknown":
      return item.kind;
    case "collabAgentToolCall":
      return item.type;
    default:
      return toolName(item);
  }
}
function configuredMcpServers(read) {
  const servers = answeredMcpServers(read);
  if (!servers)
    throw new CodexTurnError("Codex app-server did not say which MCP servers an isolated fork must switch off");
  return servers;
}
async function openCodexThread(client, request, run) {
  const answer = await requestThread(client, request, run);
  const opened = answeredThread(answer);
  const threadId = request.kind === "ordinary" ? opened.id : forkedThreadId(answer, request.forkSessionId);
  if (!threadId) throw new CodexTurnError("Codex app-server did not return a thread ID");
  const model = opened.model ?? request.model;
  return { threadId, ...model ? { model } : {} };
}
function forkedThreadId(answer, sourceId) {
  const { id: threadId } = answeredThread(answer);
  if (!threadId) throw new CodexTurnError("Codex answered the fork without a thread id", { code: "fork_failed" });
  if (threadId.toLowerCase() === sourceId.trim().toLowerCase()) {
    throw new CodexTurnError("Codex answered the fork with the id of the thread it was to copy", {
      code: "fork_failed"
    });
  }
  return threadId;
}
async function requestThread(client, request, run) {
  const ask = (method, params) => client.request(method, params, slowRequestTimeoutMs(client, "open a thread", run));
  const common = {
    cwd: request.cwd,
    ...request.model ? { model: request.model } : {},
    ...request.developerInstructions ? { developerInstructions: request.developerInstructions } : {},
    // On every thread, so resumed ones can never silently diverge from fresh
    // ones (e.g. losing raw events, and with them WebFetch URLs).
    experimentalRawEvents: true
  };
  if (request.kind === "ordinary") {
    const params = {
      ...common,
      ...request.dangerouslyBypassApprovalsAndSandbox ? { approvalPolicy: "never", sandbox: "danger-full-access" } : {},
      ...request.config ? { config: request.config } : {}
    };
    return request.resumeSessionId ? ask("thread/resume", { threadId: request.resumeSessionId, excludeTurns: true, ...params }) : ask("thread/start", {
      ...params,
      ...request.threadSource ? { threadSource: request.threadSource } : {}
    });
  }
  let config;
  if (request.kind === "isolated-fork") {
    const servers = configuredMcpServers(await ask("config/read", { cwd: request.cwd }));
    run?.assertRunning();
    config = {
      ...CODEX_FORK_CONFIG,
      mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }]))
    };
  } else {
    config = request.config;
  }
  return ask("thread/fork", {
    ...common,
    threadId: request.forkSessionId,
    ephemeral: true,
    // Ephemeral forks of paginated threads must skip hydrating history.
    excludeTurns: true,
    sandbox: "read-only",
    approvalPolicy: "never",
    ...config ? { config } : {}
  });
}

// src/codex/fork.ts
var DEFAULT_FORK_TIMEOUT_MS = 6e4;
async function forkCodexThread(threadId, options) {
  const { signal, timeoutMs = DEFAULT_FORK_TIMEOUT_MS } = options;
  const cwd = resolve6(options.cwd);
  let copy;
  try {
    const { opened } = await openWithin(
      "codex",
      { ...withoutUndefined({ signal }), timeoutMs },
      (stop) => withCodexAppServer(
        {
          cwd,
          requestTimeoutMs: timeoutMs,
          signal: stop,
          ...withoutUndefined({
            executablePath: options.executablePath,
            env: options.env,
            spawnFn: options.spawnFn
          })
        },
        async (client) => {
          copy = forkedThreadId(
            await client.request("thread/fork", { threadId, cwd, ephemeral: false, excludeTurns: true }),
            threadId
          );
          return copy;
        }
      )
    );
    return opened;
  } catch (error) {
    if (copy !== void 0) return copy;
    throw error;
  }
}

// src/acp/config.ts
function hasCapability(capabilities, group, name) {
  const section = capabilities[group];
  return isRecord(section) && (section[name] === true || isRecord(section[name]));
}
function parseConfigOptions(value) {
  if (!Array.isArray(value)) return void 0;
  return value.filter(isRecord).flatMap((option) => {
    if (typeof option.id !== "string") return [];
    const choices = Array.isArray(option.options) ? option.options.filter(isRecord).flatMap((entry) => Array.isArray(entry.options) ? entry.options.filter(isRecord) : [entry]) : [];
    const values = choices.flatMap(
      (choice) => typeof choice.value === "string" ? [{ value: choice.value, ...typeof choice.name === "string" ? { name: choice.name } : {} }] : []
    );
    return [
      {
        id: option.id,
        ...typeof option.category === "string" ? { category: option.category } : {},
        ...typeof option.currentValue === "string" ? { currentValue: option.currentValue } : {},
        values
      }
    ];
  });
}
var isOptionOf = (option, category) => (option.category ?? option.id) === category;
function findOption(options, category) {
  return options.find((option) => option.category === category) ?? options.find((option) => option.id === category);
}
function acpMcpServers(servers) {
  const pairs = (record) => Object.entries(record ?? {}).map(([name, value]) => ({ name, value }));
  return servers.map((server) => {
    if ("url" in server) {
      return { type: server.type, name: server.name, url: server.url, headers: pairs(server.headers) };
    }
    return { name: server.name, command: server.command, args: server.args ?? [], env: pairs(server.env) };
  });
}

// src/acp/images.ts
import { readFile, stat } from "node:fs/promises";
import { extname as extname2 } from "node:path";
var MAX_IMAGE_BYTES = 10 * 1024 * 1024;
var IMAGE_TYPES = {
  ".bmp": "image/bmp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp"
};
async function imageBlock(path, fail) {
  const mimeType = IMAGE_TYPES[extname2(path).toLowerCase()];
  if (!mimeType) throw fail(`Images must be bmp, jpeg, png or webp, not ${path}`, "unsupported_image");
  const unread = (error) => {
    throw fail(`Could not read image ${path}: ${errorMessage(error)}`, "image_not_found");
  };
  const info = await stat(path).catch(unread);
  if (!info.isFile()) throw fail(`Image ${path} is not a file`, "unsupported_image");
  if (info.size > MAX_IMAGE_BYTES) throw fail(`Image ${path} is larger than 10 MiB`, "image_too_large");
  return { type: "image", mimeType, data: (await readFile(path).catch(unread)).toString("base64") };
}

// src/acp/prompt.ts
async function promptBlocks(options, stopped) {
  const { imagePaths = [], fail } = options;
  const blocks = [{ type: "text", text: options.text }];
  if (imagePaths.length === 0) return blocks;
  const prompt = options.capabilities.promptCapabilities;
  if (!isRecord(prompt) || prompt.image !== true) {
    throw fail(`This ${options.label} takes no images`, { kind: "unsupported", code: "images_unsupported" });
  }
  for (const path of imagePaths) {
    if (stopped.aborted) break;
    blocks.push(await imageBlock(path, (message, code) => fail(message, { kind: "invalid_request", code })));
  }
  return blocks;
}
async function prepareTurn(run, { settings, prompt }) {
  const blocks = await promptBlocks(prompt(), run.stopped);
  if (run.over) return void 0;
  await settings();
  return run.over ? void 0 : blocks;
}

// src/acp/handle.ts
function createAcpHandle(options) {
  const {
    provider,
    label,
    isolated,
    session,
    cwd,
    hostCwd,
    check,
    obstacle,
    commands,
    singleTurn = false,
    newRun: newRun5,
    settings,
    prompt,
    send
  } = options;
  const { state } = session;
  const getReady = async (run, kind, own) => {
    if (kind === "compact" && commands && !await commands.offers("compact", run.stopped) && !run.over) {
      throw session.noCompactCommand();
    }
    const blocks = await prepareTurn(run, {
      settings: async () => settings?.(own, run),
      prompt: () => ({ ...prompt(own), label, imagePaths: own.imagePaths })
    });
    if (blocks) await send(run, blocks);
  };
  const start = (kind, given) => {
    const own = startedNow(ownTurn(given, hostCwd));
    if (isolated && own.mode !== void 0) throw invalidOptions(provider, `isolated ${label} runs cannot set a mode`);
    check?.(own);
    return session.admit(
      () => obstacle?.(own),
      () => {
        if (singleTurn) session.spend();
        const run = newRun5(kind, own);
        return session.start(run, own, () => getReady(run, kind, own));
      }
    );
  };
  const handle = {
    get sessionId() {
      return state.sessionId;
    },
    cwd,
    get closed() {
      return state.phase === "closed";
    },
    async runTurn(given) {
      assertAdmissible(provider, "turn", given, session.assertFree);
      return start("turn", given);
    },
    onClose: session.onClose,
    close: session.close
  };
  const compaction = (command) => async (given) => {
    const { instructions, ...own } = given ?? {};
    assertAdmissible(provider, "compaction", own, session.assertFree);
    return start("compact", command(instructions?.trim() ?? "", own));
  };
  return { handle, compaction };
}
function steerableRun({ state }, label, prompting) {
  const { phase, run } = state;
  if (phase === "closed" || run?.kind !== "turn" || run.interruption || !prompting(run)) {
    throw new SteerRejectedError(`${label} session has no prompt running to steer`);
  }
  return run;
}

// src/acp/lifecycle.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as join2, resolve as resolve7 } from "node:path";

// src/acp/conversation.ts
function holdConversation(options) {
  const { label, source, isolated = false, ephemeral = false, registry, key, diagnose } = options;
  const throwaway = source.kind === "fork" || source.kind === "new" && (isolated || ephemeral);
  let session;
  const handle = { busy: () => session?.busy() ?? true, leaving: () => session?.leaving?.() };
  let held;
  let discarded = false;
  const hold = (sessionId) => {
    const taken = key(sessionId);
    held = { key: taken, untrack: registry.register(taken, handle) };
  };
  if (source.kind === "resume") hold(source.sessionId);
  return {
    throwaway,
    opened(sessionId) {
      if (!held) hold(sessionId);
    },
    serve(served) {
      session = served;
    },
    async vacant(signal) {
      if (held) await registry.vacated(held.key, { own: handle, signal });
    },
    assertFree() {
      if (held) registry.assertFree(held.key, handle);
    },
    async discard(remove) {
      if (!throwaway || !held || discarded) return;
      discarded = true;
      const { sessionId } = held.key;
      const release = registry.claimUnopened(held.key, handle);
      if (!release) {
        diagnose(`Kept session ${sessionId}, which another session has open`);
        return;
      }
      try {
        await remove(sessionId);
      } catch (error) {
        diagnose(`Could not delete all of ${label} session ${sessionId}: ${errorMessage(error)}`);
      } finally {
        release();
      }
    },
    letGo() {
      held?.untrack();
    }
  };
}

// src/acp/lifecycle.ts
async function stopAndDiscard(stop, conversation, removal) {
  if (removal?.while === "running") await conversation?.discard(removal.remove);
  await stop();
  if (removal?.while === "stopped") await conversation?.discard(removal.remove);
}
async function sessionFolder(cwd, tempPrefix, diagnose = () => {
}) {
  if (tempPrefix === void 0) return { cwd: resolve7(cwd), remove: async () => {
  } };
  const made = await mkdtemp(join2(tmpdir(), tempPrefix));
  return {
    cwd: made,
    remove: () => rm(made, { recursive: true, force: true }).catch(
      (error) => diagnose(`Could not delete the temp folder ${made}: ${errorMessage(error)}`)
    )
  };
}
async function openOnConnection(options) {
  const { signal, folder } = options;
  let connection;
  const abort = () => {
    if (!connection) return;
    if (options.onAbort) options.onAbort(connection);
    else connection.client.close();
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) throw new AbortError();
    connection = await options.connect(folder.cwd);
    if (signal?.aborted) throw new AbortError();
    const opened = await options.open(connection);
    if (signal?.aborted && !options.outlivesAbort) throw new AbortError();
    return opened;
  } catch (error) {
    if (connection) await (options.abandon?.(connection, signal?.aborted === true) ?? connection.stop());
    await folder.remove();
    throw signal?.aborted ? new AbortError() : error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
async function openOwnedSession(given) {
  const { options, label, provider, source, registry, key, connect, onAbort, open, removal } = given;
  const { signal, isolated = false, ephemeral = false } = options;
  if (signal?.aborted) throw new AbortError();
  const diagnose = (message) => safeCallback(() => options.onDiagnostic?.(message));
  const conversation = holdConversation({ label, source, isolated, ephemeral, registry, key, diagnose });
  try {
    const executablePath = executableFrom(options.cwd, options.executablePath);
    await conversation.vacant(signal);
    const folder = await sessionFolder(options.cwd, isolated ? `agent-cli-runner-${provider}-` : void 0, diagnose);
    let gone = false;
    const asksAgent = removal?.while === "running";
    const stopAndRemove = (connection) => stopAndDiscard(
      connection.stop,
      conversation,
      removal && {
        while: removal.while,
        remove: (sessionId) => removal.remove(sessionId, place, asksAgent && !gone ? connection.client : void 0)
      }
    );
    const place = {
      cwd: folder.cwd,
      executablePath,
      conversation,
      diagnose,
      async putAway(connection) {
        await stopAndRemove(connection);
        await folder.remove();
      }
    };
    return await openOnConnection({
      signal,
      folder,
      async connect() {
        const connection = await connect(place);
        if (asksAgent) {
          connection.client.onClose(() => {
            gone = true;
          });
        }
        return connection;
      },
      ...onAbort ? { onAbort } : {},
      open: (connection) => open(connection, place),
      abandon: stopAndRemove
    });
  } catch (error) {
    conversation.letGo();
    throw error;
  }
}

// src/acp/open.ts
function sessionSource(options, conflict) {
  const { resumeSessionId, forkSessionId } = options;
  if (resumeSessionId && forkSessionId) throw conflict();
  if (resumeSessionId) return { kind: "resume", sessionId: resumeSessionId };
  if (forkSessionId) return { kind: "fork", sessionId: forkSessionId };
  return { kind: "new" };
}
async function openAcpSession(client, options) {
  const { source, label, capabilities, params, fail } = options;
  const can = (name) => hasCapability(capabilities, "sessionCapabilities", name);
  let method = "session/new";
  if (source.kind === "resume") {
    if (!(options.canResume ?? can("resume"))) {
      throw fail(`This ${label} cannot resume sessions`, { kind: "unsupported", code: "resume_unsupported" });
    }
    method = options.resumeMethod;
  } else if (source.kind === "fork") {
    if (!can("fork"))
      throw fail(`This ${label} cannot fork sessions`, { kind: "unsupported", code: "fork_unsupported" });
    method = "session/fork";
  }
  let answer;
  try {
    answer = await client.request(
      method,
      {
        ...source.kind === "new" ? {} : { sessionId: source.sessionId },
        ...params
      },
      options.timeoutMs
    );
  } catch (error) {
    throw options.toError(error);
  }
  const opened = isRecord(answer) ? answer : {};
  if (source.kind === "resume") return { sessionId: source.sessionId, opened };
  const { sessionId } = opened;
  if (typeof sessionId !== "string" || !sessionId) {
    throw fail(`${label} did not return a session id`, {
      code: source.kind === "fork" ? "fork_failed" : "open_failed"
    });
  }
  if (source.kind === "fork" && sessionId.toLowerCase() === source.sessionId.toLowerCase()) {
    throw fail(`${label} did not return a session id of the fork's own`, { code: "fork_failed" });
  }
  return { sessionId, opened };
}
var CLOSE_TIMEOUT_MS = 2e3;
async function closeAcpSession(client, capabilities, sessionId) {
  if (!hasCapability(capabilities, "sessionCapabilities", "close")) return false;
  return client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS).then(
    () => true,
    () => false
  );
}

// src/agy/client.ts
import { resolve as resolve9 } from "node:path";

// src/acp/client.ts
import { spawn as nodeSpawn5 } from "node:child_process";
var CLIENT_INFO2 = { name: "agent-cli-runner", title: "Agent CLI Runner", version };
function startAcpProcess(options) {
  try {
    return startJsonRpcProcess({
      cli: options.cli,
      label: options.label,
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      spawnFn: options.spawnFn ?? nodeSpawn5,
      jsonrpcField: true,
      ...withoutUndefined({ requestTimeoutMs: options.requestTimeoutMs, leavesDaemon: options.leavesDaemon })
    });
  } catch (error) {
    throw options.toError(error);
  }
}
async function connectAcp(options) {
  const { signal } = options;
  if (signal?.aborted) throw new AbortError();
  const process2 = startAcpProcess(options);
  const { client } = process2;
  const watcher = options.watch?.(client);
  const abort = () => client.close();
  signal?.addEventListener("abort", abort, { once: true });
  const step = (name, request, ms) => raceTimeout(watcher ? [request, watcher.failed] : [request], ms, () => options.timedOut(name));
  try {
    const initialized = await step(
      "initialize",
      client.request(
        "initialize",
        {
          protocolVersion: options.protocolVersion,
          clientCapabilities: options.clientCapabilities,
          clientInfo: CLIENT_INFO2
        },
        null
      ),
      options.initializeTimeoutMs
    );
    const agent = await options.handshake(isRecord(initialized) ? initialized : {}, client, step);
    return { ...process2, agent };
  } catch (error) {
    await process2.stop();
    if (signal?.aborted) throw new AbortError();
    throw options.toError(error);
  } finally {
    signal?.removeEventListener("abort", abort);
    watcher?.dispose();
  }
}
function acpAgentInfo(initialized) {
  const info = isRecord(initialized.agentInfo) ? initialized.agentInfo : {};
  return {
    ...typeof info.name === "string" ? { name: info.name } : {},
    ...typeof info.version === "string" ? { version: info.version } : {}
  };
}
function acpCapabilities(initialized) {
  return isRecord(initialized.agentCapabilities) ? initialized.agentCapabilities : {};
}

// src/acp/errors.ts
function acpRequestError(error, { fallback, create, read }) {
  if (isTypedError(error)) return error;
  if (error instanceof ProcessExitedError) return create(error.message, processExit(error));
  if (!(error instanceof JsonRpcError))
    return create(error instanceof Error && error.message || fallback, { cause: error });
  const report = read?.(error) ?? {};
  const message = report.message || error.message || fallback;
  const failure = readFailure(message, { kind: report.kind ?? jsonRpcErrorKind(error.code), status: report.status });
  return create(message, {
    cause: error,
    retryable: report.retryable ?? failure.retryable,
    ...withoutUndefined({
      kind: failure.kind,
      code: report.code ?? error.code,
      resetAt: failure.kind === "usage_limit" ? report.resetAt : void 0
    })
  });
}
function withTurnText(error, text) {
  return text && error.text === void 0 ? error.with({ text }) : error;
}
function stoppedShort(label, stopReason, text, create) {
  const message = stopReason === "cancelled" ? `${label} cancelled the turn` : `${label} stopped the turn: ${stopReason || "no stop reason"}`;
  return create(message, { stopReason, ...text ? { text } : {} });
}
function promptFailure(run, answer, options) {
  if (run.interruption) return run.interruption;
  if (answer.error !== void 0) {
    const failure = options.toError(answer.error);
    return failure instanceof ProviderTurnError ? withTurnText(failure, run.lastMessage) : failure;
  }
  const stopReason = optionalString(optionalRecord(answer.response)?.stopReason) ?? "";
  const { endsWell = (reason) => reason === "end_turn" } = options;
  return endsWell(stopReason) ? void 0 : stoppedShort(options.label, stopReason, run.lastMessage, options.create);
}

// src/agy/paths.ts
import { lstat } from "node:fs/promises";
import { join as join3, resolve as resolve8 } from "node:path";
var AGY_DEFAULT_APP_DATA_DIR = "antigravity-cli";
function agyGeminiDir(options) {
  if (options.geminiDir) return resolve8(options.geminiDir);
  const { env, platform = process.platform } = options;
  const home = envValue(env, "GEMINI_HOME", platform);
  return home ? resolve8(home) : join3(homeFolder(env, platform), ".gemini");
}
function agyDataRoot(options) {
  return join3(agyGeminiDir(options), options.appDataDir || AGY_DEFAULT_APP_DATA_DIR);
}
function agyDataPlace(given, platform = process.platform) {
  const env = withAbsoluteFolder(given.env ?? process.env, "GEMINI_HOME", platform);
  const data = {
    env,
    ...given.geminiDir ? { geminiDir: resolve8(given.geminiDir) } : {},
    ...given.appDataDir ? { appDataDir: given.appDataDir } : {}
  };
  return { data, root: agyDataRoot({ ...data, platform }) };
}
function isAgyId(id) {
  return /^[\w-]+$/.test(id);
}
var isPlainName = (name) => /^[\w.-]+$/.test(name) && name !== "." && name !== "..";
async function literalPath(root, segments) {
  let path = root;
  for (const segment of segments) {
    if (!isPlainName(segment)) return void 0;
    path = join3(path, segment);
    try {
      if ((await lstat(path)).isSymbolicLink()) return void 0;
    } catch {
      return void 0;
    }
  }
  return path;
}
var generatedDir = (root, conversationId, leaf) => literalPath(root, ["brain", conversationId, ".system_generated", leaf]);

// src/agy/client.ts
var AGY_DEFAULTS = { executablePath: "agy", authMethod: "oauth-personal" };
var INITIALIZE_TIMEOUT_MS = 9e4;
var AUTHENTICATE_TIMEOUT_MS = 3e4;
var AGY_MIN_VERSION = "1.5.0";
var AUTH_LINK_PREFIX = "Open the following link to authenticate the ACP server: ";
var NO_BROWSER_PREFIX = "No browser is available here";
var BROWSER_MARKER = "__AGENT_CLI_RUNNER_AGY_AUTH_URL__";
var SIGN_IN_MESSAGE = "agy needs you to sign in: run `agy` or `agy acp --login`";
var BROWSER_HELPER_SOURCE = `process.stderr.on("error",()=>process.exit(0)).write("${BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",()=>process.exit(0))`;
function quoteBrowserArgument(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
function agyBrowserCommand(platform, execPath = process.execPath) {
  const helper = platform === "win32" ? execPath.replaceAll("\\", "/") : execPath;
  const command = [helper, "-e", BROWSER_HELPER_SOURCE, "--", "%s"].map(quoteBrowserArgument).join(" ");
  const separator = platform === "win32" ? ";" : ":";
  if (command.includes(separator) || /[\r\n\0]/.test(helper) || helper.includes("%s")) return void 0;
  return command;
}
function agyAcpLaunch(options, platform = process.platform) {
  const args = ["acp"];
  const geminiDir = options.geminiDir && resolve9(options.geminiDir);
  if (geminiDir) args.push("--gemini-dir", geminiDir);
  if (options.appDataDir) args.push("--app-data-dir", options.appDataDir);
  if (options.skipPermissions) args.push("--dangerously-skip-permissions");
  const env = childEnv("agy", options.env ?? process.env, platform);
  const set = (name, value) => {
    removeEnv(env, name, platform);
    env[name] = value;
  };
  set("AGY_CLI_DISABLE_AUTO_UPDATE", "1");
  if (!envValue(env, "SSH_CONNECTION", platform)) set("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 22");
  const home = geminiDir || envValue(env, "GEMINI_HOME", platform);
  if (home) set("GEMINI_HOME", resolve9(home));
  const browser = agyBrowserCommand(platform);
  if (browser) set("BROWSER", browser);
  return { args, env };
}
function agyAuthLink(line2) {
  const trimmed = line2.trim();
  if (trimmed.startsWith(AUTH_LINK_PREFIX)) return trimmed.slice(AUTH_LINK_PREFIX.length).trim() || void 0;
  const marker = trimmed.indexOf(BROWSER_MARKER);
  if (marker === -1) return void 0;
  try {
    const url = JSON.parse(trimmed.slice(marker + BROWSER_MARKER.length));
    return typeof url === "string" && url ? url : void 0;
  } catch {
    return void 0;
  }
}
function isAgyAuthError(error) {
  if (!(error instanceof JsonRpcError)) return false;
  return error.code === -32e3 || error.code === -32603 && error.message.startsWith(NO_BROWSER_PREFIX);
}
function agyRequestError(error, fallback) {
  if (isAgyAuthError(error)) {
    const { data } = error;
    const noBrowser = error.message.startsWith(NO_BROWSER_PREFIX);
    return new AgyAuthError(noBrowser ? SIGN_IN_MESSAGE : error.message || "agy needs you to sign in", {
      code: error.code,
      cause: error,
      ...data !== void 0 ? { data } : {}
    });
  }
  return acpRequestError(error, { fallback, create: agyTurnError });
}
var agyTurnError = (message, options) => new AgyTurnError(message, options);
var FORK_ABORT_WAIT_MS = 5e3;
function closeOnAbort(client) {
  let held;
  return {
    holdFor(fork) {
      held = fork;
      return fork.finally(() => {
        held = void 0;
      });
    },
    abort() {
      if (held) void settledWithin(held, FORK_ABORT_WAIT_MS).then(() => client.close());
      else client.close();
    }
  };
}
async function openAgySession({ client, agent }, source, params, timeoutMs) {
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
    toError: (error) => agyRequestError(
      error,
      source.kind === "fork" ? "agy could not fork the session" : "agy could not open the session"
    )
  });
  if (source.kind === "fork" && !isAgyId(opened.sessionId)) {
    throw new AgyTurnError("agy did not return a session id of the fork's own", { code: "fork_failed" });
  }
  return opened;
}
function agyAtLeast(agent, minimum) {
  return versionAtLeast(agent.version, minimum);
}
function watchSignIn(client) {
  let fail;
  const failed = new Promise((_resolve, reject) => {
    fail = reject;
  });
  failed.catch(() => {
  });
  const onLine = (line2) => {
    const url = agyAuthLink(line2);
    if (url) fail(new AgyAuthError(SIGN_IN_MESSAGE, { url }));
  };
  const printed = createLineSplitter(onLine);
  const stops = [client.onStdoutNonJson(onLine), client.onStderr(printed.push)];
  return { failed, dispose: () => stops.forEach((stop) => stop()) };
}
async function startAgyAcp(options) {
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
      session: { notices: {}, compaction: {} }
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
          code: "unsupported_protocol"
        });
      }
      const { version: version2 } = acpAgentInfo(initialized);
      if (version2 && !versionAtLeast(version2, AGY_MIN_VERSION)) {
        throw new AgyTurnError(`agy ${version2} is too old: this library needs agy ${AGY_MIN_VERSION} or newer`, {
          kind: "unsupported",
          code: "unsupported_version"
        });
      }
      await step(
        "authenticate",
        client.request("authenticate", { methodId: options.authMethod || AGY_DEFAULTS.authMethod }, null),
        AUTHENTICATE_TIMEOUT_MS
      );
      return { ...version2 ? { version: version2 } : {}, capabilities: acpCapabilities(initialized) };
    }
  });
}

// src/agy/files.ts
import { lstat as lstat3, readdir as readdir2, rm as rm2 } from "node:fs/promises";
import { join as join5 } from "node:path";

// src/concurrency.ts
async function mapBounded(items, limit, work) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// src/agy/subagents/launches.ts
function sentAt({ timestamp }) {
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  return Number.isNaN(at) ? void 0 : at;
}
var byTime = (one, other) => (one.at ?? 0) - (other.at ?? 0);
var LAUNCH_TOOL_NAMES = /* @__PURE__ */ new Set(["invoke_subagent", "start_subagent"]);
function sendingCall(message) {
  const tool = isRecord(message.sourceMetadata) ? message.sourceMetadata.tool : void 0;
  const toolCall = isRecord(tool) ? tool.toolCall : void 0;
  if (!isRecord(toolCall) || typeof toolCall.id !== "string") return void 0;
  return typeof toolCall.name === "string" ? { id: toolCall.id, name: toolCall.name } : { id: toolCall.id };
}
function isLaunch(message, parentId) {
  if (message.sender !== parentId) return false;
  const toolCall = sendingCall(message);
  return toolCall !== void 0 && (toolCall.name === void 0 || LAUNCH_TOOL_NAMES.has(toolCall.name));
}
function childIdOf(record) {
  const id = record.conversationId;
  return typeof id === "string" && isAgyId(id) ? id : void 0;
}
var IDLE_NOTICE = /^Subagent ([\w-]+) has gone idle\.\s*(?:This was the subagent's most recent response:\s*)?/;
var CANCEL_NOTICE = /^Subagent (?:"([\w-]+)"|([\w-]+)) has been explicitly canceled/;
function childEvent(message) {
  const { sender, content } = message;
  if (typeof sender !== "string" || typeof content !== "string") return void 0;
  const at = sentAt(message);
  if (sender !== "system") return { childId: sender, event: { kind: "report", content, at } };
  const idle = IDLE_NOTICE.exec(content);
  if (idle?.[1])
    return { childId: idle[1], event: { kind: "idle", content: content.slice(idle[0].length).trim(), at } };
  const canceled = CANCEL_NOTICE.exec(content);
  const childId = canceled?.[1] ?? canceled?.[2];
  return childId === void 0 ? void 0 : { childId, event: { kind: "canceled", content: "", at } };
}
var note = (latest2, event) => {
  latest2[event.kind] = event;
  latest2.any = event;
};
function launchStates({ launches, followUps, killed }, events) {
  const inOrder = [...launches].map(([id, at]) => ({ id, at })).sort(byTime);
  const spans = inOrder.map(({ id, at }, index) => ({
    id,
    from: at ?? Number.NEGATIVE_INFINITY,
    until: inOrder[index + 1]?.at ?? Number.POSITIVE_INFINITY,
    isNewest: index === inOrder.length - 1
  }));
  const untimed = {};
  const timed = [];
  for (const event of events) {
    const { at } = event;
    if (at === void 0) note(untimed, event);
    else timed.push({ at, event });
  }
  timed.sort(byTime);
  const followedUp = [...followUps].sort((one, other) => one - other);
  const latest2 = {};
  let latestFollowUp;
  let nextEvent = 0;
  let nextFollowUp = 0;
  const states = new Map(inOrder.map(({ id }) => [id, { state: "running" }]));
  for (const { id, from, until, isNewest } of spans.sort(
    (one, other) => one.until < other.until ? -1 : Number(one.until > other.until)
  )) {
    for (let next = timed[nextEvent]; next && next.at < until; next = timed[nextEvent]) {
      note(latest2, next.event);
      nextEvent += 1;
    }
    for (let next = followedUp[nextFollowUp]; next !== void 0 && next < until; next = followedUp[nextFollowUp]) {
      latestFollowUp = next;
      nextFollowUp += 1;
    }
    const followUp = latestFollowUp !== void 0 && latestFollowUp >= from ? latestFollowUp : void 0;
    const own = (kind) => {
      const event = latest2[kind];
      return event?.at !== void 0 && event.at >= (followUp ?? from) ? event : untimed[kind];
    };
    const report = own("report") ?? own("idle");
    const last = own("any");
    const canceled = last?.kind === "canceled";
    const reportedAt = canceled ? last.at : report?.at;
    states.set(id, {
      state: canceled || killed && isNewest ? "killed" : report ? "reported" : "running",
      ...report ? { summary: report.content } : {},
      ...reportedAt !== void 0 ? { reportedAt } : {},
      ...followUp !== void 0 ? { latestFollowUpAt: followUp } : {}
    });
  }
  return states;
}

// src/agy/records.ts
import { createHash } from "node:crypto";
import { lstat as lstat2, readdir, readFile as readFile2 } from "node:fs/promises";
import { join as join4 } from "node:path";
var MAX_FILES = 256;
var MAX_FILE_BYTES = 1024 * 1024;
var FILES_AT_ONCE = 16;
async function findFile(dir, name) {
  const info = await lstat2(join4(dir, name)).catch(() => void 0);
  return info?.isFile() ? { modified: info.mtimeMs, size: info.size } : void 0;
}
async function readRecord(path, { size }) {
  if (size > MAX_FILE_BYTES) return void 0;
  try {
    const value = JSON.parse(await readFile2(path, "utf8"));
    return isRecord(value) ? value : void 0;
  } catch {
    return void 0;
  }
}
var listFolder = async (dir) => dir === void 0 ? void 0 : readdir(dir).catch(() => void 0);
var recordNames = (names) => names.filter((name) => name.endsWith(".json") && name !== "read.json");
var markOf = (names) => createHash("sha256").update(names.join("/")).digest("base64");
async function folderMark(dir) {
  const names = await listFolder(dir);
  return names && markOf(names);
}
async function findRecord(dir, name) {
  const file = await findFile(dir, name);
  return file && readRecord(join4(dir, name), file);
}
async function takeInOrder(files, read, take) {
  for (let start = 0; start < files.length; start += FILES_AT_ONCE) {
    const part = files.slice(start, start + FILES_AT_ONCE);
    const records = await mapBounded(part, FILES_AT_ONCE, read);
    part.forEach((file, index) => take(file, records[index]));
  }
}
async function pickFromRecords(dir, pick) {
  const picked = await mapBounded(recordNames(await listFolder(dir) ?? []), FILES_AT_ONCE, async (name) => {
    const record = await findRecord(dir, name);
    return record && pick(record);
  });
  return picked.filter((each) => each !== void 0);
}
async function someRecord(dir, test) {
  let found = false;
  await mapBounded(recordNames(await listFolder(dir) ?? []), FILES_AT_ONCE, async (name) => {
    if (found) return;
    const record = await findRecord(dir, name);
    if (record && test(record)) found = true;
  });
  return found;
}
var MAX_HASHED_FILES = 1e3;
async function hashFolder(dir, budget) {
  const hash = createHash("sha256");
  try {
    const names = (await readdir(dir)).sort();
    if (names.length > MAX_HASHED_FILES) return void 0;
    for (const name of names) {
      const limit = Math.min(MAX_FILE_BYTES, budget.left);
      const file = await findFile(dir, name);
      if (!file || file.size > limit) return void 0;
      const content = await readFile2(join4(dir, name));
      if (content.length > limit) return void 0;
      budget.left -= content.length;
      hash.update(`${JSON.stringify(name)} ${content.length}
`).update(content);
    }
  } catch {
    return void 0;
  }
  return hash.digest("hex");
}
var latestFirst = (one, other) => other.modified - one.modified;
function createRecordFolder(find) {
  let dir;
  let mark;
  let newest = [];
  let older = [];
  const olderByName = /* @__PURE__ */ new Map();
  let unread = [];
  let missed = [];
  const sortOut = () => {
    older = older.filter((file) => olderByName.get(file.name) === file);
    unread = older.filter(({ read }) => !read);
  };
  const takeListing = (names) => {
    const others = names.filter((name) => !olderByName.has(name));
    if (names.length - others.length < olderByName.size) {
      const listed = new Set(names);
      for (const name of olderByName.keys()) if (!listed.has(name)) olderByName.delete(name);
      sortOut();
    }
    return others;
  };
  const lookAt = async (names) => {
    const before = new Map(newest.map((file) => [file.name, file]));
    const found = await mapBounded(names, FILES_AT_ONCE, async (name) => ({
      name,
      file: dir === void 0 ? void 0 : await findFile(dir, name)
    }));
    missed = found.flatMap(({ name, file }) => file ? [] : [name]);
    return found.flatMap(({ name, file }) => {
      if (!file) return [];
      const last = before.get(name);
      return [last?.modified === file.modified && last.size === file.size ? last : { ...file, name, read: false }];
    });
  };
  const addOlder = (files) => {
    const earliest = files.at(-1);
    if (!earliest) return;
    const inOrder = (older.at(-1)?.modified ?? earliest.modified) <= earliest.modified;
    for (const file of [...files].reverse()) {
      older.push(file);
      olderByName.set(file.name, file);
      if (!file.read) unread.push(file);
    }
    if (inOrder) return;
    older.sort((one, other) => latestFirst(other, one));
    sortOut();
  };
  const arrange = (looked) => {
    looked.sort(latestFirst);
    let kept = Math.min(looked.length, MAX_FILES);
    const back = [];
    for (let next = older.at(-1); next; next = older.at(-1)) {
      if (kept + back.length === MAX_FILES) {
        const last = looked[kept - 1];
        if (!last || last.modified >= next.modified) break;
        kept -= 1;
      }
      back.push(next);
      older.pop();
      olderByName.delete(next.name);
    }
    if (back.length > 0) sortOut();
    newest = [...looked.slice(0, kept), ...back].sort(latestFirst);
    addOlder(looked.slice(kept));
  };
  const readNamed = async (names, take) => {
    if (dir === void 0) return;
    const folder = dir;
    await takeInOrder(
      names,
      (name) => findRecord(folder, name),
      (name, record) => {
        if (record) take(name, record);
      }
    );
  };
  return {
    async readNewest(take) {
      dir = await find();
      const names = await listFolder(dir);
      if (dir === void 0 || !names) return void 0;
      const folder = dir;
      const now = markOf(names);
      arrange(
        await lookAt(now === mark ? [...newest.map(({ name }) => name), ...missed] : takeListing(recordNames(names)))
      );
      mark = now;
      const fresh = newest.filter(({ read }) => !read);
      await takeInOrder(
        fresh,
        (file) => readRecord(join4(folder, file.name), file),
        (file, record) => {
          file.read = record !== void 0;
          if (record) take(file.name, record);
        }
      );
      return {
        names: newest.map(({ name }) => name),
        mark: now,
        opened: fresh.length,
        whole: missed.length === 0 && newest.every(({ read }) => read)
      };
    },
    async readOlder(limit, take, since = 0) {
      const names = [];
      for (let next = unread.at(-1); next && names.length < limit && next.modified >= since; next = unread.at(-1)) {
        unread.pop();
        next.read = true;
        names.push(next.name);
      }
      await readNamed(names, take);
      return names.length;
    },
    readNamed,
    readAgain(names) {
      const wanted = new Set(names);
      for (const file of newest) if (wanted.has(file.name)) file.read = false;
      for (const name of names) {
        const file = olderByName.get(name);
        if (file) file.read = false;
      }
      sortOut();
    },
    olderNames: () => older.map(({ name }) => name).reverse(),
    hasOlder: () => older.length > 0,
    hasUnreadOlder: () => unread.length > 0
  };
}

// src/agy/subagents/child-inboxes.ts
var CHILDREN_AT_ONCE = 4;
var OLDER_PER_READ = 256;
function createChildInboxes({ root, id: parentId }) {
  const followed2 = /* @__PURE__ */ new Set();
  const byLaunch = /* @__PURE__ */ new Map();
  const children = /* @__PURE__ */ new Map();
  const unfinished2 = /* @__PURE__ */ new Set();
  const settled = /* @__PURE__ */ new Map();
  const records = createRecordFolder(() => generatedDir(root, parentId(), "subagents"));
  const recorded = /* @__PURE__ */ new Map();
  let round;
  const searched = /* @__PURE__ */ new Set();
  const isFollowed = ({ launches }) => [...launches.keys()].some((launch) => followed2.has(launch));
  const inboxOf = (childId) => generatedDir(root, childId, "messages");
  const takeMessage = ({ name, launches, followUps }, message) => {
    const toolCall = message.sender === parentId() ? sendingCall(message) : void 0;
    if (!toolCall) return;
    const at = sentAt(message);
    if (followed2.has(toolCall.id) || isLaunch(message, parentId())) {
      launches.set(toolCall.id, at);
      byLaunch.set(toolCall.id, name);
    } else if (toolCall.name === "send_message" && at !== void 0) followUps.add(at);
  };
  const letGo = (childId) => {
    const known2 = children.get(childId);
    if (known2 && !isFollowed(known2) && !known2.inbox.hasOlder()) children.delete(childId);
  };
  const readNewest = async (name) => {
    const { childId } = name;
    const known2 = children.get(childId) ?? {
      name,
      inbox: createRecordFolder(() => inboxOf(childId)),
      launches: /* @__PURE__ */ new Map(),
      followUps: /* @__PURE__ */ new Set()
    };
    children.set(childId, known2);
    const newest = await known2.inbox.readNewest((_file, message) => takeMessage(known2, message));
    if (known2.inbox.hasUnreadOlder()) unfinished2.add(known2);
    else unfinished2.delete(known2);
    if (newest?.whole) settled.set(childId, newest.mark);
    else settled.delete(childId);
    letGo(childId);
    return { known: known2, opened: newest?.opened ?? 0, readable: newest !== void 0 };
  };
  const followedChild = (childId) => {
    const known2 = children.get(childId);
    return known2 && isFollowed(known2) ? known2 : void 0;
  };
  const readIfNew = async (name) => {
    const mark = settled.get(name.childId);
    if (mark !== void 0 && await folderMark(await inboxOf(name.childId)) === mark) return 1;
    return Math.max((await readNewest(name)).opened, 1);
  };
  const readOlder = async (limit) => {
    let count = 0;
    for (const known2 of unfinished2) {
      if (count >= limit) break;
      count += await known2.inbox.readOlder(limit - count, (_file, message) => takeMessage(known2, message));
      if (!known2.inbox.hasUnreadOlder()) unfinished2.delete(known2);
    }
    return count;
  };
  const unfound = () => [...followed2].filter((launch) => !byLaunch.has(launch));
  const isUnknown = (launch) => !byLaunch.has(launch);
  const takeRecord = (file, record) => {
    const childId = childIdOf(record);
    if (childId !== void 0) recorded.set(file, childId);
  };
  const readInboxes = async (files) => {
    const names = /* @__PURE__ */ new Map();
    for (const file of files) {
      const childId = recorded.get(file);
      if (childId !== void 0 && !names.has(childId)) names.set(childId, { childId, file });
    }
    const counts = await mapBounded([...names.values()], CHILDREN_AT_ONCE, readIfNew);
    return counts.reduce((sum, count) => sum + count, 0);
  };
  const searchNewest = async () => {
    const newest = await records.readNewest(takeRecord);
    await readInboxes(newest?.names ?? []);
  };
  const searchOlder = async (goesOn) => {
    let budget = OLDER_PER_READ - await readOlder(OLDER_PER_READ);
    if (!round?.launches.some(isUnknown)) round = { launches: unfound(), files: records.olderNames(), next: 0 };
    const { launches, files } = round;
    while (budget > 0 && round.next < files.length && goesOn()) {
      const part = files.slice(round.next, round.next + CHILDREN_AT_ONCE);
      round.next += part.length;
      const unread = part.filter((file) => !recorded.has(file));
      await records.readNamed(unread, takeRecord);
      budget -= unread.length + await readInboxes(part);
    }
    if (round.next < files.length || unfinished2.size > 0) return;
    for (const launch of launches) searched.add(launch);
    round = void 0;
  };
  return {
    follow(launches) {
      for (const launch of launches) followed2.add(launch);
    },
    unfollow(launch) {
      followed2.delete(launch);
      searched.delete(launch);
      const childId = byLaunch.get(launch)?.childId;
      if (childId === void 0) return void 0;
      letGo(childId);
      return followedChild(childId) ? void 0 : childId;
    },
    async search(wanted) {
      const goesOn = () => wanted.some(isUnknown);
      if (goesOn()) await searchNewest();
      if (goesOn()) await searchOlder(goesOn);
    },
    isSearching: (launch) => followed2.has(launch) && isUnknown(launch) && !searched.has(launch),
    childOf: (launch) => byLaunch.get(launch),
    followedChild,
    read: readNewest
  };
}

// src/agy/subagents/children.ts
async function listAgyChildIds(root, sessionId) {
  const children = { launched: [], unconfirmed: [] };
  if (!isAgyId(sessionId)) return children;
  const named = [...new Set(await pickFromRecords(await generatedDir(root, sessionId, "subagents"), childIdOf))];
  const confirmed = await mapBounded(
    named,
    CHILDREN_AT_ONCE,
    async (id) => someRecord(await generatedDir(root, id, "messages"), (message) => isLaunch(message, sessionId))
  );
  named.forEach((id, index) => children[confirmed[index] ? "launched" : "unconfirmed"].push(id));
  return children;
}
function createChildReports({ root, id: parentId }, inboxes) {
  const inbox = createRecordFolder(() => generatedDir(root, parentId(), "messages"));
  const heard = /* @__PURE__ */ new Map();
  const take = (file, message) => {
    const said = childEvent(message);
    if (!said) return void 0;
    const events = heard.get(said.childId) ?? /* @__PURE__ */ new Map();
    heard.set(said.childId, events.set(file, inboxes.followedChild(said.childId) ? said.event : void 0));
    return said.childId;
  };
  const statesOf = ({ known: known2, killed }) => launchStates(
    { ...known2, killed },
    [...heard.get(known2.name.childId)?.values() ?? []].filter((event) => event !== void 0)
  );
  return {
    async read(scanned, wanted) {
      const unheard = [];
      for (const { known: known2 } of scanned) {
        const events = heard.get(known2.name.childId);
        for (const [file, event] of events ?? []) {
          if (event) continue;
          unheard.push(file);
          events?.delete(file);
        }
      }
      if (unheard.length > 0) inbox.readAgain(unheard);
      await inbox.readNewest(take);
      const states = new Map(scanned.map((child) => [child, statesOf(child)]));
      const since = [...states].flatMap(
        ([child, launches]) => [...launches].filter(([launch, { state }]) => wanted.has(launch) && state === "running").map(([launch, { latestFollowUpAt }]) => latestFollowUpAt ?? child.known.launches.get(launch) ?? 0)
      );
      if (since.length === 0) return states;
      const changed = /* @__PURE__ */ new Set();
      await inbox.readOlder(
        OLDER_PER_READ,
        (file, message) => {
          const childId = take(file, message);
          if (childId !== void 0) changed.add(childId);
        },
        Math.min(...since)
      );
      for (const child of scanned) if (changed.has(child.known.name.childId)) states.set(child, statesOf(child));
      return states;
    },
    letGo(childId) {
      const events = heard.get(childId);
      for (const file of events?.keys() ?? []) events?.set(file, void 0);
    }
  };
}
function createAgyChildReader(root, sessionId) {
  const parent = { root, id: sessionId };
  const inboxes = createChildInboxes(parent);
  const reports = createChildReports(parent, inboxes);
  let lastWork = Promise.resolve();
  const inTurn = (work) => {
    const done = lastWork.then(work);
    lastWork = done.catch(() => {
    });
    return done;
  };
  const scan = async (wanted) => {
    await inboxes.search(wanted);
    const names = new Map(
      wanted.flatMap((launch) => inboxes.childOf(launch) ?? []).map((name) => [name.childId, name])
    );
    if (names.size === 0) return [];
    const records = await generatedDir(root, sessionId(), "subagents");
    return mapBounded([...names.values()], CHILDREN_AT_ONCE, async (name) => {
      const { known: known2, readable } = await inboxes.read(name);
      const found = records === void 0 ? void 0 : await findRecord(records, name.file);
      const record = found && childIdOf(found) === name.childId ? found : void 0;
      return { known: known2, killed: record?.state === "SUBAGENT_STATE_KILLED", readable: record !== void 0 && readable };
    });
  };
  const read = async (launches) => {
    const children = /* @__PURE__ */ new Map();
    if (!isAgyId(sessionId()) || launches.length === 0) return children;
    inboxes.follow(launches);
    const scanned = await scan(launches);
    if (scanned.length === 0) return children;
    const wanted = new Set(launches);
    for (const [child, states] of await reports.read(scanned, wanted)) {
      for (const [launch, stands] of states) {
        if (!wanted.has(launch) || stands.state === "running" && !child.readable) continue;
        children.set(launch, { childId: child.known.name.childId, ...stands });
      }
    }
    return children;
  };
  return {
    read: (launches) => inTurn(() => {
      const wanted = launches();
      return wanted && read(wanted);
    }),
    forget(launch) {
      void inTurn(() => {
        const childId = inboxes.unfollow(launch);
        if (childId !== void 0) reports.letGo(childId);
      });
    },
    isSearching: inboxes.isSearching
  };
}

// src/agy/registry.ts
function agySessionKey(root, sessionId) {
  return sessionKey(sessionId, [realFolder(root)], sessionId.toLowerCase());
}
var agySessions = createSessionRegistry(busyError("agy", "agy session"));

// src/agy/files.ts
async function removeFrom(root, folder, name) {
  const parent = join5(root, folder);
  try {
    if ((await lstat3(parent)).isSymbolicLink())
      throw new Error(`${parent} is a symbolic link: nothing was deleted through it`);
    await rm2(join5(parent, name), { recursive: true, force: true });
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
}
async function removeAgyConversationFiles(root, sessionId) {
  if (!isAgyId(sessionId)) return;
  const files = [
    ...[".db", ".db-wal", ".db-shm", ".db-journal", ".meta"].map((suffix) => [
      "conversations",
      `${sessionId}${suffix}`
    ]),
    ["brain", sessionId],
    ["annotations", `${sessionId}.pbtxt`]
  ];
  let failure;
  for (const [folder, name] of files) {
    await removeFrom(root, folder, name).catch((error) => {
      failure ??= { error };
    });
  }
  if (failure) throw failure.error;
}
async function removeAgySessionFiles(root, sessionId, diagnose = () => {
}, removed = /* @__PURE__ */ new Set()) {
  if (!isAgyId(sessionId) || removed.has(sessionId)) return;
  removed.add(sessionId);
  const { launched, unconfirmed } = await listAgyChildIds(root, sessionId);
  for (const child of unconfirmed)
    diagnose(`Kept ${child}, which agy lists as a subagent of ${sessionId} without a launch by it`);
  for (const child of launched) {
    const release = agySessions.claimUnopened(agySessionKey(root, child));
    if (!release) {
      diagnose(`Kept ${child}, a subagent of ${sessionId} that a session has open`);
      continue;
    }
    await removeAgySessionFiles(root, child, diagnose, removed).catch(
      (error) => diagnose(`Could not delete all of ${child}, a subagent of ${sessionId}: ${errorMessage(error)}`)
    ).finally(release);
  }
  await removeAgyConversationFiles(root, sessionId);
}
async function workspaceUntouched(cwd) {
  const allowed = /* @__PURE__ */ new Map([
    [".agents", "skills"],
    [".gemini", "skills"]
  ]);
  try {
    for (const name of await readdir2(cwd)) {
      const inner = allowed.get(name);
      if (!inner) return false;
      const entries = await readdir2(join5(cwd, name));
      if (entries.some((entry) => entry !== inner)) return false;
      if (entries.length && (await readdir2(join5(cwd, name, inner))).length > 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// src/acp/options.ts
function checkAcpOptions(options, { label, invalid, timers, isolatedRefuses = [] }) {
  for (const name of timers) {
    const value = options[name];
    assertTimerMs(name, typeof value === "number" ? value : value === void 0 ? void 0 : Number.NaN, invalid);
  }
  if (options.ephemeral && options.resumeSessionId)
    throw invalid(`ephemeral ${label} sessions cannot resume a session`);
  if (!options.isolated) return;
  const refusals = [
    [Boolean(options.resumeSessionId || options.forkSessionId), "resume or fork a session"],
    [Boolean(options.mcpServers?.length), "take MCP servers"],
    [options.mode !== void 0, "set a mode"],
    [options.dangerouslySkipPermissions === true, "skip permissions"],
    ...isolatedRefuses
  ];
  for (const [refused, what] of refusals) if (refused) throw invalid(`isolated ${label} runs cannot ${what}`);
}

// src/agy/options.ts
var invalidAgyOptions = (message, code) => invalidOptions("agy", message, code);
function checkAgyOptions(options) {
  checkAcpOptions(options, {
    label: "agy",
    invalid: invalidAgyOptions,
    timers: ["interruptGraceMs", "replyQuietMs", "inactivityTimeoutMs", "commandHoldMs", "abandonedCommandHoldMs"]
  });
  if (options.abandonedCommandHoldMs !== void 0 && options.commandHoldMs === void 0) {
    throw invalidAgyOptions("abandonedCommandHoldMs requires commandHoldMs");
  }
  if (options.process && (options.isolated || options.ephemeral || options.forkSessionId)) {
    throw invalidAgyOptions("an agy session that keeps no files needs a process of its own");
  }
}

// src/agy/process.ts
import { resolve as resolve10 } from "node:path";

// src/agy/staleness.ts
import { lstat as lstat4, readdir as readdir3, stat as stat2 } from "node:fs/promises";
import { join as join6 } from "node:path";
var MAX_FILES2 = 5e3;
var MAX_DEPTH = 8;
var SKIPPED = /* @__PURE__ */ new Set([".git", "node_modules"]);
var FILES_AT_ONCE2 = 16;
var GONE = /* @__PURE__ */ new Set(["ENOENT", "ENOTDIR", "ELOOP"]);
var isGone = (error) => isRecord(error) && typeof error.code === "string" && GONE.has(error.code);
async function stamp(path) {
  try {
    const info = await stat2(path);
    return `${path}:${info.size}:${info.mtimeMs}`;
  } catch (error) {
    if (isGone(error)) return `${path}:-`;
    throw error;
  }
}
async function filesBelow(folder, found = [], depth = 0) {
  if (depth > MAX_DEPTH) throw new Error("too many folders");
  const entries = await readdir3(folder, { withFileTypes: true }).catch((error) => {
    if (isGone(error)) return [];
    throw error;
  });
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const path = join6(folder, entry.name);
    const isFolder = entry.isDirectory() || entry.isSymbolicLink() && await stat2(path).then(
      (info) => info.isDirectory(),
      () => false
    );
    if (isFolder) await filesBelow(path, found, depth + 1);
    else if (found.push(path) > MAX_FILES2) throw new Error("too many files");
  }
  return found;
}
async function settingsState(cwd, { env = process.env, executablePath, geminiDir, appDataDir }) {
  const program = executablePath || "agy";
  const home = agyGeminiDir({ geminiDir, env });
  const files = [
    resolveExecutable(program, env, { cwd }) ?? program,
    ...["GEMINI.md", "AGENTS.md", "settings.json"].map((name) => join6(home, name)),
    join6(agyDataRoot({ geminiDir, appDataDir, env }), "settings.json")
  ];
  try {
    const folders = [join6(home, "config"), join6(cwd, ".agents"), join6(cwd, ".gemini")];
    const found = [];
    for (const folder of folders) await filesBelow(folder, found);
    return (await mapBounded([...files, ...found].sort(), FILES_AT_ONCE2, stamp)).join("\n");
  } catch {
    return void 0;
  }
}
async function conversationState(root, sessionId) {
  if (!isAgyId(sessionId)) return void 0;
  const stamps = [".db", ".db-wal"].map((suffix) => stamp(join6(root, "conversations", `${sessionId}${suffix}`)));
  return (await Promise.all(stamps).catch(() => void 0))?.join("\n");
}
async function undescribed(root, server) {
  if (!isPlainName(server)) return false;
  return lstat4(join6(root, "mcp", server)).then(
    () => false,
    (error) => isRecord(error) && error.code === "ENOENT"
  );
}
var DESCRIPTION_BYTES = 16 * 1024 * 1024;
async function toolsState(root, server, budget) {
  const folder = await literalPath(root, ["mcp", server]);
  if (folder === void 0) return await undescribed(root, server) ? "none" : void 0;
  return hashFolder(folder, budget);
}

// src/agy/process.ts
var processes = /* @__PURE__ */ new WeakMap();
function known(held) {
  const found = processes.get(held);
  if (!found) throw invalidOptions("agy", "not a process startAgyProcess started");
  return found;
}
function agyProcessLaunch(held) {
  return known(held).launch;
}
function leaseAgyProcess(held, cwd) {
  return known(held).lease(cwd);
}
var ACCOUNT_VARIABLE = /^(?:GEMINI|GOOGLE|ANTIGRAVITY)_/i;
function otherAccount(asked, started, platform) {
  const [mine, its] = [childEnv("agy", asked, platform), childEnv("agy", started, platform)];
  const names = [...Object.keys(mine), ...Object.keys(its)].filter((name) => ACCOUNT_VARIABLE.test(name)).map((name) => platform === "win32" ? name.toUpperCase() : name);
  return [...new Set(names)].filter((name) => name !== "GEMINI_HOME" && envValue(mine, name, platform) !== envValue(its, name, platform)).map((name) => `\`${name}\``);
}
function launchDifferences(options, launch, platform = process.platform) {
  const namesFolder = options.env !== void 0 && Boolean(envValue(options.env, "GEMINI_HOME", platform));
  const place = agyDataPlace(
    {
      env: options.env ?? launch.env,
      geminiDir: options.geminiDir || (namesFolder ? void 0 : launch.geminiDir),
      appDataDir: options.appDataDir || launch.appDataDir
    },
    platform
  );
  const its = agyDataPlace(launch, platform);
  return [
    // agy reads its rules and settings from the Gemini folder itself, which two launches with one data folder can differ in.
    place.root !== its.root || agyGeminiDir({ ...place.data, platform }) !== agyGeminiDir({ ...its.data, platform }) ? "data folder" : void 0,
    ...["executablePath", "authMethod"].map((name) => {
      const { [name]: asked } = options;
      return asked && asked !== (launch[name] || AGY_DEFAULTS[name]) ? `\`${name}\`` : void 0;
    }),
    options.dangerouslySkipPermissions !== void 0 && options.dangerouslySkipPermissions !== (launch.dangerouslySkipPermissions ?? false) ? "`dangerouslySkipPermissions`" : void 0,
    ...options.env && launch.env ? otherAccount(options.env, launch.env, platform) : []
  ].filter((name) => name !== void 0);
}
function withoutLaunch(options) {
  const {
    executablePath: _path,
    env: _env,
    spawnFn: _spawn,
    geminiDir: _gemini,
    appDataDir: _data,
    authMethod: _auth,
    dangerouslySkipPermissions: _skip,
    ...own
  } = options;
  return own;
}
function refuseOtherLaunch(held, options) {
  const other = launchDifferences(options, known(held).launch);
  if (other.length > 0)
    throw invalidOptions(
      "agy",
      `the agy process was started with another ${other.join(" and ")} than this session asks for`
    );
}
function launchOf(options) {
  const { executablePath, spawnFn, authMethod, dangerouslySkipPermissions } = options;
  return {
    ...agyDataPlace(options).data,
    ...withoutUndefined({ executablePath, spawnFn, authMethod, dangerouslySkipPermissions })
  };
}
var MAX_CONVERSATIONS = 500;
async function startAgyProcess(options) {
  if (options.signal?.aborted) throw new AbortError();
  const cwd = resolve10(options.cwd);
  const launch = launchOf(options);
  const { root } = agyDataPlace(launch);
  const startedWith = await settingsState(cwd, launch);
  const { dangerouslySkipPermissions: skipPermissions = false, ...start } = launch;
  const started = await startAgyAcp({
    cwd,
    ...start,
    skipPermissions,
    ...options.signal ? { signal: options.signal } : {}
  });
  const { client, stop } = started;
  const notice = createCloseNotice();
  let closed = false;
  let leased = false;
  const conversations = /* @__PURE__ */ new Map();
  const servers = /* @__PURE__ */ new Map();
  client.onClose((error) => {
    closed = true;
    notice.tell(agyRequestError(error, "agy exited"));
  });
  const describedAlike = async () => {
    const budget = { left: DESCRIPTION_BYTES };
    for (const [name, state] of servers) {
      if (state === void 0 || await toolsState(root, name, budget) !== state) return false;
    }
    return true;
  };
  const held = {
    get closed() {
      return closed;
    },
    async isCurrent() {
      if (closed || leased || startedWith === void 0 || conversations.size > MAX_CONVERSATIONS) return false;
      const settings = await settingsState(cwd, launch);
      const unchanged = await mapBounded(
        [...conversations],
        FILES_AT_ONCE2,
        async ([id, state]) => state !== void 0 && await conversationState(root, id) === state
      );
      return settings === startedWith && unchanged.every(Boolean) && await describedAlike() && !closed && !leased;
    },
    onClose: notice.onClose,
    async close() {
      notice.because(new AgyTurnError("agy process closed", { code: "process_closed" }));
      await stop();
    }
  };
  const lease = (sessionCwd) => {
    if (closed) throw new SessionStateError("closed", "agy process is closed");
    if (resolve10(sessionCwd) !== cwd) throw invalidOptions("agy", "agy process was started in another folder");
    if (leased) throw new SessionStateError("busy", "agy process already has a session open");
    leased = true;
    return {
      started,
      async opened(names) {
        const budget = { left: DESCRIPTION_BYTES };
        for (const name of names) if (!servers.has(name)) servers.set(name, await toolsState(root, name, budget));
      },
      async release(sessionId) {
        conversations.set(sessionId, await conversationState(root, sessionId));
        leased = false;
      }
    };
  };
  processes.set(held, { launch, lease });
  return held;
}

// src/acp/output.ts
import { isDeepStrictEqual as isDeepStrictEqual2 } from "node:util";
function reportUsage(run, usage) {
  if (run.over || isDeepStrictEqual2(usage, run.reportedUsage)) return;
  run.reportedUsage = usage;
  run.callbacks.onUsage?.(usage);
}
function forgetUsage(run) {
  delete run.reportedUsage;
}
function flushText(run) {
  const message = run.buffer;
  run.buffer = "";
  if (run.over) return void 0;
  delete run.bufferMessageId;
  if (!message.trim()) return void 0;
  run.lastMessage = message;
  run.callbacks.onAssistantText?.(message);
  return message;
}
function appendText(run, text, messageId, flush2 = () => flushText(run)) {
  if (run.over) return;
  if (messageId && run.bufferMessageId && messageId !== run.bufferMessageId) flush2();
  if (messageId) run.bufferMessageId = messageId;
  run.buffer += text;
  run.callbacks.onAssistantTextDelta?.(text);
}
function createAcpOutput(parts) {
  const { flush: flush2 = flushText, text = (run, words, messageId) => appendText(run, words, messageId, () => flush2(run)) } = parts;
  return (run, output) => {
    switch (output.kind) {
      case "text":
        if (output.text) text(run, output.text, output.messageId);
        return;
      case "thought":
        parts.thought?.(run);
        if (!run.bufferMessageId) flush2(run);
        if (output.text) run.callbacks.onThinkingDelta?.(output.text);
        return;
      case "plan": {
        const { use } = output;
        if (!use) return;
        flush2(run);
        run.callbacks.onToolUse?.(use);
        return;
      }
      case "tool":
        if (parts.forbidsTool?.(output.id)) {
          flush2(run);
          parts.refuseTool?.();
          return;
        }
        if (output.id !== void 0) parts.tool(run, output.id, output.fields);
        return;
      default:
        output;
    }
  };
}

// src/acp/run.ts
var CONTROLS = /* @__PURE__ */ new WeakMap();
function runResult({ kind, lastMessage }, sessionId, usage) {
  return { text: kind === "compact" ? "" : lastMessage, exitCode: 0, sessionId, ...withoutUndefined({ usage }) };
}
function createAcpRun(kind, given, own) {
  const { turn, controls } = createTurnLife();
  let outstanding = 0;
  turn.ended.catch(() => {
  });
  const runControls = Object.assign(controls, {
    takesPrompts: () => !controls.outcome && !turn.interruption,
    countPrompt() {
      outstanding += 1;
      return () => {
        if (outstanding > 0) outstanding -= 1;
      };
    },
    forgetPrompts() {
      outstanding = 0;
    }
  });
  const run = Object.assign(
    {
      kind,
      callbacks: {
        ...callbacksUntil(() => turn.over, given),
        ...withoutUndefined({ onPermissionRequest: given.onPermissionRequest })
      },
      get over() {
        return turn.over;
      },
      ended: turn.ended,
      stopped: turn.stopped,
      get interruption() {
        return turn.interruption;
      },
      get outstanding() {
        return outstanding;
      },
      buffer: "",
      lastMessage: "",
      reported: createToolCallLedger()
    },
    own
  );
  CONTROLS.set(run, runControls);
  return run;
}
function controlsOf(run) {
  const controls = CONTROLS.get(run);
  if (!controls) throw new Error("not a run that createAcpRun made");
  return controls;
}
function graceTimer(run, ms, expired) {
  const timer = setTimeout(() => {
    if (!run.over) expired();
  }, ms);
  timer.unref?.();
  const clear = () => clearTimeout(timer);
  run.ended.then(clear, clear);
}

// src/agy/outcome.ts
var AGY_ERROR_STEP_TYPE = 17;
var AGY_PLANNER_RESPONSE_STEP_TYPE = 15;
var AGY_TOOL_CALL_STEP_TYPE = 132;
var API_ERROR = /Error (\d{3}), Message: (.+?), Status: ([A-Z_]+)/s;
var STATUS_ERROR = new RegExp("(?<![A-Z_])([A-Z_]+) \\(code (\\d{3})\\): (\\P{Cc}+)", "u");
var ANCHORED_STATUS_ERROR = new RegExp("^([A-Z_]+) \\(code (\\d{3})\\): (\\P{Cc}+)", "u");
var QUOTA_EXHAUSTED = /\breason:QUOTA_EXHAUSTED\b|\\?"reason\\?"\s*:\s*\\?"QUOTA_EXHAUSTED\\?"/;
var INVALID_THINKING_SIGNATURE = /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
var RESET_TIMESTAMP = /\bquotaResetTimeStamp:([^\s\]]+)|\\?"quotaResetTimeStamp\\?"\s*:\s*\\?"([^"\\]+)\\?"/;
var RESET_DELAY = /\bquotaResetDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])|\\?"quotaResetDelay\\?"\s*:\s*\\?"((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)\\?"/;
var RETRY_DELAY = /\bretryDelay:((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]])|\\?"retryDelay\\?"\s*:\s*\\?"((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)\\?"/;
var RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
var WARNING_QUOTA_REACHED = /^(?:[\w-]+\s+)?quota reached\./i;
var GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
var GO_DURATION_UNIT_MS = {
  ns: 1e-6,
  us: 1e-3,
  \u00B5s: 1e-3,
  \u03BCs: 1e-3,
  ms: 1,
  s: 1e3,
  m: 6e4,
  h: 36e5
};
function firstCapture(match) {
  return match?.[1] ?? match?.[2];
}
function resetAtFrom(text, now) {
  const timestamp = firstCapture(RESET_TIMESTAMP.exec(text));
  if (timestamp !== void 0 && !Number.isNaN(Date.parse(timestamp))) return timestamp;
  const delay = firstCapture(RESET_DELAY.exec(text)) ?? firstCapture(RETRY_DELAY.exec(text)) ?? RESETS_IN.exec(text)?.[1];
  if (delay === void 0) return void 0;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit] ?? 0);
  }
  if (!Number.isFinite(delayMs) || delayMs <= 0) return void 0;
  return isoTime(now.getTime() + delayMs);
}
function statusError(text, anchored = false) {
  const match = (anchored ? ANCHORED_STATUS_ERROR : STATUS_ERROR).exec(text);
  return match === null ? null : [match[0], match[2], match[3], match[1]];
}
function trailingBanner(text) {
  const trimmed = text.trimEnd();
  const lastBreak = trimmed.lastIndexOf("\n");
  const warning = /^⚠\s+(.+)$/.exec(trimmed.slice(lastBreak + 1).trim())?.[1];
  if (!warning || !(statusError(warning, true) || WARNING_QUOTA_REACHED.test(warning))) return void 0;
  return { warning, before: trimmed.slice(0, Math.max(0, lastBreak)).trimEnd() };
}
var hasAgyWarningBanner = (text) => trailingBanner(text) !== void 0;
var stripTrailingAgyWarningBanner = (text) => text.trim() ? trailingBanner(text)?.before ?? text : "";
function apiTurnError(apiError, text, stopReason, now) {
  const [, httpStatus, message, status2] = apiError;
  const { kind, retryable } = readFailure(message, {
    kind: status2 === "RESOURCE_EXHAUSTED" ? "usage_limit" : void 0,
    status: Number(httpStatus)
  });
  return new AgyTurnError(message.trim(), {
    stopReason,
    retryable,
    ...withoutUndefined({ kind, code: status2 || void 0, resetAt: resetAtFrom(text, now) })
  });
}
function classifyAgyWarningMessage(text, stopReason, now) {
  const warning = trailingBanner(text)?.warning;
  if (warning === void 0) return void 0;
  const apiError = statusError(warning, true);
  if (apiError !== null) return apiTurnError(apiError, warning, stopReason, now);
  const resetAt = resetAtFrom(warning, now);
  return new AgyTurnError(warning, {
    stopReason,
    kind: "usage_limit",
    code: "QUOTA_EXHAUSTED",
    retryable: true,
    ...resetAt ? { resetAt } : {}
  });
}
function classifyAgyTurnOutcome(stopReason, step, now, warningFallback) {
  const errorText = step?.type === AGY_ERROR_STEP_TYPE ? new TextDecoder().decode(step.payload ?? new Uint8Array()) : void 0;
  if (errorText === void 0 && stopReason !== "refusal") {
    if (warningFallback === void 0) return void 0;
    const error2 = classifyAgyWarningMessage(warningFallback, stopReason, now);
    return error2 ? { error: error2, source: "warning-text" } : void 0;
  }
  const source = errorText !== void 0 ? "steps-db" : "stop-reason";
  const stepIndex = step?.index;
  const withMeta = (error2, resumeWith) => ({
    error: error2,
    source,
    ...resumeWith ? { resumeWith } : {},
    ...stepIndex !== void 0 ? { stepIndex } : {}
  });
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const base = { stopReason };
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    const resetAt = resetAtFrom(text, now);
    const message = apiError?.[2]?.trim() || "You have reached your Antigravity quota for this period.";
    return withMeta(
      new AgyTurnError(message, {
        ...base,
        kind: "usage_limit",
        code: apiError?.[3] ?? "QUOTA_EXHAUSTED",
        retryable: true,
        ...resetAt ? { resetAt } : {}
      })
    );
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return withMeta(
      new AgyTurnError("Antigravity's saved conversation can no longer be sent to the model; start a fresh session.", {
        ...base,
        kind: "provider_error",
        code: "INVALID_THINKING_SIGNATURE",
        broken: true
      })
    );
  }
  if (apiError === null) {
    return withMeta(
      new AgyTurnError("Antigravity stopped this turn because of an error.", {
        ...base,
        kind: "provider_error"
      })
    );
  }
  const transientNotFound = apiError[1] === "404" && step?.reachedModel === true;
  const error = apiTurnError([apiError[0], apiError[1], apiError[2], apiError[3]], text, stopReason, now);
  return transientNotFound ? withMeta(error.with({ retryable: true }), "continue") : withMeta(error);
}
var isCancelError = (error) => error instanceof AgyTurnError && (error.code === -32800 || /^(?:request\s+)?cancell?ed$/i.test(error.message.trim()));

// src/acp/items.ts
function readAcpUpdate(sessionId, update) {
  const text = () => optionalString(optionalRecord(update.content)?.text) ?? "";
  const name = optionalString(update.sessionUpdate) ?? "";
  switch (name) {
    case "agent_message_chunk": {
      const messageId = optionalString(update.messageId);
      return { kind: "text", text: text(), ...messageId ? { messageId } : {} };
    }
    case "agent_thought_chunk":
      return { kind: "thought", text: text() };
    case "tool_call":
    case "tool_call_update":
      return { kind: "tool", id: optionalString(update.toolCallId), starts: name === "tool_call", fields: update };
    case "plan":
      return { kind: "plan", use: acpPlanToolUse(sessionId, update) };
    case "usage_update": {
      const { used, size } = update;
      if (typeof used !== "number") break;
      return { kind: "context", context: { used, ...typeof size === "number" && size > 0 ? { size } : {} } };
    }
    case "config_option_update":
      return { kind: "settings", configOptions: update.configOptions };
    case "available_commands_update":
      return { kind: "commands", availableCommands: update.availableCommands };
    default:
      break;
  }
  return { kind: "other", name, fields: update };
}
function acpOutput(update) {
  switch (update.kind) {
    case "text":
    case "thought":
    case "tool":
    case "plan":
      return update;
    default:
      return void 0;
  }
}
function mergeAcpToolCall(previous, update) {
  const toolCallId = optionalString(update.toolCallId) ?? previous?.toolCallId;
  if (!toolCallId) return void 0;
  const next = { ...previous, toolCallId };
  const name = optionalString(update.name);
  if (name) next.name = name;
  const kind = optionalString(update.kind);
  if (kind) next.kind = kind;
  const title = optionalString(update.title);
  if (title) next.title = title;
  const status2 = optionalString(update.status);
  if (status2) next.status = status2;
  if (isRecord(update.rawInput)) next.rawInput = update.rawInput;
  if (isRecord(update.args)) next.args = update.args;
  if (update.rawOutput !== void 0 && update.rawOutput !== null) next.rawOutput = update.rawOutput;
  if (update.content !== void 0 && update.content !== null) next.content = update.content;
  if (Array.isArray(update.locations)) next.locations = update.locations.filter(isRecord);
  if (isRecord(update._meta)) next.meta = update._meta;
  return next;
}
function acpToolInput(call) {
  return call.rawInput ?? call.args;
}
function acpToolField(call, names) {
  const values = acpToolInput(call);
  const name = values && names.find((each) => values[each] !== void 0);
  return name === void 0 ? void 0 : values?.[name];
}
function isTerminalToolStatus(status2) {
  return status2 === "completed" || status2 === "failed";
}
function outputExitCode(output) {
  if (!isRecord(output)) return void 0;
  return [output.exitCode, output.exit_code].find((value) => typeof value === "number");
}
function acpToolResult(call, {
  exitCode = outputExitCode(call.rawOutput),
  preferContent = false
} = {}) {
  if (!isTerminalToolStatus(call.status)) return void 0;
  const isError = call.status === "failed" || exitCode !== void 0 && exitCode !== 0;
  return {
    callId: call.toolCallId,
    content: preferContent ? call.content ?? call.rawOutput : call.rawOutput ?? call.content,
    ...isError ? { isError: true } : {},
    ...call.rawOutput !== void 0 ? { structured: call.rawOutput } : {}
  };
}
function acpPlanToolUse(sessionId, update) {
  const planItems = toPlanItems(update.entries, (entry) => planItem(entry.content, entry.status));
  if (!planItems) return void 0;
  return planToolUse(`${sessionId}:plan`, planItems, { entries: update.entries });
}
function acpUsage({ used, size }, model) {
  return tokenUsage(
    { contextTokens: toTokenCount(used), inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
    model,
    size === void 0 ? void 0 : Math.round(size)
  );
}
function acpFinalUsage(last, usage, model, { addThoughtTokens = false } = {}) {
  if (!isRecord(usage)) return last;
  const thought = addThoughtTokens ? toTokenCount(usage.thoughtTokens) : 0;
  const inputTokens = toTokenCount(usage.inputTokens);
  const cachedInputTokens = toTokenCount(usage.cachedReadTokens);
  return tokenUsage(
    {
      // Without a reading, what the turn read is the nearest there is to it.
      contextTokens: last?.contextTokens ?? inputTokens + cachedInputTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens: toTokenCount(usage.outputTokens) + thought
    },
    last?.model ?? model,
    last?.contextWindow
  );
}
function mcpToolName(server, tool) {
  const part = (value) => typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) && !value.includes("__");
  return part(server) && part(tool) && !server.endsWith("_") && !tool.startsWith("_") ? `mcp__${server}__${tool}` : void 0;
}
function acpPaths(call, extra = []) {
  const paths = [...(call.locations ?? []).map((location) => location.path), ...extra];
  return [...new Set(paths.filter((path) => typeof path === "string" && !!path.trim()))];
}

// src/agy/items.ts
var COMMAND_FIELDS = ["CommandLine", "command_line", "commandLine", "command"];
var SUBAGENT_TITLES = /* @__PURE__ */ new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  "Run invoke_subagent"
]);
var SCHEDULE_TITLES = /* @__PURE__ */ new Set(["Run schedule", "Running schedule"]);
function isAgySubagentCall(call) {
  if (call.kind !== void 0 && call.kind !== "other") return false;
  if (call.title === void 0 || !SUBAGENT_TITLES.has(call.title)) return false;
  return call.meta?.is_mcp_tool_call !== true;
}
function isAgyScheduleCall(call) {
  return call.title !== void 0 && SCHEDULE_TITLES.has(call.title) && call.meta?.is_mcp_tool_call !== true;
}
function isAgyTaskControlCall(call) {
  return call.name === "manage_task" && call.meta?.is_mcp_tool_call !== true;
}
function isAgyDaemon(call) {
  return call.kind === "execute" && acpToolInput(call)?.IsDaemon === true;
}
function toolOutlivesPrompt(call) {
  if (isAgyScheduleCall(call)) return true;
  return call.kind === "execute" && acpToolInput(call)?.IsDaemon !== true;
}
var TOOL_NAMES = {
  run_command: "Bash",
  view_file: "Read",
  read_file: "Read",
  write_to_file: "Write",
  write_file: "Write",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  edit_file: "Edit",
  sed_file: "Edit",
  notebook_edit: "NotebookEdit",
  grep_search: "Grep",
  find_by_name: "Glob",
  list_dir: "LS",
  search_web: "WebSearch",
  read_url_content: "WebFetch"
};
var FILE_TOOLS = /* @__PURE__ */ new Set(["Read", "Write", "Edit", "NotebookEdit"]);
function withDirectToolName(call, servers) {
  const joined = call.name ?? "";
  const [server, another] = servers.filter((each) => joined.startsWith(`mcp_${each}_`));
  if (server === void 0 || another !== void 0) return call;
  const name = mcpToolName(server, joined.slice(`mcp_${server}_`.length));
  return name ? { ...call, name } : call;
}
function agyToolName(call) {
  if (isAgySubagentCall(call)) return "Agent";
  const name = call.name ?? "";
  if (name === "call_mcp_tool") {
    const args = acpToolInput(call);
    return mcpToolName(args?.ServerName, args?.ToolName) ?? name;
  }
  if (isAgyTaskControlCall(call) && acpToolInput(call)?.Action === "kill") return "TaskStop";
  if (Object.hasOwn(TOOL_NAMES, name)) return TOOL_NAMES[name];
  return name || "Tool";
}
function titleSummary(call) {
  const title = normalizeSummary(call.title);
  if (!title || /^Run(?:ning)? [\w-]+\??$/.test(title)) return void 0;
  return title;
}
function summarize(call, name) {
  if (name.startsWith("mcp__")) return void 0;
  if (isAgyTaskControlCall(call)) return normalizeSummary(acpToolInput(call)?.Action);
  if (name === "Bash") return normalizeSummary(acpToolField(call, COMMAND_FIELDS)) ?? titleSummary(call);
  if (FILE_TOOLS.has(name)) {
    return normalizeSummary(call.locations?.[0]?.path) ?? titleSummary(call);
  }
  if (name === "Agent") return normalizeSummary(acpToolField(call, ["Role"])) ?? titleSummary(call);
  return titleSummary(call);
}
function agyToolUse(call) {
  const name = agyToolName(call);
  if (call.name?.startsWith("mcp__")) {
    const { toolSummary, ...args } = acpToolInput(call) ?? {};
    const said = normalizeSummary(toolSummary);
    return { callId: call.toolCallId, name, ...said ? { summary: said } : {}, input: args };
  }
  const summary = summarize(call, name);
  const values = acpToolInput(call);
  if (values && name === "update_steps" && call.meta?.is_mcp_tool_call !== true) {
    const items = toPlanItems(
      values.steps,
      (step) => planItem(step.title, step.status === "done" ? "completed" : step.status)
    );
    if (items) return planToolUse(call.toolCallId, items, values);
  }
  const paths = name === "Edit" ? acpPaths(call) : [];
  return {
    ...paths.length > 0 ? { filePaths: paths } : {},
    callId: call.toolCallId,
    name,
    ...summary ? { summary } : {},
    ...values ? { input: values } : {}
  };
}

// src/agy/tools.ts
function endRound(run) {
  run.roundOver = true;
}
var isCommand = (call) => call !== void 0 && call.kind === "execute" && !isAgyDaemon(call);
function createAgyTools(servers) {
  const calls = /* @__PURE__ */ new Map();
  const released = /* @__PURE__ */ new Set();
  const isWaited = (id) => {
    const call = calls.get(id);
    return call === void 0 || !isAgyDaemon(call);
  };
  const openCalls2 = (run) => [...run.open].map((id) => calls.get(id));
  const describe = (id, update) => {
    const merged = mergeAcpToolCall(calls.get(id), update);
    return merged && withDirectToolName(merged, servers);
  };
  return {
    newRun: () => ({
      open: /* @__PURE__ */ new Set(),
      inherited: new Set(calls.keys()),
      roundOver: false,
      superseded: /* @__PURE__ */ new Set()
    }),
    merge(id, update) {
      const call = describe(id, update);
      if (call) calls.set(id, call);
      return call;
    },
    describe,
    forget(id) {
      calls.delete(id);
    },
    get idle() {
      return calls.size === 0;
    },
    begin(run, id, call) {
      if (run.inherited.has(id) || isAgyTaskControlCall(call) || isAgyScheduleCall(call)) return;
      if (run.roundOver) {
        for (const open of run.open) if (isCommand(calls.get(open))) run.superseded.add(open);
      }
      run.roundOver = false;
    },
    keepOpen(run, id) {
      run.open.add(id);
    },
    end(run, id) {
      run.open.delete(id);
      run.superseded.delete(id);
      run.inherited.delete(id);
    },
    goesOnAlone: (id, { status: status2 }) => isCommand(calls.get(id)) || typeof status2 === "string" && isTerminalToolStatus(status2),
    outliving: (run) => openCalls2(run).some((call) => call !== void 0 && toolOutlivesPrompt(call)),
    waited: (run) => [...run.open].some(isWaited),
    holdsReply: (run, ignoreSuperseded) => [...run.open].some((id) => isWaited(id) && !(ignoreSuperseded && run.superseded.has(id))),
    onlyCommands(run) {
      const protectedWork = [...calls.values()].some(
        (call) => !isTerminalToolStatus(call.status) && (isAgyDaemon(call) || toolOutlivesPrompt(call) && call.kind !== "execute")
      );
      return !protectedWork && run.open.size > 0 && openCalls2(run).every(isCommand);
    },
    abandoned(run) {
      const outliving = [...run.open].filter((id) => {
        const call = calls.get(id);
        return call !== void 0 && toolOutlivesPrompt(call);
      });
      return outliving.length > 0 && outliving.every((id) => isCommand(calls.get(id)) && run.superseded.has(id));
    },
    release(run, ids) {
      for (const id of ids) {
        released.add(id);
        run.open.delete(id);
        run.superseded.delete(id);
        calls.delete(id);
      }
    },
    released: (id) => released.has(id)
  };
}

// src/agy/run.ts
var newAgyState = () => ({ launchedSubagent: false, pendingPermissions: 0 });
var isCurrent = (state, target) => state.run === target && !target.over;
function unchangedSince(state, run) {
  const { activity } = run.at;
  return () => isCurrent(state, run) && run.at.activity === activity;
}
var NEXT_PHASES = {
  preparing: ["prompting"],
  /** A steer is another prompt. */
  prompting: ["prompting", "checking"],
  /** A prompt that failed in passing is sent again. */
  checking: ["prompting", "answered"],
  answered: ["holding"],
  holding: []
};
var hasAnswered = (run) => run.at.phase !== "preparing" && run.at.phase !== "prompting";
var newPrompt = () => ({ said: "", replyOpen: false, freshReply: false, repliedSinceAnswer: false });
function newRun(kind, callbacks, tools) {
  const at = {
    phase: kind === "continuation" ? "answered" : "preparing",
    prompt: newPrompt(),
    activity: 0,
    retried: false,
    lastCleanMessage: "",
    outputChars: 0,
    steers: []
  };
  const run = createAcpRun(kind, callbacks, { tools, at, context: {}, progress: createProgress(at, () => run) });
  return run;
}
function createProgress(at, run) {
  const enter = (phase) => {
    if (!NEXT_PHASES[at.phase].includes(phase)) throw new Error(`An agy run can't go from ${at.phase} to ${phase}`);
    at.phase = phase;
  };
  const change = (prompt) => {
    at.prompt = { ...at.prompt, ...prompt };
  };
  return {
    enter,
    promptSent({ steer, after, retry = false } = {}) {
      enter("prompting");
      at.activity += 1;
      if (after !== void 0) at.stepIndex = after;
      if (retry) {
        const target = run();
        at.retried = true;
        at.prompt = newPrompt();
        target.buffer = "";
        target.lastMessage = at.lastCleanMessage;
      }
      if (steer) at.steers = [...at.steers, steer];
      change({ freshReply: false, replyOpen: true });
      endRound(run().tools);
    },
    promptAnswered(steer, answer) {
      at.steers = at.steers.filter((waiting) => waiting !== steer);
      const { release } = at.prompt;
      if ("error" in answer) {
        if (steer && !steer.settled) {
          steer.reject(new SteerRejectedError(answer.error.message));
          return;
        }
        change({
          answer,
          ...release && isCancelError(answer.error) ? { release: { ...release, acknowledged: true } } : {}
        });
        return;
      }
      steer?.resolve();
      const [next, ...behind] = at.steers;
      next?.resolve();
      at.steers = behind;
      if (!isRecord(answer.response)) return;
      const { response } = answer;
      const acknowledged = response.stopReason === "cancelled" || response.stopReason === "end_turn";
      change({ answer: { response }, ...release && acknowledged ? { release: { ...release, acknowledged } } : {} });
    },
    released: () => change({ release: { tools: new Set(run().tools.open), acknowledged: false } }),
    heard({ output, measured }) {
      if (output) {
        at.activity += 1;
        change({ replyOpen: true, ...hasAnswered(run()) ? { repliedSinceAnswer: true } : {} });
      }
      if (measured) change({ replyOpen: false });
    },
    wrote(text) {
      at.outputChars += text.length;
      if (!text.trim()) return;
      change({ freshReply: true });
      endRound(run().tools);
    },
    wentOn: () => change({ freshReply: false }),
    said(message) {
      change({ said: message });
      const clean = stripTrailingAgyWarningBanner(message);
      if (clean.trim()) at.lastCleanMessage = clean;
    }
  };
}
function flush(run) {
  const message = flushText(run);
  if (message !== void 0) run.progress.said(message);
}

// src/acp/commands.ts
function instructed(instructions, prompt, commands) {
  if (!instructions) return prompt;
  const name = /^\/([^\s/]+)(?:\s|$)/.exec(prompt)?.[1];
  if (name !== void 0 && (!commands.listed || commands.has(name))) return prompt;
  return `${instructions}

${prompt}`;
}
var FIRST_LIST_MS = 5e3;
function createAcpCommands() {
  let names = /* @__PURE__ */ new Set();
  const first = createDeferred();
  return {
    report(availableCommands) {
      if (!Array.isArray(availableCommands)) return;
      names = new Set(
        availableCommands.flatMap(
          (command) => isRecord(command) && typeof command.name === "string" ? [command.name] : []
        )
      );
      first.resolve();
    },
    get listed() {
      return first.settled;
    },
    has: (name) => names.has(name),
    async offers(name, signal) {
      if (!first.settled) await Promise.race([first.promise, sleep(FIRST_LIST_MS, signal, { unref: true })]);
      return names.has(name);
    }
  };
}

// src/backlog.ts
var BACKLOG_LIMITS = { maxEntries: 1e4, maxSize: 64 * 1024 * 1024 };
var VALUE_SIZE = 16;
function roughSize(value, limit) {
  let size = 0;
  const left = [value];
  while (left.length > 0 && size <= limit) {
    const next = left.pop();
    size += VALUE_SIZE;
    if (typeof next === "string") {
      size += next.length;
    } else if (Array.isArray(next)) {
      for (const entry of next) left.push(entry);
    } else if (isRecord(next)) {
      for (const key of Object.keys(next)) {
        size += key.length;
        left.push(next[key]);
      }
    }
  }
  return size;
}
function createBacklog({
  maxEntries,
  maxSize,
  dropOldest = false,
  keyOf
}) {
  const held = /* @__PURE__ */ new Map();
  let total = 0;
  const letGo = (key) => {
    total -= held.get(key)?.size ?? 0;
    held.delete(key);
  };
  return {
    add(entry) {
      const size = roughSize(entry, maxSize);
      const key = keyOf ? keyOf(entry) : /* @__PURE__ */ Symbol();
      const replaced = () => held.get(key)?.size ?? 0;
      const fits = () => total - replaced() + size <= maxSize && (held.has(key) || held.size < maxEntries);
      if (size <= maxSize && dropOldest) {
        while (!fits() && held.size > 0) letGo(held.keys().next().value);
      }
      if (!fits()) {
        letGo(key);
        return false;
      }
      total += size - replaced();
      held.set(key, { entry, size });
      return true;
    },
    takeAll() {
      const entries = [...held.values()].map(({ entry }) => entry);
      held.clear();
      total = 0;
      return entries;
    }
  };
}

// src/acp/runs.ts
function newSessionState(sessionId) {
  return { sessionId, phase: "opening", exited: false, run: void 0, muted: false };
}
var outputRun = (state) => state.muted ? void 0 : state.run;
function continuationHandlers(onContinuation, reason) {
  try {
    return onContinuation?.({ reason });
  } catch {
    return void 0;
  }
}
function hostsOutcome({ result, error }) {
  if (error) return { error };
  return { result: { ...result, text: result.text.trim(), ...result.usage ? { usage: { ...result.usage } } : {} } };
}
function createMute(state, trailingOutputMs) {
  let over = false;
  const lift = () => {
    if (over && !state.run) state.muted = false;
  };
  const trailing = createClock(() => {
    over = true;
    lift();
  });
  return {
    /** A prompt was cancelled. */
    begin() {
      state.muted = true;
      over = false;
      trailing.stop();
    },
    /** The agent has answered every prompt that was cancelled. */
    cancelAnswered() {
      if (trailingOutputMs === 0) over = true;
      else if (trailingOutputMs !== void 0) trailing.start(trailingOutputMs);
    },
    /** A run has let go of the session. */
    lift,
    /** A prompt goes out: what the agent sends from here on is of that. */
    end() {
      trailing.stop();
      state.muted = false;
    }
  };
}
function createAcpRuns(options) {
  const { provider, label, client, state, parts, conversation, requestClose } = options;
  const isOpen2 = () => state.phase === "open";
  const mute = createMute(state, options.trailingOutputMs);
  const finish = (run, given) => {
    const controls = controlsOf(run);
    if (!controls.decide(hostsOutcome(given))) return;
    let failure;
    const step = (work) => {
      try {
        work();
      } catch (error) {
        failure ??= options.toError(runnerFailure(provider, "the end of a turn", error));
        controls.spoil(failure);
        distrust();
      }
    };
    const current = state.run === run;
    step(() => parts().ending?.letGo?.(run, current));
    if (run.kind !== "continuation" && state.phase !== "opening" && !state.exited)
      step(() => options.restoreSettings(run));
    if (run.interruption && state.muted && run.outstanding === 0) mute.cancelAnswered();
    if (current) state.run = void 0;
    mute.lift();
    controls.stopWaiting();
    step(() => {
      const { outcome: outcome2 } = controls;
      if (outcome2) parts().ending?.tellRest?.(run, outcome2);
      if (outcome2?.result?.usage) reportUsage(run, outcome2.result.usage);
    });
    controls.settle();
    const { outcome } = controls;
    if (outcome) safeCallback(() => run.onEnd?.(outcome));
    if (failure) requestClose(failure);
  };
  const distrust = () => {
    if (isOpen2() || state.phase === "spent") state.phase = "retiring";
  };
  const fail = (run, error) => {
    const own = parts().fail;
    if (!own) {
      finish(run, { error });
      return;
    }
    try {
      own(run, error);
    } catch (failure) {
      finish(run, { error });
      requestClose(options.toError(runnerFailure(provider, "the end of a turn", failure)));
    }
  };
  const interrupt = (run, reason) => {
    if (!controlsOf(run).interrupt(reason)) return;
    if (run.outstanding === 0) {
      fail(run, reason);
      return;
    }
    mute.begin();
    const { cancel } = parts();
    if (cancel) {
      cancel(run);
      return;
    }
    client.notify("session/cancel", { sessionId: state.sessionId });
    graceTimer(run, options.interruptGraceMs, () => requestClose(reason));
  };
  let waiting = false;
  const assertFree = () => {
    options.assertOpen(state.run?.kind === "continuation" ? void 0 : state.run);
    if (waiting) throw new SessionStateError("busy", `${label} session already has a turn waiting to start`);
    if (!isOpen2()) throw new SessionStateError("closed", `${label} session takes no more turns: open another to go on`);
    conversation?.assertFree();
  };
  return {
    assertFree,
    busy: () => state.run !== void 0 || waiting || state.phase === "retiring",
    async admit(obstacle, begin) {
      let wait = obstacle();
      if (wait) {
        waiting = true;
        try {
          for (; wait; wait = obstacle()) await wait;
        } finally {
          waiting = false;
        }
        assertFree();
      }
      return begin();
    },
    start(run, limits, prepare) {
      const previous = state.run;
      if (previous?.kind !== "continuation") options.assertOpen(previous);
      state.run = run;
      if (previous) parts().takenOver?.(previous);
      const started = startedNow(limits);
      run.callbacks.onSessionId?.(state.sessionId);
      controlsOf(run).watch(provider, started, (reason) => interrupt(run, reason));
      void Promise.resolve().then(() => run.over ? void 0 : prepare()).catch((error) => {
        if (!run.over) fail(run, options.toError(error));
      });
      return run.ended;
    },
    startContinuation(onContinuation, reason, newRun5) {
      if (state.muted || !isOpen2()) return void 0;
      const handlers = continuationHandlers(onContinuation, reason);
      if (!handlers) return void 0;
      const run = newRun5(handlers);
      if (handlers.onEnd) run.onEnd = handlers.onEnd;
      if (state.run || !isOpen2()) {
        finish(run, { result: { text: "", exitCode: 0, sessionId: state.sessionId } });
        return void 0;
      }
      state.run = run;
      return run;
    },
    sendPrompt(run, prompt, answered) {
      if (!controlsOf(run).takesPrompts()) return;
      const count = controlsOf(run).countPrompt();
      mute.end();
      const hear = (response, error) => {
        count();
        return answered(response, error);
      };
      client.request("session/prompt", { sessionId: state.sessionId, prompt }, null).then(
        (response) => hear(response),
        (error) => hear(void 0, error)
      ).catch((error) => fail(run, options.toError(error)));
    },
    refuse(reason) {
      client.notify("session/cancel", { sessionId: state.sessionId });
      requestClose(reason);
    },
    retire(run, outcome, reason) {
      if (run.over) return;
      distrust();
      finish(run, outcome);
      requestClose(reason);
    },
    spend() {
      if (isOpen2()) state.phase = "spent";
    },
    distrust,
    giveUpPrompts: (run) => controlsOf(run).forgetPrompts(),
    finish,
    interrupt
  };
}

// src/acp/session-settings.ts
function unlessInForce(wanted, now) {
  const names = Object.keys(wanted);
  return names.some((name) => wanted[name] !== void 0 && wanted[name] !== now[name]) ? wanted : void 0;
}
var RESTORE_MS = 1e4;
async function sendAll(changes) {
  let failure;
  for (const send of changes) {
    try {
      await send();
    } catch (error) {
      failure ??= { error };
      if (error instanceof TimeoutError) break;
    }
  }
  if (failure) throw failure.error;
}
function createSessionSettings(policy2, owner) {
  let defaultModel;
  let session = {};
  let turn;
  let changingFor;
  let restoring = 0;
  let known2 = true;
  const ended = new AbortController();
  let settled = Promise.resolve();
  const lose = (error) => {
    known2 = false;
    owner.lost(error);
  };
  const named = (own) => own.model === "default" ? { ...own, model: defaultModel } : own;
  const sending = (values, sent) => policy2.settings.flatMap((setting) => {
    const value = values[setting.name];
    return value === void 0 ? [] : [
      async () => {
        await setting.send(value, values);
        sent(setting);
      }
    ];
  });
  const undoing = (before, wanted, sent) => policy2.settings.map((setting) => async () => {
    const value = setting.undo ? setting.undo(before, wanted) : before[setting.name];
    if (value === void 0) return;
    await setting.send(value, before);
    sent(setting);
  });
  const watchGrants = (expected = policy2.held()) => {
    const granting = policy2.settings.filter(({ grants }) => grants !== void 0);
    const meant = { ...expected };
    return {
      // As the agent reports it, which can be under another name than it was sent.
      sent({ name, grants }) {
        if (grants !== void 0) meant[name] = policy2.held()[name];
      },
      assertKept() {
        const now = policy2.held();
        for (const { name, grants } of granting) {
          if (meant[name] === void 0 || now[name] === void 0 || now[name] === meant[name]) continue;
          throw new Error(
            `The agent changed the ${grants} from "${meant[name]}" to "${now[name]}" along with another setting`
          );
        }
      }
    };
  };
  const goingBack = (last) => {
    if (policy2.afterTurn) return policy2.afterTurn(last);
    const back = { ...session };
    for (const { name } of policy2.settings) if (last.wanted[name] !== void 0) back[name] ??= last.before[name];
    return unlessInForce(back, policy2.held());
  };
  const changeFor = async (whose, work) => {
    changingFor = whose;
    try {
      await work();
    } finally {
      changingFor = void 0;
    }
  };
  const undo = async (before, wanted) => {
    const grants = watchGrants(before);
    await sendAll(undoing(before, wanted, grants.sent));
    grants.assertKept();
  };
  const apply = async (wanted, whose) => {
    for (const { name, check } of policy2.settings) {
      const value = wanted[name];
      if (value !== void 0) check?.(value);
    }
    const before = policy2.held();
    await changeFor(whose, async () => {
      try {
        const grants = watchGrants();
        for (const send of sending(wanted, grants.sent)) {
          if (whose !== "session" && whose.over) break;
          await send();
        }
        grants.assertKept();
      } catch (error) {
        if (error instanceof TimeoutError) lose(error);
        else await changeFor("session", () => undo(before, wanted)).catch(lose);
        throw error;
      }
    });
  };
  const restore = (back) => changeFor("session", async () => {
    const grants = watchGrants();
    await sendAll(sending(back, grants.sent));
    grants.assertKept();
  });
  return {
    settled: ended.signal,
    changingFor: () => changingFor,
    restoring: () => restoring > 0,
    async open(own) {
      defaultModel = policy2.held().model;
      const wanted = unlessInForce(named(own), policy2.held());
      if (wanted) {
        owner.assertWritable();
        await apply(wanted, "session");
      }
      session = policy2.held();
    },
    async startTurn(own, run) {
      await settled;
      if (run.over) return;
      const wanted = policy2.forTurn(named(own), session);
      if (!wanted) return;
      const now = policy2.held();
      for (const { name, grants } of policy2.settings) {
        if (!grants || wanted[name] === void 0 || now[name] !== void 0) continue;
        throw owner.refusal(
          `A turn's ${grants} can't be put back while the agent doesn't say which one is in force: set the session's \`${grants}\``,
          "override_unrestorable"
        );
      }
      const noted = { wanted, before: now, refused: false };
      turn = noted;
      const applied = apply(wanted, run).catch((error) => {
        noted.refused = !(error instanceof TimeoutError);
        throw error;
      });
      settled = applied.catch(() => {
      });
      await applied;
    },
    endTurn(ready = Promise.resolve()) {
      if (!turn) return;
      const last = turn;
      turn = void 0;
      if (last.refused || changingFor === void 0 && !goingBack(last)) return;
      restoring += 1;
      settled = settled.then(async () => {
        await ready;
        const back = last.refused ? void 0 : goingBack(last);
        if (back) await restore(back);
      }).catch(lose).finally(() => {
        restoring -= 1;
      });
    },
    async settle() {
      await settledWithin(settled, RESTORE_MS);
      if (restoring > 0) lose(new TimeoutError(`A turn's settings did not go back within ${RESTORE_MS}ms`));
      ended.abort();
      return known2 && restoring === 0;
    }
  };
}

// src/acp/session.ts
function createAcpSession(options, build) {
  const { label, client, source, conversation, earlyLimits = BACKLOG_LIMITS } = options;
  const own = options.own;
  const state = Object.assign(newSessionState(source.kind === "resume" ? source.sessionId : ""), own);
  const toError2 = (error) => options.toError(error, state.sessionId);
  const fail = (message, given) => options.fail(message, given, state.sessionId);
  const closedError = () => fail(`${label} session closed`, { code: "session_closed" });
  const subscriptions = [];
  let handlers;
  const early = createBacklog({
    ...earlyLimits,
    dropOldest: true
  });
  let answered = false;
  let settings;
  const handled = () => {
    if (!handlers) throw new Error(`${label} session used while its parts were being built`);
    return handlers;
  };
  const detach = () => {
    for (const stop of subscriptions.splice(0)) stop();
  };
  const attempt = async (work) => {
    try {
      return await work();
    } catch (failure) {
      options.diagnose(`${label} session close failed: ${errorMessage(failure)}`);
      return void 0;
    }
  };
  const cut = (error) => {
    void attempt(() => handled().shutdown.stopReporting?.());
    if (state.run) runs.finish(state.run, { error });
  };
  const cutByExit = (run, exit) => handled().exitOutcome?.(run, exit) ?? run.interruption ?? exit;
  const life = createSessionLife({
    name: `${label} session`,
    // While a turn's settings go back too: they are the conversation's.
    busy: () => state.phase === "opening" || runs.busy() || settings?.restoring() === true,
    async shut({ reason, byHost }) {
      state.phase = "closed";
      const { run } = state;
      const runError2 = byHost ? run?.interruption ?? reason : reason;
      cut(run && state.exited ? cutByExit(run, reason) : runError2);
      const how = { run, byHost, detach };
      await attempt(() => handled().shutdown.stopWork?.(how));
      const settingsKnown = await settings?.settle() ?? true;
      await attempt(() => handled().shutdown.putAway({ ...how, settingsKnown }));
      conversation?.letGo();
    }
  });
  conversation?.serve(life.handle);
  const requestClose = (reason = closedError()) => {
    if (life.closed) return;
    if (state.phase !== "opening") {
      void life.close(reason);
      return;
    }
    life.because(reason);
    cut(reason);
    client.close();
  };
  const runs = createAcpRuns({
    ...options,
    toError: toError2,
    state,
    parts: handled,
    requestClose,
    assertOpen: life.assertFree,
    restoreSettings: (run) => settings?.endTurn(handled().ending?.readyToRestore?.(run))
  });
  const exited = (error) => {
    state.exited = true;
    const exit = toError2(error);
    life.because(exit);
    if (state.phase === "opening") cut(state.run ? cutByExit(state.run, exit) : exit);
    else void life.close(exit);
    life.tell(exit);
  };
  const listen = (given) => {
    subscriptions.push(
      client.onNotification((method, params) => {
        if (!isRecord(params)) return;
        if (method !== "session/update") {
          given.notification?.(method, params);
        } else if (isRecord(params.update)) {
          const { sessionId, update } = params;
          if (state.sessionId) {
            if (sessionId === state.sessionId) given.update(readAcpUpdate(state.sessionId, update), update);
            return;
          }
          early.add({ sessionId, update, answered });
        }
      }),
      client.onServerRequest(
        given.request ?? ((request) => {
          if (request.method !== "session/request_permission" || !given.askPermission)
            throw new UnsupportedServerRequestError(request.method);
          return given.askPermission(isRecord(request.params) ? request.params : {}, request);
        })
      ),
      client.onStderr((chunk) => {
        const { run } = state;
        if (run) run.callbacks.onStderr?.(chunk);
      }),
      client.onClose(exited)
    );
  };
  const session = {
    ...runs,
    state,
    async open(connect, { snapshot, ready } = {}) {
      try {
        const { sessionId, opened } = await connect({
          request: (method, params, timeoutMs) => client.request(method, params, timeoutMs, () => {
            answered = true;
          })
        });
        state.sessionId = sessionId;
        conversation?.opened(sessionId);
        const updates = early.takeAll().filter((entry) => entry.sessionId === sessionId);
        const replay = (after) => {
          for (const entry of updates)
            if (entry.answered === after) handled().update(readAcpUpdate(sessionId, entry.update), entry.update);
        };
        replay(false);
        snapshot?.(opened);
        replay(true);
        await ready?.();
        if (life.told) throw life.told;
      } catch (error) {
        throw life.told ?? error;
      }
      state.phase = "open";
    },
    requestClose,
    refuseTool: () => runs.refuse(fail(`The isolated ${label} run tried to use a tool`, { code: "tool_used" })),
    noCompactCommand: () => fail(`This ${label} session offers no /compact command`, { kind: "unsupported", code: "compaction_unsupported" }),
    keepSettings(policy2) {
      if (settings) throw new Error(`${label} session already keeps its settings`);
      const kept = createSessionSettings(policy2, {
        assertWritable: () => conversation?.assertFree(),
        refusal: (message, code) => fail(message, { kind: "invalid_request", code }),
        // The process is no use to another turn.
        lost(cause) {
          const error = toError2(cause);
          if (state.phase !== "opening") options.diagnose(error.message);
          requestClose(error);
        }
      });
      settings = kept;
      return kept;
    },
    close: () => life.close(closedError(), { byHost: true }),
    onClose: life.onClose
  };
  const { handlers: built, ...parts } = build(session);
  handlers = built;
  listen(built);
  return { ...parts, session };
}

// src/agy/standing.ts
var replyOf = ({ replyOpen, freshReply }) => {
  if (replyOpen) return "open";
  return freshReply ? "whole" : "none";
};
var releasable = (run) => run.kind === "turn" && run.phase === "prompting" && run.outstanding === 1 && !run.stopping && !run.released && run.reply === "whole" && run.onlyCommands;
var releaseHindrance = (run) => {
  if (!releasable(run)) return "ignore";
  return run.anyAgents || run.asking ? "wait" : void 0;
};
var working = (run) => run.agents || run.background;
var promptAnswered = (run) => run.phase === "checking" || run.phase === "answered" && run.kind !== "continuation";
var onceIdle = (run) => {
  if (run.kind !== "continuation" && run.phase !== "holding") return "ignore";
  if (!(working(run) || run.asking || run.replying)) return "settle";
  return run.kind === "continuation" && run.trackedAgents ? "watch" : "wait";
};
var quiet = (open) => open ? "await-rest" : "await-quiet";
var isOpen = (run) => run.reply === "open";
var STEPS2 = {
  answered: (run) => working(run) && !run.released && run.kind !== "compact" ? "hold" : "settle",
  "reply-quiet": onceIdle,
  "agent-gone": onceIdle,
  overdue(run) {
    if (run.phase !== "holding") return releasable(run) ? "look" : "ignore";
    if (!run.background || run.agents || run.asking) return "wait";
    return run.replying && run.replied ? "wait" : "settle";
  },
  "files-read-again": (run) => releaseHindrance(run) ?? "read-log",
  "reply-logged": (run) => releaseHindrance(run) ?? "release",
  "reply-unlogged": (run) => releaseHindrance(run) ?? "wait",
  // agy may have begun a reply while its files were read for how the prompt ended.
  held: (run) => run.replied && !run.replying ? quiet(isOpen(run)) : "ignore",
  heard(run) {
    if (run.phase === "preparing" || run.phase === "prompting") return "ignore";
    return quiet(isOpen(run) || run.replyTools);
  },
  "waited-on"(run) {
    if (run.phase === "holding") return run.counting ? "adjust" : "leave";
    if (!releasable(run)) return run.counting ? "clear" : "leave";
    return run.counting ? "adjust" : "start";
  },
  unanswered: (run) => run.released && run.phase === "prompting" && !run.stopping ? "give-up" : "ignore",
  "host-answered"(run) {
    const ownReplies = run.kind === "continuation" || run.phase === "holding";
    if (!ownReplies || run.asking || run.replying) return "ignore";
    return quiet((run.kind === "continuation" || run.replied) && isOpen(run));
  },
  "inactivity-timeout": (run) => promptAnswered(run) || run.stopping || run.asking || run.tools || run.agents || run.replying ? "wait" : "give-up"
};
var nextStep2 = (occasion, run) => STEPS2[occasion](run);
function createNextStep({ state, tools, agents, waits, limitsAbandoned }) {
  const standing = (run) => ({
    kind: run.kind,
    phase: run.at.phase,
    get agents() {
      return agents.running(run);
    },
    get anyAgents() {
      return agents.running();
    },
    get trackedAgents() {
      return agents.tracked(run);
    },
    get background() {
      return tools.outliving(run.tools);
    },
    get tools() {
      return tools.waited(run.tools);
    },
    asking: state.pendingPermissions > 0,
    replying: waits.replying,
    replied: run.at.prompt.repliedSinceAnswer,
    stopping: run.interruption !== void 0,
    released: run.at.prompt.release !== void 0,
    outstanding: run.outstanding,
    reply: replyOf(run.at.prompt),
    get replyTools() {
      return tools.holdsReply(run.tools, limitsAbandoned);
    },
    get onlyCommands() {
      return tools.onlyCommands(run.tools);
    },
    counting: waits.countingCommands
  });
  return (occasion, run) => nextStep2(occasion, standing(run));
}

// src/agy/waits.ts
var OPEN_REPLY_QUIET_MS = 12e4;
var AGENT_CHECK_MS = 3e4;
function createCommandHold(options) {
  const { commandHoldMs, abandonedCommandHoldMs, abandoned, expired } = options;
  let wait;
  const currentLimit = () => {
    if (commandHoldMs === void 0 || abandonedCommandHoldMs === void 0 || !abandoned()) return commandHoldMs;
    return Math.min(abandonedCommandHoldMs, commandHoldMs);
  };
  const hold = {
    get waiting() {
      return wait !== void 0;
    },
    arm(elapsedMs = 0) {
      const limitMs = currentLimit();
      if (limitMs === void 0) return;
      hold.clear();
      const elapsed = Math.max(0, elapsedMs);
      const since = Date.now() - elapsed;
      const timer = setTimeout(
        () => {
          wait = void 0;
          const now = currentLimit();
          if (now !== void 0 && now > limitMs) hold.arm(Date.now() - since);
          else expired();
        },
        Math.max(0, limitMs - elapsed)
      );
      timer.unref?.();
      wait = { timer, since, limitMs };
    },
    adjust() {
      const limitMs = currentLimit();
      if (!wait || limitMs === void 0 || limitMs === wait.limitMs) return;
      hold.arm(limitMs < wait.limitMs ? 0 : Date.now() - wait.since);
    },
    clear() {
      clearTimeout(wait?.timer);
      wait = void 0;
    }
  };
  return hold;
}
function createAgyWaits({ limits, abandoned, passed }) {
  const { replyQuietMs, inactivityTimeoutMs, commandHoldMs, abandonedCommandHoldMs, interruptGraceMs } = limits;
  const inactivity = createClock(() => passed("inactivity-timeout"));
  const reply = createClock(() => passed("reply-quiet"));
  const agents = createClock(() => passed("agents"));
  const cancel = createClock(() => passed("cancel"));
  const commands = createCommandHold({
    commandHoldMs,
    abandonedCommandHoldMs,
    abandoned,
    expired: () => passed("commands")
  });
  return {
    get replying() {
      return reply.running;
    },
    get watchingAgents() {
      return agents.running;
    },
    get countingCommands() {
      return commands.waiting;
    },
    awaitSign() {
      if (inactivityTimeoutMs !== void 0) inactivity.start(inactivityTimeoutMs);
    },
    awaitQuiet: (open) => reply.start(open ? OPEN_REPLY_QUIET_MS : replyQuietMs),
    watchAgents: () => agents.start(AGENT_CHECK_MS),
    countCommands: () => commands.arm(),
    recountCommands: () => commands.adjust(),
    forgetCommands: () => commands.clear(),
    awaitCancel: () => cancel.start(interruptGraceMs),
    promptSent() {
      reply.stop();
      cancel.stop();
      commands.clear();
    },
    stop() {
      for (const clock of [inactivity, reply, agents, cancel]) clock.stop();
      commands.clear();
    }
  };
}

// src/agy/conductor.ts
function createAgyConductor(options) {
  const { session, tools, agents, context, prompts, limits, isolatedCwd, formatPrompt, diagnose } = options;
  const { inactivityTimeoutMs, abandonedCommandHoldMs } = limits;
  const { state } = session;
  const waits = createAgyWaits({
    limits,
    abandoned: () => state.run !== void 0 && tools.abandoned(state.run.tools),
    passed(wait) {
      const { run } = state;
      if (run)
        waitPassed(run, wait).catch(
          (error) => session.retire(run, { error: agyRequestError(error, "agy turn failed") })
        );
    }
  });
  const next = createNextStep({ state, tools, agents, waits, limitsAbandoned: abandonedCommandHoldMs !== void 0 });
  const begin = async (run, prompt) => {
    const after = await prompts.lastStep(run);
    if (run.over) return;
    if (run.kind === "compact") context.compactionStarts(run);
    if (!run.over) send(run, prompt, { after });
  };
  const send = (run, prompt, start) => {
    waits.promptSent();
    waits.awaitSign();
    prompts.send(run, prompt, start, (outcome) => promptAnswered2(run, outcome));
    agents.watchPrompt();
  };
  const promptAnswered2 = async (run, outcome) => {
    if (run.over || outcome.kind === "late") return;
    if (outcome.kind === "pending") {
      countCommands(run);
      return;
    }
    if (outcome.kind === "rejected") {
      session.finish(run, { error: outcome.error });
      return;
    }
    const { release: release2 } = run.at.prompt;
    if (release2) tools.release(run.tools, release2.tools);
    switch (outcome.kind) {
      case "stopped":
        session.finish(run, { error: outcome.reason });
        return;
      case "failed": {
        const { error } = outcome;
        if (error.broken) session.retire(run, { error }, error);
        else session.finish(run, { error });
        return;
      }
      case "retry":
        diagnose(`transient NOT_FOUND (404); retrying once with "${outcome.text}"`);
        if (!run.over)
          send(run, [{ type: "text", text: formatPrompt(outcome.text) }], { after: outcome.index, retry: true });
        return;
      case "well":
        run.progress.enter("answered");
        if (!release2 && run.kind !== "compact") await agents.refresh();
        if (run.over) return;
        if (next("answered", run) === "settle") await settle(run, outcome.clean);
        else hold(run);
        return;
      default:
        outcome;
    }
  };
  const hold = (run) => {
    run.progress.enter("holding");
    waits.awaitSign();
    waits.watchAgents();
    awaitReply(next("held", run));
    waits.countCommands();
  };
  const settle = async (run, clean = false) => {
    flush(run);
    if (isolatedCwd !== void 0 && run.kind !== "continuation" && !await workspaceUntouched(isolatedCwd)) {
      session.finish(run, {
        error: new AgyTurnError("The isolated agy run changed its workspace", { code: "workspace_modified" })
      });
      return;
    }
    if (run.over) return;
    const failure = run.kind === "compact" ? context.settleCompaction(run, clean) : void 0;
    session.finish(run, failure ? { error: failure } : { result: resultOf(run) });
  };
  const resultOf = (run) => runResult(run, state.sessionId, context.finalUsage(run));
  const tellRest = (run, { error }) => {
    for (const steer of run.at.steers) {
      steer.reject(new SteerOutcomeUnknownError("The agy turn ended before agy answered the steer"));
    }
    const compacting = run.kind === "compact" && run.at.phase !== "preparing" && run.context.compaction !== "completed";
    if (error && compacting && !run.interruption)
      run.callbacks.onCompactionFailed?.({ trigger: "manual", error: error.message });
  };
  const heard = (run, sign, takeIn) => {
    waits.awaitSign();
    run.progress.heard({ output: sign === "output", measured: sign === "measured" });
    takeIn();
    if (!sign || !isCurrent(state, run)) return;
    awaitReply(next("heard", run));
    countCommands(run);
  };
  const awaitReply = (step) => {
    if (step !== "ignore") waits.awaitQuiet(step === "await-rest");
  };
  const countCommands = (run) => {
    const step = next("waited-on", run);
    switch (step) {
      case "start":
        waits.countCommands();
        return;
      case "adjust":
        waits.recountCommands();
        return;
      case "clear":
        waits.forgetCommands();
        return;
      case "leave":
        return;
      default:
        step;
    }
  };
  const questionAnswered = (run) => {
    waits.awaitSign();
    awaitReply(next("host-answered", run));
  };
  const waitPassed = async (run, wait) => {
    switch (wait) {
      case "inactivity-timeout":
        if (next("inactivity-timeout", run) === "wait") waits.awaitSign();
        else session.requestClose(new TimeoutError(`agy sent nothing for ${inactivityTimeoutMs}ms`));
        return;
      case "reply-quiet":
        await wentQuiet(run);
        return;
      case "agents":
        await lookAfterAgents(run);
        return;
      case "commands":
        await commandsOverdue(run);
        return;
      case "cancel":
        await cancelUnanswered(run);
        return;
      default:
        wait;
    }
  };
  const wentQuiet = async (run) => {
    flush(run);
    const unchanged = unchangedSince(state, run);
    await agents.refresh();
    if (!unchanged()) return;
    const step = next("reply-quiet", run);
    if (step === "settle") await settle(run);
    else if (step === "watch" && !waits.watchingAgents) waits.watchAgents();
  };
  const lookAfterAgents = async (run) => {
    waits.watchAgents();
    const change = await agents.checkHeld(run, () => !isCurrent(state, run));
    if (!change || run.over || next("agent-gone", run) !== "settle") return;
    if (change === "lost") await wentQuiet(run);
    else await settle(run);
  };
  const commandsOverdue = async (run) => {
    const overdue = next("overdue", run);
    const step = overdue === "look" ? await lookAgain(run) : overdue;
    switch (step) {
      case "settle":
        await settle(run);
        return;
      case "release":
        release(run);
        return;
      case "wait":
        waits.countCommands();
        return;
      case "ignore":
        return;
      default:
        step;
    }
  };
  const lookAgain = async (run) => {
    const unchanged = unchangedSince(state, run);
    await agents.refresh();
    const step = unchanged() ? next("files-read-again", run) : "ignore";
    if (step !== "read-log") return step;
    const replyLogged = await prompts.replied(run);
    return unchanged() ? next(replyLogged ? "reply-logged" : "reply-unlogged", run) : "ignore";
  };
  const release = (run) => {
    const limit = abandonedCommandHoldMs !== void 0 && tools.abandoned(run.tools) ? "abandonedCommandHoldMs while abandoned" : "commandHoldMs while";
    prompts.release(run);
    waits.awaitCancel();
    diagnose(`releasing prompt after ${limit} background command(s) stayed open`);
  };
  const cancelUnanswered = async (run) => {
    if (next("unanswered", run) !== "give-up") return;
    session.distrust();
    session.giveUpPrompts(run);
    await promptAnswered2(run, await prompts.endUnanswered(run));
    diagnose("agy did not answer session/cancel after commandHoldMs; closing session");
    session.requestClose();
  };
  const stop = () => {
    waits.stop();
    agents.stopWatching();
  };
  return {
    begin,
    async steer(run, prompt) {
      const taken = createDeferred();
      send(run, prompt, { steer: taken });
      await taken.promise;
    },
    heard,
    questionAnswered,
    takenOver(run) {
      stop();
      flush(run);
      session.finish(run, { result: resultOf(run) });
    },
    tellRest,
    stop
  };
}

// src/agy/context.ts
function createAgyContext({ model }) {
  let measured = { unknown: false };
  const noteCompaction = ({ context }, status2) => {
    if (context.compaction === "completed" || status2 === "failed" && context.compaction !== void 0) return false;
    context.compaction = status2;
    return true;
  };
  const compactionFailure = (run, clean) => {
    if (run.context.compaction === "completed") return void 0;
    const { said } = run.at.prompt;
    const refused = !clean && hasAgyWarningBanner(said);
    if (run.context.compaction === void 0 && !refused) return void 0;
    const warning = refused ? classifyAgyTurnOutcome("end_turn", void 0, /* @__PURE__ */ new Date(), said)?.error : void 0;
    return withTurnText(warning ?? new AgyTurnError("agy could not compact the conversation"), run.lastMessage);
  };
  return {
    read(run, reading) {
      const usage = acpUsage(reading, model());
      if (run?.kind === "compact" && run.context.compaction !== "completed") {
        if (run.at.phase === "preparing") measured = { usage, unknown: false };
        else run.context.usage = usage;
        return void 0;
      }
      measured = { usage, unknown: false };
      if (run) run.context.usage = usage;
      return usage;
    },
    compactionReported(run, status2) {
      const compact = run?.kind === "compact" ? run : void 0;
      if (compact && (status2 === "failed" || status2 === "cancelled")) noteCompaction(compact, "failed");
      if (status2 !== "completed" || compact && !noteCompaction(compact, "completed")) return;
      const before = compact ? compact.context.before : measured.usage?.contextTokens;
      measured = { unknown: true };
      if (!run) return;
      delete run.context.usage;
      forgetUsage(run);
      run.callbacks.onCompaction?.({
        trigger: compact ? "manual" : "auto",
        ...withoutUndefined({ preTokens: before })
      });
    },
    compactionStarts(run) {
      if (measured.usage) run.context.before = measured.usage.contextTokens;
      run.callbacks.onCompactionStart?.({ trigger: "manual" });
    },
    settleCompaction(run, clean) {
      const failure = compactionFailure(run, clean);
      if (failure) return failure;
      const { context } = run;
      const announced = context.compaction === "completed";
      const { before } = context;
      const after = context.usage?.contextTokens;
      const dropped = before !== void 0 && after !== void 0 && after < before;
      if (!announced && !dropped) delete context.usage;
      measured = { unknown: !context.usage, ...withoutUndefined({ usage: context.usage }) };
      if (announced) return void 0;
      noteCompaction(run, "completed");
      run.callbacks.onCompaction?.({
        trigger: "manual",
        ...withoutUndefined({ preTokens: before, postTokens: dropped ? after : void 0 })
      });
      return void 0;
    },
    finalUsage(run) {
      const compact = run.kind === "compact";
      const usage = compact ? run.context.usage : run.context.usage ?? measured.usage;
      if (!usage && (compact || measured.unknown)) return void 0;
      const { answer } = run.at.prompt;
      return acpFinalUsage(usage, answer && "response" in answer ? answer.response.usage : void 0, model());
    }
  };
}

// src/acp/permission.ts
function permissionOptions(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((option) => {
    if (!isRecord(option) || typeof option.optionId !== "string") return [];
    return [
      {
        optionId: option.optionId,
        ...typeof option.name === "string" ? { name: option.name } : {},
        ...typeof option.kind === "string" ? { kind: option.kind } : {}
      }
    ];
  });
}
function readPermissionRequest(params) {
  const update = optionalRecord(params.toolCall) ?? {};
  return {
    sessionId: optionalString(params.sessionId),
    toolCallId: optionalString(update.toolCallId) ?? "",
    update,
    choices: permissionOptions(params.options)
  };
}
var ACP_CANCELLED = { outcome: { outcome: "cancelled" } };
function acpSelected(optionId) {
  return { outcome: { outcome: "selected", optionId } };
}
function acpRejected(kind, choices) {
  if (kind === "question") return ACP_CANCELLED;
  const id = choices.find((choice) => choice.kind === "reject_once")?.optionId;
  return id ? acpSelected(id) : ACP_CANCELLED;
}
function acpAllowedOnce(choices) {
  const id = choices.find((choice) => choice.kind === "allow_once")?.optionId;
  return id ? acpSelected(id) : ACP_CANCELLED;
}
function permissionVerdict({
  kind,
  foreign,
  isolated,
  stopped,
  allowAll
}) {
  if (foreign || isolated || stopped) return "refuse";
  return allowAll && kind === "approval" ? "allow" : "ask";
}
async function askAcpPermission(input) {
  const { kind, choices, callback } = input;
  const signals = input.ended instanceof AbortSignal ? [input.ended] : input.ended;
  if (signals.some((signal) => signal.aborted)) return ACP_CANCELLED;
  if (!callback) return acpRejected(kind, choices);
  const answer = await askHost(
    (context) => callback(
      {
        kind,
        // The runner goes on to use its own.
        toolCall: structuredClone(input.toolCall),
        options: choices.map((choice) => ({
          id: choice.optionId,
          name: choice.name ?? choice.optionId,
          kind: choice.kind ?? ""
        })),
        ...input.paths?.length ? { paths: input.paths } : {}
      },
      context
    ),
    signals
  );
  if (answer.outcome === "cancelled") return ACP_CANCELLED;
  if (answer.outcome === "threw" || answer.value === void 0) return acpRejected(kind, choices);
  if (answer.value === "cancel") return ACP_CANCELLED;
  return choices.some((choice) => choice.optionId === answer.value) ? acpSelected(answer.value) : ACP_CANCELLED;
}

// src/agy/permissions.ts
function createAgyPermissions(options) {
  const { state, tools, conductor, isolated, allowAll, startContinuation } = options;
  return async (params) => {
    const { sessionId, toolCallId, update, choices } = readPermissionRequest(params);
    const kind = toolCallId.startsWith("interaction_") ? "question" : "approval";
    const verdict = permissionVerdict({
      kind,
      foreign: sessionId !== state.sessionId,
      isolated,
      stopped: state.muted,
      allowAll
    });
    if (verdict === "refuse") return ACP_CANCELLED;
    const call = kind === "question" ? tools.describe(toolCallId, update) : tools.merge(toolCallId, update);
    if (verdict === "allow") return acpAllowedOnce(choices);
    const target = outputRun(state) ?? startContinuation();
    if (!target) return ACP_CANCELLED;
    state.pendingPermissions += 1;
    try {
      const callback = target.callbacks.onPermissionRequest;
      if (!callback || !call) return acpRejected(kind, choices);
      return await askAcpPermission({
        kind,
        toolCall: agyToolUse(call),
        paths: acpPaths(call),
        choices,
        callback,
        ended: target.stopped
      });
    } finally {
      state.pendingPermissions -= 1;
      if (isCurrent(state, target)) conductor.questionAnswered(target);
    }
  };
}

// src/agy/prompts.ts
var runError = (run, error) => withTurnText(error, run.lastMessage);
function lastAnswer(run) {
  const { answer, release } = run.at.prompt;
  if (release?.acknowledged) return "end_turn";
  if (!answer || "error" in answer) {
    const failure = answer?.error ?? agyTurnError("agy answered no prompt");
    return { error: failure instanceof AgyTurnError ? runError(run, failure) : failure };
  }
  const stopReason = optionalString(answer.response.stopReason) ?? "";
  if (stopReason === "end_turn" || stopReason === "refusal") return stopReason;
  return { error: stoppedShort("agy", stopReason, run.lastMessage, agyTurnError) };
}
function createAgyPrompts({ client, session, stepLog, mayRetry }) {
  const { state } = session;
  const retryOf = async (run, { resumeWith, stepIndex }) => {
    if (!resumeWith || !mayRetry || run.at.retried || run.kind !== "turn" || state.phase !== "open") return void 0;
    const index = stepIndex ?? await stepLog.lastIndex(run.stopped);
    return index === void 0 ? void 0 : { kind: "retry", text: resumeWith, index };
  };
  const readEnd = async (run, answer) => {
    run.progress.enter("checking");
    flush(run);
    if (run.over) return { kind: "late" };
    if (run.interruption) return { kind: "stopped", reason: run.interruption };
    const ended = answer(run);
    if (typeof ended === "object") return { kind: "rejected", error: ended.error };
    const end = await stepLog.promptEnd(
      {
        stopReason: ended,
        index: run.at.stepIndex,
        said: run.at.prompt.said,
        compact: run.kind === "compact"
      },
      run.stopped
    );
    if (!end || run.over) return { kind: "late" };
    if (!end.outcome) return { kind: "well", clean: end.clean };
    return await retryOf(run, end.outcome) ?? { kind: "failed", error: runError(run, end.outcome.error) };
  };
  return {
    lastStep: (run) => stepLog.lastIndex(run.stopped),
    send(run, prompt, start, answered) {
      run.progress.promptSent(start);
      session.sendPrompt(run, prompt, async (response, error) => {
        run.progress.promptAnswered(
          start.steer,
          error === void 0 ? { response } : { error: agyRequestError(error, "agy prompt failed") }
        );
        if (run.outstanding > 0) await answered({ kind: "pending" });
        else if (run.over || run.at.phase !== "prompting") await answered({ kind: "late" });
        else await answered(await readEnd(run, lastAnswer));
      });
    },
    replied: (run) => stepLog.replied(run.at.stepIndex),
    release(run) {
      run.progress.released();
      client.notify("session/cancel", { sessionId: state.sessionId });
    },
    endUnanswered: (run) => readEnd(run, () => "end_turn")
  };
}

// src/acp/settings.ts
var isSame = (value, now) => value === now;
function readChange(response, option, value, taken = isSame) {
  const options = isRecord(response) ? parseConfigOptions(response.configOptions) : void 0;
  const now = options?.find(({ id }) => id === option.id)?.currentValue;
  return options && now !== void 0 ? { inForce: taken(value, now, option), now, options } : { inForce: void 0, options };
}
function createAcpSettings(client, sessionId, { taken = isSame, onReport } = {}) {
  let options = [];
  let reports = 0;
  const reportOf = /* @__PURE__ */ new Map();
  const take = (reported) => {
    options = reported;
    onReport?.();
  };
  const settings = {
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
      let answered;
      await client.request("session/set_config_option", params, timeoutMs, (response) => {
        const answer = readChange(response, option, value, taken);
        if (answer.inForce !== void 0) {
          answered = answer.now;
          take(answer.options);
          return;
        }
        const named = new Set(answer.options?.map(({ id }) => id));
        const known2 = options.find(({ id }) => id === option.id);
        const others = options.filter(({ id }) => !named.has(id));
        const now2 = (reportOf.get(option.id) === before ? void 0 : known2?.currentValue) ?? value;
        take([
          ...answer.options ?? [],
          ...others.map((other) => other === known2 ? { ...other, currentValue: now2 } : other)
        ]);
      });
      const now = options.find(({ id }) => id === option.id)?.currentValue ?? answered;
      if (now === void 0 || taken(value, now, option)) return;
      throw new Error(`The agent was asked for the ${option.category ?? option.id} "${value}" and has "${now}"`);
    },
    async change(category, value) {
      const option = settings.option(category);
      if (!option) throw new Error(`The agent offers no ${category} to set to "${value}"`);
      if (option.currentValue === value) return false;
      await settings.set(option, value);
      return true;
    }
  };
  return settings;
}
function assertOffered(invalid, name, value, offered) {
  if (offered.includes(value)) return;
  throw invalid(
    `${name} "${value}" is not available; ${offered.length > 0 ? `choose one of ${offered.join(", ")}` : "the agent offers none"}`,
    `${name.replaceAll(" ", "_")}_unavailable`
  );
}

// src/agy/settings.ts
var isFamilyOf = (family, model) => model.startsWith(`${family}-`);
var agyTook = (value, now, option) => now === value || isOptionOf(option, "model") && !option.values.some((listed) => listed.value === value) && isFamilyOf(now, value);
function createAgySettings({ client, session }) {
  const sessionId = () => session.state.sessionId;
  const sent = /* @__PURE__ */ new Map();
  let currentMode;
  let modeReports = 0;
  let modes = [];
  const settings = createAcpSettings(client, sessionId, { taken: agyTook, onReport: reported });
  const currentModel2 = () => {
    const option = settings.option("model");
    return sent.get(option?.id ?? "model") ?? option?.currentValue;
  };
  function reported() {
    for (const [id, value] of sent) {
      const option = settings.option(id);
      if (option?.currentValue && !agyTook(value, option.currentValue, option)) sent.delete(id);
    }
    const mode = settings.option("mode");
    if (mode?.currentValue) currentMode = mode.currentValue;
    if (mode && modes.length === 0) modes = settings.offered("mode");
  }
  const set = async (category, value) => {
    const option = settings.option(category);
    if (!option) throw invalidAgyOptions(`agy offers no ${category} to set to "${value}"`, `${category}_unavailable`);
    await settings.set(option, value);
    sent.set(option.id, value);
  };
  const checkMode = (mode) => {
    if (modes.length > 0) assertOffered(invalidAgyOptions, "mode", mode, modes);
  };
  const applyMode = async (mode) => {
    if (mode === currentMode) return;
    if (settings.option("mode")) {
      await set("mode", mode);
      return;
    }
    const before = modeReports;
    await client.request("session/set_mode", { sessionId: sessionId(), modeId: mode });
    if (modeReports !== before && currentMode !== mode)
      throw new Error(`agy was asked for the mode "${mode}" and has "${currentMode}"`);
    currentMode = mode;
  };
  const checkModel = (model) => {
    const listed = settings.offered("model");
    if (!listed.some((family) => isFamilyOf(family, model))) assertOffered(invalidAgyOptions, "model", model, listed);
  };
  const applyModel = async (model) => {
    if (model !== currentModel2()) await set("model", model);
  };
  const applyEffort = async (effort) => {
    if (!settings.option("thought_level")) return;
    assertOffered(invalidAgyOptions, "effort", effort, settings.offered("thought_level"));
    if (effort !== settings.current("thought_level")) await set("thought_level", effort);
  };
  const held = () => ({
    mode: currentMode,
    model: currentModel2(),
    effort: settings.current("thought_level")
  });
  const lifecycle = session.keepSettings({
    settings: [
      { name: "mode", grants: "mode", check: checkMode, send: applyMode },
      { name: "model", check: checkModel, send: applyModel },
      {
        // The levels follow from the model.
        name: "effort",
        send: applyEffort,
        undo: ({ effort }) => effort !== void 0 && settings.offered("thought_level").includes(effort) ? effort : void 0
      }
    ],
    held,
    forTurn: (own, ofSession) => unlessInForce(
      {
        mode: own.mode ?? ofSession.mode,
        model: own.model ?? ofSession.model,
        // The session's effort may not exist on another model.
        effort: own.effort ?? (own.model === void 0 || own.model === ofSession.model ? ofSession.effort : void 0)
      },
      held()
    )
  });
  return {
    ...lifecycle,
    model: currentModel2,
    reportOptions: settings.report,
    reportModes(value) {
      if (!isRecord(value)) return;
      if (typeof value.currentModeId === "string") currentMode = value.currentModeId;
      if (Array.isArray(value.availableModes)) {
        modes = value.availableModes.filter(isRecord).flatMap((mode) => typeof mode.id === "string" ? [mode.id] : []);
      }
    },
    reportMode(mode) {
      if (typeof mode !== "string") return;
      currentMode = mode;
      modeReports += 1;
    }
  };
}

// src/agy/step-log.ts
import { lstat as lstat5 } from "node:fs/promises";
import { join as join7 } from "node:path";

// src/agy/step-reader.ts
import { pathToFileURL } from "node:url";
var MAX_ERROR_PAYLOAD_BYTES = 16384;
function hostStepReader(reader) {
  const answer = async (read) => {
    try {
      const found = await read();
      return found === void 0 ? { kind: "none" } : { kind: "found", found };
    } catch (error) {
      return { kind: "failed", error };
    }
  };
  return {
    lastIndex: (dbPath) => answer(() => reader.lastIndex(dbPath)),
    lastStepAfter: (dbPath, index) => answer(() => reader.lastStepAfter(dbPath, index))
  };
}
var sqliteModule;
function loadSqlite() {
  sqliteModule ??= import("node:sqlite").then(
    (module) => module,
    () => void 0
  );
  return sqliteModule;
}
async function loadNodeSqliteStepReader() {
  const sqlite = await loadSqlite();
  return sqlite && nodeSqliteStepReader(sqlite);
}
function openStepLog(sqlite, file) {
  try {
    return readyStepLog(new sqlite.DatabaseSync(file, { readOnly: true }));
  } catch {
    const uri = pathToFileURL(file);
    uri.searchParams.set("mode", "rw");
    return readyStepLog(new sqlite.DatabaseSync(uri.href, { readOnly: false }));
  }
}
function readyStepLog(database) {
  try {
    database.exec("PRAGMA busy_timeout = 0");
    database.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
function nodeSqliteStepReader(sqlite) {
  const withSteps = (file, read) => {
    let database;
    try {
      database = openStepLog(sqlite, file);
      const hasSteps = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== void 0;
      const found = hasSteps ? read(database) : void 0;
      return found === void 0 ? { kind: "none" } : { kind: "found", found };
    } catch (error) {
      return { kind: "failed", error };
    } finally {
      database?.close();
    }
  };
  return {
    lastIndex: (file) => withSteps(file, (database) => {
      const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
      return typeof index === "number" ? index : -1;
    }),
    lastStepAfter: (file, index) => withSteps(file, (database) => {
      const row = database.prepare(
        `SELECT idx AS idx, step_type AS type, substr(step_payload, 1, ?) AS payload
           FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`
      ).get(MAX_ERROR_PAYLOAD_BYTES, index);
      if (typeof row?.type !== "number") return void 0;
      const reachedModel = typeof row.idx === "number" ? database.prepare("SELECT 1 FROM steps WHERE idx > ? AND idx <= ? AND step_type = ? LIMIT 1").get(index, row.idx, AGY_PLANNER_RESPONSE_STEP_TYPE) !== void 0 : database.prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1").get(index, AGY_PLANNER_RESPONSE_STEP_TYPE) !== void 0;
      return {
        ...typeof row.idx === "number" ? { index: row.idx } : {},
        type: row.type,
        payload: row.payload instanceof Uint8Array ? row.payload : null,
        reachedModel
      };
    })
  };
}

// src/agy/step-log.ts
var OUTCOME_POLL_DELAYS_MS = [25, 50, 100, 200, 400];
var STEP_INDEX_RETRY_DELAYS_MS = [50, 100];
async function loadAgyStepLog(options) {
  const { root, diagnose } = options;
  const pollDelaysMs = options.pollDelaysMs ?? OUTCOME_POLL_DELAYS_MS;
  const indexDelaysMs = options.pollDelaysMs?.slice(0, STEP_INDEX_RETRY_DELAYS_MS.length) ?? STEP_INDEX_RETRY_DELAYS_MS;
  const { reader: given } = options;
  const reader = given ? hostStepReader(given) : given === null ? void 0 : await loadNodeSqliteStepReader();
  if (!reader && given !== null) {
    diagnose(
      "can't read agy's step log without node:sqlite; a failed turn only shows in agy's stop reason or a warning at the end of its text"
    );
  }
  const noted = (op, read) => {
    if (read.kind === "failed") diagnose(`step log ${op} failed: ${errorMessage(read.error)}`);
    return read;
  };
  return (sessionId) => {
    const newestAfter = async (index) => {
      const path = await literalPath(root, ["conversations", `${sessionId()}.db`]);
      return path && reader ? noted("lastStepAfter", await reader.lastStepAfter(path, index)) : { kind: "none" };
    };
    const settledStep = async (index, warned, compact, stopped) => {
      const seen = { unread: false };
      const look = async () => {
        const read = await newestAfter(index);
        if (read.kind === "found") seen.step = read.found;
        else if (read.kind === "failed") seen.unread = true;
        return seen.step;
      };
      const first = await look();
      const unfinished2 = first === void 0 || !compact && first.type === AGY_TOOL_CALL_STEP_TYPE;
      if (first?.type === AGY_ERROR_STEP_TYPE || !(warned || unfinished2)) return seen;
      const startedAt = Date.now();
      for (const [attempt, delayMs] of pollDelaysMs.entries()) {
        if (!await sleep(delayMs, stopped, { unref: true })) return void 0;
        const step = await look();
        if (step?.type === AGY_ERROR_STEP_TYPE) {
          diagnose(`step 17 appeared after ${attempt + 1} poll(s) (${Date.now() - startedAt}ms)`);
          return seen;
        }
        if (!warned && step?.type === AGY_PLANNER_RESPONSE_STEP_TYPE) return seen;
      }
      return seen;
    };
    return {
      available: reader !== void 0,
      async lastIndex(stopped) {
        if (!reader || !isAgyId(sessionId())) return void 0;
        const folder = join7(root, "conversations");
        const path = join7(folder, `${sessionId()}.db`);
        try {
          for (const part of [folder, path]) if ((await lstat5(part)).isSymbolicLink()) return void 0;
        } catch (error) {
          return isRecord(error) && error.code === "ENOENT" ? -1 : void 0;
        }
        for (const delayMs of [0, ...indexDelaysMs]) {
          if (delayMs > 0 && !await sleep(delayMs, stopped, { unref: true })) return void 0;
          const read = noted("lastIndex", await reader.lastIndex(path));
          if (read.kind === "found") return read.found;
        }
        diagnose("could not read step log index before prompt");
        return void 0;
      },
      async replied(index) {
        if (!reader || index === void 0) return true;
        const read = await newestAfter(index);
        return read.kind === "found" && (read.found.type === AGY_PLANNER_RESPONSE_STEP_TYPE || read.found.type === AGY_ERROR_STEP_TYPE);
      },
      async promptEnd({ stopReason, index, said, compact }, stopped) {
        const seen = reader && index !== void 0 ? await settledStep(index, hasAgyWarningBanner(said), compact, stopped) : void 0;
        if (stopped.aborted) return void 0;
        const step = seen?.step;
        const clean = step?.type === AGY_PLANNER_RESPONSE_STEP_TYPE;
        const corroborated = seen !== void 0 && !clean && (seen.unread || step !== void 0);
        const unchecked = reader === void 0 && !compact;
        const outcome = classifyAgyTurnOutcome(
          stopReason,
          step,
          /* @__PURE__ */ new Date(),
          corroborated || unchecked ? said : void 0
        );
        if (outcome?.source === "warning-text") {
          diagnose(`classified turn outcome from streamed warning banner (${outcome.error.kind})`);
        }
        return { clean, ...outcome ? { outcome } : {} };
      }
    };
  };
}

// src/agy/subagents/agent-state.ts
var LOST_AGENT_MS = 12e4;
var UNHEARD_REPORT_MS = 12e4;
var isRunning = ({ info }) => info.status === "running";
var latest = (state, now) => Math.max(now, state.preview?.updatedAt ?? 0, state.info.updatedAt);
function asRunning({ endedAt: _endedAt, summary: _summary, ...info }, updatedAt) {
  return { ...info, status: "running", updatedAt };
}
function endedInfo(state, child, now) {
  const { info } = state;
  const status2 = child.state === "killed" ? "interrupted" : "completed";
  return {
    ...asRunning(info, latest(state, now)),
    status: status2,
    ...child.summary ? { summary: child.summary } : {},
    endedAt: child.reportedAt ?? (info.status === status2 ? info.endedAt : void 0) ?? now
  };
}
var sameEnd = (one, other) => one.status === other.status && one.summary === other.summary && one.endedAt === other.endedAt;
var wokenSince = (state, child) => child.latestFollowUpAt !== void 0 && (state.endedFollowUpAt === void 0 || child.latestFollowUpAt > state.endedFollowUpAt);
function launchedAgent(info) {
  return { info, seen: false };
}
function observeAgent(state, child, sighting, now) {
  if (!child) {
    return { state: state.seen && state.missingSince === void 0 ? { ...state, missingSince: now } : state };
  }
  const { missingSince: _missingSince, reportSeenAt, ...found } = state;
  const shown = { ...found, seen: true };
  if (child.state === "running") {
    if (isRunning(shown) && !shown.preview || !wokenSince(shown, child)) return { state: shown };
    const { preview: _preview2, endedFollowUpAt: _endedFollowUpAt2, ...rest } = shown;
    const info = asRunning(shown.info, latest(shown, now));
    return { state: { ...rest, info }, told: info };
  }
  if (sighting === "held" && child.state !== "killed") {
    if (!isRunning(shown)) return { state: shown };
    const seenAt = reportSeenAt ?? now;
    if (now - seenAt < UNHEARD_REPORT_MS) return { state: { ...shown, reportSeenAt: seenAt } };
  }
  if (sighting === "preview" && !isRunning(shown)) return { state: shown };
  const { endedFollowUpAt: _endedFollowUpAt, ...open } = shown;
  const next = {
    ...open,
    ...child.latestFollowUpAt === void 0 ? {} : { endedFollowUpAt: child.latestFollowUpAt }
  };
  const ended = endedInfo(shown, child, now);
  if (sighting === "preview") {
    const known2 = shown.preview?.status === ended.status && shown.preview.summary === ended.summary;
    return known2 ? { state: next } : { state: { ...next, preview: ended }, told: ended };
  }
  const { preview: _preview, ...committed } = next;
  return sameEnd(shown.info, ended) ? { state: committed } : { state: { ...committed, info: ended }, told: ended };
}
function isLost(state, now) {
  const since = state.seen ? state.missingSince ?? now : state.info.startedAt;
  return isRunning(state) && now - since >= LOST_AGENT_MS;
}
function failedAgent({ info, seen }, now, error) {
  const failed = {
    ...info,
    status: "failed",
    ...error ? { error } : {},
    updatedAt: now,
    endedAt: now
  };
  return { state: { info: failed, seen }, told: failed };
}
function lostAgent(state, now) {
  return failedAgent(
    state,
    now,
    state.seen ? "agy's records of this subagent can no longer be read" : "agy left no record of this subagent"
  );
}
function interruptedAgent(state, now) {
  const info = state.preview ? { ...state.preview, updatedAt: now } : { ...state.info, status: "interrupted", updatedAt: now, endedAt: now };
  return { state: { ...state, info }, told: info };
}

// src/agy/subagents/subagents.ts
var PROMPT_AGENT_CHECK_MS = 5e3;
function createAgySubagents(options) {
  const entries = /* @__PURE__ */ new Map();
  const files = createAgyChildReader(options.root, options.sessionId);
  const ended = /* @__PURE__ */ new Set();
  let watch;
  const select = (test, owner) => [...entries.values()].filter((entry) => test(entry.state.info.status) && (!owner || entry.owner === owner));
  const running2 = (owner) => select((status2) => status2 === "running", owner);
  const tracked = (owner) => select((status2) => status2 !== "failed", owner);
  const take = (entry, { state, told }) => {
    entry.state = state;
    if (!told) return;
    const listener = options.current() ?? entry.owner;
    listener?.callbacks.onBackgroundAgentUpdate?.({ ...told });
  };
  const drop = (entry) => {
    const { id } = entry.state.info;
    entries.delete(id);
    ended.add(id);
    files.forget(id);
  };
  const isKept = (entry) => entries.get(entry.state.info.id) === entry && entry.state.info.status !== "failed";
  const read = async (wanted, sighting, outdated = () => false) => {
    if (wanted.length === 0) return false;
    const counts = () => options.sessionId() !== "" && !options.closed() && !outdated();
    const children = await files.read(
      () => counts() ? wanted.filter(isKept).map(({ state }) => state.info.id) : void 0
    );
    if (!children || !counts()) return false;
    const now = Date.now();
    for (const entry of wanted.filter(isKept))
      take(entry, observeAgent(entry.state, children.get(entry.state.info.id), sighting, now));
    return true;
  };
  const giveUp = (entry) => {
    const now = Date.now();
    if (!isLost(entry.state, now) || files.isSearching(entry.state.info.id)) return false;
    take(entry, lostAgent(entry.state, now));
    return true;
  };
  const watchPrompt = () => {
    const owner = options.prompting();
    if (watch || options.closed() || !owner?.callbacks.onBackgroundAgentUpdate || running2().length === 0) return;
    const clock = createClock(() => {
      read(running2(), "preview", () => options.prompting() !== owner).catch(() => {
      }).finally(() => {
        if (watch !== clock) return;
        watch = void 0;
        watchPrompt();
      });
    });
    clock.start(PROMPT_AGENT_CHECK_MS);
    watch = clock;
  };
  return {
    running: (owner) => running2(owner).length > 0,
    tracked: (owner) => tracked(owner).length > 0,
    launched(owner, id, call) {
      if (entries.has(id) || ended.has(id)) return;
      const values = acpToolInput(call) ?? {};
      const now = Date.now();
      const info = {
        id,
        provider: "agy",
        parentToolCallId: id,
        ...withoutUndefined({ description: optionalString(values.Role), agentType: optionalString(values.TypeName) }),
        status: "running",
        startedAt: now,
        updatedAt: now
      };
      const entry = { owner, state: launchedAgent(info) };
      entries.set(id, entry);
      take(entry, { state: entry.state, told: info });
      watchPrompt();
    },
    launchFailed(id) {
      const entry = entries.get(id);
      if (entry?.state.info.status === "running") take(entry, failedAgent(entry.state, Date.now()));
    },
    async refresh() {
      if (!await read(tracked(), "settled")) return;
      for (const entry of tracked()) {
        if (entry.owner) continue;
        giveUp(entry);
        if (entry.state.info.status !== "running") drop(entry);
      }
    },
    async checkHeld(owner, outdated) {
      const before = running2(owner);
      if (!await read(tracked(owner), "held", outdated)) return void 0;
      const ended2 = before.some((entry) => entry.state.info.status !== "running");
      const lost = tracked(owner).filter(giveUp).length > 0;
      return lost ? "lost" : ended2 ? "ended" : void 0;
    },
    watchPrompt,
    stopWatching() {
      watch?.stop();
      watch = void 0;
    },
    interrupt() {
      const now = Date.now();
      for (const entry of running2()) take(entry, interruptedAgent(entry.state, now));
    },
    forget(owner) {
      for (const entry of select(() => true, owner)) {
        if (entry.state.info.status === "running") entry.owner = void 0;
        else drop(entry);
      }
    }
  };
}

// src/acp/tool-calls.ts
function trackToolCall(ledger, key, merge) {
  if (ledger.finished(key)) return void 0;
  const call = merge();
  if (!call) return void 0;
  const over = isTerminalToolStatus(call.status);
  const first = ledger.use(key);
  if (over) ledger.result(key);
  return { call, first, over };
}
function createAcpToolReport({
  use,
  result
}) {
  return (run, id, fields3) => {
    const tracked = trackToolCall(run.reported, id, () => mergeAcpToolCall(run.calls.get(id), fields3));
    if (!tracked) return;
    const { call, first, over } = tracked;
    if (first) {
      flushText(run);
      const info2 = use(run, id, call, over);
      run.callbacks.onToolUse?.(info2);
    }
    if (!over) {
      run.calls.set(id, call);
      return;
    }
    run.calls.delete(id);
    const info = result(run, id, call);
    if (info) run.callbacks.onToolResult?.(info);
  };
}
function createToolRefinements(bridge) {
  const reported = /* @__PURE__ */ new Map();
  let traces = 0;
  return {
    report(key, use, over) {
      reported.delete(key);
      if (over || use.name !== "Edit" && use.name !== bridge) return use;
      traces += 1;
      reported.set(key, { traceId: traces, name: use.name, files: use.filePaths?.length ?? 0 });
      return { ...use, traceId: traces };
    },
    refined(key, final) {
      const before = reported.get(key);
      if (!before) return void 0;
      reported.delete(key);
      const { input: _input, ...now } = final();
      const says = before.name === bridge ? now.name !== bridge : now.name === "Edit" && (now.filePaths?.length ?? 0) > before.files;
      return says ? { ...now, traceId: before.traceId } : void 0;
    }
  };
}

// src/agy/updates.ts
var SESSION_UPDATES = /* @__PURE__ */ new Set([
  "current_mode_update",
  "session_info_update",
  "user_message_chunk"
]);
var ISOLATED_MAX_OUTPUT_CHARS = 128e3;
function createAgyUpdates(options) {
  const { state, session, commands, settings, context, tools, agents, conductor, isolated, startContinuation } = options;
  const noteUnheard = (id, update) => {
    const call = tools.merge(id, update);
    if (call && isAgySubagentCall(call)) state.launchedSubagent = true;
    if (isTerminalToolStatus(call?.status)) tools.forget(id);
  };
  const handleTool = (target, id, update) => {
    const tracked = trackToolCall(target.reported, id, () => tools.merge(id, update));
    if (!tracked) return;
    const { call } = tracked;
    const isSubagent = isAgySubagentCall(call);
    if (isSubagent) state.launchedSubagent = true;
    if (tracked.first) {
      const inherited = target.tools.inherited.has(id);
      tools.begin(target.tools, id, call);
      if (!inherited) target.progress.wentOn();
      flush(target);
      target.callbacks.onToolUse?.(agyToolUse(call));
    }
    if (isSubagent && call.status !== "failed") agents.launched(target, id, call);
    if (!tracked.over) {
      tools.keepOpen(target.tools, id);
      return;
    }
    tools.end(target.tools, id);
    if (call.status === "failed") agents.launchFailed(id);
    const info = acpToolResult(call);
    if (info) target.callbacks.onToolResult?.(info);
    if (target.at.prompt.release?.tools.has(id)) tools.release(target.tools, [id]);
    else tools.forget(id);
  };
  const report = createAcpOutput({
    flush,
    text(target, text, messageId) {
      target.progress.wrote(text);
      if (isolated && target.at.outputChars > ISOLATED_MAX_OUTPUT_CHARS) {
        session.refuse(new AgyTurnError("The isolated agy run wrote too much", { code: "output_too_large" }));
      } else {
        appendText(target, text, messageId, () => flush(target));
      }
    },
    thought(target) {
      target.progress.wentOn();
      endRound(target.tools);
    },
    forbidsTool: () => isolated,
    refuseTool: session.refuseTool,
    tool: handleTool
  });
  const handleContext = (target, reading) => {
    const usage = context.read(target, reading);
    if (!target) return;
    if (hasAnswered(target)) flush(target);
    if (!usage) return;
    endRound(target.tools);
    reportUsage(target, usage);
  };
  const handleSessionUpdate = (update) => {
    switch (update.kind) {
      case "settings":
        settings.reportOptions(update.configOptions);
        return true;
      case "commands":
        commands.report(update.availableCommands);
        return true;
      case "other":
        if (update.name === "current_mode_update") settings.reportMode(update.fields.currentModeId);
        return SESSION_UPDATES.has(update.name);
      default:
        return false;
    }
  };
  const goesOnAlone = (target, update) => target.at.phase === "prompting" && update.kind === "tool" && !update.starts && update.id !== void 0 && (target.reported.known(update.id) || target.tools.inherited.has(update.id)) && tools.goesOnAlone(update.id, update.fields);
  const signOf = (target, update) => {
    if (update.kind === "context") return "measured";
    if (!acpOutput(update)) return void 0;
    return goesOnAlone(target, update) ? "background" : "output";
  };
  const takeIn = (target, update) => {
    const output = acpOutput(update);
    if (update.kind === "context") handleContext(target, update.context);
    else if (update.kind === "other" && update.name === "compaction_update")
      context.compactionReported(target, update.fields.status);
    else if (target && output) report(target, output);
    else if (update.kind === "tool" && update.id !== void 0) noteUnheard(update.id, update.fields);
  };
  return (update) => {
    if (update.kind === "tool" && update.id !== void 0 && tools.released(update.id)) return;
    if (handleSessionUpdate(update)) return;
    const target = outputRun(state) ?? (acpOutput(update) ? startContinuation() : void 0);
    if (target) conductor.heard(target, signOf(target, update), () => takeIn(target, update));
    else takeIn(void 0, update);
  };
}

// src/agy/runtime.ts
var AGY_INTERRUPT_GRACE_MS = 15e3;
var AGY_REPLY_QUIET_MS = 3e3;
function appendCapability(agent) {
  const meta = isRecord(agent.capabilities._meta) ? agent.capabilities._meta : {};
  const antigravity = isRecord(meta.antigravity) ? meta.antigravity : {};
  return isRecord(antigravity.systemPrompt) && antigravity.systemPrompt.append === true;
}
async function createAgyRuntime(context) {
  const { options, source, root, started, lease, place } = context;
  const { client, agent } = started;
  const isolated = options.isolated === true;
  const appendViaMeta = appendCapability(agent);
  const servers = (options.mcpServers ?? []).map((server) => server.name);
  const { diagnose } = place;
  const commands = createAcpCommands();
  const interruptGraceMs = options.interruptGraceMs ?? AGY_INTERRUPT_GRACE_MS;
  const replyQuietMs = options.replyQuietMs ?? AGY_REPLY_QUIET_MS;
  const stepLogOf = await loadAgyStepLog({
    root,
    reader: options.stepReader,
    pollDelaysMs: options.outcomePollDelaysMs,
    diagnose
  });
  return createAcpSession(
    {
      provider: "agy",
      label: "agy",
      client,
      source,
      own: newAgyState(),
      conversation: place.conversation,
      interruptGraceMs,
      toError: (error) => agyRequestError(error, "agy turn failed"),
      fail: agyTurnError,
      diagnose,
      trailingOutputMs: replyQuietMs
    },
    (session) => {
      const { state } = session;
      const sessionId = () => state.sessionId;
      const stepLog = stepLogOf(sessionId);
      const settings = createAgySettings({ client, session });
      const tools = createAgyTools(servers);
      const agents = createAgySubagents({
        root,
        sessionId,
        closed: () => state.phase === "closed",
        current: () => state.run,
        prompting: () => state.run?.at.phase === "prompting" ? state.run : void 0
      });
      const formatPrompt = (prompt) => instructed(appendViaMeta ? void 0 : options.appendSystemPrompt, prompt, commands);
      const agyContext = createAgyContext({ model: settings.model });
      const conductor = createAgyConductor({
        session,
        tools,
        agents,
        formatPrompt,
        diagnose,
        context: agyContext,
        prompts: createAgyPrompts({ client, session, stepLog, mayRetry: !isolated && !options.ephemeral }),
        isolatedCwd: isolated ? place.cwd : void 0,
        limits: {
          interruptGraceMs,
          replyQuietMs,
          inactivityTimeoutMs: options.inactivityTimeoutMs,
          commandHoldMs: options.commandHoldMs,
          abandonedCommandHoldMs: options.abandonedCommandHoldMs
        }
      });
      const startContinuation = (reason) => session.startContinuation(
        options.onContinuation,
        reason,
        (handlers2) => newRun("continuation", handlers2, tools.newRun())
      );
      const handleUpdate = createAgyUpdates({
        state,
        session,
        commands,
        settings,
        tools,
        agents,
        conductor,
        isolated,
        context: agyContext,
        startContinuation: () => startContinuation("output")
      });
      const askPermission = createAgyPermissions({
        state,
        tools,
        conductor,
        isolated,
        allowAll: options.dangerouslySkipPermissions === true,
        startContinuation: () => startContinuation("permission")
      });
      const idle = () => tools.idle && !state.launchedSubagent;
      const handlers = {
        update: handleUpdate,
        askPermission,
        ending: {
          letGo(run, current) {
            if (current) conductor.stop();
            agents.forget(run);
          },
          tellRest: conductor.tellRest
        },
        takenOver: conductor.takenOver,
        shutdown: {
          stopReporting: agents.interrupt,
          async putAway({ run, byHost, detach, settingsKnown }) {
            const keep = byHost && settingsKnown && lease !== void 0 && !run && idle();
            const answered = !state.exited && await closeAcpSession(client, agent.capabilities, state.sessionId);
            if (keep && answered && idle()) {
              detach();
              await lease.release(state.sessionId);
              return;
            }
            await place.putAway(started);
          }
        }
      };
      return {
        handlers,
        state,
        settings,
        tools,
        commands,
        stepLog,
        conductor,
        isolated,
        servers,
        appendViaMeta,
        formatPrompt
      };
    }
  );
}

// src/agy/session.ts
var OPEN_TIMEOUT_MS = 6e4;
var EAGER_SERVERS_FROM = "1.5.26";
async function createAgySession(given) {
  refuseUnsupportedSessionOptions("agy", given);
  const source = sessionSource(given, () => invalidAgyOptions("a forked agy session cannot also resume"));
  const { process: kept } = given;
  if (kept) refuseOtherLaunch(kept, given);
  const options = ownOptions(kept ? { ...withoutLaunch(given), ...agyProcessLaunch(kept) } : given);
  checkAgyOptions(options);
  const { signal } = options;
  const { data, root } = agyDataPlace(options);
  let lease;
  let opening;
  return openOwnedSession({
    options,
    label: "agy",
    provider: "agy",
    source,
    registry: agySessions,
    key: (id) => agySessionKey(root, id),
    connect: async ({ cwd, executablePath }) => {
      if (kept) lease = leaseAgyProcess(kept, cwd);
      const { spawnFn, authMethod, dangerouslySkipPermissions: skipPermissions } = options;
      const started = lease?.started ?? await startAgyAcp({
        cwd,
        ...data,
        ...withoutUndefined({ executablePath, spawnFn, signal, authMethod, skipPermissions })
      });
      opening = closeOnAbort(started.client);
      return started;
    },
    onAbort: () => opening?.abort(),
    open: (started, place) => openSession({ options, source, root, started, lease, place, holdFor: (fork) => opening.holdFor(fork) }),
    removal: {
      while: "stopped",
      // A copy's records may name its source's subagents.
      remove: (sessionId, { diagnose }) => source.kind === "fork" ? removeAgyConversationFiles(root, sessionId) : removeAgySessionFiles(root, sessionId, diagnose)
    }
  });
}
async function openSession(context) {
  const runtime = await createAgyRuntime(context);
  await openConversation(context, runtime);
  return agySession(context, runtime);
}
async function openConversation(context, runtime) {
  const {
    options,
    source,
    started: { agent },
    lease,
    place: { cwd }
  } = context;
  const { session, settings, isolated, servers, appendViaMeta } = runtime;
  const eagerServers = agyAtLeast(agent, EAGER_SERVERS_FROM) ? servers.filter((name) => options.eagerMcpServers?.includes(name)) : [];
  const antigravity = {
    ...options.appendSystemPrompt && appendViaMeta ? { systemPrompt: { append: options.appendSystemPrompt } } : {},
    ...eagerServers.length > 0 ? { eagerMcpServers: eagerServers } : {}
  };
  await session.open(
    (client) => {
      const opening = openAgySession(
        { client, agent },
        source,
        {
          cwd,
          mcpServers: acpMcpServers(options.mcpServers ?? []),
          ...Object.keys(antigravity).length > 0 ? { _meta: { antigravity } } : {}
        },
        OPEN_TIMEOUT_MS
      );
      return source.kind === "fork" ? context.holdFor(opening) : opening;
    },
    {
      snapshot({ modes, configOptions }) {
        settings.reportModes(modes);
        settings.reportOptions(configOptions);
      },
      async ready() {
        await lease?.opened(servers.filter((name) => !eagerServers.includes(name)));
        if (options.signal?.aborted) throw new AbortError();
        try {
          await settings.open({
            model: options.model,
            effort: options.effort,
            mode: isolated ? "default" : options.mode
          });
        } catch (error) {
          throw agyRequestError(error, "agy could not apply the session's settings");
        }
      }
    }
  );
}
function agySession({ options, place: { cwd }, started: { agent } }, runtime) {
  const { session, settings, tools, commands, stepLog, conductor, isolated, formatPrompt } = runtime;
  const { handle, compaction } = createAcpHandle({
    provider: "agy",
    label: "agy",
    isolated,
    session,
    cwd,
    hostCwd: options.cwd,
    commands,
    newRun: (kind, turn) => newRun(kind, turn, tools.newRun()),
    settings: settings.startTurn,
    prompt: ({ prompt }) => ({
      text: formatPrompt(prompt),
      capabilities: agent.capabilities,
      fail: agyTurnError
    }),
    send: conductor.begin
  });
  return Object.assign(handle, {
    outcomeSource: stepLog.available ? "steps-db" : "stop-reason",
    compact: compaction((instructions, own) => {
      if (commands.listed && !commands.has("compact")) throw session.noCompactCommand();
      return { ...own, prompt: `/compact ${instructions}`.trimEnd() };
    }),
    async steer({ prompt }) {
      const run = steerableRun(session, "agy", ({ at }) => at.phase === "prompting" && !at.prompt.release);
      return conductor.steer(run, [{ type: "text", text: prompt }]);
    }
  });
}

// src/agy/one-shot.ts
async function runAgy(opts) {
  return runOnOwnSession("agy", opts, createAgySession);
}

// src/opencode/config.ts
import { readFileSync } from "node:fs";
import { resolve as resolve11 } from "node:path";
var OPENCODE_MAJOR = 2;
var OPENCODE_PERMISSION_MODES = ["manual", "acceptEdits", "plan", "bypassPermissions"];
var rule = (action, effect, resource = "*") => ({ action, resource, effect });
var policy = (resource, effect, action = "tool.use") => ({
  action,
  resource,
  effect
});
var NO_QUESTION_TOOL = rule("question", "deny");
var READS = [
  rule("read", "allow"),
  rule("glob", "allow"),
  rule("grep", "allow"),
  rule("skill", "allow"),
  rule("read", "ask", "*.env"),
  rule("read", "ask", "*.env.*"),
  rule("read", "allow", "*.env.example")
];
var READ_ONLY_ACTIONS = ["read", "glob", "grep", "webfetch", "websearch", "skill", "subagent", "external_directory"];
function readOnlyPolicies(subagents) {
  return [
    policy("*", "deny"),
    ...READ_ONLY_ACTIONS.filter((action) => subagents || action !== "subagent").map(
      (action) => policy(`${action}:*`, "allow")
    )
  ];
}
function preset(input) {
  const plain = { config: {}, disableProjectConfig: false, answerOnce: false };
  if (input.role === "isolated") {
    return {
      config: { policies: [policy("*", "deny"), policy("*", "deny", "mcp.use"), policy("*", "deny", "plugin.use")] },
      disableProjectConfig: true,
      answerOnce: false
    };
  }
  if (input.role === "side-fork") {
    return {
      config: { policies: readOnlyPolicies(false) },
      disableProjectConfig: true,
      mode: "plan",
      answerOnce: false
    };
  }
  if (input.permissionMode === void 0) return plain;
  switch (input.permissionMode) {
    case "manual":
      return { ...plain, config: { permissions: [rule("*", "ask"), ...READS, rule("external_directory", "ask")] } };
    case "acceptEdits":
      return {
        ...plain,
        config: { permissions: [rule("*", "ask"), ...READS, rule("edit", "allow"), rule("external_directory", "ask")] }
      };
    case "bypassPermissions":
      return { config: { permissions: [rule("*", "allow")] }, disableProjectConfig: false, answerOnce: true };
    case "plan":
      return {
        config: { policies: readOnlyPolicies(true) },
        disableProjectConfig: true,
        mode: "plan",
        answerOnce: false
      };
  }
}
var APPENDED_ARRAYS = /* @__PURE__ */ new Set(["permissions", "policies"]);
function mergeOpencodeConfig(base, extra) {
  const merged = { ...base };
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
function opencodeLaunch(input) {
  const chosen = preset(input);
  const host = input.role === "isolated" ? void 0 : input.config;
  const config = !host ? chosen.config : input.role === "side-fork" ? mergeOpencodeConfig(host, chosen.config) : mergeOpencodeConfig(chosen.config, host);
  const asks2 = input.role === "side-fork" || input.role === "session" && input.permissionMode !== void 0;
  return { ...chosen, config: asks2 ? mergeOpencodeConfig(config, { permissions: [NO_QUESTION_TOOL] }) : config };
}
function stringEnd(text, start) {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}
function parseJsonc(text) {
  const kept = [];
  let comma;
  let last;
  for (let i = 0; i < text.length; ) {
    if (text.startsWith("//", i)) {
      const end2 = text.indexOf("\n", i);
      i = end2 < 0 ? text.length : end2;
      continue;
    }
    if (text.startsWith("/*", i)) {
      const end2 = text.indexOf("*/", i + 2);
      if (end2 < 0) throw new SyntaxError("OpenCode config has a comment that never closes");
      kept.push(" ");
      i = end2 + 2;
      continue;
    }
    const char = text[i];
    if (/\S/.test(char)) {
      if (comma !== void 0 && (char === "}" || char === "]")) kept[comma] = "";
      comma = char === "," && last !== void 0 && !"{[,:".includes(last) ? kept.length : void 0;
      last = char;
    }
    const end = char === '"' ? stringEnd(text, i) : i + 1;
    kept.push(text.slice(i, end));
    i = end;
  }
  return JSON.parse(kept.join(""));
}
var configError = (message) => new OpencodeTurnError(message, { kind: "invalid_request", code: "invalid_config" });
function configObject(text, source) {
  let parsed;
  try {
    parsed = parseJsonc(text);
  } catch {
    throw configError(`OpenCode config from ${source} is not valid JSONC`);
  }
  if (!isRecord(parsed)) throw configError(`OpenCode config from ${source} is not a JSON object.`);
  return parsed;
}
var CONFIG_VARS = [
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_PROJECT_DISABLE",
  "OPENCODE_DISABLE_PROJECT_CONFIG"
];
function opencodeChildEnv(base, launch, { cwd, platform = process.platform }) {
  const env = childEnv("opencode", base, platform);
  for (const name of CONFIG_VARS) {
    const value = envValue(env, name, platform);
    removeEnv(env, name, platform);
    if (value !== void 0) env[name] = value;
  }
  let host = {};
  if (launch.disableProjectConfig && env.OPENCODE_CONFIG) {
    const file = resolve11(cwd, env.OPENCODE_CONFIG);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      throw configError(`Cannot read the OpenCode config in OPENCODE_CONFIG (${file}): ${errorMessage(error)}`);
    }
    host = configObject(text, `OPENCODE_CONFIG (${file})`);
    delete env.OPENCODE_CONFIG;
  }
  const adds = Object.keys(launch.config).length > 0 || Object.keys(host).length > 0;
  if (adds && env.OPENCODE_CONFIG_CONTENT) {
    host = mergeOpencodeConfig(host, configObject(env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT"));
  }
  if (adds) env.OPENCODE_CONFIG_CONTENT = JSON.stringify(mergeOpencodeConfig(host, launch.config));
  if (launch.disableProjectConfig) {
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
  }
  return env;
}

// src/opencode/client.ts
var INITIALIZE_TIMEOUT_MS2 = 6e4;
var CHILD_SESSION_UPDATES = "opencode/child-session-updates";
var QUOTA_EXHAUSTED2 = -32003;
function opencodeRequestError(error, fallback, now = Date.now()) {
  return acpRequestError(error, {
    fallback,
    create: opencodeTurnError,
    read({ code, data }) {
      const { status: status2, retryAfterMs } = isRecord(data) ? data : {};
      return {
        kind: code === QUOTA_EXHAUSTED2 ? "usage_limit" : void 0,
        status: optionalNumber(status2),
        resetAt: typeof retryAfterMs === "number" && retryAfterMs > 0 ? isoTime(now + retryAfterMs) : void 0
      };
    }
  });
}
var opencodeTurnError = (message, options) => new OpencodeTurnError(message, options);
async function startOpencodeAcp(options) {
  return connectAcp({
    cli: "opencode",
    label: "opencode acp",
    command: options.executablePath || "opencode",
    args: ["acp"],
    cwd: options.cwd,
    env: options.env,
    spawnFn: options.spawnFn,
    signal: options.signal,
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { compaction: {} },
      _meta: { [CHILD_SESSION_UPDATES]: true }
    },
    initializeTimeoutMs: INITIALIZE_TIMEOUT_MS2,
    timedOut: (step) => new OpencodeTurnError(`opencode acp ${step} timed out`, { code: "timeout" }),
    toError: (error) => opencodeRequestError(error, "opencode acp failed to start"),
    handshake: (initialized) => {
      const { version: version2 } = acpAgentInfo(initialized);
      if (parseVersion(version2 ?? "")?.major !== OPENCODE_MAJOR) {
        throw new OpencodeTurnError(
          `OpenCode ${version2 ?? "of an unknown version"} is not supported: this library needs OpenCode 2.x (npm install -g @opencode/cli)`,
          { kind: "unsupported", code: "unsupported_version" }
        );
      }
      const meta = isRecord(initialized._meta) ? initialized._meta : {};
      return {
        ...version2 ? { version: version2 } : {},
        capabilities: acpCapabilities(initialized),
        steering: isRecord(meta.steering) && meta.steering.supported === true
      };
    }
  });
}
function openOpencodeConversation(client, agent, source, params, timeoutMs) {
  return openAcpSession(client, {
    source,
    label: "OpenCode",
    capabilities: agent.capabilities,
    params,
    timeoutMs,
    resumeMethod: "session/resume",
    fail: opencodeTurnError,
    toError: (error) => opencodeRequestError(
      error,
      source.kind === "fork" ? "OpenCode could not fork the session" : "OpenCode could not open the session"
    )
  });
}

// src/opencode/registry.ts
var opencodeSessions = createSessionRegistry(busyError("opencode", "OpenCode session"));
function opencodeSessionKey(sessionId, env = process.env, platform = process.platform) {
  return sessionKey(sessionId, [dataFolder(env, "XDG_DATA_HOME", [".local", "share"], platform)]);
}

// src/opencode/account.ts
function opencodeAccount({ env: base, cwd: from, launch, spawnFn }) {
  const env = opencodeChildEnv(base, launch, { cwd: from });
  const start = ({ cwd, executablePath }, signal) => startOpencodeAcp({ cwd, env, ...withoutUndefined({ signal, executablePath, spawnFn }) });
  const removesWhile = "running";
  return {
    registry: opencodeSessions,
    key: (sessionId) => opencodeSessionKey(sessionId, env),
    start,
    /** OpenCode deletes a session itself, so it has to run. */
    removesWhile,
    /** Delete a session that this process made. */
    remove: ({ client, place, ...session }) => removeOpencodeSession({ ...session, ...withoutUndefined({ client }), start: (signal) => start(place, signal) })
  };
}
var CLEANUP_TIMEOUT_MS = 1e4;
async function removeOpencodeSession({
  sessionId,
  client,
  start,
  onDiagnostic
}) {
  const note3 = (message) => safeCallback(() => onDiagnostic?.(message));
  const remove = async (through) => {
    try {
      await through.request("session/delete", { sessionId }, CLEANUP_TIMEOUT_MS);
    } catch (error) {
      if (!(error instanceof JsonRpcError)) return false;
      note3(`OpenCode did not delete session ${sessionId}: ${errorMessage(error)}`);
    }
    return true;
  };
  if (client && await remove(client)) return;
  const deadline = startDeadline(CLEANUP_TIMEOUT_MS);
  try {
    const fresh = await start(deadline.signal);
    if (!await remove(fresh.client)) note3(`Could not reach OpenCode to delete session ${sessionId}`);
    await fresh.stop();
  } catch (error) {
    note3(`Could not delete OpenCode session ${sessionId}: ${errorMessage(error)}`);
  } finally {
    deadline.dispose();
  }
}

// src/opencode/options.ts
var invalidOpencodeOptions = (message, code) => invalidOptions("opencode", message, code);
function checkOpencodeOptions(options) {
  checkAcpOptions(options, {
    label: "OpenCode",
    invalid: invalidOpencodeOptions,
    timers: ["interruptGraceMs", "replyQuietMs", "subagentHoldMs"],
    isolatedRefuses: [
      [options.permissionMode !== void 0, "set a permission mode"],
      [options.config !== void 0, "take config"]
    ]
  });
  const { permissionMode } = options;
  if (permissionMode !== void 0 && !OPENCODE_PERMISSION_MODES.includes(permissionMode)) {
    throw invalidOpencodeOptions(
      `OpenCode permission mode "${String(permissionMode)}" is not one of ${OPENCODE_PERMISSION_MODES.join(", ")}`,
      "mode_unavailable"
    );
  }
  const servers = options.mcpServers ?? [];
  if (servers.some((server) => server.type === "sse")) {
    throw invalidOpencodeOptions("OpenCode takes stdio and http MCP servers, not sse", "mcp_sse_unsupported");
  }
}

// src/opencode/children.ts
var DEFERRED_LIMITS = { maxEntries: 1e3, maxSize: 16 * 1024 * 1024 };
var CHILD_SESSION_META = "opencode/child-session";
function childMeta(value) {
  const meta = isRecord(value._meta) ? value._meta[CHILD_SESSION_META] : void 0;
  return isRecord(meta) ? meta : void 0;
}
var callKey = (owner, id) => JSON.stringify([owner, id]);
var running = (child) => child.assigned || !isTerminalAgentStatus(child.info.status);
function createOpencodeChildren(options) {
  const children = /* @__PURE__ */ new Map();
  const waiting = /* @__PURE__ */ new Map();
  const named = /* @__PURE__ */ new Map();
  const launches = /* @__PURE__ */ new Map();
  let begun = 0;
  const launchOf2 = (owner, callId) => launches.get(callKey(owner, callId)) ?? { details: {}, followUp: false, since: begun };
  const noteLaunch = (owner, callId, known2) => {
    launches.set(callKey(owner, callId), { ...launchOf2(owner, callId), ...known2 });
  };
  const emit = (child) => options.emit({ ...child.info });
  const confirm = (child) => {
    if (child.confirmed) return void 0;
    child.confirmed = true;
    return { child, updates: child.deferred.takeAll() };
  };
  const stopAwaiting = (owner, callId) => {
    const queue = waiting.get(owner);
    const index = queue?.indexOf(callId) ?? -1;
    if (queue && index >= 0) queue.splice(index, 1);
  };
  const unreported = () => [...named.keys()].filter((id) => !children.has(id));
  const create = (id, params) => {
    const parentSessionId = typeof params.parentSessionId === "string" ? params.parentSessionId : options.sessionId();
    const launch = named.get(id);
    const queue = waiting.get(parentSessionId) ?? [];
    const guessing = [...children.values()].some(
      (other) => !other.confirmed && other.parentSessionId === parentSessionId
    );
    const onlyCandidate = queue.length === 1 && !guessing;
    const callId = launch?.callId ?? queue.shift();
    if (launch) {
      stopAwaiting(parentSessionId, launch.callId);
      named.delete(id);
    }
    const details2 = launch?.details ?? (callId ? launchOf2(parentSessionId, callId).details : {});
    const now = Date.now();
    return {
      parentSessionId,
      confirmed: launch !== void 0 || onlyCandidate || callId === void 0,
      deferred: createBacklog(DEFERRED_LIMITS),
      assigned: false,
      begun: ++begun,
      info: {
        id,
        provider: "opencode",
        ...callId ? { parentToolCallId: callId } : {},
        ...details2,
        ...typeof params.title === "string" ? { description: params.title } : {},
        status: "pending",
        startedAt: now,
        updatedAt: now
      }
    };
  };
  return {
    get: (sessionId) => children.get(sessionId),
    active: () => [...children.values()].some(running) || unreported().length > 0,
    describeActive() {
      const reported = [...children.values()].filter(running).map((child) => `${child.info.id}(${child.assigned ? "given more work" : child.info.status})`);
      return [
        reported.length ? `active children: ${reported.join(", ")}` : "",
        unreported().length ? `unconfirmed children: ${unreported().join(", ")}` : ""
      ].filter(Boolean);
    },
    interrupt() {
      const now = Date.now();
      for (const child of children.values()) {
        if (!running(child)) continue;
        child.assigned = false;
        child.info = { ...child.info, status: "interrupted", updatedAt: now, endedAt: now };
        emit(child);
      }
    },
    awaitChild(owner, callId) {
      waiting.set(owner, [...waiting.get(owner) ?? [], callId]);
    },
    describeLaunch: (owner, callId, details2) => noteLaunch(owner, callId, { details: details2 }),
    followsUp(owner, callId) {
      noteLaunch(owner, callId, { followUp: true });
      stopAwaiting(owner, callId);
    },
    assigned(owner, callId, childId) {
      const child = children.get(childId);
      if (child && !running(child) && child.begun <= launchOf2(owner, callId).since) child.assigned = true;
    },
    launchFailed(owner, callId) {
      stopAwaiting(owner, callId);
      for (const child of children.values()) {
        if (child.confirmed || child.parentSessionId !== owner || child.info.parentToolCallId !== callId) continue;
        const { parentToolCallId: _failed, agentType: _type, ...info } = child.info;
        const next = waiting.get(owner)?.shift();
        child.info = next === void 0 ? info : { ...info, ...launchOf2(owner, next).details, parentToolCallId: next };
        emit(child);
      }
    },
    settleFor: confirm,
    name(owner, callId, childId) {
      stopAwaiting(owner, callId);
      const existing = children.get(childId);
      if (!existing) {
        named.set(childId, { callId, details: launchOf2(owner, callId).details });
        return void 0;
      }
      const guessed = existing.info.parentToolCallId;
      if (guessed !== callId) {
        existing.info = { ...existing.info, ...launchOf2(owner, callId).details, parentToolCallId: callId };
        const taken = [...children.values()].some(
          (child) => child.parentSessionId === owner && child.info.parentToolCallId === guessed
        );
        if (guessed && !taken && !launchOf2(owner, guessed).followUp) {
          waiting.set(owner, [guessed, ...waiting.get(owner) ?? []]);
        }
        emit(existing);
      }
      return confirm(existing);
    },
    reported(params) {
      const id = params.childSessionId;
      if (typeof id !== "string") return void 0;
      const known2 = children.get(id);
      if (known2) return { child: known2, isNew: false };
      const child = create(id, params);
      children.set(id, child);
      return { child, isNew: true };
    },
    setStatus(child, status2) {
      if (status2 === child.info.status && !child.assigned) return false;
      if (isTerminalAgentStatus(child.info.status) && !isTerminalAgentStatus(status2)) child.begun = ++begun;
      child.assigned = false;
      const now = Date.now();
      const { endedAt: _priorEndedAt, ...base } = child.info;
      child.info = { ...base, status: status2, updatedAt: now, ...isTerminalAgentStatus(status2) ? { endedAt: now } : {} };
      emit(child);
      return true;
    },
    endTurn() {
      const held = [...children.values()].flatMap((child) => confirm(child) ?? []);
      named.clear();
      waiting.clear();
      launches.clear();
      return held;
    }
  };
}

// src/opencode/items.ts
import { resolve as resolve12 } from "node:path";
var TOOL_NAMES2 = {
  skill: "Skill",
  shell: "Bash",
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  apply_patch: "Edit",
  patch: "Edit",
  glob: "Glob",
  grep: "Grep",
  list: "LS",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  subagent: "Agent",
  task: "Agent"
};
var TODO_TOOL = "todowrite";
var FILE_TOOLS2 = /* @__PURE__ */ new Set(["Read", "Write", "Edit"]);
function opencodeToolName(call) {
  const name = call.name ?? call.title ?? "";
  if (Object.hasOwn(TOOL_NAMES2, name)) return TOOL_NAMES2[name];
  return name || "Tool";
}
function summarize2(call, name) {
  switch (name) {
    case "Skill":
      return normalizeSummary(acpToolField(call, ["id"]));
    case "Bash":
      return normalizeSummary(acpToolField(call, ["command"]));
    case "Glob":
    case "Grep":
      return normalizeSummary(acpToolField(call, ["pattern"]));
    case "WebFetch":
      return normalizeSummary(acpToolField(call, ["url"]));
    case "WebSearch":
      return normalizeSummary(acpToolField(call, ["query"]));
    case "Agent":
      return normalizeSummary(acpToolField(call, ["description"]));
    default:
      break;
  }
  if (FILE_TOOLS2.has(name) || name === "LS") {
    return normalizeSummary(acpToolField(call, ["path", "filePath"])) ?? normalizeSummary(call.locations?.[0]?.path);
  }
  return void 0;
}
function nestedNames(value) {
  if (!Array.isArray(value)) return [];
  const names = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.tool !== "string") return [];
    const parts = item.tool.split(".");
    const name = parts.length === 2 ? mcpToolName(parts[0], parts[1]) : item.tool === "search" ? "ToolSearch" : void 0;
    if (!name) return [];
    names.push(name);
  }
  return names;
}
function metadata(call) {
  return isRecord(call.rawOutput) && isRecord(call.rawOutput.metadata) ? call.rawOutput.metadata : {};
}
function opencodeEditPaths(call, cwd, paths = /* @__PURE__ */ new Map()) {
  const files = metadata(call).files;
  const extra = [
    acpToolField(call, ["path", "filePath"]),
    ...Array.isArray(files) ? files.filter(isRecord).map((file) => file.file) : []
  ];
  for (const path of acpPaths(call, extra)) {
    const key = cwd ? resolve12(cwd, path) : path;
    if (!paths.has(key)) paths.set(key, path);
  }
  return paths;
}
function opencodeToolUse(call, knownPaths) {
  const name = opencodeToolName(call);
  if (name === "execute") {
    const names = nestedNames(metadata(call).toolCalls);
    if (names.length === 1) return { callId: call.toolCallId, name: names[0] };
    if (names.length > 1) return { callId: call.toolCallId, name: "ExecuteBatch", nestedToolNames: names };
  }
  const values = acpToolInput(call);
  const plan = name === TODO_TOOL ? todoToolUse(call.toolCallId, values) : void 0;
  if (plan) return plan;
  const paths = name === "Edit" ? knownPaths ?? [...opencodeEditPaths(call).values()] : [];
  const summary = normalizeSummary(paths[0]) ?? summarize2(call, name);
  return {
    callId: call.toolCallId,
    name,
    ...paths.length > 0 ? { filePaths: paths } : {},
    ...summary ? { summary } : {},
    ...values ? { input: values } : {}
  };
}
function opencodeToolResult(call) {
  const { exit, exitCode } = metadata(call);
  const code = [exit, exitCode].find((value) => typeof value === "number");
  return acpToolResult(call, { preferContent: true, ...code === void 0 ? {} : { exitCode: code } });
}
function opencodeBackgroundShell(call) {
  const meta = metadata(call);
  return meta.status === "running" && typeof meta.shellID === "string" ? meta.shellID : void 0;
}
function opencodeAgentStatus(status2) {
  switch (status2) {
    case "created":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "interrupted";
    default:
      return void 0;
  }
}
var LAUNCH_ANNOUNCEMENT = /^The subagent is working in the background \(sessionID: (ses_[A-Za-z0-9]+)\)/;
var SESSION_IDS = /\bsessionID: (ses_[A-Za-z0-9]+)/g;
function resultTexts(call) {
  const blocks = Array.isArray(call.content) ? call.content.filter(isRecord) : [];
  const shown = blocks.map(({ content }) => isRecord(content) ? content.text : void 0);
  const raw = isRecord(call.rawOutput) ? call.rawOutput.output : void 0;
  return [...shown, raw].filter((text) => typeof text === "string");
}
function opencodeBackgroundChildId(call) {
  const announced = resultTexts(call).map((text) => LAUNCH_ANNOUNCEMENT.exec(text)?.[1]).find((id) => id !== void 0);
  const { sessionID, status: status2 } = metadata(call);
  if (typeof sessionID !== "string" || !sessionID) return announced;
  return (status2 === void 0 ? announced === sessionID : status2 === "running") ? sessionID : void 0;
}
function opencodeChildSessionId(call, known2) {
  const background = opencodeBackgroundChildId(call);
  if (background) return background;
  const { sessionID } = metadata(call);
  if (typeof sessionID === "string" && sessionID) return known2(sessionID) ? sessionID : void 0;
  const named = new Set(
    resultTexts(call).flatMap(
      (text) => [...text.matchAll(SESSION_IDS)].flatMap(([, id]) => id && known2(id) ? [id] : [])
    )
  );
  return named.size === 1 ? [...named][0] : void 0;
}
function opencodeTargetChildSessionId(call) {
  for (const source of [call.rawInput, call.args]) {
    if (!source) continue;
    const value = source.sessionID;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return void 0;
}

// src/opencode/tools.ts
function newTurnTools() {
  return { open: /* @__PURE__ */ new Map(), refinements: createToolRefinements("execute"), backgroundShell: false };
}
function openCalls({ tools }, owner) {
  return [...tools.open.values()].flatMap(
    (known2) => known2.started && known2.owner === owner ? [known2.call.toolCallId] : []
  );
}
function note2({ tools, reported }, owner, update, cwd) {
  const { toolCallId } = update;
  if (typeof toolCallId !== "string") return void 0;
  const key = callKey(owner, toolCallId);
  if (reported.finished(key)) return void 0;
  const known2 = tools.open.get(key);
  const call = mergeAcpToolCall(known2?.call, update);
  if (!call) return void 0;
  const noted = known2 ?? { owner, started: false, call, editPaths: /* @__PURE__ */ new Map() };
  noted.call = call;
  if (opencodeToolName(call) === "Edit") opencodeEditPaths(call, cwd, noted.editPaths);
  tools.open.set(key, noted);
  return noted;
}
function mentionCall(run, owner, update, cwd) {
  const noted = note2(run, owner, update, cwd);
  if (noted) return noted;
  const call = mergeAcpToolCall(void 0, update);
  return call && { call, editPaths: opencodeToolName(call) === "Edit" ? opencodeEditPaths(call, cwd) : /* @__PURE__ */ new Map() };
}
function launchDetails(call) {
  const { description, agent } = call.rawInput ?? {};
  return {
    ...typeof description === "string" ? { description } : {},
    ...typeof agent === "string" ? { agentType: agent } : {}
  };
}
function createOpencodeTools(cwd, children) {
  const settleLaunch = (run, { owner, call, followUp }) => {
    if (call.status === "failed") {
      children.launchFailed(owner, call.toolCallId);
      return;
    }
    if (followUp && opencodeBackgroundChildId(call) === followUp) children.assigned(owner, call.toolCallId, followUp);
    const childId = opencodeChildSessionId(call, (id) => children.get(id) !== void 0);
    if (!childId || childId === followUp) return;
    const held = children.name(owner, call.toolCallId, childId);
    if (held) tools.releaseHeld(run, held);
  };
  const tools = {
    releaseHeld(run, { child, updates }) {
      const owner = child.info.id;
      for (const { toolCallId } of updates)
        if (typeof toolCallId === "string") run.tools.open.delete(callKey(owner, toolCallId));
      for (const update of updates) tools.update(run, { owner, child, update }, () => {
      });
    },
    update(run, { owner, child, update }, onFirst) {
      const { callbacks, reported, tools: turn } = run;
      const noted = note2(run, owner, update, cwd);
      if (!noted) return;
      if (child && !child.confirmed) {
        if (child.deferred.add(update)) return;
        const held = children.settleFor(child);
        if (held) tools.releaseHeld(run, held);
        tools.update(run, { owner, child, update }, onFirst);
        return;
      }
      const { call } = noted;
      const id = call.toolCallId;
      const key = callKey(owner, id);
      const over = isTerminalToolStatus(call.status);
      if (over) {
        reported.result(key);
        turn.open.delete(key);
      }
      const first = !noted.started;
      noted.started = true;
      const name = opencodeToolName(call);
      const isSubagent = name === "Agent";
      const ownership = withoutUndefined({ parentToolCallId: child?.info.parentToolCallId, agentId: child?.info.id });
      const displayUse = () => ({ ...opencodeToolUse(call, [...noted.editPaths.values()]), ...ownership });
      if (isSubagent) {
        children.describeLaunch(owner, id, launchDetails(call));
        const target = opencodeTargetChildSessionId(call);
        if (target) {
          noted.followUp = target;
          children.followsUp(owner, id);
        }
      }
      if (first) {
        onFirst();
        if (isSubagent && call.status !== "failed" && !noted.followUp) children.awaitChild(owner, id);
      }
      if (call.status !== void 0 && call.status !== "pending" && reported.use(key)) {
        const use = turn.refinements.report(key, displayUse(), over);
        callbacks.onToolUse?.(use);
      }
      if (!over) return;
      if (!child && opencodeBackgroundShell(call)) turn.backgroundShell = true;
      if (isSubagent) settleLaunch(run, noted);
      const info = opencodeToolResult(call);
      const refinedUse = turn.refinements.refined(key, displayUse);
      if (info) callbacks.onToolResult?.({ ...info, ...ownership, ...withoutUndefined({ refinedUse }) });
    }
  };
  return tools;
}

// src/opencode/run.ts
function newRun2(kind, callbacks) {
  return createAcpRun(kind, callbacks, {
    tools: newTurnTools(),
    permissionCancels: /* @__PURE__ */ new Map(),
    rejectedPermission: false,
    compacted: false,
    compactions: /* @__PURE__ */ new Map()
  });
}

// src/opencode/standing.ts
var STEPS3 = {
  answered(turn) {
    if (turn.kind === "turn" && turn.agents) return "hold";
    return turn.backgroundShell ? "settle-and-close" : "settle";
  },
  failed: (turn) => turn.awaiting !== void 0 || turn.agents || turn.backgroundShell ? "settle-and-close" : "settle",
  heard(turn) {
    if (turn.asking) return "host";
    if (turn.agents || turn.tools) return "work";
    return turn.replied ? "reply-end" : "reply";
  },
  silent: (turn) => turn.awaiting === "work" ? "time-out" : "settle-and-close"
};
var nextStep3 = (occasion, turn) => STEPS3[occasion](turn);

// src/opencode/endings.ts
var FIRST_REPLY_MS = 6e4;
function holdTimeoutMessage(ms) {
  const minutes = ms / 6e4;
  const wait = Number.isInteger(minutes) && minutes >= 1 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${ms}ms`;
  return `OpenCode stopped waiting for its subagents after ${wait} with no activity`;
}
function createOpencodeEndings(options) {
  const {
    state,
    session: { finish, retire },
    tools,
    children,
    replyQuietMs,
    subagentHoldMs,
    model,
    note: note3
  } = options;
  const waitMs = {
    host: void 0,
    work: subagentHoldMs,
    reply: FIRST_REPLY_MS,
    "reply-end": replyQuietMs
  };
  const standing = (target) => ({
    kind: target.kind,
    awaiting: target.hold?.awaiting,
    get agents() {
      return children.active();
    },
    get tools() {
      return openCalls(target, state.sessionId).length > 0;
    },
    asking: target.permissionCancels.size > 0,
    replied: target.hold?.replied ?? false,
    backgroundShell: target.tools.backgroundShell
  });
  const next = (occasion, target) => nextStep3(occasion, standing(target));
  const result = (target, response) => {
    const totals = target.usage || target.compacted ? void 0 : acpFinalUsage(void 0, response?.usage, model(), { addThoughtTokens: true });
    return runResult(target, state.sessionId, target.usage ?? totals);
  };
  const fail = (target, error) => {
    if (target.over) return;
    const end = next("failed", target) === "settle" ? finish : retire;
    children.interrupt();
    end(target, { error });
  };
  const timeoutHold = (target) => {
    flushText(target);
    const open = openCalls(target, state.sessionId);
    const reasons = [...children.describeActive(), ...open.length ? [`open parent tools: ${open.join(", ")}`] : []];
    children.interrupt();
    retire(target, {
      error: opencodeTurnError(holdTimeoutMessage(subagentHoldMs), {
        code: "subagent_timeout",
        ...target.lastMessage ? { text: target.lastMessage } : {}
      })
    });
    note3(`OpenCode held turn timed out (${reasons.join("; ") || "no active hold items"})`);
  };
  const promptAnswered2 = (target, response, error) => {
    if (target.over) return;
    flushText(target);
    const failure = promptFailure(
      target,
      { response, error },
      {
        label: "OpenCode",
        create: opencodeTurnError,
        toError: (given) => opencodeRequestError(given, "OpenCode prompt failed"),
        // OpenCode stops the turn when a permission is rejected: the turn the
        // host declined ends as a turn, not a failure.
        endsWell: (stopReason) => stopReason === "end_turn" || stopReason === "cancelled" && target.rejectedPermission
      }
    );
    if (failure) {
      fail(target, failure);
      return;
    }
    const record = optionalRecord(response) ?? {};
    if (target.compactionFailed !== void 0 && target.kind === "compact") {
      fail(
        target,
        new OpencodeTurnError(`OpenCode did not compact the session: ${target.compactionFailed || "no reason given"}`, {
          code: "compaction_failed",
          ...withoutUndefined({ stopReason: optionalString(record.stopReason) })
        })
      );
      return;
    }
    const step = next("answered", target);
    if (step === "hold") {
      hold(target, record);
      return;
    }
    const end = step === "settle" ? finish : retire;
    end(target, { result: result(target, record) });
  };
  const hold = (target, answer) => {
    target.hold = { awaiting: "work", replied: false, clock: createClock(() => waitPassed(target, answer)) };
    heard(target);
  };
  const heard = (target, sign) => {
    const held = target.hold;
    if (!held) return;
    if (sign === "reply" || sign === "agent-ended") held.replied = sign === "reply";
    held.awaiting = next("heard", target);
    const ms = waitMs[held.awaiting];
    if (ms === void 0) held.clock.stop();
    else held.clock.start(ms);
  };
  const waitPassed = (target, answer) => {
    if (next("silent", target) === "time-out") {
      timeoutHold(target);
      return;
    }
    flushText(target);
    children.interrupt();
    retire(target, { result: result(target, answer) });
  };
  const letGo = (target, current) => {
    target.hold?.clock.stop();
    delete target.hold;
    if (!current) return;
    for (const held of children.endTurn()) tools.releaseHeld(target, held);
  };
  return { letGo, fail, promptAnswered: promptAnswered2, heard };
}

// src/opencode/permissions.ts
function createOpencodePermissions(options) {
  const { state, children, cwd, isolated, answerOnce, heard } = options;
  return async (params, request) => {
    const { sessionId: from = "", update, choices } = readPermissionRequest(params);
    const foreign = from !== state.sessionId && !children.get(from);
    const verdict = permissionVerdict({
      kind: "approval",
      foreign,
      isolated,
      stopped: state.muted,
      allowAll: answerOnce
    });
    if (verdict === "refuse") return ACP_CANCELLED;
    const named = children.get(from) ? from : optionalString(childMeta(update)?.id);
    const childId = named === state.sessionId ? void 0 : named;
    const target = outputRun(state);
    const mentioned = target && mentionCall(target, childId ?? from, update, cwd);
    if (verdict === "allow") return acpAllowedOnce(choices);
    if (!mentioned || target.stopped.aborted) return ACP_CANCELLED;
    const { call, editPaths } = mentioned;
    const use = opencodeToolUse(call, [...editPaths.values()]);
    const child = childId === void 0 ? void 0 : children.get(childId);
    const parentToolCallId = child?.confirmed ? child.info.parentToolCallId : void 0;
    const withdrawn = new AbortController();
    target.permissionCancels.set(request.id, withdrawn);
    heard(target);
    try {
      const response = await askAcpPermission({
        kind: "approval",
        toolCall: { ...use, ...withoutUndefined({ parentToolCallId, agentId: childId }) },
        paths: use.filePaths ?? acpPaths(call),
        choices,
        ...target.callbacks.onPermissionRequest ? { callback: target.callbacks.onPermissionRequest } : {},
        ended: [target.stopped, withdrawn.signal]
      });
      const { outcome } = response;
      const chosen = outcome.outcome === "selected" ? choices.find((choice) => choice.optionId === outcome.optionId) : void 0;
      if (chosen?.kind?.startsWith("reject")) target.rejectedPermission = true;
      return response;
    } finally {
      if (target.permissionCancels.get(request.id) === withdrawn) target.permissionCancels.delete(request.id);
      heard(target);
    }
  };
}

// src/opencode/settings.ts
function createOpencodeSettings(session, settings) {
  const held = () => ({
    mode: settings.current("mode"),
    model: settings.current("model"),
    effort: settings.current("thought_level")
  });
  const change = async (name, category, value) => {
    if (value === settings.current(category)) return;
    assertOffered(invalidOpencodeOptions, name, value, settings.offered(category));
    await settings.change(category, value);
  };
  return session.keepSettings({
    // A mode can bring its own model, and a model its own efforts. What was in
    // force goes back though the change didn't name it: a model switch can
    // reset the effort.
    settings: [
      { name: "mode", grants: "mode", send: (value) => change("mode", "mode", value) },
      { name: "model", send: (value) => change("model", "model", value) },
      { name: "effort", send: (value) => change("effort", "thought_level", value) },
      {
        name: "inheritedEffort",
        send: async (value) => settings.offered("thought_level").includes(value) && settings.change("thought_level", value)
      }
    ],
    held,
    forTurn(own, ofSession) {
      const mode = own.mode ?? ofSession.mode;
      const model = own.model ?? ofSession.model;
      const effort = own.effort ?? ofSession.effort;
      if (!unlessInForce({ mode, model, effort }, held())) return void 0;
      return {
        mode,
        model,
        ...own.effort === void 0 ? { inheritedEffort: ofSession.effort } : { effort: own.effort }
      };
    }
  });
}

// src/opencode/updates.ts
var COMPACTION_UPDATES = /* @__PURE__ */ new Set(["compaction_update", "compaction_summary_chunk"]);
function createOpencodeUpdates(options) {
  const { state, settings, commands, tools, children, session, isolated, heard } = options;
  function handleTool(target, update, child) {
    tools.update(target, { owner: child?.info.id ?? state.sessionId, child, update }, () => {
      if (!child) flushText(target);
    });
  }
  const handleCompaction = (target, update) => {
    const id = optionalString(update.compactionId) ?? "";
    const trigger = target.kind === "compact" ? "manual" : "auto";
    if (update.status === "in_progress") {
      if (target.compactions.has(id)) return true;
      target.compactions.set(id, "started");
      target.callbacks.onCompactionStart?.({ trigger });
      return true;
    }
    if (update.status !== "completed" && update.status !== "failed" || target.compactions.get(id) === "over")
      return false;
    target.compactions.set(id, "over");
    if (update.status === "completed") {
      const preTokens = target.usage?.contextTokens;
      target.compacted = true;
      delete target.usage;
      forgetUsage(target);
      target.callbacks.onCompaction?.({ trigger, ...withoutUndefined({ preTokens }) });
      return true;
    }
    const reason = optionalString(update.error) ?? optionalString(update.message);
    if (target.kind === "compact") target.compactionFailed = reason ?? "";
    target.callbacks.onCompactionFailed?.({ trigger, ...reason ? { error: reason } : {} });
    return true;
  };
  const report = createAcpOutput({
    forbidsTool: () => isolated,
    refuseTool: session.refuseTool,
    tool: (target, _id, fields3) => handleTool(target, fields3)
  });
  const handleUpdate = (target, update, fields3) => {
    const meta = childMeta(fields3);
    if (meta) {
      return handleChildUpdate(target, {
        childSessionId: meta.id,
        parentSessionId: meta.parentID,
        title: meta.title,
        type: "update",
        update: fields3
      });
    }
    switch (update.kind) {
      case "settings":
        settings.report(update.configOptions);
        return void 0;
      case "commands":
        commands.report(update.availableCommands);
        return void 0;
      case "context": {
        if (!target) return void 0;
        const usage = acpUsage(update.context, settings.current("model"));
        target.usage = usage;
        reportUsage(target, usage);
        return "work";
      }
      case "other":
        if (!target || !COMPACTION_UPDATES.has(update.name)) return void 0;
        return update.name !== "compaction_update" || handleCompaction(target, fields3) ? "work" : void 0;
      case "text":
      case "thought":
      case "tool":
      case "plan":
        return handleOutput(target, update);
      default:
        return update;
    }
  };
  const handleOutput = (target, output) => {
    if (target) {
      report(target, output);
      return "reply";
    }
    if (!state.muted && state.phase === "open") {
      session.requestClose(
        new OpencodeTurnError("OpenCode sent output with no turn open", { code: "unexpected_output" })
      );
    }
    return void 0;
  };
  const handleChildUpdate = (target, params) => {
    if (!target) return void 0;
    if (isolated) {
      session.refuseTool();
      return void 0;
    }
    const reported = children.reported(params);
    if (!reported) return void 0;
    const { child, isNew } = reported;
    if (params.type === "status") {
      const status2 = opencodeAgentStatus(optionalString(params.status) ?? "");
      if (!status2) return void 0;
      if (!children.setStatus(child, status2)) return isNew ? "work" : void 0;
      return isTerminalAgentStatus(status2) ? "agent-ended" : "work";
    }
    const update = readAcpUpdate(state.sessionId, optionalRecord(params.update) ?? {});
    const atWork = acpOutput(update) !== void 0 || update.kind === "context" || update.kind === "other" && COMPACTION_UPDATES.has(update.name);
    if (update.kind === "tool") handleTool(target, update.fields, child);
    return atWork || isNew ? "work" : void 0;
  };
  const takeIn = (handle) => {
    const target = outputRun(state);
    const sign = handle(target);
    if (target && sign) heard(target, sign);
  };
  return {
    update: (update, fields3) => takeIn((target) => handleUpdate(target, update, fields3)),
    childUpdate: (params) => takeIn((target) => handleChildUpdate(target, params))
  };
}

// src/opencode/runtime.ts
var OPENCODE_INTERRUPT_GRACE_MS = 15e3;
var OPENCODE_REPLY_QUIET_MS = 3e3;
var OPENCODE_SUBAGENT_HOLD_MS = 10 * 6e4;
var CHILD_UPDATE = "opencode/session/child_update";
function createOpencodeRuntime(context) {
  const { options, source, started, launch, place } = context;
  const { cwd, conversation, diagnose: note3 } = place;
  const { client, agent } = started;
  const isolated = options.isolated === true;
  const can = (name) => hasCapability(agent.capabilities, "sessionCapabilities", name);
  if (conversation.throwaway && !can("delete")) {
    throw new OpencodeTurnError(
      "This OpenCode cannot delete sessions, so it cannot run an isolated, ephemeral or forked session",
      {
        kind: "unsupported",
        code: "delete_unsupported"
      }
    );
  }
  const commands = createAcpCommands();
  return createAcpSession(
    {
      provider: "opencode",
      label: "OpenCode",
      client,
      source,
      own: {},
      conversation,
      interruptGraceMs: options.interruptGraceMs ?? OPENCODE_INTERRUPT_GRACE_MS,
      toError: (error) => opencodeRequestError(error, "OpenCode turn failed"),
      fail: opencodeTurnError,
      diagnose: note3
    },
    (session) => {
      const { state } = session;
      const sessionId = () => state.sessionId;
      const acpSettings = createAcpSettings(client, sessionId);
      const children = createOpencodeChildren({
        sessionId,
        emit(info) {
          const target = state.run;
          if (target) target.callbacks.onBackgroundAgentUpdate?.(info);
        }
      });
      const tools = createOpencodeTools(cwd, children);
      const settings = createOpencodeSettings(session, acpSettings);
      const endings = createOpencodeEndings({
        state,
        session,
        tools,
        children,
        note: note3,
        replyQuietMs: options.replyQuietMs ?? OPENCODE_REPLY_QUIET_MS,
        subagentHoldMs: options.subagentHoldMs ?? OPENCODE_SUBAGENT_HOLD_MS,
        model: () => acpSettings.current("model")
      });
      const updates = createOpencodeUpdates({
        state,
        settings: acpSettings,
        commands,
        tools,
        children,
        session,
        isolated,
        heard: endings.heard
      });
      const askPermission = createOpencodePermissions({
        state,
        children,
        cwd,
        isolated,
        answerOnce: launch.answerOnce,
        heard: endings.heard
      });
      const handlers = {
        update: updates.update,
        notification(method, params) {
          if (method === "$/cancel_request") {
            const { requestId } = params;
            if (typeof requestId === "number" || typeof requestId === "string")
              state.run?.permissionCancels.get(requestId)?.abort();
          } else if (method === CHILD_UPDATE && params.rootSessionId === state.sessionId) {
            updates.childUpdate(params);
          }
        },
        askPermission,
        fail: endings.fail,
        ending: { letGo: endings.letGo },
        shutdown: {
          stopReporting: children.interrupt,
          async putAway() {
            if (!conversation.throwaway && !state.exited)
              await closeAcpSession(client, agent.capabilities, state.sessionId);
            await place.putAway(started);
          }
        }
      };
      return { handlers, state, settings, acpSettings, commands, endings };
    }
  );
}

// src/opencode/session.ts
var OPEN_TIMEOUT_MS2 = 6e4;
async function createOpencodeSession(given) {
  refuseUnsupportedSessionOptions("opencode", given);
  const options = ownOptions(given);
  checkOpencodeOptions(options);
  const source = sessionSource(
    options,
    () => invalidOpencodeOptions("An OpenCode session cannot both resume and fork a session")
  );
  const launch = opencodeLaunch({
    role: options.isolated ? "isolated" : source.kind === "fork" ? "side-fork" : "session",
    ...options.permissionMode ? { permissionMode: options.permissionMode } : {},
    ...options.config ? { config: copyPlain("opencode", "config", options.config) } : {}
  });
  const account = opencodeAccount({ env: options.env, cwd: options.cwd, launch, spawnFn: options.spawnFn });
  return openOwnedSession({
    options,
    label: "OpenCode",
    provider: "opencode",
    source,
    registry: account.registry,
    key: account.key,
    connect: (place) => account.start(place, options.signal),
    open: (started, place) => openSession2({ options, source, started, launch, place }),
    removal: {
      while: account.removesWhile,
      remove: (sessionId, place, client) => account.remove({ sessionId, client, place, onDiagnostic: place.diagnose })
    }
  });
}
async function openSession2(context) {
  const runtime = createOpencodeRuntime(context);
  await openConversation2(context, runtime);
  return opencodeSession(context, runtime);
}
async function openConversation2(context, runtime) {
  const {
    options,
    source,
    started: { agent },
    launch,
    place: { cwd }
  } = context;
  const { session, settings, acpSettings } = runtime;
  await session.open(
    (client) => openOpencodeConversation(
      client,
      agent,
      source,
      { cwd, mcpServers: acpMcpServers(options.mcpServers ?? []) },
      OPEN_TIMEOUT_MS2
    ),
    {
      snapshot: ({ configOptions }) => acpSettings.report(configOptions),
      ready: async () => {
        try {
          await settings.open({ model: options.model, effort: options.effort, mode: options.mode ?? launch.mode });
        } catch (error) {
          throw opencodeRequestError(error, "OpenCode could not apply the session's settings");
        }
      }
    }
  );
}
function opencodeSession(context, runtime) {
  const {
    options,
    started: { client, agent },
    place: { cwd }
  } = context;
  const { state, session, settings, commands, endings } = runtime;
  const { handle, compaction } = createAcpHandle({
    provider: "opencode",
    label: "OpenCode",
    isolated: options.isolated === true,
    session,
    cwd,
    hostCwd: options.cwd,
    commands,
    newRun: newRun2,
    settings: settings.startTurn,
    prompt: ({ prompt }) => ({
      text: instructed(options.appendSystemPrompt, prompt, commands),
      capabilities: agent.capabilities,
      fail: opencodeTurnError
    }),
    send: (run, prompt) => session.sendPrompt(run, prompt, (response, error) => endings.promptAnswered(run, response, error))
  });
  return Object.assign(handle, {
    // A host that drives every provider alike can pass what the type leaves out.
    compact: compaction((instructions, own) => {
      if (instructions) throw invalidOpencodeOptions("OpenCode compacts without instructions");
      return { ...own, prompt: "/compact" };
    }),
    async steer({ prompt }) {
      if (!agent.steering) throw new SteerRejectedError("This OpenCode takes no steering");
      steerableRun(session, "OpenCode", (run) => run.outstanding > 0);
      let response;
      try {
        response = await client.request("_session/steering", {
          sessionId: state.sessionId,
          prompt: [{ type: "text", text: prompt }]
        });
      } catch (error) {
        if (error instanceof JsonRpcError) throw new SteerRejectedError(errorMessage(error));
        throw new SteerOutcomeUnknownError(`OpenCode never answered the steer: ${errorMessage(error)}`, {
          cause: error
        });
      }
      const answer = isRecord(response) ? response : {};
      if (answer.outcome !== "injected") {
        throw new SteerRejectedError(
          `OpenCode did not take the steer: ${optionalString(answer.reason) ?? String(answer.outcome)}`
        );
      }
    }
  });
}

// src/opencode/one-shot.ts
async function runOpencode(opts) {
  return runOnOwnSession("opencode", opts, createOpencodeSession);
}

// src/acp/short-lived.ts
async function onShortLivedAgent(options) {
  const { provider, limits, reserve, connect, onAbort, use, abandon } = options;
  let release;
  try {
    const {
      opened: { connection, answer }
    } = await openWithin(provider, limits, async (stop) => {
      release = await reserve?.(stop);
      const folder = await sessionFolder(options.cwd, void 0);
      return openOnConnection({
        signal: stop,
        folder,
        outlivesAbort: true,
        connect: (cwd) => connect(cwd, stop),
        open: async (connection2) => ({ connection: connection2, answer: await use(connection2, folder.cwd, stop) }),
        ...onAbort ? { onAbort } : {},
        ...abandon ? { abandon } : {}
      });
    });
    await connection.stop();
    return answer;
  } finally {
    release?.();
  }
}

// src/agy/fork.ts
var FORK_TIMEOUT_MS = 6e4;
async function forkAgySession(sessionId, options) {
  assertAgyId(sessionId);
  const { signal, timeoutMs = FORK_TIMEOUT_MS, cwd, executablePath, spawnFn, ...place } = ownOptions(options);
  const { data } = agyDataPlace(place);
  let copy;
  let opening;
  return onShortLivedAgent({
    provider: "agy",
    limits: { timeoutMs, ...withoutUndefined({ signal }) },
    cwd,
    async connect(folder, stop) {
      const connection = await startAgyAcp({
        cwd: folder,
        signal: stop,
        ...data,
        ...withoutUndefined({ executablePath, spawnFn })
      });
      opening = closeOnAbort(connection.client);
      return connection;
    },
    onAbort: () => opening?.abort(),
    async use(connection, folder, stop) {
      const fork = openAgySession(connection, { kind: "fork", sessionId }, { cwd: folder, mcpServers: [] }, null);
      ({ sessionId: copy } = await (opening?.holdFor(fork) ?? fork));
      if (stop.aborted) throw new AbortError();
      await closeAcpSession(connection.client, connection.agent.capabilities, copy);
      return copy;
    },
    async abandon(connection) {
      await connection.stop();
      if (copy) await deleteAgySession(copy, data).catch(() => {
      });
    }
  });
}
async function deleteAgySession(sessionId, options = {}) {
  assertAgyId(sessionId);
  const { root } = agyDataPlace(options);
  const release = await agySessions.reserve(agySessionKey(root, sessionId), "delete", options.signal);
  try {
    if (options.signal?.aborted) throw new AbortError();
    await removeAgyConversationFiles(root, sessionId);
  } catch (error) {
    if (error instanceof AbortError) throw error;
    throw new AgyTurnError(`Could not delete all of agy session ${sessionId}: ${errorMessage(error)}`, {
      code: "delete_failed",
      cause: error
    });
  } finally {
    release();
  }
}
function assertAgyId(sessionId) {
  if (!isAgyId(sessionId))
    throw new AgyTurnError(`"${sessionId}" is not an agy session id`, {
      kind: "invalid_request",
      code: "invalid_session_id"
    });
}

// src/opencode/fork.ts
var TIMEOUT_MS = 6e4;
function withOpencode(sessionId, options, purpose, use) {
  const { cwd, env, executablePath, spawnFn, signal, timeoutMs = TIMEOUT_MS } = ownOptions(options);
  const account = opencodeAccount({ env, cwd, launch: opencodeLaunch({ role: "session" }), spawnFn });
  return onShortLivedAgent({
    provider: "opencode",
    limits: { timeoutMs, ...withoutUndefined({ signal }) },
    cwd,
    reserve: (stop) => account.registry.reserve(account.key(sessionId), purpose, stop),
    connect: (folder, stop) => account.start({ cwd: folder, executablePath }, stop),
    use
  });
}
async function forkOpencodeSession(sessionId, options) {
  return withOpencode(sessionId, options, "copy", async ({ client, agent }, cwd) => {
    const { sessionId: id } = await openOpencodeConversation(
      client,
      agent,
      { kind: "fork", sessionId },
      { cwd, mcpServers: [] },
      null
    );
    await closeAcpSession(client, agent.capabilities, id);
    return id;
  });
}
async function deleteOpencodeSession(sessionId, options) {
  await withOpencode(sessionId, options, "delete", async ({ client, agent }) => {
    if (!hasCapability(agent.capabilities, "sessionCapabilities", "delete")) {
      throw new OpencodeTurnError("This OpenCode cannot delete sessions", {
        kind: "unsupported",
        code: "delete_unsupported"
      });
    }
    try {
      await client.request("session/delete", { sessionId }, null);
    } catch (error) {
      throw opencodeRequestError(error, "OpenCode could not delete the session");
    }
  });
}

// src/hermes/client.ts
var HERMES_MIN_VERSION = "0.23.5";
var INITIALIZE_TIMEOUT_MS3 = 9e4;
var PROFILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function hermesAcpArgs(options) {
  return [...hermesProfileArgs(options.profile), ...options.yolo ? ["--yolo"] : [], "acp"];
}
function hermesProfileArgs(profile) {
  if (profile === void 0) return [];
  if (!PROFILE.test(profile)) {
    throw new HermesTurnError(`"${profile}" is not a Hermes profile name`, {
      kind: "invalid_request",
      code: "invalid_profile"
    });
  }
  return ["-p", profile];
}
function details(error) {
  const data = error instanceof JsonRpcError ? error.data : void 0;
  return isRecord(data) && typeof data.details === "string" ? data.details : void 0;
}
var GATEWAY_START = /Gateway could not start|no local fallback|Gateway inaccessible|Gateway (?:starting|stopped|draining|restarting)/i;
var OUTCOME_UNKNOWN = /Gateway disconnected|turn outcome is unknown|unknown_execution|do not resend/i;
function hermesRequestError(error, fallback, context) {
  const { phase } = context;
  const sessionId = context.sessionId || void 0;
  const text = context.text?.trim() || void 0;
  if (error instanceof HermesTurnError) {
    return error.with(withoutUndefined({ sessionId: error.sessionId ?? sessionId, text: error.text ?? text }));
  }
  return acpRequestError(error, {
    fallback,
    create: (message, options) => new HermesTurnError(message, { ...options, ...withoutUndefined({ sessionId, text }) }),
    read(answer) {
      const reason = details(answer);
      switch (reason) {
        case "not_found":
          return {
            message: `Hermes has no session ${sessionId ?? ""}`.trim(),
            kind: "invalid_request",
            code: "session_not_found"
          };
        case "model_switch_cancelled":
          return {
            message: "Hermes did not switch the model: the switch was declined",
            kind: "invalid_request",
            code: "model_refused"
          };
        case "session_busy":
          return {
            message: `Hermes session ${sessionId ?? ""} is busy`.trim(),
            kind: "invalid_request",
            code: "session_busy"
          };
        case "admitted_turn_failed":
          return { message: text || answer.message || "Hermes turn failed", code: reason };
        default:
          break;
      }
      const message = reason || answer.message || fallback;
      const unknownOutcome = OUTCOME_UNKNOWN.test(message);
      if (unknownOutcome || GATEWAY_START.test(message)) {
        return phase === "open" ? { message, kind: "provider_error", code: "gateway_unavailable", retryable: true } : { message, kind: "provider_error", code: "turn_outcome_unknown", retryable: false };
      }
      return { message, code: jsonRpcErrorKind(answer.code) ? void 0 : reason };
    }
  });
}
async function startHermesAcp(options) {
  return connectAcp({
    cli: "hermes",
    label: "hermes acp",
    command: options.executablePath || "hermes",
    args: hermesAcpArgs(options),
    cwd: options.cwd,
    env: childEnv("hermes", options.env),
    spawnFn: options.spawnFn,
    signal: options.signal,
    // The viewer starts the gateway when none runs, and other viewers use it too.
    leavesDaemon: true,
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} }
    },
    initializeTimeoutMs: INITIALIZE_TIMEOUT_MS3,
    timedOut: (step) => new HermesTurnError(`hermes acp ${step} timed out`, { code: "timeout" }),
    toError: (error) => hermesRequestError(error, "hermes acp failed to start", { phase: "open" }),
    handshake: (initialized) => {
      if (initialized.protocolVersion !== 1) {
        throw new HermesTurnError(
          `Hermes chose ACP protocol ${String(initialized.protocolVersion)}, and this library speaks 1`,
          {
            kind: "unsupported",
            code: "unsupported_protocol"
          }
        );
      }
      const { name, version: version2 } = acpAgentInfo(initialized);
      if (name !== "hermes-agent") {
        throw new HermesTurnError(`${name ?? "This program"} is not Hermes Agent`, {
          kind: "unsupported",
          code: "unsupported_agent"
        });
      }
      if (!version2 || !versionAtLeast(version2, HERMES_MIN_VERSION)) {
        throw new HermesTurnError(
          `Hermes ${version2 ?? "of an unknown version"} is not supported: this library needs Hermes ${HERMES_MIN_VERSION} or newer (run \`hermes update\`)`,
          { kind: "unsupported", code: "unsupported_version" }
        );
      }
      return { version: version2, capabilities: acpCapabilities(initialized) };
    }
  });
}
function openHermesConversation(client, agent, source, params, timeoutMs) {
  const context = { phase: "open", ...source.kind === "new" ? {} : { sessionId: source.sessionId } };
  return openAcpSession(client, {
    source,
    label: "Hermes",
    capabilities: agent.capabilities,
    params,
    timeoutMs,
    resumeMethod: "session/load",
    canResume: agent.capabilities.loadSession === true || hasCapability(agent.capabilities, "sessionCapabilities", "resume"),
    fail: (message, options) => new HermesTurnError(message, options),
    toError: (error) => hermesRequestError(
      error,
      source.kind === "fork" ? "Hermes could not fork the session" : "Hermes could not open the session",
      context
    )
  });
}

// src/hermes/registry.ts
function hermesSessionKey({
  profile = "default",
  env = process.env,
  platform = process.platform
}, sessionId) {
  return sessionKey(sessionId, [dataFolder(env, "HERMES_HOME", [".hermes"], platform), profile]);
}
var hermesSessions = createSessionRegistry(busyError("hermes", "Hermes session"));
var SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,}$/;
var FULL_SESSION_ID = /^local-[0-9a-f]{64}$/;
function assertHermesSessionId(sessionId, { full = false } = {}) {
  if (!(full ? FULL_SESSION_ID : SESSION_ID).test(sessionId)) {
    throw new HermesTurnError(
      full ? `"${sessionId}" is not a whole Hermes session id (local-<64 hex>)` : `"${sessionId}" is not a Hermes session id`,
      { kind: "invalid_request", code: "invalid_session_id" }
    );
  }
}

// src/hermes/account.ts
function hermesAccount(given) {
  const account = { ...given, env: withAbsoluteFolder(given.env, "HERMES_HOME") };
  const { env, profile, spawnFn } = account;
  const removesWhile = "stopped";
  return {
    registry: hermesSessions,
    key: (sessionId) => hermesSessionKey({ profile, env }, sessionId),
    start: ({ cwd, ...start }) => startHermesAcp({ cwd, env, ...withoutUndefined({ ...start, profile, spawnFn }) }),
    /** Hermes refuses to delete a session its viewer still has open. */
    removesWhile,
    /** Delete a session, for a caller that already holds it. */
    remove: (sessionId, options) => deleteReserved(sessionId, { ...account, ...options })
  };
}
var HERMES_DELETE_TIMEOUT_MS = 3e4;
var DELETE_RETRY_MS = [250, 500, 1e3, 2e3];
function defaultHermesExec(executablePath = "hermes", spawnFn) {
  return (args, options) => execCli(executablePath, args, { ...options, ...withoutUndefined({ spawnFn }) });
}
async function deleteReserved(sessionId, options) {
  assertHermesSessionId(sessionId, { full: true });
  const { profile, executablePath, spawnFn, signal, timeoutMs = HERMES_DELETE_TIMEOUT_MS } = options;
  const exec = options.exec ?? defaultHermesExec(executablePath, spawnFn);
  const env = childEnv("hermes", options.env);
  const args = [...hermesProfileArgs(profile), "sessions", "delete", sessionId, "--yes"];
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) throw new AbortError();
    let result;
    try {
      result = await exec(args, { env, timeoutMs, ...withoutUndefined({ signal }) });
    } catch (error) {
      if (signal?.aborted) throw new AbortError();
      if (isTimeoutError(error)) throw runTimedOut("hermes", timeoutMs);
      if (isMissingExecutable(error)) throw new MissingCliError("hermes");
      throw new HermesTurnError(`Could not run hermes sessions delete ${sessionId}: ${errorMessage(error)}`, {
        cause: error,
        sessionId
      });
    }
    if (signal?.aborted) throw new AbortError();
    const output = `${result.stdout}
${result.stderr}`.trim();
    if (result.exitCode === 0) {
      if (output.includes(`'${sessionId}'`)) return;
      throw new HermesTurnError(`Hermes did not confirm deleting session ${sessionId}: ${output || "no output"}`, {
        sessionId
      });
    }
    if (/^No session '/m.test(output)) {
      throw new HermesTurnError(`Hermes has no session ${sessionId}`, {
        kind: "invalid_request",
        code: "session_not_found",
        sessionId
      });
    }
    const busy = /Cannot delete active session|queued or running turn|session_busy/i.test(output);
    const delay = DELETE_RETRY_MS[attempt];
    if (busy && delay !== void 0) {
      await sleep(delay, signal);
      continue;
    }
    if (busy) {
      throw new HermesTurnError(`Hermes session ${sessionId} is still active, so it was not deleted`, {
        kind: "invalid_request",
        code: "session_busy",
        sessionId
      });
    }
    throw new HermesTurnError(
      `Hermes did not delete session ${sessionId}: ${output || `exit code ${result.exitCode}`}`,
      {
        sessionId,
        exitCode: result.exitCode
      }
    );
  }
}

// src/hermes/items.ts
var TOOL_NAMES3 = {
  terminal: "Bash",
  read_file: "Read",
  search_files: "Grep",
  web_search: "WebSearch",
  web_extract: "WebFetch",
  write_file: "Write",
  patch: "Edit",
  delegate_task: "Agent"
};
var TODO_TOOL2 = "todo";
var BRIDGE = "tool_call";
var MAX_TOOL_NAME = 64;
function hermesName(value) {
  return value.replace(/[^A-Za-z0-9_]/g, "_");
}
function rawName(call) {
  const title = call.title ?? call.name ?? "";
  const colon = title.indexOf(":");
  return (colon >= 0 ? title.slice(0, colon) : title).trim().split(/\s+/)[0] ?? "";
}
function preview(call) {
  const title = call.title ?? "";
  const colon = title.indexOf(":");
  const text = colon >= 0 ? title.slice(colon + 1).trim() : "";
  return text || void 0;
}
function hermesToolName(call, servers = []) {
  let name = rawName(call);
  if (name === BRIDGE) {
    const calls = call.rawInput?.calls;
    const first = Array.isArray(calls) ? calls[0] : void 0;
    if (isRecord(first) && typeof first.name === "string" && first.name) name = first.name;
  }
  const mapped = Object.hasOwn(TOOL_NAMES3, name) ? TOOL_NAMES3[name] : void 0;
  if (mapped) return mapped;
  if (name.startsWith("mcp__editor_") && !(name.length === MAX_TOOL_NAME && /_[0-9a-f]{8}$/.test(name))) {
    for (const server of servers) {
      const prefix = `mcp__editor_${hermesName(server)}_`;
      const tool = name.startsWith(prefix) ? /^[0-9a-f]{8}__(.+)$/.exec(name.slice(prefix.length))?.[1] : void 0;
      if (tool) return mcpToolName(server, tool) ?? name;
    }
  }
  return name;
}
function isPermissionCardId(id) {
  return cardName(id) !== void 0;
}
var patchedFiles = (path) => path.split(FULL_PATH.test(path) ? /,(?=\s*(?:\/|[a-z]:[\\/]))/i : ",");
var FULL_PATH = /^\s*(?:\/|[a-z]:[\\/])/i;
function hermesPaths(call) {
  const paths = [];
  if (Array.isArray(call.content)) {
    for (const block of call.content) {
      if (isRecord(block) && block.type === "diff" && typeof block.path === "string" && block.path) {
        for (const path of patchedFiles(block.path)) if (path.trim()) paths.push(path.trim());
      }
    }
  }
  return acpPaths(call, paths);
}
function cardName(id) {
  if (id.startsWith("edit-approval-")) return "Edit";
  if (id.startsWith("perm-check-")) return "Bash";
  if (id.startsWith("model-confirm-")) return "ModelSwitch";
  if (id.startsWith("clarify-")) return "Question";
  return void 0;
}
function hermesToolUse(call, servers = []) {
  const card = cardName(call.toolCallId);
  const paths = hermesPaths(call);
  const summary = (card ? call.title : preview(call)) ?? paths[0];
  const name = card ?? hermesToolName(call, servers);
  const plan = name === TODO_TOOL2 ? todoToolUse(call.toolCallId, acpToolInput(call)) : void 0;
  if (plan) return plan;
  return {
    callId: call.toolCallId,
    name,
    ...name === "Edit" && paths.length > 0 ? { filePaths: paths } : {},
    ...summary ? { summary } : {},
    ...call.rawInput ? { input: call.rawInput } : {}
  };
}
function hermesToolResult(call) {
  return acpToolResult(call, { preferContent: call.rawOutput === void 0 });
}
function hermesUsageTotals(usage) {
  if (!isRecord(usage)) return void 0;
  if (usage.inputTokens === void 0 && usage.outputTokens === void 0) return void 0;
  const cachedReadTokens = toTokenCount(usage.cachedReadTokens);
  const outputTokens = toTokenCount(usage.outputTokens);
  const total = toTokenCount(usage.totalTokens);
  const inputTokens = Math.max(toTokenCount(usage.inputTokens), total - cachedReadTokens - outputTokens);
  if (inputTokens + cachedReadTokens + outputTokens === 0) return void 0;
  return { inputTokens, cachedReadTokens, outputTokens };
}
var CONTEXT_READ_SHARE = 0.9;
function hermesTurnUsage(current, previous, context, model) {
  if (!current || !previous) return void 0;
  const read = current.inputTokens + current.cachedReadTokens - previous.inputTokens - previous.cachedReadTokens;
  const reset = current.inputTokens < previous.inputTokens || current.cachedReadTokens < previous.cachedReadTokens || current.outputTokens < previous.outputTokens || context !== void 0 && read < context.used * CONTEXT_READ_SHARE;
  const base = reset ? { inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 } : previous;
  const inputTokens = current.inputTokens - base.inputTokens;
  const cachedInputTokens = current.cachedReadTokens - base.cachedReadTokens;
  return tokenUsage(
    {
      contextTokens: context?.used ?? inputTokens + cachedInputTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens: current.outputTokens - base.outputTokens
    },
    model,
    context?.size
  );
}
var NO_USAGE = Object.freeze({ inputTokens: 0, cachedReadTokens: 0, outputTokens: 0 });

// src/hermes/options.ts
var invalidHermesOptions = (message, code) => invalidOptions("hermes", message, code);
function checkHermesOptions(options) {
  checkAcpOptions(options, {
    label: "Hermes",
    invalid: invalidHermesOptions,
    timers: ["interruptGraceMs", "replyQuietMs"]
  });
  if (options.resumeSessionId) assertHermesSessionId(options.resumeSessionId);
  if (options.forkSessionId) assertHermesSessionId(options.forkSessionId);
  if (options.dangerouslySkipPermissions && (options.resumeSessionId || options.forkSessionId)) {
    throw invalidHermesOptions("dangerouslySkipPermissions applies to new Hermes sessions only, not a resume or fork");
  }
  const names = /* @__PURE__ */ new Map();
  for (const server of options.mcpServers ?? []) {
    const key = hermesName(server.name);
    const other = names.get(key);
    if (other !== void 0)
      throw invalidHermesOptions(`MCP servers "${other}" and "${server.name}" read the same to Hermes; rename one`);
    names.set(key, server.name);
  }
  if (options.isolated && options.profile === void 0) {
    throw new HermesTurnError("isolated Hermes runs need a tool-free profile (`profile`)", {
      kind: "unsupported",
      code: "isolated_unsupported"
    });
  }
}

// src/hermes/run.ts
function newRun3(kind, callbacks) {
  return createAcpRun(kind, callbacks, {
    slash: false,
    said: "",
    calls: /* @__PURE__ */ new Map(),
    pendingAsks: 0
  });
}

// src/hermes/prompts.ts
var NOTHING_COMPRESSED = /^No changes from compression\b|nothing to compress/i;
var OPEN_CALL_LIMIT_MS = 10 * 6e4;
function createHermesPrompts(options) {
  const {
    state,
    client,
    session: { finish, requestClose, sendPrompt },
    interruptGraceMs,
    replyQuietMs,
    model
  } = options;
  let silentMs = 0;
  const quiet2 = createClock(() => {
    const target = state.run;
    if (!target) return;
    silentMs += replyQuietMs;
    if (target.pendingAsks > 0 || target.calls.size > 0 && silentMs < OPEN_CALL_LIMIT_MS) {
      quiet2.start(replyQuietMs);
      return;
    }
    flushText(target);
    finish(target, { result: result(target, target.usage) });
  });
  const letGo = (target, current) => {
    if (current) quiet2.stop();
    target.steer?.sent.reject(new SteerRejectedError("The Hermes turn ended before the steer was sent"));
  };
  const result = (target, usage) => runResult(target, state.sessionId, usage);
  const armQuiet = (target) => {
    if (target.kind !== "continuation" || state.run !== target) return;
    silentMs = 0;
    quiet2.start(replyQuietMs);
  };
  const compactAnswered = (target, stopReason) => {
    const reply = target.lastMessage.trim();
    if (!reply || NOTHING_COMPRESSED.test(reply)) {
      compactFailed(target, reply || "Hermes compressed nothing", { stopReason, text: reply });
      return;
    }
    const before = target.contextBefore;
    const after = target.usage?.contextTokens;
    target.callbacks.onCompaction?.({
      trigger: "manual",
      ...before !== void 0 ? { preTokens: before } : {},
      ...after !== void 0 && after !== before ? { postTokens: after } : {}
    });
    finish(target, { result: result(target, target.usage) });
  };
  const compactFailed = (target, reason, details2) => {
    target.callbacks.onCompactionFailed?.({ trigger: "manual", error: reason });
    finish(target, {
      error: new HermesTurnError(`Hermes did not compact the session: ${reason}`, {
        code: "compaction_failed",
        sessionId: state.sessionId,
        ...details2
      })
    });
  };
  const promptAnswered2 = (target, response, error) => {
    target.prompt?.questionsOver.abort();
    target.prompt?.answered.resolve();
    delete target.prompt;
    if (target.over) return;
    flushText(target);
    const record = isRecord(response) ? response : {};
    const current = hermesUsageTotals(record.usage);
    const usage = hermesTurnUsage(current, state.totals, target.promptContext, model()) ?? target.usage;
    if (current) state.totals = current;
    const failure = error === void 0 ? void 0 : hermesRequestError(error, "Hermes prompt failed", {
      phase: "prompt",
      sessionId: state.sessionId,
      text: target.lastMessage || target.said
    });
    if (failure instanceof HermesTurnError && failure.code === "turn_outcome_unknown") {
      finish(target, { error: failure });
      return;
    }
    if (target.interruption) {
      finish(target, { error: target.interruption });
      return;
    }
    if (failure !== void 0) {
      if (target.kind === "compact") compactFailed(target, failure.message, { cause: failure });
      else finish(target, { error: failure });
      return;
    }
    if (target.steer !== void 0) {
      const { text, sent } = target.steer;
      delete target.steer;
      target.lastMessage = "";
      target.said = "";
      send(target, [{ type: "text", text }]);
      sent.resolve();
      return;
    }
    const stopReason = optionalString(record.stopReason) ?? "";
    if (target.kind === "compact" && stopReason !== "end_turn") {
      compactFailed(target, `Hermes stopped it: ${stopReason || "no stop reason"}`, {
        stopReason,
        text: target.lastMessage.trim()
      });
    } else if (stopReason !== "end_turn") {
      finish(target, {
        error: stoppedShort(
          "Hermes",
          stopReason,
          (target.lastMessage || target.said).trim(),
          (message, given) => new HermesTurnError(message, { ...given, sessionId: state.sessionId })
        )
      });
    } else if (target.kind === "compact") {
      compactAnswered(target, stopReason);
    } else {
      finish(target, { result: result(target, usage) });
    }
  };
  const send = (target, prompt) => {
    target.prompt = { answered: createDeferred(), questionsOver: new AbortController() };
    target.slash = (optionalString(prompt[0]?.text) ?? "").trimStart().startsWith("/");
    delete target.promptContext;
    sendPrompt(target, prompt, (response, error) => promptAnswered2(target, response, error));
  };
  const cancel = async (target) => {
    const { prompt } = target;
    if (!prompt) return;
    prompt.cancelled ??= cancelled(target, prompt);
    await prompt.cancelled;
  };
  const cancelled = async (target, prompt) => {
    prompt.questionsOver.abort();
    client.notify("session/cancel", { sessionId: state.sessionId });
    await settledWithin(prompt.answered.promise, interruptGraceMs);
    if (prompt.answered.settled || target.over) return;
    requestClose(
      new HermesTurnError(
        `Hermes did not confirm the cancel within ${interruptGraceMs}ms; the viewer was stopped, and the turn may still run on the gateway`,
        {
          code: "cancel_unconfirmed",
          sessionId: state.sessionId,
          ...target.interruption ? { cause: target.interruption } : {}
        }
      )
    );
  };
  return { send, cancel, letGo, armQuiet };
}

// src/hermes/questions.ts
function elicitationRequest2(params) {
  const message = optionalString(params.message) ?? "";
  return params.mode === "url" && typeof params.url === "string" ? { serverName: "hermes", message, mode: "url", url: params.url } : { serverName: "hermes", message, mode: "form", requestedSchema: formSchema(params.requestedSchema) };
}
function declined(response, choices) {
  return response.outcome.outcome === "cancelled" ? acpRejected("approval", choices) : response;
}
function createHermesQuestions(options) {
  const {
    state,
    prompts,
    servers,
    ofSession,
    isolated,
    allowAll,
    settingsChangingFor,
    sessionEnded,
    settingsEnded,
    startContinuation
  } = options;
  const answerer = () => {
    const changingFor = settingsChangingFor();
    if (state.settingUp) return { callbacks: ofSession, ended: [sessionEnded] };
    if (changingFor === "session") return { callbacks: ofSession, ended: [settingsEnded] };
    const target = changingFor ?? state.run ?? startContinuation();
    return target && !target.over ? {
      target,
      callbacks: { ...ofSession, ...target.callbacks },
      ended: [target.stopped, ...changingFor || !target.prompt ? [] : [target.prompt.questionsOver.signal]]
    } : { callbacks: {}, ended: [sessionEnded] };
  };
  const asking = async (target, ask) => {
    if (!target) return ask();
    target.pendingAsks += 1;
    try {
      return await ask();
    } finally {
      target.pendingAsks -= 1;
      prompts.armQuiet(target);
    }
  };
  const isForeign = (sessionId) => Boolean(state.sessionId) && sessionId !== void 0 && sessionId !== state.sessionId;
  const askPermission = async (params) => {
    const { sessionId, toolCallId, update, choices } = readPermissionRequest(params);
    const verdict = permissionVerdict({
      kind: "approval",
      foreign: isForeign(sessionId),
      isolated,
      // Settings still go back after a turn was stopped, which may take an approval.
      stopped: state.muted && !settingsChangingFor(),
      allowAll
    });
    if (verdict === "refuse") return acpRejected("approval", choices);
    if (verdict === "allow") return declined(acpAllowedOnce(choices), choices);
    const { target, callbacks, ended } = answerer();
    const call = mergeAcpToolCall(target?.calls.get(toolCallId), update) ?? { toolCallId: toolCallId || "permission" };
    const paths = hermesPaths(call);
    const response = await asking(
      target,
      () => askAcpPermission({
        kind: "approval",
        toolCall: hermesToolUse(call, servers),
        choices,
        ...callbacks.onPermissionRequest ? { callback: callbacks.onPermissionRequest } : {},
        paths,
        ended
      })
    );
    return declined(response, choices);
  };
  const askQuestion = async (params) => {
    if (isolated || isForeign(optionalString(params.sessionId))) return { action: "decline" };
    const { target, callbacks, ended } = answerer();
    return asking(target, () => answerMcpElicitation(callbacks.onMcpElicitation, elicitationRequest2(params), ended));
  };
  return async (request) => {
    const params = isRecord(request.params) ? request.params : {};
    if (request.method === "session/request_permission") return askPermission(params);
    if (request.method === "elicitation/create") return askQuestion(params);
    throw new UnsupportedServerRequestError(request.method);
  };
}

// src/hermes/settings.ts
var MODEL_SWITCH_TIMEOUT_MS = 5 * 6e4;
var MODE_POLICIES = {
  default: "ask",
  accept_edits: "workspace_session",
  dont_ask: "session"
};
var policyOf = (mode) => Object.hasOwn(MODE_POLICIES, mode) ? MODE_POLICIES[mode] : void 0;
var INHERITED_EFFORT = "default";
function createHermesSettings(options) {
  const { client, session, settings, agentRebuilt } = options;
  let effortBack;
  const held = () => ({
    model: settings.current("model"),
    effort: settings.current("thought_level"),
    serviceTier: settings.current("service_tier"),
    policy: settings.current("mode")
  });
  const switchModel = async (model) => {
    const option = settings.option("model");
    if (option?.currentValue === model) return;
    if (option && settings.offered("model").includes(model)) await settings.set(option, model, MODEL_SWITCH_TIMEOUT_MS);
    else {
      await client.request(
        "session/set_model",
        { sessionId: session.state.sessionId, modelId: model },
        MODEL_SWITCH_TIMEOUT_MS
      );
      const now = settings.current("model");
      if (now !== void 0 && now === option?.currentValue)
        throw new Error(`Hermes was asked for the model "${model}" and still has "${now}"`);
    }
    agentRebuilt();
  };
  const setEffort = async (effort) => {
    if (await settings.change("thought_level", effort)) agentRebuilt();
  };
  const lifecycle = session.keepSettings({
    settings: [
      { name: "model", send: switchModel },
      {
        // The tiers follow from the model, and one that can't be had is refused
        // before an effort rebuilds the agent.
        name: "serviceTier",
        async send(tier) {
          assertOffered(invalidHermesOptions, "service tier", tier, settings.offered("service_tier"));
          await settings.change("service_tier", tier);
        },
        undo: ({ serviceTier }) => serviceTier !== void 0 && settings.offered("service_tier").includes(serviceTier) ? serviceTier : void 0
      },
      {
        name: "policy",
        grants: "mode",
        check(policy2) {
          if (settings.offered("mode").includes(policy2)) return;
          throw invalidHermesOptions(`This Hermes does not offer the edit policy "${policy2}"`, "mode_unavailable");
        },
        send: (policy2) => settings.change("mode", policy2)
      },
      {
        name: "effort",
        check(effort) {
          if (effort !== INHERITED_EFFORT)
            assertOffered(invalidHermesOptions, "effort", effort, settings.offered("thought_level"));
        },
        send: setEffort,
        undo(before, wanted) {
          const moved = wanted.effort !== void 0 && settings.current("thought_level") !== before.effort;
          const known2 = effortBack !== void 0 && (effortBack === INHERITED_EFFORT || settings.offered("thought_level").includes(effortBack));
          return moved && known2 ? effortBack : void 0;
        }
      }
    ],
    held,
    // Only what the turn names, since setting an effort rebuilds Hermes's agent.
    forTurn(own) {
      if (Object.values(own).every((value) => value === void 0)) return void 0;
      if (own.effort !== void 0 && effortBack === void 0) {
        throw invalidHermesOptions(
          "A turn's effort can't be put back on a resumed or forked session that doesn't name its own: set the session's `effort`",
          "override_unrestorable"
        );
      }
      if (own.serviceTier !== void 0 && settings.current("service_tier") === void 0) {
        throw invalidHermesOptions(
          "A turn's service tier can't be put back on a session with no tier: set the session's `serviceTier`",
          "override_unrestorable"
        );
      }
      return own;
    },
    // To what it was just before the turn, a `/model` switch made since the
    // session opened included.
    afterTurn({ wanted, before }) {
      const moved = (key) => wanted[key] !== void 0 && wanted[key] !== before[key];
      if (!["model", "policy", "effort", "serviceTier"].some(moved)) return void 0;
      return {
        model: moved("model") ? before.model : void 0,
        policy: moved("policy") ? before.policy : void 0,
        effort: moved("effort") ? effortBack : void 0,
        // A model switch can drop the tier with it: it goes back with the model.
        serviceTier: moved("serviceTier") || moved("model") ? before.serviceTier : void 0
      };
    }
  });
  const asHeld = ({ mode, ...change }) => {
    if (mode === void 0) return change;
    const policy2 = policyOf(mode);
    if (policy2 === void 0) {
      throw invalidHermesOptions(
        `Hermes mode "${mode}" is not one of ${Object.keys(MODE_POLICIES).join(", ")}`,
        "mode_unavailable"
      );
    }
    return { ...change, policy: policy2 };
  };
  return {
    ...lifecycle,
    async open(own) {
      effortBack = settings.offered("thought_level").includes(INHERITED_EFFORT) ? INHERITED_EFFORT : settings.current("thought_level");
      await lifecycle.open(asHeld(own));
      effortBack = options.effort ?? (options.continued ? void 0 : INHERITED_EFFORT);
    },
    startTurn: async (own, run) => lifecycle.startTurn(asHeld(own), run)
  };
}

// src/hermes/updates.ts
function createHermesUpdates(options) {
  const { state, session, settings, prompts, servers, isolated, startContinuation } = options;
  const reportTool = createAcpToolReport({
    use: (_run, _id, call) => hermesToolUse(call, servers),
    result: (_run, _id, call) => hermesToolResult(call)
  });
  const handleContext = (context) => {
    state.lastContext = context;
    const target = state.run;
    if (!target || state.settingUp) return;
    if (target.prompt) target.promptContext = context;
    const snapshot = acpUsage(context, settings.current("model"));
    target.usage = snapshot;
    reportUsage(target, snapshot);
  };
  const report = createAcpOutput({
    text(target, text, id) {
      target.said += text;
      const messageId = id ?? (target.slash ? "slash" : void 0);
      if (messageId) appendText(target, text, messageId);
    },
    // A card asks about a tool or an edit, and is answered as a permission request.
    forbidsTool: (id) => isolated && !(id !== void 0 && isPermissionCardId(id)),
    refuseTool: session.refuseTool,
    tool(target, id, fields3) {
      if (!isPermissionCardId(id)) reportTool(target, id, fields3);
    }
  });
  return (update) => {
    if (update.kind === "settings") settings.report(update.configOptions);
    if (update.kind === "context") handleContext(update.context);
    const output = state.settingUp ? void 0 : acpOutput(update);
    if (!output) return;
    const target = outputRun(state) ?? startContinuation();
    if (!target) return;
    report(target, output);
    prompts.armQuiet(target);
  };
}

// src/hermes/runtime.ts
var HERMES_INTERRUPT_GRACE_MS = 15e3;
var HERMES_REPLY_QUIET_MS = 3e3;
function createHermesRuntime(context) {
  const { options, source, place, started } = context;
  const { client } = started;
  const isolated = options.isolated === true;
  const yolo = options.dangerouslySkipPermissions === true;
  const interruptGraceMs = options.interruptGraceMs ?? HERMES_INTERRUPT_GRACE_MS;
  const servers = (options.mcpServers ?? []).map((server) => server.name);
  const { diagnose: note3 } = place;
  return createAcpSession(
    {
      provider: "hermes",
      label: "Hermes",
      client,
      source,
      own: { settingUp: true, lastContext: void 0, totals: source.kind === "new" ? NO_USAGE : void 0 },
      conversation: place.conversation,
      interruptGraceMs,
      toError: (error, sessionId) => hermesRequestError(error, "Hermes turn failed", { phase: "open", sessionId }),
      fail: (message, given, sessionId) => new HermesTurnError(message, { ...given, ...withoutUndefined({ sessionId: sessionId || void 0 }) }),
      diagnose: note3,
      trailingOutputMs: 0
    },
    (session) => {
      const { state } = session;
      const sessionId = () => state.sessionId;
      const sessionEnded = new AbortController();
      const acpSettings = createAcpSettings(client, sessionId, {
        taken: (value, now, option) => now === value || value === INHERITED_EFFORT && isOptionOf(option, "thought_level")
      });
      const settings = createHermesSettings({
        client,
        session,
        settings: acpSettings,
        effort: options.effort,
        continued: source.kind !== "new",
        agentRebuilt: () => {
          state.totals = NO_USAGE;
        }
      });
      const prompts = createHermesPrompts({
        state,
        client,
        session,
        interruptGraceMs,
        replyQuietMs: options.replyQuietMs ?? HERMES_REPLY_QUIET_MS,
        model: () => acpSettings.current("model")
      });
      const startContinuation = (reason) => {
        const run = session.startContinuation(
          options.onContinuation,
          reason,
          (handlers2) => newRun3("continuation", handlers2)
        );
        if (run) prompts.armQuiet(run);
        return run;
      };
      const handleUpdate = createHermesUpdates({
        state,
        session,
        settings: acpSettings,
        prompts,
        servers,
        isolated,
        startContinuation: () => startContinuation("output")
      });
      const answerRequest = createHermesQuestions({
        state,
        prompts,
        servers,
        isolated,
        ofSession: {
          ...options.onPermissionRequest ? { onPermissionRequest: options.onPermissionRequest } : {},
          ...options.onMcpElicitation ? { onMcpElicitation: options.onMcpElicitation } : {}
        },
        allowAll: yolo,
        settingsChangingFor: settings.changingFor,
        sessionEnded: sessionEnded.signal,
        settingsEnded: settings.settled,
        startContinuation: () => startContinuation("permission")
      });
      const handlers = {
        update: handleUpdate,
        request: answerRequest,
        cancel: (run) => void prompts.cancel(run),
        ending: {
          letGo: prompts.letGo,
          // Hermes refuses mode and effort changes while a prompt runs: a turn
          // stopped early waits for its cancelled prompt to answer first.
          readyToRestore: ({ prompt }) => prompt && settledWithin(prompt.answered.promise, interruptGraceMs)
        },
        // A prompt Hermes took and never answered may still be running.
        exitOutcome: (run, exit) => {
          if (!run.prompt) return run.interruption ?? exit;
          const message = `hermes acp went away during the turn, whose outcome is unknown: ${exit.message}`;
          const code = "turn_outcome_unknown";
          return exit instanceof HermesTurnError ? exit.with({ message, code }) : new HermesTurnError(message, { code, cause: exit, sessionId: state.sessionId });
        },
        shutdown: {
          stopReporting: () => sessionEnded.abort(),
          async stopWork({ run, byHost }) {
            if (byHost && run) await prompts.cancel(run);
          },
          putAway: () => place.putAway(started)
        }
      };
      return { handlers, state, settings, acpSettings, prompts };
    }
  );
}

// src/hermes/session.ts
var OPEN_TIMEOUT_MS3 = 9e4;
var NO_TOOLS = "No tools available.";
var MAX_IMAGES = 10;
var TOOLS_CHECK_MS = 3e4;
async function createHermesSession(given) {
  refuseUnsupportedSessionOptions("hermes", given);
  const options = ownOptions(given);
  checkHermesOptions(options);
  const { signal, profile, spawnFn, exec, env } = options;
  const account = hermesAccount({ env, profile, spawnFn, exec });
  const source = sessionSource(
    options,
    () => invalidHermesOptions("A Hermes session cannot both resume and fork a session")
  );
  return openOwnedSession({
    options,
    label: "Hermes",
    provider: "hermes",
    source,
    registry: account.registry,
    key: account.key,
    connect: ({ cwd, executablePath }) => account.start({ cwd, executablePath, signal, yolo: options.dangerouslySkipPermissions }),
    open: (started, place) => openSession3({ options, source, place, started }),
    removal: {
      while: account.removesWhile,
      remove: (sessionId, { executablePath }) => account.remove(sessionId, { executablePath })
    }
  });
}
async function assertToolFree(state, prompts, session, profile) {
  const { sessionId } = state;
  const listing = newRun3("turn", {});
  const listed = session.start(listing, {}, async () => prompts.send(listing, [{ type: "text", text: "/tools" }]));
  const deadline = setTimeout(
    () => session.interrupt(
      listing,
      new HermesTurnError(`Hermes did not list the isolated run's tools within ${TOOLS_CHECK_MS}ms`, {
        code: "timeout",
        sessionId
      })
    ),
    TOOLS_CHECK_MS
  );
  deadline.unref?.();
  let tools;
  try {
    tools = (await listed).text.trim();
  } catch (error) {
    throw hermesRequestError(error, "Hermes could not list the isolated run's tools", { phase: "open", sessionId });
  } finally {
    clearTimeout(deadline);
  }
  if (tools === NO_TOOLS) return;
  throw new HermesTurnError(
    `Hermes profile "${profile}" offers tools, so an isolated run is not possible on it: ${tools.split("\n")[0] ?? ""}`,
    { kind: "unsupported", code: "isolated_unsupported", sessionId }
  );
}
function checkImages({ imagePaths = [] }) {
  if (imagePaths.length > MAX_IMAGES)
    throw invalidHermesOptions(`Hermes takes at most ${MAX_IMAGES} images per prompt`, "too_many_images");
  const bmp = imagePaths.find((path) => path.toLowerCase().endsWith(".bmp"));
  if (bmp) throw invalidHermesOptions(`Hermes takes png, jpeg and webp images, not ${bmp}`, "unsupported_image");
}
async function openSession3(context) {
  const runtime = createHermesRuntime(context);
  await openConversation3(context, runtime);
  return hermesSession(context, runtime);
}
async function openConversation3(context, runtime) {
  const {
    options,
    source,
    started: { agent },
    place: { cwd }
  } = context;
  const { state, session, settings, acpSettings, prompts } = runtime;
  await session.open(
    (client) => openHermesConversation(
      client,
      agent,
      source,
      { cwd, mcpServers: acpMcpServers(options.mcpServers ?? []) },
      OPEN_TIMEOUT_MS3
    ),
    {
      snapshot: ({ configOptions }) => acpSettings.report(configOptions),
      ready: async () => {
        try {
          await settings.open({
            model: options.model,
            effort: options.effort,
            serviceTier: options.serviceTier,
            mode: options.mode ?? (options.dangerouslySkipPermissions ? "dont_ask" : void 0)
          });
        } catch (error) {
          throw hermesRequestError(error, "Hermes could not apply the session's settings", {
            phase: "open",
            sessionId: state.sessionId
          });
        } finally {
          state.settingUp = false;
        }
        if (options.isolated) await assertToolFree(state, prompts, session, options.profile);
      }
    }
  );
}
function hermesSession({ options, started: { agent }, place: { cwd } }, runtime) {
  const { state, session, settings, prompts } = runtime;
  const continuationOver = async (continuation, limits) => {
    await settledWithin(continuation.ended, timeLeft(limits), limits.signal);
    if (limits.signal?.aborted) throw runAborted("hermes");
    if (timeLeft(limits) === 0) throw runTimedOut("hermes", limits.timeoutMs);
  };
  const { handle, compaction } = createAcpHandle({
    provider: "hermes",
    label: "Hermes",
    isolated: options.isolated === true,
    session,
    cwd,
    hostCwd: options.cwd,
    check: checkImages,
    obstacle: (limits) => state.run?.kind === "continuation" ? continuationOver(state.run, limits) : void 0,
    newRun(kind, turn) {
      const run = newRun3(kind, turn);
      if (state.lastContext) run.contextBefore = state.lastContext.used;
      return run;
    },
    settings: ({ model, mode, effort, serviceTier }, run) => settings.startTurn({ model, mode, effort, serviceTier }, run),
    prompt: ({ prompt: text }) => ({
      text,
      capabilities: agent.capabilities,
      fail: (message, errorOptions) => new HermesTurnError(message, { ...errorOptions, sessionId: state.sessionId })
    }),
    send(run, prompt) {
      if (run.kind === "compact") run.callbacks.onCompactionStart?.({ trigger: "manual" });
      if (!run.over) prompts.send(run, prompt);
    }
  });
  return Object.assign(handle, {
    compact: compaction((focus, own) => {
      if (/^here\b/i.test(focus) || /(^|\s)--\S/.test(focus)) {
        throw invalidHermesOptions(
          "Compaction focus text can't start with `here` or hold a `--` word, which Hermes reads as options"
        );
      }
      return { ...own, prompt: focus ? `/compress ${focus}` : "/compress" };
    }),
    async steer({ prompt }) {
      const target = steerableRun(session, "Hermes", (run) => run.prompt !== void 0);
      const steer = target.steer ?? { text: "", sent: createDeferred() };
      steer.text = steer.text ? `${steer.text}

${prompt}` : prompt;
      target.steer = steer;
      void prompts.cancel(target);
      await steer.sent.promise;
    }
  });
}

// src/hermes/one-shot.ts
async function runHermes(opts) {
  return runOnOwnSession("hermes", opts, createHermesSession);
}

// src/hermes/fork.ts
var FORK_TIMEOUT_MS2 = 6e4;
async function forkHermesSession(sessionId, options) {
  assertHermesSessionId(sessionId);
  const { cwd, profile, executablePath, spawnFn, env, signal, timeoutMs = FORK_TIMEOUT_MS2 } = ownOptions(options);
  const account = hermesAccount({ env, profile, spawnFn });
  return onShortLivedAgent({
    provider: "hermes",
    limits: { timeoutMs, ...withoutUndefined({ signal }) },
    cwd,
    reserve: (stop) => account.registry.reserve(account.key(sessionId), "copy", stop),
    connect: (folder, stop) => account.start({ cwd: folder, executablePath, signal: stop }),
    async use({ client, agent }, folder) {
      const copy = await openHermesConversation(
        client,
        agent,
        { kind: "fork", sessionId },
        { cwd: folder, mcpServers: [] },
        null
      );
      return copy.sessionId;
    }
  });
}
async function deleteHermesSession(sessionId, options = {}) {
  assertHermesSessionId(sessionId, { full: true });
  const {
    env,
    profile,
    executablePath,
    spawnFn,
    exec,
    signal,
    timeoutMs = HERMES_DELETE_TIMEOUT_MS
  } = ownOptions(options);
  const account = hermesAccount({ env, profile, spawnFn, exec });
  const { opened: release, gaveUp } = await openWithin(
    "hermes",
    { ...withoutUndefined({ signal }), timeoutMs },
    (stop) => account.registry.reserve(account.key(sessionId), "delete", stop)
  );
  try {
    if (gaveUp) throw gaveUp;
    await account.remove(sessionId, { executablePath, signal, timeoutMs });
  } finally {
    release();
  }
}

// src/acp/discovery.ts
async function readThrowawaySession(options) {
  if (options.signal?.aborted) throw new AbortError();
  const executablePath = executableFrom(options.cwd, options.executablePath) ?? options.executablePath;
  const folder = await sessionFolder(options.cwd, options.tempPrefix, options.diagnose);
  const deadline = startDeadline(options.timeoutMs, options.signal);
  const { signal } = deadline;
  const start = { cwd: folder.cwd, executablePath, signal };
  const { saved } = options;
  const conversation = saved && holdConversation({
    ...saved,
    source: { kind: "new" },
    ephemeral: true,
    diagnose: (message) => options.diagnose?.(message)
  });
  let session;
  try {
    session = await options.open(start);
    conversation?.opened(session.sessionId);
    const { client } = session;
    signal.addEventListener("abort", () => client.close(), { once: true });
    if (signal.aborted) throw new AbortError();
    return await options.read(session);
  } catch (error) {
    if (options.signal?.aborted) throw error instanceof AbortError ? error : new AbortError();
    if (signal.aborted || error instanceof TimeoutError) throw options.timedOut(error);
    throw options.toError(error);
  } finally {
    deadline.dispose();
    if (session) {
      const opened = session;
      await options.closeSession?.(opened).catch(() => {
      });
      await stopAndDiscard(
        () => opened.close().catch(() => {
        }),
        conversation,
        saved && {
          while: saved.while,
          remove: () => saved.remove(opened, start)
        }
      );
      conversation?.letGo();
    }
    await folder.remove();
  }
}
async function openThrowaway({ cwd, signal }, connect, open) {
  return openOnConnection({
    signal,
    // Of the caller's own making, which a failed open leaves alone.
    folder: await sessionFolder(cwd, void 0),
    connect,
    // The agent saved the session: its id is needed to delete it.
    outlivesAbort: true,
    open: async (connection) => ({
      ...await open(connection),
      client: connection.client,
      agent: connection.agent,
      close: connection.stop
    })
  });
}
async function discoverAcpModels(client, sessionId, configOptions, options) {
  const modelOption = findOption(parseConfigOptions(configOptions) ?? [], "model");
  if (!modelOption) throw options.fail("The agent offered no model option");
  const models = [];
  for (const choice of modelOption.values) {
    const model = {
      id: choice.value,
      label: choice.name ?? choice.value,
      isCurrent: choice.value === modelOption.currentValue
    };
    let response;
    try {
      response = await client.request("session/set_config_option", {
        sessionId,
        configId: modelOption.id,
        value: choice.value
      });
    } catch (error) {
      if (!options.skipFailedModels || !(error instanceof JsonRpcError)) throw error;
      models.push({ ...model, efforts: [], effortsKnown: false });
      continue;
    }
    const answer = readChange(response, modelOption, choice.value, options.taken);
    const reported = answer.inForce === false ? void 0 : answer.options;
    const thought = findOption(reported ?? [], "thought_level");
    models.push({
      ...model,
      efforts: thought?.values.map((level) => level.value) ?? [],
      ...withoutUndefined({
        effortsKnown: reported ? void 0 : false,
        defaultEffort: thought?.currentValue || void 0
      })
    });
  }
  return models;
}

// src/agy/models.ts
var DISCOVERY_TIMEOUT_MS = 6e4;
function listAgyModels(options) {
  const { cwd, executablePath = "agy", spawnFn, signal, onDiagnostic, ...place } = ownOptions(options);
  const { data, root } = agyDataPlace(place);
  const diagnose = (message) => safeCallback(() => onDiagnostic?.(message));
  return readThrowawaySession({
    cwd,
    executablePath,
    tempPrefix: "agent-cli-runner-agy-",
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    signal,
    open: (start) => openThrowaway(
      start,
      (folder) => startAgyAcp({
        executablePath: start.executablePath,
        cwd: folder,
        signal: start.signal,
        ...withoutUndefined({ spawnFn }),
        ...data
      }),
      (connection) => openAgySession(connection, { kind: "new" }, { cwd: start.cwd, mcpServers: [] }, DISCOVERY_TIMEOUT_MS)
    ),
    read: ({ client, sessionId, opened }) => discoverAcpModels(client, sessionId, opened.configOptions, {
      fail: () => new AgyTurnError("agy offered no model option"),
      taken: agyTook
    }),
    closeSession: ({ client, agent, sessionId }) => closeAcpSession(client, agent.capabilities, sessionId),
    saved: {
      label: "agy",
      registry: agySessions,
      key: (sessionId) => agySessionKey(root, sessionId),
      while: "stopped",
      remove: ({ sessionId }) => removeAgySessionFiles(root, sessionId, diagnose)
    },
    toError: (error) => agyRequestError(error, "agy could not list its models"),
    timedOut: (cause) => new AgyTurnError("agy model discovery timed out", { code: "timeout", cause }),
    diagnose
  });
}

// src/hermes/models.ts
var DISCOVERY_TIMEOUT_MS2 = 12e4;
function hermesModelsFrom(configOptions) {
  const options = parseConfigOptions(configOptions) ?? [];
  const model = findOption(options, "model");
  if (!model) throw new HermesTurnError("Hermes offered no model option");
  const effort = findOption(options, "thought_level");
  const efforts = (effort?.values ?? []).map((choice) => choice.value).filter((value) => value !== INHERITED_EFFORT);
  const currentEffort = effort?.currentValue && effort.currentValue !== INHERITED_EFFORT ? effort.currentValue : void 0;
  const tiers = findOption(options, "service_tier")?.values.map((choice) => choice.value) ?? [];
  return model.values.map((choice) => {
    const isCurrent2 = choice.value === model.currentValue;
    return {
      id: choice.value,
      label: choice.name ?? choice.value,
      efforts: [...efforts],
      ...isCurrent2 && currentEffort ? { defaultEffort: currentEffort } : {},
      ...isCurrent2 && tiers.length ? { serviceTiers: [...tiers] } : {},
      isCurrent: isCurrent2
    };
  });
}
function listHermesModels(given) {
  const { cwd, executablePath = "hermes", ...options } = ownOptions(given);
  const { profile, spawnFn, exec, env } = options;
  const account = hermesAccount({ env, profile, spawnFn, exec });
  const diagnose = (message) => safeCallback(() => options.onDiagnostic?.(message));
  return readThrowawaySession({
    cwd,
    executablePath,
    tempPrefix: "agent-cli-runner-hermes-models-",
    timeoutMs: DISCOVERY_TIMEOUT_MS2,
    signal: options.signal,
    open: (start) => openThrowaway(
      start,
      (folder) => account.start({ cwd: folder, executablePath: start.executablePath, signal: start.signal }),
      ({ client, agent }) => openHermesConversation(
        client,
        agent,
        { kind: "new" },
        { cwd: start.cwd, mcpServers: [] },
        DISCOVERY_TIMEOUT_MS2
      )
    ),
    read: async ({ opened }) => hermesModelsFrom(opened.configOptions),
    saved: {
      label: "Hermes",
      registry: account.registry,
      key: account.key,
      while: account.removesWhile,
      remove: ({ sessionId }, { executablePath: executablePath2 }) => account.remove(sessionId, { executablePath: executablePath2 })
    },
    toError: (error) => hermesRequestError(error, "Hermes could not list its models", { phase: "open" }),
    timedOut: (cause) => new HermesTurnError("Hermes model discovery timed out", { code: "timeout", cause }),
    diagnose
  });
}

// src/opencode/models.ts
var DISCOVERY_TIMEOUT_MS3 = 6e4;
var deletes = (capabilities) => hasCapability(capabilities, "sessionCapabilities", "delete");
async function listOpencodeModels(given) {
  const { cwd, executablePath = "opencode", ...options } = ownOptions(given);
  const account = opencodeAccount({
    env: options.env,
    cwd,
    launch: opencodeLaunch({ role: "session" }),
    spawnFn: options.spawnFn
  });
  return readThrowawaySession({
    cwd,
    executablePath,
    timeoutMs: DISCOVERY_TIMEOUT_MS3,
    signal: options.signal,
    open: (start) => openThrowaway(
      start,
      (folder) => account.start({ cwd: folder, executablePath: start.executablePath }, start.signal),
      ({ client, agent }) => openOpencodeConversation(
        client,
        agent,
        { kind: "new" },
        { cwd: start.cwd, mcpServers: [] },
        DISCOVERY_TIMEOUT_MS3
      )
    ),
    read: ({ client, sessionId, opened }) => discoverAcpModels(client, sessionId, opened.configOptions, {
      fail: opencodeTurnError,
      skipFailedModels: true
    }),
    async closeSession({ client, agent, sessionId }) {
      if (!deletes(agent.capabilities)) await closeAcpSession(client, agent.capabilities, sessionId);
    },
    saved: {
      label: "OpenCode",
      registry: account.registry,
      key: account.key,
      while: account.removesWhile,
      async remove({ client, sessionId, agent }, start) {
        if (!deletes(agent.capabilities)) return;
        await account.remove({
          sessionId,
          client,
          place: start,
          ...withoutUndefined({ onDiagnostic: options.onDiagnostic })
        });
      }
    },
    toError: (error) => opencodeRequestError(error, "OpenCode could not list its models"),
    timedOut: (cause) => new OpencodeTurnError("OpenCode model discovery timed out", { code: "timeout", cause }),
    diagnose: (message) => safeCallback(() => options.onDiagnostic?.(message))
  });
}

// src/codex/one-shot.ts
import { resolve as resolve15 } from "node:path";

// src/codex/app-server.ts
import { resolve as resolve14 } from "node:path";

// src/codex/options.ts
import { resolve as resolve13 } from "node:path";
function plainOptions(options) {
  const { executablePath, model, appendSystemPrompt, effort, ...others } = withoutBlank(options);
  return {
    ...others,
    ...options.env ? { env: { ...options.env } } : {},
    ...withoutUndefined({
      executablePath: executablePath || void 0,
      model: model || void 0,
      appendSystemPrompt: appendSystemPrompt || void 0,
      effort: effort || void 0
    })
  };
}
function copyTurnOptions(options, cwd) {
  const copy = plainOptions(options);
  if (copy.sandboxPolicy) copy.sandboxPolicy = copyPlain("codex", "sandboxPolicy", copy.sandboxPolicy);
  if (copy.imagePaths) copy.imagePaths = copy.imagePaths.map((path) => resolve13(cwd, path));
  if (copy.turnCwd) copy.turnCwd = resolve13(cwd, copy.turnCwd);
  return copy;
}

// src/codex/session-life.ts
var ARCHIVE_TIMEOUT_MS = 2e3;
var sessionClosed = (reason) => new CodexTurnError(reason, { code: "session_closed" });
function createCodexSessionLife(options) {
  const { client, threadId, stop, archive = false, archiveTimeoutMs = ARCHIVE_TIMEOUT_MS, onArchiveError } = options;
  const key = codexThreadKey(homeOfClient(client), threadId);
  let running2;
  let clientError;
  let turnStarted = false;
  const archiveThread = async () => {
    const deadline = Date.now() + archiveTimeoutMs;
    if (codexThreads.busy(key, life.handle))
      await settledWithin(codexThreads.vacated(key, { own: life.handle }), archiveTimeoutMs);
    codexThreads.assertFree(key, life.handle);
    await client.request("thread/archive", { threadId }, Math.max(1, deadline - Date.now()));
  };
  const archiveOnClose = async (byHost) => {
    try {
      if (!byHost) throw new Error("The Codex app-server went away before the thread was archived");
      await archiveThread();
    } catch (error) {
      safeCallback(() => onArchiveError?.(threadId, error instanceof Error ? error : new Error(String(error))));
    }
  };
  const shut = async ({ reason, byHost }) => {
    try {
      if (byHost) running2?.turn?.end(reason);
      if (archive && turnStarted) await archiveOnClose(byHost);
      await stop();
    } finally {
      untrack();
    }
  };
  const life = createSessionLife({ name: "Codex app-server session", busy: () => running2 !== void 0, shut });
  const untrack = codexThreads.register(key, life.handle);
  client.onClose((error) => {
    clientError = error;
    const exit = codexExit(error);
    void life.close(exit);
    life.tell(exit);
  });
  return {
    get told() {
      return life.told;
    },
    get closed() {
      return life.closed;
    },
    get running() {
      return running2;
    },
    assertFree() {
      life.assertFree(running2);
      codexThreads.assertFree(key, life.handle);
    },
    begin(start) {
      running2 = { start };
      return running2;
    },
    finish(run) {
      if (running2 === run) running2 = void 0;
    },
    turnStartSent() {
      turnStarted = true;
    },
    retire(why) {
      void life.close(
        why instanceof Error ? why : sessionClosed(`Codex app-server session closed: the ${why} of a turn was never confirmed`)
      );
    },
    whyClosed: (error) => error === clientError ? life.told : void 0,
    onClose: life.onClose,
    close: () => life.close(sessionClosed("Codex app-server session closed"), { byHost: true })
  };
}

// src/codex/session-mcp.ts
import { isDeepStrictEqual as isDeepStrictEqual3 } from "node:util";
function codexMcpStatus({
  name,
  status: status2,
  error,
  needsAuth
}) {
  const failed = (as) => ({
    name,
    status: as,
    ...error ? { error } : {}
  });
  switch (status2) {
    case "starting":
      return { name, status: "connecting" };
    case "ready":
      return { name, status: "connected" };
    case "failed":
      return failed(needsAuth ? "needs-auth" : "failed");
    case "cancelled":
      return failed("failed");
    default:
      return void 0;
  }
}
function createCodexSessionMcp(client, earlyLimits = BACKLOG_LIMITS) {
  let turn;
  let threadId;
  const openElicitations = /* @__PURE__ */ new Map();
  const statuses = /* @__PURE__ */ new Map();
  const early = createBacklog({
    ...earlyLimits,
    dropOldest: true,
    keyOf: ({ status: status2, threadId: about }) => JSON.stringify([about ?? null, status2.name])
  });
  let arrived = 0;
  const emitStatus = () => {
    const callbacks = turn?.callbacks;
    if (!callbacks?.onMcpStatus || statuses.size === 0) return;
    callbacks.onMcpStatus?.([...statuses.values()]);
  };
  const isOwn2 = (about) => about === void 0 || about === threadId;
  client.onNotification((method, params) => {
    const event = decodeCodexMcpEvent(method, params);
    if (!event) return;
    if (event.method === "resolved") {
      if (event.threadId === threadId) openElicitations.get(event.requestId)?.abort();
      return;
    }
    const status2 = codexMcpStatus(event);
    if (!status2) return;
    if (threadId === void 0) {
      early.add({ status: status2, threadId: event.threadId, at: arrived += 1 });
    } else if (isOwn2(event.threadId) && !isDeepStrictEqual3(statuses.get(status2.name), status2)) {
      statuses.set(status2.name, status2);
      emitStatus();
    }
  });
  client.onServerRequest(async (request) => {
    if (request.method !== "mcpServer/elicitation/request") {
      throw new UnsupportedServerRequestError(request.method);
    }
    const { threadId: askedOn, turnId: askedFor, request: elicitation } = decodeCodexElicitation(request.params);
    const asked = turn;
    if (!asked || !elicitation || askedOn !== threadId) return { action: "decline" };
    const resolved2 = new AbortController();
    openElicitations.set(request.id, resolved2);
    try {
      if (askedFor && askedFor !== await asked.turnId) return { action: "decline" };
      return await answerMcpElicitation(asked.callbacks.onMcpElicitation, elicitation, [
        asked.stopped,
        resolved2.signal
      ]);
    } finally {
      openElicitations.delete(request.id);
    }
  });
  return {
    threadOpened(id) {
      threadId = id;
      const latest2 = /* @__PURE__ */ new Map();
      for (const told of early.takeAll()) {
        const { name } = told.status;
        if (isOwn2(told.threadId) && told.at > (latest2.get(name)?.at ?? 0)) latest2.set(name, told);
      }
      for (const [name, { status: status2 }] of latest2) statuses.set(name, status2);
    },
    turnRunning(now) {
      turn = now;
      emitStatus();
    }
  };
}

// src/codex/turn-control.ts
var ENDING_GRACE_MS = 1e3;
function createCodexTurnControl(client, gate, limits, onUnconfirmedStop) {
  const { turn, controls } = createTurnLife();
  void turn.ended.catch(() => {
  });
  const finished = createDeferred();
  void finished.promise.catch(() => {
  });
  const knownId = createDeferred();
  const settle = (error) => {
    const reason = turn.interruption ?? error;
    if (!controls.end(reason ? { error: reason } : { result: void 0 })) return;
    if (reason) finished.reject(reason);
    else finished.resolve();
  };
  let interrupted;
  const sendInterrupt = () => {
    const { threadId, turnId } = gate;
    if (!threadId || !turnId) return Promise.resolve(false);
    if (interrupted?.turnId !== turnId) {
      const taken = client.request("turn/interrupt", { threadId, turnId }).then(
        () => true,
        () => false
      );
      interrupted = { turnId, taken };
    }
    return interrupted.taken;
  };
  const stopNamedTurn = async (reason) => {
    const ended = turn.ended.then(
      () => true,
      () => true
    );
    if (!turn.over && !await Promise.race([sendInterrupt(), ended])) {
      await settledWithin(turn.ended, ENDING_GRACE_MS);
      if (!turn.over) onUnconfirmedStop();
    }
    finished.reject(reason);
  };
  const carryOutStop = () => turn.interruption && gate.threadId && gate.turnId ? stopNamedTurn(turn.interruption) : void 0;
  const interrupt = (reason) => {
    if (!controls.interrupt(reason)) return;
    if (!carryOutStop()) finished.reject(reason);
  };
  const watch = controls.watch("codex", limits, interrupt);
  return Object.assign(turn, {
    finished: finished.promise,
    settleOk: () => settle(),
    settleError: settle,
    sendInterrupt,
    carryOutStop,
    whyStopped() {
      if (watch.left() === 0) interrupt(runTimedOut("codex", limits.timeoutMs));
      return turn.interruption;
    },
    withinTimeout(ms) {
      return Math.max(1, Math.min(ms, watch.left() ?? ms));
    },
    turnKnown() {
      knownId.resolve(gate.turnId);
    },
    turnId: knownId.promise,
    async steer(prompt) {
      if (turn.over || turn.interruption) throw new SteerRejectedError("Codex turn is already finishing");
      try {
        const known2 = await Promise.race([
          knownId.promise,
          finished.promise.then(() => {
            throw new SteerRejectedError("Codex turn ended before it could be steered");
          })
        ]);
        if (!known2) throw new SteerRejectedError("Codex turn ended before it could be steered");
      } catch (error) {
        if (error instanceof SteerRejectedError) throw error;
        throw new SteerRejectedError(`Codex turn ended before it could be steered: ${errorMessage(error)}`);
      }
      const { threadId, turnId } = gate;
      if (turn.over || turn.interruption || !threadId || !turnId) {
        throw new SteerRejectedError("Codex turn is already finishing");
      }
      try {
        await client.request("turn/steer", {
          threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: prompt, text_elements: [] }]
        });
      } catch (error) {
        if (error instanceof JsonRpcError) throw new SteerRejectedError(`Codex refused the steer: ${error.message}`);
        throw new SteerOutcomeUnknownError(`Codex did not say whether it took the steer: ${errorMessage(error)}`, {
          cause: error
        });
      }
    },
    dispose() {
      knownId.resolve(void 0);
      settle(new CodexTurnError("The Codex run is over"));
    }
  });
}

// src/codex/turn-dispatch.ts
function createCodexTurnDispatch({ control, events, toolless }) {
  const fail = (error) => {
    try {
      events.flush({ cutOff: true });
    } finally {
      control.settleError(error);
    }
  };
  const checkItem = (item) => {
    const forbidden = toolless && forbiddenForkItem(item);
    if (!forbidden) return;
    void control.sendInterrupt();
    control.settleError(new CodexTurnError(`A forked side run tried to use ${forbidden}`));
  };
  const listed = (turn) => {
    turn.items.forEach(checkItem);
    if (turnEnded(turn)) events.listed(turn.items);
  };
  const take = (event) => {
    switch (event.method) {
      case "turn/started":
        listed(event.turn);
        void control.carryOutStop();
        return;
      case "item/started":
      case "item/completed":
        if (event.item) checkItem(event.item);
        events.report(event);
        return;
      case "error":
        fail(codexTurnFailure(`Codex error: ${event.error.message ?? "Codex turn failed"}`, event.error));
        return;
      case "turn/completed":
        listed(event.turn);
        events.flush({ cutOff: event.turn.status !== "completed" });
        if (event.turn.status === "completed") control.settleOk();
        else control.settleError(codexUnfinishedTurn(event.turn));
        return;
      default:
        events.report(event);
    }
  };
  return { take, listed, fail };
}

// src/codex/agents.ts
function backgroundStatus(value) {
  switch (value) {
    case "pending":
    case "pendingInit":
      return "pending";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "errored":
    case "notFound":
      return "failed";
    case "interrupted":
    case "shutdown":
      return "interrupted";
    default:
      return void 0;
  }
}
function createCodexAgentTracker(onUpdate) {
  const backgroundAgents = /* @__PURE__ */ new Map();
  return {
    update(item, occurredAt) {
      for (const { id, status: said, message } of item.agents) {
        const current = backgroundAgents.get(id);
        if (!current && !item.spawns) continue;
        const status2 = backgroundStatus(said) ?? current?.status ?? "pending";
        const description = current?.description ?? item.prompt;
        const { endedAt, summary, error, ...known2 } = current ?? {
          id,
          provider: "codex",
          startedAt: occurredAt
        };
        const runsAgain = current && isTerminalAgentStatus(current.status) && !isTerminalAgentStatus(status2);
        const agent = {
          ...known2,
          ...runsAgain ? {} : withoutUndefined({ summary, error }),
          ...withoutUndefined({
            parentToolCallId: current?.parentToolCallId ?? item.id,
            description,
            error: status2 === "failed" ? message : void 0,
            summary: status2 === "failed" ? void 0 : message,
            endedAt: isTerminalAgentStatus(status2) ? endedAt ?? occurredAt : void 0
          }),
          status: status2,
          updatedAt: occurredAt
        };
        if (status2 === "failed") delete agent.summary;
        else delete agent.error;
        backgroundAgents.set(id, agent);
        onUpdate(agent);
      }
    }
  };
}

// src/codex/item-tracker.ts
var traitKey = (kind, trait, value) => JSON.stringify([kind, trait, value ?? null]);
var traitsOf = ({ kind, identity, gist }) => identity === void 0 ? [traitKey(kind, "gistOnly", gist)] : [traitKey(kind, "whole", identity), ...gist === void 0 ? [] : [traitKey(kind, "gistToo", gist)]];
var traitsSought = ({ kind, identity, gist }) => [
  ...identity === void 0 ? [] : [traitKey(kind, "whole", identity)],
  ...identity !== void 0 && gist === void 0 ? [] : [traitKey(kind, "gistOnly", gist)],
  ...identity !== void 0 || gist === void 0 ? [] : [traitKey(kind, "gistToo", gist)]
];
var blankTrait = ({ kind }) => traitKey(kind, "gistOnly", void 0);
function createLineup(pickable) {
  const lines = /* @__PURE__ */ new Map();
  const keyOf = (trait, named) => `${named} ${trait}`;
  return {
    add(item) {
      for (const trait of traitsOf(item)) {
        const key = keyOf(trait, item.named);
        const line2 = lines.get(key);
        if (line2) line2.items.push(item);
        else lines.set(key, { items: [item], next: 0 });
      }
    },
    first(trait, named) {
      const line2 = lines.get(keyOf(trait, named));
      for (; line2 && line2.next < line2.items.length; line2.next += 1) {
        const item = line2.items[line2.next];
        if (item && pickable(item) && item.named === named && traitsOf(item).includes(trait)) return item;
      }
      return void 0;
    }
  };
}
function createCodexItemTracker() {
  const items = [];
  const byCodexId = /* @__PURE__ */ new Map();
  const byHostId = /* @__PURE__ */ new Map();
  const tried = /* @__PURE__ */ new Map();
  const open = createLineup((item) => !item.over);
  const freeHostId = (name2) => {
    let count = tried.get(name2) ?? 0;
    let hostId;
    do {
      count += 1;
      hostId = count === 1 ? name2 : `${name2}#${count}`;
    } while (byHostId.has(hostId));
    tried.set(name2, count);
    return hostId;
  };
  const name = (item, id) => {
    byCodexId.set(id, item);
    item.named = true;
  };
  const create = ({ id, kind, identity, gist }) => {
    const item = {
      hostId: freeHostId(id ?? kind),
      kind,
      identity,
      gist,
      named: false,
      over: false,
      place: items.length
    };
    items.push(item);
    byHostId.set(item.hostId, item);
    if (id !== void 0) name(item, id);
    return item;
  };
  const note3 = (item, { identity, gist }, over) => {
    if (item.over) return void 0;
    item.over = over;
    item.identity = identity ?? item.identity;
    item.gist = gist ?? item.gist;
    if (!over) open.add(item);
    return item.hostId;
  };
  const ending = (told) => {
    for (const trait of [...traitsSought(told), blankTrait(told)]) {
      const item = open.first(trait, false) ?? (told.id === void 0 ? open.first(trait, true) : void 0);
      if (item) return item;
    }
    return void 0;
  };
  return {
    told(told, over) {
      const { id } = told;
      const known2 = id === void 0 ? void 0 : byCodexId.get(id);
      if (known2) return note3(known2, told, over);
      const ended = over ? ending(told) : void 0;
      if (ended && id !== void 0) name(ended, id);
      return note3(ended ?? create(told), told, over);
    },
    toldListed(hostId, told, over) {
      const item = byHostId.get(hostId);
      return item && note3(item, told, over);
    },
    listed(list2) {
      const taken = new Set(list2.flatMap(({ id }) => id === void 0 ? [] : byCodexId.get(id) ?? []));
      const alike = createLineup((item) => !taken.has(item));
      const blank = createLineup((item) => !taken.has(item));
      for (const item of items) {
        if (taken.has(item)) continue;
        alike.add(item);
        if (item.identity === void 0 && item.gist === void 0 && !item.over) blank.add(item);
      }
      const first = (lineup, { id }, traits) => {
        for (const trait of traits) {
          const unnamed = lineup.first(trait, false);
          const named = id === void 0 ? lineup.first(trait, true) : void 0;
          const item = unnamed && named ? unnamed.place < named.place ? unnamed : named : unnamed ?? named;
          if (item) return item;
        }
        return void 0;
      };
      const take = (told) => {
        const item = first(alike, told, traitsSought(told)) ?? first(blank, told, [blankTrait(told)]);
        if (item) taken.add(item);
        return item;
      };
      for (const told of list2) {
        if (told.id === void 0 || byCodexId.has(told.id)) continue;
        const item = take(told);
        if (item) name(item, told.id);
      }
      return list2.map((told) => ((told.id === void 0 ? take(told) : byCodexId.get(told.id)) ?? create(told)).hostId);
    }
  };
}

// src/codex/item-reporter.ts
var REPORTED = {
  agentMessage: true,
  commandExecution: true,
  fileChange: true,
  mcpToolCall: true,
  dynamicToolCall: true,
  webSearch: true,
  todoList: false,
  reasoning: false,
  contextCompaction: false,
  collabAgentToolCall: false,
  plan: false,
  userMessage: false,
  unknown: false
};
var isReportedItem = (item) => REPORTED[item.type];
function createCodexCallReporter(callbacks) {
  const calls = createToolCallLedger();
  return {
    toolUse(id, item) {
      if (calls.use(id)) callbacks.onToolUse?.(toolUse(id, item));
    },
    toolResult(id, item) {
      if (calls.result(id)) callbacks.onToolResult?.(toolResult(id, item));
    }
  };
}
var isSaid = (entry) => "text" in entry;
var isAnswer = (item) => item.type === "agentMessage" && Boolean(item.text?.trim());
var toldItem = (item) => item.type === "agentMessage" ? { id: item.id, kind: item.type, identity: item.text } : toldCall(item);
function createCodexItemReporter({ callbacks, calls, onWebCall }) {
  let order = [];
  const lists = [];
  let missed;
  const tracker = createCodexItemTracker();
  const report = (item, completed, hostId) => {
    if (item.type === "agentMessage" && !(completed && isAnswer(item))) return;
    const told = toldItem(item);
    const id = hostId === void 0 ? tracker.told(told, completed) : tracker.toldListed(hostId, told, completed);
    if (id === void 0) return;
    if (item.type === "agentMessage") {
      const { text } = item;
      if (!text) return;
      (missed ?? order).push({ id, text });
      callbacks.onAssistantText?.(text);
    } else if (item.type === "webSearch" && onWebCall) {
      onWebCall(id, item, completed);
    } else {
      calls.toolUse(id, item);
      if (completed) calls.toolResult(id, item);
    }
  };
  const arrange = (ids) => {
    const messages = new Map(order.filter(isSaid).map((message) => [message.id, message]));
    const arranged = [...ids].flatMap((id) => messages.get(id) ?? []).values();
    order = order.map((entry) => isSaid(entry) && ids.has(entry.id) ? arranged.next().value ?? entry : entry);
  };
  return {
    get finalText() {
      return order.filter(isSaid).at(-1)?.text ?? "";
    },
    report: (item, completed) => report(item, completed),
    listed(items) {
      const listing = { items };
      lists.push(listing);
      order.push(listing);
    },
    reportListed({ ended, other }) {
      for (const listing of lists.splice(0)) {
        const hostIds = tracker.listed(listing.items.filter(isReportedItem).map(toldItem));
        const ids = hostIds.values();
        const found = [];
        missed = found;
        for (const item of listing.items) {
          if (isReportedItem(item)) report(item, ended(item), ids.next().value);
          else other(item);
        }
        missed = void 0;
        order = order.flatMap((entry) => entry === listing ? found : entry);
        arrange(new Set(hostIds));
      }
    }
  };
}

// src/codex/web-tools.ts
function firstHttpUrl(value) {
  if (!value) return void 0;
  const start = value.search(/https?:\/\//u);
  if (start < 0) return void 0;
  let end = start;
  let parenthesisDepth = 0;
  while (end < value.length) {
    const character = value[end];
    if (!character || /[\s<>"'\]]/u.test(character)) break;
    if (character === "(") {
      parenthesisDepth += 1;
    } else if (character === ")") {
      if (parenthesisDepth === 0) break;
      parenthesisDepth -= 1;
    }
    end += 1;
  }
  return value.slice(start, end).replace(/[.,;:]$/u, "") || void 0;
}
function rawWebOutputUrl(output) {
  if (!output) return void 0;
  for (const line2 of output.split("\n")) {
    const headerStart = line2.search(/\(\s*https?:\/\//u);
    if (headerStart < 0 || !line2.trimEnd().endsWith(")")) continue;
    const url = firstHttpUrl(line2.slice(headerStart + 1));
    if (url) return url;
  }
  return void 0;
}
function singleRawWebCall({ callId, name, input }) {
  if (name !== "exec" || !input || !callId) return void 0;
  if (!/^\s*(?:(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*)?await\s+tools\.web__run\s*\(/u.test(input)) {
    return void 0;
  }
  const matches = input.match(/tools\.web__run\s*\(/gu);
  if (matches?.length !== 1) return void 0;
  const inputUrl = firstHttpUrl(input);
  return { callId, ...withoutUndefined({ inputUrl }) };
}
function withWebUrl(item, url) {
  if (!url || item.url) return item;
  return { ...item, url, raw: { ...item.raw, url } };
}
function createWebToolTracker(emit) {
  const pendingWebTools = /* @__PURE__ */ new Map();
  const rawWebCalls = /* @__PURE__ */ new Map();
  const unassignedRawWebCalls = [];
  const assignRawWebCall = (id, pending) => {
    if (pending.rawCallId) return;
    for (let index = unassignedRawWebCalls.length - 1; index >= 0; index -= 1) {
      const call2 = rawWebCalls.get(unassignedRawWebCalls[index]);
      if (!call2 || call2.webItemId) unassignedRawWebCalls.splice(index, 1);
    }
    if (unassignedRawWebCalls.length !== 1) return;
    const callId = unassignedRawWebCalls.shift();
    if (!callId) return;
    const call = rawWebCalls.get(callId);
    if (!call) return;
    call.webItemId = id;
    pending.rawCallId = callId;
  };
  const emitPendingWebTool = (id, force) => {
    const pending = pendingWebTools.get(id);
    if (!pending) return;
    const rawCall = pending.rawCallId ? rawWebCalls.get(pending.rawCallId) : void 0;
    const item = withWebUrl(pending.item, rawCall?.inputUrl ?? rawCall?.outputUrl);
    const needsUrl = toolName(item) === "WebFetch" && !item.url;
    if (!force && needsUrl && rawCall && !rawCall.outputCompleted) return;
    emit.toolUse(id, item);
    if (pending.completed) emit.toolResult(id, item);
    if (pending.completed || force) pendingWebTools.delete(id);
  };
  return {
    onWebItem(id, item, completed) {
      const pending = pendingWebTools.get(id) ?? {
        item,
        completed: false
      };
      pending.item = item;
      pending.completed = completed;
      assignRawWebCall(id, pending);
      pendingWebTools.set(id, pending);
      if (pending.completed) emitPendingWebTool(id, false);
    },
    onRawResponseItem(item) {
      if (item.type === "customToolCall") {
        const rawCall = singleRawWebCall(item);
        if (!rawCall) return;
        rawWebCalls.set(rawCall.callId, {
          ...rawCall,
          outputCompleted: false
        });
        unassignedRawWebCalls.push(rawCall.callId);
        return;
      }
      const call = item.callId === void 0 ? void 0 : rawWebCalls.get(item.callId);
      if (!call) return;
      call.outputCompleted = true;
      const outputUrl = rawWebOutputUrl(item.output);
      if (outputUrl) call.outputUrl = outputUrl;
      if (call.webItemId) {
        emitPendingWebTool(call.webItemId, false);
      }
    },
    flush() {
      for (const id of [...pendingWebTools.keys()]) emitPendingWebTool(id, true);
    }
  };
}

// src/codex/turn-events.ts
var isRunning2 = (item) => "status" in item && camel(item.status) === "inProgress";
function createCodexTurnEvents({
  callbacks,
  compactionTrigger: trigger,
  model,
  contextWindow
}) {
  let latestUsage;
  let compaction;
  const ended = /* @__PURE__ */ new Set();
  const reasoning = /* @__PURE__ */ new Set();
  const calls = createCodexCallReporter(callbacks);
  const webTools = createWebToolTracker(calls);
  const items = createCodexItemReporter({ callbacks, calls, onWebCall: webTools.onWebItem });
  const agents = createCodexAgentTracker((agent) => {
    callbacks.onBackgroundAgentUpdate?.(agent);
  });
  const reportItem = (item, completed, occurredAt) => {
    if (isReportedItem(item)) {
      items.report(item, completed);
      return;
    }
    if (item.id !== void 0) {
      if (ended.has(item.id)) return;
      if (completed) ended.add(item.id);
    }
    switch (item.type) {
      case "contextCompaction":
        if (completed) latestUsage = compaction?.estimate;
        compaction = completed ? void 0 : {};
        if (completed) callbacks.onCompaction?.({ trigger });
        else callbacks.onCompactionStart?.({ trigger });
        return;
      case "reasoning":
        if (!completed) {
          reasoning.add(item.id);
          callbacks.onThinkingStart?.();
        } else if (reasoning.delete(item.id)) {
          callbacks.onThinkingEnd?.();
        }
        return;
      case "collabAgentToolCall":
        agents.update(item, occurredAt);
        return;
      // The to-do list comes as turn/plan/updated here.
      case "todoList":
      case "userMessage":
      case "plan":
      case "unknown":
        return;
      default:
        item;
    }
  };
  return {
    get finalText() {
      return items.finalText;
    },
    get latestUsage() {
      return latestUsage;
    },
    report(event) {
      switch (event.method) {
        case "thread/tokenUsage/updated": {
          const usage = event.last && codexTokenUsage(event.last, model(), event.contextWindow ?? contextWindow);
          if (!usage) return;
          latestUsage = usage;
          if (compaction) compaction.estimate = usage;
          callbacks.onUsage?.(usage);
          return;
        }
        case "item/started":
        case "item/completed":
          if (event.item) reportItem(event.item, event.method === "item/completed", event.atMs ?? Date.now());
          return;
        case "item/agentMessage/delta": {
          const { delta } = event;
          if (delta) callbacks.onAssistantTextDelta?.(delta);
          return;
        }
        case "item/reasoning/delta": {
          const { delta } = event;
          if (delta) callbacks.onThinkingDelta?.(delta);
          return;
        }
        case "rawResponseItem/completed":
          if (event.item) webTools.onRawResponseItem(event.item);
          return;
        case "turn/plan/updated": {
          const { turnId, planItems, raw } = event;
          if (planItems) callbacks.onToolUse?.(planToolUse(`${turnId}:plan`, planItems, raw));
          return;
        }
        default:
          event;
      }
    },
    listed: items.listed,
    flush({ cutOff = false } = {}) {
      if (cutOff) reasoning.clear();
      items.reportListed({
        ended: (item) => !isRunning2(item),
        other(item) {
          if (item.id !== void 0) reportItem(item, !isRunning2(item), Date.now());
        }
      });
      webTools.flush();
    }
  };
}

// src/codex/turn-feed.ts
var listening = /* @__PURE__ */ new WeakMap();
function subscribe(client, listeners) {
  return client.onNotification((method, params) => {
    let read;
    try {
      const event = decodeCodexTurnEvent(method, params);
      if (!event) return;
      read = () => event;
    } catch (error) {
      read = () => {
        throw error;
      };
    }
    tellEach(listeners, (listener) => listener(method, read));
  });
}
function onCodexTurnEvent(client, listener) {
  let feed = listening.get(client);
  if (!feed) {
    const listeners2 = /* @__PURE__ */ new Set();
    feed = { listeners: listeners2, unsubscribe: subscribe(client, listeners2) };
    listening.set(client, feed);
  }
  const { listeners, unsubscribe } = feed;
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    listening.delete(client);
    unsubscribe();
  };
}

// src/codex/turn-gate.ts
var MAX_HELD_ERRORS = 100;
function createCodexTurnGate({
  threadId: knownThreadId,
  previousTurnIds,
  held = BACKLOG_LIMITS
}) {
  let threadId = knownThreadId;
  let turnId;
  let listener;
  let turnStartSent = false;
  let ackReceived = false;
  const preAckNotifications = createBacklog(held);
  const heldErrors = /* @__PURE__ */ new Map();
  const latched = createDeferred();
  const isPreviousTurn = (id) => previousTurnIds?.has(id) ?? false;
  const latch = (id) => {
    turnId = id;
    latched.resolve();
    const own = heldErrors.get(id);
    heldErrors.clear();
    if (own) listener?.deliver(own);
  };
  const holdError = (id, event) => {
    if (heldErrors.has(id)) return;
    heldErrors.set(id, event);
    if (heldErrors.size <= MAX_HELD_ERRORS) return;
    const [oldest] = heldErrors.keys();
    if (oldest !== void 0) heldErrors.delete(oldest);
  };
  const namesTurn = (event) => {
    const { turnId: named } = event;
    if (!turnStartSent || !named || isPreviousTurn(named)) return false;
    if (!turnId) latch(named);
    return named === turnId;
  };
  const endsTurn = (event) => {
    if (event.willRetry) return false;
    if (!event.turnId) return true;
    if (!turnStartSent || isPreviousTurn(event.turnId)) return false;
    if (!turnId) holdError(event.turnId, event);
    return event.turnId === turnId;
  };
  const attribute = (event) => {
    if (event.threadId !== threadId) return;
    switch (event.method) {
      case "error":
        if (endsTurn(event)) listener?.deliver(event);
        return;
      case "thread/tokenUsage/updated":
        if (turnId && namesTurn(event)) listener?.deliver(event);
        return;
      default:
        if (namesTurn(event)) listener?.deliver(event);
    }
  };
  return {
    get threadId() {
      return threadId;
    },
    get turnId() {
      return turnId;
    },
    latched: latched.promise,
    listen(next) {
      listener = next;
    },
    threadOpened(id) {
      threadId = id;
    },
    startSent() {
      turnStartSent = true;
    },
    acknowledged(id) {
      turnId = id ?? turnId;
      ackReceived = true;
    },
    replay() {
      for (const event of preAckNotifications.takeAll()) attribute(event);
    },
    receive(event) {
      const untaggedFatalError = event.method === "error" && !event.willRetry && !event.turnId;
      if (!turnStartSent || ackReceived || event.method === "turn/started" || untaggedFatalError || event.threadId !== threadId) {
        attribute(event);
        return;
      }
      if (preAckNotifications.add(event)) return;
      preAckNotifications.takeAll();
      listener?.fail(new CodexTurnError("Codex app-server flooded events without acknowledging turn/start"));
    }
  };
}

// src/codex/turn-start.ts
function ackFailure(turn) {
  return turnEnded(turn) && turn.status !== "completed" ? codexUnfinishedTurn(turn) : void 0;
}
async function startCodexTurn(start) {
  const { client, gate, control, method } = start;
  const timeoutMs = slowRequestTimeoutMs(client, "start a turn", control);
  const deadline = Date.now() + timeoutMs;
  gate.startSent();
  start.onSent();
  try {
    const ack = await Promise.race([
      client.request(method, start.params, timeoutMs),
      control.finished.then(() => {
        throw new CodexTurnError(`Codex turn settled before ${method} was acknowledged`);
      })
    ]);
    const turn = answeredTurn(ack);
    const failure = ackFailure(turn);
    const turnId = turn.id;
    if (method === "turn/start" && !turnId) {
      if (!failure) throw new CodexTurnError("Codex app-server did not return a turn ID");
      start.fail(failure);
      return false;
    }
    gate.acknowledged(turnId);
    start.onAcknowledged(turn);
    if (method === "thread/compact/start" && !gate.turnId) {
      await raceTimeout(
        [
          gate.latched,
          control.finished.then(() => {
            throw new CodexTurnError("Codex compaction settled before it started");
          })
        ],
        Math.max(1, deadline - Date.now()),
        () => new TimeoutError("Codex app-server did not start the compaction")
      );
    }
    if (!turnEnded(turn)) control.turnKnown();
    await control.carryOutStop();
    if (failure) start.fail(failure);
    return turn.status === "completed";
  } catch (error) {
    const interruption = error instanceof TimeoutError ? control.whyStopped() : control.interruption;
    if (!(error instanceof JsonRpcError)) {
      if (!interruption) void control.sendInterrupt();
      start.retireClient();
    }
    throw interruption ?? error;
  }
}

// src/codex/turn.ts
function turnStartParams(opts, threadId) {
  return {
    threadId,
    input: [
      { type: "text", text: opts.prompt, text_elements: [] },
      ...(opts.imagePaths ?? []).map((path) => ({ type: "localImage", path }))
    ],
    cwd: opts.turnCwd ?? opts.cwd,
    ...withoutUndefined({
      model: opts.model,
      effort: opts.effort,
      serviceTier: opts.serviceTier,
      sandboxPolicy: opts.sandboxPolicy
    })
  };
}
function runCodexAppServerTurn(opts, context) {
  return withCodexErrors(async () => {
    try {
      return await runTurn(opts, context);
    } catch (error) {
      throw context.whyClosed?.(error) ?? error;
    }
  });
}
function wireTurn(opts, { client, thread, ownership, continuity, start }) {
  const retireClient = (why) => {
    if (ownership.kind === "owned") ownership.retire(why);
  };
  const opened = "threadId" in thread ? thread : void 0;
  const request = "threadId" in thread ? void 0 : thread;
  let model = opts.model ?? opened?.model;
  const gate = createCodexTurnGate({
    threadId: opened?.threadId ?? (request?.kind === "ordinary" ? request.resumeSessionId : void 0),
    previousTurnIds: continuity?.previousTurnIds
  });
  const control = createCodexTurnControl(client, gate, opts, () => retireClient("stop"));
  const callbacks = callbacksUntil(() => control.over, opts);
  const events = createCodexTurnEvents({
    callbacks,
    compactionTrigger: start === "compact" ? "manual" : "auto",
    model: () => model,
    contextWindow: opts.contextWindow
  });
  const dispatch = createCodexTurnDispatch({ control, events, toolless: request?.kind === "isolated-fork" });
  gate.listen({
    deliver(event) {
      if (!control.over) dispatch.take(event);
    },
    fail: dispatch.fail
  });
  return {
    gate,
    control,
    callbacks,
    events,
    dispatch,
    threadOpened(now) {
      gate.threadOpened(now.threadId);
      if (request) model = now.model;
    },
    takeIn(what, work) {
      try {
        work();
      } catch (cause) {
        const failure = runnerFailure("codex", what, cause);
        void control.sendInterrupt();
        control.settleError(failure);
        retireClient(failure);
      }
    },
    retireClient
  };
}
function connectTurn({ gate, control, callbacks, dispatch, takeIn }, { client, ownership, continuity }) {
  const removers = [
    onCodexTurnEvent(client, (method, read) => takeIn(method, () => gate.receive(read()))),
    client.onClose(dispatch.fail),
    // Nothing says which thread a line of stderr is about. What a borrowed
    // client's app-server writes is its owner's to listen for, on the client.
    ...ownership.kind === "owned" ? [client.onStderr((chunk) => callbacks.onStderr?.(chunk))] : []
  ];
  continuity?.onRunning?.({
    callbacks,
    stopped: control.stopped,
    turnId: control.turnId,
    steer: control.steer,
    end(error) {
      void control.sendInterrupt();
      control.settleError(error);
    }
  });
  return () => {
    continuity?.onRunning?.(void 0);
    for (const remove of removers) remove();
  };
}
function assertRunning(control) {
  const interruption = control.whyStopped();
  if (interruption) throw interruption;
}
async function openThread(request, control, { client, claimThread }) {
  const open = async () => {
    if (request.kind === "ordinary" && request.resumeSessionId) {
      await threadVacated(homeOfClient(client), request.resumeSessionId, control.stopped);
      assertRunning(control);
      claimThread?.(request.resumeSessionId);
    }
    return openCodexThread(client, request, {
      assertRunning: () => assertRunning(control),
      withinTimeout: control.withinTimeout
    });
  };
  try {
    const thread = await Promise.race([
      open(),
      control.finished.then(() => {
        throw new CodexTurnError("Codex turn settled before its thread opened");
      })
    ]);
    if (request.kind === "ordinary") claimThread?.(thread.threadId);
    return thread;
  } catch (error) {
    if (error instanceof TimeoutError) assertRunning(control);
    throw error;
  }
}
async function settleAcknowledged({ control, events, takeIn }, start) {
  await settledWithin(control.finished, ENDING_GRACE_MS);
  if (control.over || control.interruption) return;
  takeIn("the end of a turn", () => {
    events.flush();
    if (events.finalText || start === "compact") control.settleOk();
    else
      control.settleError(
        new CodexTurnError("Codex said that the turn completed, but not with what", { code: "turn_result_missing" })
      );
  });
}
async function runTurn(opts, context) {
  const { client, thread: source, continuity, start } = context;
  const turn = wireTurn(opts, context);
  const { gate, control, callbacks, events, dispatch } = turn;
  const disconnect = connectTurn(turn, context);
  try {
    const thread = "threadId" in source ? source : await openThread(source, control, context);
    const { threadId } = thread;
    turn.threadOpened(thread);
    callbacks.onSessionId?.(threadId);
    assertRunning(control);
    if (control.over) await control.finished;
    const completed = await startCodexTurn({
      client,
      gate,
      control,
      ...start === "compact" ? { method: "thread/compact/start", params: { threadId } } : { method: "turn/start", params: turnStartParams(opts, threadId) },
      retireClient: () => turn.retireClient("start"),
      fail: (error) => turn.takeIn("turn/start", () => dispatch.fail(error)),
      onSent: () => continuity?.onTurnStartSent?.(),
      onAcknowledged: (acknowledged) => turn.takeIn("turn/start", () => {
        dispatch.listed(acknowledged);
        gate.replay();
      })
    });
    if (completed) await settleAcknowledged(turn, start);
    await control.finished;
    return {
      // Codex's words on a compaction are no answer to anything.
      text: start === "compact" ? "" : events.finalText.trim(),
      exitCode: 0,
      sessionId: threadId,
      ...withoutUndefined({ usage: events.latestUsage })
    };
  } finally {
    if (!control.over) turn.takeIn("the end of a stopped turn", () => events.flush({ cutOff: true }));
    control.dispose();
    disconnect();
    if (gate.turnId) continuity?.onTurnId?.(gate.turnId);
  }
}

// src/codex/app-server.ts
var FORM_INPUT_EXTENSION = "openai/standard-form-input";
async function createCodexAppServerSession(options) {
  refuseUnsupportedSessionOptions("codex", options);
  for (const name of ["requestTimeoutMs", "archiveTimeoutMs"]) {
    assertTimerMs(name, options[name], (message) => invalidOptions("codex", message));
  }
  return openSession4({
    ...plainOptions(options),
    env: ownEnv(options.env),
    cwd: resolve14(options.cwd),
    ...options.config ? { config: copyPlain("codex", "config", options.config) } : {}
  });
}
var changesSettings = (options) => Boolean(
  options.model || options.appendSystemPrompt || options.config || options.dangerouslyBypassApprovalsAndSandbox
);
async function reserveThread(options, claims) {
  const { resumeSessionId, env, signal } = options;
  if (!resumeSessionId) return;
  await threadVacated(codexHome(env), resumeSessionId, signal);
  if (changesSettings(options)) claims.claim(codexHome(env), resumeSessionId);
}
function openThread2(options) {
  return openCodexAppServer(
    {
      cwd: options.cwd,
      extensions: { [FORM_INPUT_EXTENSION]: {} },
      ...withoutUndefined({
        executablePath: options.executablePath,
        env: options.env,
        spawnFn: options.spawnFn,
        requestTimeoutMs: options.requestTimeoutMs,
        signal: options.signal
      })
    },
    async (client) => {
      const mcp = createCodexSessionMcp(client);
      const thread = await openCodexThread(client, {
        kind: "ordinary",
        cwd: options.cwd,
        model: options.model,
        developerInstructions: options.appendSystemPrompt,
        resumeSessionId: options.resumeSessionId,
        dangerouslyBypassApprovalsAndSandbox: options.dangerouslyBypassApprovalsAndSandbox,
        config: options.config,
        threadSource: "user"
      });
      mcp.threadOpened(thread.threadId);
      return { thread, mcp };
    }
  );
}
async function openSession4(options) {
  const claims = createThreadClaims();
  try {
    await reserveThread(options, claims);
    return await startSession(options, await openThread2(options));
  } finally {
    claims.release();
  }
}
async function startSession(options, { client, stop, opened: { thread, mcp } }) {
  const { cwd, archive, archiveTimeoutMs, onArchiveError } = options;
  const { threadId } = thread;
  const life = createCodexSessionLife({
    client,
    threadId,
    stop,
    ...withoutUndefined({ archive, archiveTimeoutMs, onArchiveError })
  });
  if (life.told) {
    await stop();
    throw life.told;
  }
  const previousTurnIds = /* @__PURE__ */ new Set();
  const run = async (turnOptions, start) => {
    const turn = copyTurnOptions(turnOptions, cwd);
    const running2 = life.begin(start);
    try {
      return await runCodexAppServerTurn(
        { ...turn, cwd },
        {
          client,
          thread,
          ownership: { kind: "owned", retire: life.retire },
          whyClosed: life.whyClosed,
          start,
          continuity: {
            previousTurnIds,
            onTurnId: (turnId) => {
              previousTurnIds.add(turnId);
            },
            onTurnStartSent: life.turnStartSent,
            onRunning: (now) => {
              running2.turn = now;
              mcp.turnRunning(now);
            }
          }
        }
      );
    } finally {
      life.finish(running2);
    }
  };
  return {
    sessionId: threadId,
    threadId,
    cwd,
    get closed() {
      return life.closed;
    },
    async runTurn(turnOptions) {
      assertAdmissible("codex", "turn", turnOptions, life.assertFree);
      return run(turnOptions, "turn");
    },
    async compact({ instructions, ...compactOptions } = {}) {
      assertAdmissible("codex", "compaction", compactOptions, life.assertFree);
      if (instructions?.trim()) throw invalidOptions("codex", "Codex compacts without instructions");
      return run({ ...compactOptions, prompt: "" }, "compact");
    },
    async steer({ prompt }) {
      if (life.closed) throw new SteerRejectedError("Codex app-server session is closed");
      const { turn, start } = life.running ?? {};
      if (!turn) throw new SteerRejectedError("Codex app-server session has no active turn");
      if (start === "compact") throw new SteerRejectedError("Codex is compacting the thread");
      return turn.steer(prompt);
    },
    onClose: life.onClose,
    close: life.close
  };
}
async function runCodexAppServer(opts, thread) {
  const { appServerClient } = opts;
  const env = ownEnv(opts.env);
  const claims = createThreadClaims();
  const runOn = (client, ownership, limits = {}) => runCodexAppServerTurn(
    { ...opts, ...limits },
    {
      client,
      ownership,
      thread,
      claimThread: (threadId) => claims.claim(homeOfClient(client), threadId),
      start: "turn"
    }
  );
  try {
    if (appServerClient) {
      checkLimits("codex", opts);
      return await runOn(appServerClient, { kind: "borrowed" });
    }
    return await runOneShot({
      provider: "codex",
      limits: limitsOf(opts),
      open: async (signal) => {
        if (thread.kind === "ordinary" && thread.resumeSessionId) {
          await threadVacated(codexHome(env), thread.resumeSessionId, signal);
          claims.claim(codexHome(env), thread.resumeSessionId);
        }
        const { client, stop } = await openCodexAppServer(
          {
            cwd: opts.cwd,
            signal,
            ...withoutUndefined({
              executablePath: opts.executablePath,
              env,
              spawnFn: opts.spawnFn
            })
          },
          async () => {
          }
        );
        return { client, close: stop };
      },
      runTurn: ({ client }, limits) => runOn(client, { kind: "owned", retire: client.close }, limits)
    });
  } finally {
    claims.release();
  }
}

// src/codex/exec.ts
import { spawn } from "node:child_process";
function buildIsolatedArgs(opts) {
  const args = [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "read-only"
  ];
  if (opts.model !== void 0) args.push("--model", opts.model);
  if (opts.appendSystemPrompt !== void 0) {
    args.push("-c", `developer_instructions=${JSON.stringify(opts.appendSystemPrompt)}`);
  }
  if (opts.effort !== void 0) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(opts.effort)}`);
  }
  for (const path of opts.imagePaths ?? []) args.push(`--image=${path}`);
  args.push("-");
  return args;
}
function execFailure(report, code) {
  const exit = code === null ? {} : { exitCode: code };
  if (report) {
    return codexTurnFailure(report.message ? `Codex error: ${report.message}` : "Codex error", report, exit);
  }
  if (code === 0) return void 0;
  return new CodexTurnError(`codex exec ended with ${code === null ? "no exit code" : `code ${code}`}`, {
    code: "process_exited",
    ...exit
  });
}
function createPlanReporter(callbacks) {
  let callId;
  let told;
  return ({ id, planItems, raw }) => {
    if (!planItems) return;
    const plan = JSON.stringify(planItems);
    if (plan === told) return;
    told = plan;
    callId ??= id ?? "plan";
    callbacks.onToolUse?.(planToolUse(callId, planItems, raw));
  };
}
async function runIsolatedCodex(opts) {
  const limits = startedNow(limitsOf(opts));
  return withCodexErrors(() => runExec(opts, limits));
}
async function runExec(opts, limits) {
  const child = spawnCli({
    cli: "codex",
    spawnFn: opts.spawnFn ?? spawn,
    command: opts.executablePath ?? "codex",
    args: buildIsolatedArgs(opts),
    cwd: opts.cwd,
    env: childEnv("codex", opts.env ?? process.env)
  });
  let sessionId;
  let latestUsage;
  let turnFailure;
  let lastError;
  const { turn, controls } = createTurnLife();
  const callbacks = callbacksUntil(() => turn.stopped.aborted, opts);
  const items = createCodexItemReporter({ callbacks, calls: createCodexCallReporter(callbacks) });
  const reportPlan = createPlanReporter(callbacks);
  const supervisor = superviseChild(child, {
    onOutputError: (error2) => void controls.interrupt(error2)
  });
  const stop = (reason) => {
    if (controls.interrupt(reason)) supervisor.stop();
  };
  controls.watch("codex", limits, stop);
  const handleLine = (line2) => {
    const event = decodeCodexExecLine(line2);
    switch (event?.type) {
      case void 0:
        return;
      case "error":
        lastError = event.error;
        return;
      case "turn.failed":
        turnFailure ??= event.error;
        return;
      case "thread.started": {
        const { threadId } = event;
        if (sessionId !== void 0) return;
        sessionId = threadId;
        callbacks.onSessionId?.(threadId);
        return;
      }
      case "turn.completed": {
        lastError = void 0;
        turnFailure = void 0;
        const usage = event.counts && codexTokenUsage(event.counts, opts.model, opts.contextWindow);
        if (!usage) return;
        latestUsage = usage;
        callbacks.onUsage?.(usage);
        return;
      }
      case "item.started":
      case "item.updated":
      case "item.completed":
        if (event.item.type === "todoList") reportPlan(event.item);
        else if (isReportedItem(event.item)) items.report(event.item, event.type === "item.completed");
        return;
      default:
        event;
    }
  };
  const takeIn = (what, work) => {
    if (turn.interruption) return;
    try {
      work();
    } catch (cause) {
      stop(runnerFailure("codex", what, cause));
    }
  };
  const stdout = createLineSplitter(handleLine, { onTooLong: stop });
  const stderr = createChunkDecoder((chunk) => callbacks.onStderr?.(chunk));
  child.stdout?.on("data", (chunk) => takeIn("stdout", () => stdout.push(chunk)));
  child.stderr?.on("data", (chunk) => takeIn("stderr", () => stderr.push(chunk)));
  if (turn.interruption) child.stdin?.destroy();
  else writePrompt(child, opts.prompt);
  const end = await supervisor.ended;
  if (end.kind !== "failed") {
    takeIn("stdout", stdout.flush);
    takeIn("stderr", stderr.flush);
  }
  const error = turn.interruption ?? (end.kind === "failed" ? spawnFailure(end.error, "codex", opts.cwd) : execFailure(turnFailure ?? lastError, end.kind === "exited" ? end.code : null));
  controls.end(
    error ? { error } : {
      result: { text: items.finalText.trim(), exitCode: 0, ...withoutUndefined({ sessionId, usage: latestUsage }) }
    }
  );
  return turn.ended;
}

// src/codex/one-shot.ts
async function runCodex(options) {
  checkLimits("codex", options);
  refuseUnsupportedCodexRunOptions(options);
  const cwd = resolve15(options.cwd);
  const opts = { ...copyTurnOptions(options, cwd), cwd };
  if (opts.forkConfig) opts.forkConfig = copyPlain("codex", "forkConfig", opts.forkConfig);
  const { appServerSession, ...sessionTurn } = opts;
  const { forkSessionId, forkConfig, isolated } = opts;
  if (forkConfig && (!forkSessionId || isolated)) refuse2("only a guarded fork can take fork config");
  const { model, appendSystemPrompt: developerInstructions } = opts;
  const thread = { cwd, model, developerInstructions };
  if (forkSessionId) {
    validateForkedRun(opts);
    return runCodexAppServer(
      opts,
      isolated ? { ...thread, kind: "isolated-fork", forkSessionId } : { ...thread, kind: "guarded-fork", forkSessionId, config: forkConfig }
    );
  }
  if (isolated) {
    validateIsolatedRun(opts);
    return runIsolatedCodex(opts);
  }
  validateAppServerRun(opts);
  if (appServerSession) return appServerSession.runTurn(sessionTurn);
  const { resumeSessionId, dangerouslyBypassApprovalsAndSandbox } = opts;
  return runCodexAppServer(opts, {
    ...thread,
    kind: "ordinary",
    resumeSessionId,
    dangerouslyBypassApprovalsAndSandbox
  });
}
function refuse2(message) {
  throw invalidOptions("codex", message);
}
function validateAppServerRun(opts) {
  if (opts.appServerClient && opts.appServerSession) {
    refuse2("Codex runs cannot use both appServerClient and appServerSession");
  }
  const launched = opts.env !== void 0 || opts.executablePath !== void 0 || opts.spawnFn !== void 0;
  if (opts.appServerClient && launched) refuse2("Codex runs on an appServerClient cannot override client options");
  if (!opts.appServerSession) return;
  if (opts.resumeSessionId) refuse2("Session-backed Codex runs cannot resume another session");
  if (opts.appendSystemPrompt !== void 0 || opts.dangerouslyBypassApprovalsAndSandbox || launched) {
    refuse2("Session-backed Codex runs cannot override thread or client options");
  }
  if (opts.cwd !== opts.appServerSession.cwd) refuse2("Codex run cwd must match the app-server session cwd");
}
function validateIsolatedRun(opts) {
  if (opts.appServerSession || opts.appServerClient) refuse2("isolated Codex runs cannot reuse app-server state");
  if (opts.resumeSessionId) refuse2("isolated Codex runs cannot resume a session");
  if (opts.dangerouslyBypassApprovalsAndSandbox) refuse2("isolated Codex runs cannot bypass approvals and sandboxing");
  if (opts.sandboxPolicy) refuse2("isolated Codex runs cannot override the sandbox policy");
  if (opts.turnCwd !== void 0) refuse2("isolated Codex runs cannot set a turn cwd");
  if (opts.serviceTier !== void 0) {
    refuse2("isolated Codex runs cannot set a service tier \u2014 codex exec has no equivalent");
  }
  const split = opts.imagePaths?.find((path) => path.includes(","));
  if (split !== void 0)
    refuse2(`isolated Codex runs cannot send an image whose path has a comma, where codex exec splits it: ${split}`);
}
function validateForkedRun(opts) {
  if (opts.appServerSession || opts.appServerClient) refuse2("forked Codex runs cannot reuse app-server state");
  if (opts.resumeSessionId) refuse2("forkSessionId and resumeSessionId are mutually exclusive");
  if (opts.dangerouslyBypassApprovalsAndSandbox) refuse2("forked Codex runs cannot bypass approvals and sandboxing");
  if (opts.isolated && opts.sandboxPolicy) refuse2("forked Codex runs cannot override the sandbox policy");
  if (opts.sandboxPolicy && opts.sandboxPolicy.type !== "readOnly")
    refuse2("forked Codex runs keep a read-only sandbox");
  if (opts.turnCwd !== void 0) refuse2("forked Codex runs cannot set a turn cwd");
}

// src/cli-options.ts
var FLAT_OPTION = /^(claude|codex|agy|opencode|hermes|grok)(Path|Env|Model|Profile|AppDataDir|GeminiDir)$/;
function refuseFlatOptions(config) {
  for (const [name, value] of Object.entries(config)) {
    const [, provider, setting = ""] = FLAT_OPTION.exec(name) ?? [];
    if (provider === void 0 || value === void 0) continue;
    const option = setting.charAt(0).toLowerCase() + setting.slice(1);
    throw invalidOptions(
      provider,
      `\`${name}\` is now \`clis.${provider}.${option}\``,
      "option_renamed"
    );
  }
}
function cliLaunch(provider, { path, env } = {}) {
  return { executable: path?.trim() ? path : provider, env };
}

// src/grok/client.ts
import { resolve as resolve16 } from "node:path";
var REQUEST_TIMEOUT_MS = 3e4;
var CACHED_LOGIN = "cached_token";
function grokAcpArgs(options) {
  const { model, effort, appendSystemPrompt } = options;
  return [
    "--no-auto-update",
    "--no-memory",
    ...appendSystemPrompt ? [`--rules=${appendSystemPrompt}`] : [],
    "agent",
    "--no-leader",
    ...model && model !== "default" ? ["--model", model] : [],
    ...effort ? ["--reasoning-effort", effort] : [],
    "stdio"
  ];
}
var SIGN_IN = "Sign in to Grok Build.";
function loginError(cause) {
  return new GrokTurnError(SIGN_IN, { kind: "auth_required", cause });
}
var grokTurnError = (message, options) => new GrokTurnError(message, options);
function grokRequestError(error) {
  return acpRequestError(error, {
    fallback: "Grok Build could not complete the request.",
    create: grokTurnError,
    // Grok answers with HTTP statuses as codes. A 403 or a word about a key may
    // be about a model or a team, which Grok's own message says better.
    read: ({ code }) => ({ status: optionalNumber(code), message: code === 401 ? SIGN_IN : void 0 })
  });
}
async function startGrokAcp(options) {
  return connectAcp({
    cli: "grok",
    label: "Grok Build",
    command: options.executablePath || "grok",
    args: grokAcpArgs(options),
    cwd: resolve16(options.cwd),
    env: childEnv("grok", options.env),
    spawnFn: options.spawnFn,
    signal: options.signal,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    protocolVersion: 1,
    clientCapabilities: { mcp: { http: true } },
    initializeTimeoutMs: REQUEST_TIMEOUT_MS,
    timedOut: (step) => new GrokTurnError(`Grok Build ${step} timed out`, { code: "timeout" }),
    toError: grokRequestError,
    handshake: async (initialized, client, step) => {
      if (initialized.protocolVersion !== 1 || !isRecord(initialized.agentCapabilities)) {
        throw new GrokTurnError("Unsupported Grok ACP version.", { kind: "unsupported", code: "unsupported_protocol" });
      }
      const methods = Array.isArray(initialized.authMethods) ? initialized.authMethods : [];
      if (!methods.some((method) => isRecord(method) && method.id === CACHED_LOGIN)) throw loginError();
      await step(
        "authenticate",
        client.request("authenticate", { methodId: CACHED_LOGIN, _meta: { headless: true } }, null),
        REQUEST_TIMEOUT_MS
      );
      return { capabilities: acpCapabilities(initialized) };
    }
  });
}
async function openGrokConversation({ client, agent: { capabilities } }, source, params) {
  const conversation = await openAcpSession(client, {
    source,
    label: "Grok Build",
    capabilities,
    params,
    timeoutMs: REQUEST_TIMEOUT_MS,
    resumeMethod: "session/load",
    canResume: capabilities.loadSession === true,
    fail: grokTurnError,
    toError: (error) => source.kind === "resume" && error instanceof JsonRpcError && /session (?:not found|does not exist)/i.test(error.message) ? grokTurnError("Grok session not found.", { kind: "invalid_request", code: "session_not_found", cause: error }) : grokRequestError(error)
  });
  const answered = conversation.opened.sessionId;
  if (answered && answered !== conversation.sessionId) {
    throw grokTurnError("Grok loaded another session than the one asked for.", { code: "wrong_session" });
  }
  return conversation;
}

// src/grok/models.ts
var DISCOVERY_TIMEOUT_MS4 = 6e4;
function grokSessionModels(opened) {
  const options = parseConfigOptions(opened.configOptions) ?? [];
  const model = findOption(options, "model");
  const effort = findOption(options, "thought_level");
  const models = isRecord(opened.models) ? opened.models : {};
  const current = model?.currentValue ?? models.currentModelId;
  const choices = model?.values.length ? model.values : (Array.isArray(models.availableModels) ? models.availableModels : []).filter(isRecord).map((choice) => ({ value: choice.modelId, name: choice.name }));
  return choices.flatMap(({ value, name }) => {
    if (typeof value !== "string") return [];
    const isCurrent2 = value === current;
    const effortsKnown = isCurrent2 && Boolean(effort ?? model?.values.length);
    return [
      {
        id: value,
        label: typeof name === "string" ? name : value,
        isCurrent: isCurrent2,
        efforts: isCurrent2 && effort ? effort.values.map((choice) => choice.value) : [],
        ...effortsKnown ? {} : { effortsKnown },
        ...isCurrent2 && effort?.currentValue ? { defaultEffort: effort.currentValue } : {}
      }
    ];
  });
}
function listGrokModels(options) {
  const { cwd, env, executablePath = "grok", spawnFn, signal } = ownOptions(options);
  return readThrowawaySession({
    cwd,
    executablePath,
    tempPrefix: "agent-cli-runner-grok-models-",
    timeoutMs: DISCOVERY_TIMEOUT_MS4,
    signal,
    open: (start) => openThrowaway(
      start,
      (folder) => startGrokAcp({
        cwd: folder,
        env,
        executablePath: start.executablePath,
        signal: start.signal,
        ...withoutUndefined({ spawnFn })
      }),
      (started) => openGrokConversation(started, { kind: "new" }, { cwd: start.cwd, mcpServers: [] })
    ),
    async read({ client, sessionId, opened }) {
      const option = findOption(parseConfigOptions(opened.configOptions) ?? [], "model");
      if (!option?.values.length) return grokSessionModels(opened);
      return discoverAcpModels(client, sessionId, opened.configOptions, {
        skipFailedModels: true,
        fail: grokTurnError
      });
    },
    toError: grokRequestError,
    timedOut: (cause) => grokTurnError("Grok model discovery timed out", { code: "timeout", cause })
  });
}

// src/models/shared.ts
function configuredClis({
  clis: { claude, codex, agy, opencode, hermes, grok } = {}
}) {
  const model = (cli) => cli?.model?.trim() || void 0;
  return {
    claude: cliLaunch("claude", claude),
    codex: { ...cliLaunch("codex", codex), model: model(codex) },
    agy: {
      ...cliLaunch("agy", agy),
      model: model(agy),
      appDataDir: agy?.appDataDir || void 0,
      geminiDir: agy?.geminiDir || void 0
    },
    opencode: { ...cliLaunch("opencode", opencode), model: model(opencode) },
    hermes: { ...cliLaunch("hermes", hermes), model: model(hermes), profile: hermes?.profile },
    grok: { ...cliLaunch("grok", grok), model: model(grok) }
  };
}
function optionLabel(value) {
  if (value === "xhigh") return "Extra High";
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}
function effortOptions(efforts) {
  return efforts.map((effort) => ({ id: effort, label: optionLabel(effort) }));
}
function uniqueValues(values) {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

// src/models/acp.ts
function modelSettings(model, hostDefault) {
  const efforts = model?.efforts ?? [];
  return {
    efforts: effortOptions(efforts),
    ...model && model.effortsKnown !== false ? {} : { effortsKnown: false },
    serviceTiers: (model?.serviceTiers ?? []).map((tier) => ({ id: tier, name: optionLabel(tier), description: "" })),
    // The host's default wins where the model offers it, so the UI matches
    // what a run without a saved effort sends; the agent's own default otherwise.
    defaultEffort: [hostDefault, model?.defaultEffort].find((effort) => effort && efforts.includes(effort)) ?? null
  };
}
async function acpCatalog({ configuredDescription, defaultEffort: defaultEffort2 }, agent) {
  const { name, configured } = agent;
  const supportsCustomModel = agent.customModels === true;
  let discovered = [];
  let discoveryError;
  try {
    discovered = await agent.discover();
  } catch (error) {
    if (!configured) throw error;
    discoveryError = errorMessage(error);
  }
  if (discovered.length === 0 && configured) {
    return {
      source: agent.source.config,
      ...withoutUndefined({ discoveryError }),
      supportsCustomModel,
      models: [
        {
          id: configured,
          label: configured,
          description: configuredDescription,
          efforts: effortOptions(defaultEffort2 ? [defaultEffort2] : []),
          effortsKnown: false,
          serviceTiers: [],
          defaultEffort: defaultEffort2 ?? null,
          isDefault: true
        }
      ]
    };
  }
  if (discovered.length === 0 && agent.requireModels) {
    throw new Error(`${name} offered no models: sign in to a provider, or set a configured model`);
  }
  const current = discovered.find((model) => model.isCurrent);
  return {
    source: agent.source.acp,
    supportsCustomModel,
    models: [
      {
        id: "default",
        label: current ? `Default (${current.label})` : "Default",
        description: `Keep the model ${name} selects for this account`,
        ...modelSettings(current, defaultEffort2),
        isDefault: true
      },
      ...discovered.map((model) => ({
        id: model.id,
        label: model.label,
        ...modelSettings(model, defaultEffort2),
        isDefault: false
      }))
    ]
  };
}
function agyCatalog(from, discover) {
  const { cwd } = from;
  const { executable: executablePath, env, model, appDataDir, geminiDir } = from.clis.agy;
  return acpCatalog(from, {
    name: "agy",
    source: { acp: "agy-acp", config: "agy-config" },
    configured: model,
    discover: () => discover({
      cwd,
      executablePath,
      ...withoutUndefined({ appDataDir, geminiDir, env })
    })
  });
}
function opencodeCatalog(from, discover) {
  const { cwd } = from;
  const { executable: executablePath, env, model } = from.clis.opencode;
  return acpCatalog(from, {
    name: "OpenCode",
    source: { acp: "opencode-acp", config: "opencode-config" },
    configured: model,
    discover: () => discover({ cwd, executablePath, ...withoutUndefined({ env }) }),
    requireModels: true
  });
}
function hermesCatalog(from, discover) {
  const { cwd } = from;
  const { executable: executablePath, env, model, profile } = from.clis.hermes;
  return acpCatalog(from, {
    name: "Hermes",
    source: { acp: "hermes-acp", config: "hermes-config" },
    configured: model,
    discover: () => discover({
      cwd,
      executablePath,
      ...withoutUndefined({ profile, env })
    }),
    requireModels: true,
    // Hermes switches to any `provider:model` it can resolve.
    customModels: true
  });
}
function grokCatalog(from, discover) {
  const { cwd } = from;
  const { executable: executablePath, env, model } = from.clis.grok;
  return acpCatalog(from, {
    name: "Grok Build",
    source: { acp: "grok-acp", config: "grok-config" },
    configured: model,
    discover: () => discover({ cwd, executablePath, ...withoutUndefined({ env }) }),
    requireModels: true
  });
}

// src/models/claude.ts
var CLAUDE_KNOWN_ALIASES = ["opus", "sonnet", "haiku"];
var CLAUDE_FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
function optionBlock(help, option) {
  const start = help.indexOf(option);
  if (start < 0) return "";
  const remainder = help.slice(start);
  const nextOption = remainder.slice(option.length).search(/\n\s{2}--[a-z]/i);
  return nextOption < 0 ? remainder : remainder.slice(0, option.length + nextOption);
}
function parseClaudeCliHelp(help) {
  const modelHelp = optionBlock(help, "--model <model>");
  const aliasHelp = modelHelp.split(/\bor\s+a\s+model(?:'s)?\b/i)[0] ?? "";
  const aliases = uniqueValues([...aliasHelp.matchAll(/'([^']+)'/g)].map((match) => match[1] ?? "")).filter(
    (alias) => /^[a-z0-9][a-z0-9._[\]-]*$/i.test(alias)
  );
  const effortHelp = optionBlock(help, "--effort <level>");
  const effortList = effortHelp.match(/\(([^)]+)\)/)?.[1] ?? "";
  const efforts = uniqueValues(effortList.split(","));
  return { aliases, efforts };
}
async function readClaudeCliCapabilities(executablePath, cwd, env, signal) {
  const { stdout, stderr, exitCode } = await execCli(executablePath, ["--help"], {
    env: childEnv("claude", env),
    cwd,
    timeoutMs: 5e3,
    ...signal ? { signal } : {}
  });
  if (exitCode !== 0) throw new Error(`${executablePath} --help exited with code ${exitCode}`);
  return parseClaudeCliHelp(`${stdout}
${stderr}`);
}
function claudeModels(capabilities, hostDefault) {
  const aliases = uniqueValues([...capabilities.aliases, ...CLAUDE_KNOWN_ALIASES]);
  const discovered = uniqueValues(capabilities.efforts);
  const effortIds = discovered.length > 0 ? discovered : uniqueValues([...CLAUDE_FALLBACK_EFFORTS, hostDefault ?? ""]);
  const defaultEffort2 = effortIds.find((effort) => effort === hostDefault) ?? null;
  const efforts = () => effortOptions(effortIds);
  return [
    {
      id: "default",
      label: "Default",
      description: "Use the model selected by Claude Code and your account",
      efforts: efforts(),
      serviceTiers: [],
      defaultEffort: defaultEffort2,
      isDefault: true
    },
    ...aliases.filter((alias) => alias !== "default").map((alias) => ({
      id: alias,
      label: optionLabel(alias),
      description: `Latest model exposed by Claude Code's ${alias} alias`,
      efforts: efforts(),
      serviceTiers: [],
      defaultEffort: defaultEffort2,
      isDefault: false
    }))
  ];
}
async function claudeCatalog({ clis: { claude }, defaultEffort: defaultEffort2, cwd }, discover) {
  let source = "claude-cli";
  let discoveryError;
  let capabilities;
  try {
    capabilities = await discover(claude.executable, cwd, claude.env);
  } catch (error) {
    source = "claude-fallback";
    discoveryError = errorMessage(error);
    capabilities = { aliases: [], efforts: [] };
  }
  return {
    source,
    ...withoutUndefined({ discoveryError }),
    supportsCustomModel: true,
    models: claudeModels(capabilities, defaultEffort2)
  };
}

// src/models/codex.ts
var MAX_CODEX_MODEL_PAGES = 50;
function decodeModel(value) {
  if (!isRecord(value) || typeof value.model !== "string" || !value.model.trim()) return void 0;
  return {
    model: value.model,
    ...withoutUndefined({
      displayName: optionalString(value.displayName),
      description: optionalString(value.description),
      hidden: optionalBoolean(value.hidden),
      isDefault: optionalBoolean(value.isDefault),
      defaultReasoningEffort: optionalString(value.defaultReasoningEffort),
      supportedReasoningEfforts: decodeEfforts(value.supportedReasoningEfforts),
      serviceTiers: Array.isArray(value.serviceTiers) ? value.serviceTiers.flatMap(decodeTier) : void 0
    })
  };
}
function decodeEfforts(value) {
  if (!Array.isArray(value)) return void 0;
  const efforts = value.flatMap(
    (entry) => isRecord(entry) && typeof entry.reasoningEffort === "string" ? [{ reasoningEffort: entry.reasoningEffort }] : []
  );
  return efforts.length > 0 || value.length === 0 ? efforts : void 0;
}
function decodeTier(value) {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.name !== "string") return [];
  return [{ id: value.id, name: value.name, description: optionalString(value.description) ?? "" }];
}
function answeredModels(answer) {
  const { data, nextCursor } = optionalRecord(answer) ?? {};
  if (!Array.isArray(data)) return void 0;
  return {
    models: data.map(decodeModel).filter((model) => model !== void 0),
    nextCursor: optionalString(nextCursor)
  };
}
async function collectCodexModels(requestPage) {
  const models = [];
  const asked = /* @__PURE__ */ new Set();
  let cursor;
  do {
    if (asked.has(cursor)) throw new CodexTurnError("Codex answered model/list with a page it had already given");
    if (asked.size === MAX_CODEX_MODEL_PAGES)
      throw new CodexTurnError(`Codex's model/list has more than ${MAX_CODEX_MODEL_PAGES} pages`);
    asked.add(cursor);
    const reply = await requestPage(cursor);
    const page = answeredModels(reply);
    if (!page) throw new CodexTurnError("Codex answered model/list without a list of models");
    models.push(...page.models);
    cursor = page.nextCursor;
  } while (cursor);
  return models;
}
function listCodexModels(executablePath, cwd, env, signal) {
  return withCodexAppServer(
    { executablePath, cwd, ...withoutUndefined({ env, signal }) },
    (client) => collectCodexModels((cursor) => client.request("model/list", cursor ? { cursor } : {}))
  );
}
function codexModel(model, isDefault, hostDefault) {
  const supported = model.supportedReasoningEfforts?.map(({ reasoningEffort }) => reasoningEffort);
  const providerDefault = model.defaultReasoningEffort?.trim() || void 0;
  const discovered = uniqueValues([...supported ?? [], providerDefault ?? ""]);
  const hostChoice = supported ? discovered.find((effort) => effort === hostDefault) : hostDefault;
  const defaultEffort2 = hostChoice ?? providerDefault ?? null;
  return {
    id: model.model,
    label: model.displayName?.trim() || model.model,
    ...model.description?.trim() ? { description: model.description.trim() } : {},
    efforts: effortOptions(uniqueValues([...discovered, defaultEffort2 ?? ""])),
    ...supported ? {} : { effortsKnown: false },
    serviceTiers: (model.serviceTiers ?? []).map((tier) => ({ ...tier })),
    defaultEffort: defaultEffort2,
    isDefault
  };
}
async function codexCatalog({ clis: { codex }, configuredDescription, defaultEffort: defaultEffort2, cwd }, discover) {
  const configured = codex.model;
  let source = "codex-app-server";
  let discoveryError;
  let discovered = [];
  try {
    discovered = await discover(codex.executable, cwd, codex.env);
  } catch (error) {
    if (!configured) throw error;
    source = "codex-config";
    discoveryError = errorMessage(error);
  }
  const visible = discovered.map((model) => ({ ...model, model: model.model.trim() })).filter((model) => !model.hidden && model.model);
  if (configured && !visible.some((model) => model.model === configured)) {
    visible.unshift({ model: configured, description: configuredDescription });
  }
  return {
    source,
    ...withoutUndefined({ discoveryError }),
    supportsCustomModel: false,
    models: visible.map(
      (model) => codexModel(model, configured ? model.model === configured : model.isDefault === true, defaultEffort2)
    )
  };
}

// src/models/selection.ts
function legacyAgyFamily(catalog, model) {
  if (catalog.provider !== "agy") return void 0;
  const families = catalog.models.filter(({ id }) => id !== "default" && model.startsWith(`${id}-`));
  return families.sort((a, b) => b.id.length - a.id.length)[0];
}
function defaultEffort(model, listed, family) {
  if (!family || !model) return listed?.defaultEffort ?? null;
  const named = model.slice(family.id.length + 1);
  return family.efforts.some(({ id }) => id === named) ? named : null;
}
function allowedEfforts(catalog, option) {
  if (option) return option.effortsKnown === false ? void 0 : option.efforts.map(({ id }) => id);
  return catalog.provider === "claude" ? CLAUDE_FALLBACK_EFFORTS : void 0;
}
function validateSelection(catalog, input) {
  const model = input.model?.trim() || null;
  const markedDefault = catalog.models.find((candidate) => candidate.isDefault);
  const defaultOption = markedDefault ?? catalog.models[0];
  const listed = model ? catalog.models.find((candidate) => candidate.id === model) : defaultOption;
  const family = model && !listed ? legacyAgyFamily(catalog, model) : void 0;
  const option = listed ?? family;
  if (model && !option && !catalog.supportsCustomModel) {
    throw new Error(`Model is not available: ${model}`);
  }
  const effort = input.effort === void 0 ? defaultEffort(model, listed ?? defaultOption, family) : input.effort?.trim() || null;
  const allowed = allowedEfforts(catalog, option ?? markedDefault);
  if (effort && allowed && !allowed.includes(effort)) {
    throw new Error(`${model ?? "Default model"} does not support effort ${effort}`);
  }
  const serviceTier = input.serviceTier?.trim() || null;
  if (serviceTier && !option?.serviceTiers.some((candidate) => candidate.id === serviceTier)) {
    throw new Error(`${model ?? "Default model"} does not support service tier ${serviceTier}`);
  }
  return { model, effort, serviceTier };
}

// src/model-catalog.ts
async function hostsAnswer(signal, reading) {
  await settledWithin(reading, void 0, signal);
  if (signal?.aborted) throw new AbortError();
  return reading;
}
var readUntil = (signal, own, hosts) => (path, cwd, env) => hosts ? hostsAnswer(signal, hosts(path, cwd, env, signal)) : own(path, cwd, env, signal);
var listUntil = (signal, own, hosts) => (listing) => {
  const stoppable = { ...listing, ...withoutUndefined({ signal }) };
  return hosts ? hostsAnswer(signal, hosts(stoppable)) : own(stoppable);
};
function createModelCatalogService(config = {}, deps = {}) {
  refuseFlatOptions(config);
  const now = deps.now ?? (() => /* @__PURE__ */ new Date());
  const { configuredModelDescription: configuredDescription = "Configured model" } = config;
  const defaultEffort2 = config.defaultEffort?.trim() || void 0;
  const catalogs = {
    claude: (from, signal) => claudeCatalog(from, readUntil(signal, readClaudeCliCapabilities, deps.getClaudeCapabilities)),
    codex: (from, signal) => codexCatalog(from, readUntil(signal, listCodexModels, deps.listCodexModels)),
    agy: (from, signal) => agyCatalog(
      from,
      listUntil(signal, (listing) => listAgyModels(listing), deps.listAgyModels)
    ),
    opencode: (from, signal) => opencodeCatalog(
      from,
      listUntil(signal, (listing) => listOpencodeModels(listing), deps.listOpencodeModels)
    ),
    hermes: (from, signal) => hermesCatalog(
      from,
      listUntil(signal, (listing) => listHermesModels(listing), deps.listHermesModels)
    ),
    grok: (from, signal) => grokCatalog(
      from,
      listUntil(signal, (listing) => listGrokModels(listing), deps.listGrokModels)
    )
  };
  return {
    async getCatalog(provider, cwd, { signal } = {}) {
      if (signal?.aborted) throw new AbortError();
      const reading = catalogs[provider](
        { clis: configuredClis(config), configuredDescription, defaultEffort: defaultEffort2, cwd },
        signal
      );
      await settledWithin(reading, void 0);
      if (signal?.aborted) throw new AbortError();
      const contents = await reading;
      return { provider, fetchedAt: now().toISOString(), ...contents };
    },
    validateSelection
  };
}

// src/updates/agy-install.ts
import { join as join8 } from "node:path";

// src/updates/homebrew.ts
function homebrewCaskAt(path) {
  const match = path.match(/^(.+)\/Caskroom\/([^/]+)\/[^/]+\//);
  if (!match) return null;
  return { cask: match[2], brew: `${match[1]}/bin/brew` };
}
function homebrewFormulaAt(path) {
  const match = path.match(/^(.+)\/Cellar\/([^/]+)\/[^/]+\//);
  if (!match) return null;
  return { formula: match[2], brew: `${match[1]}/bin/brew` };
}
function homebrewFormulaApiUrl(formula) {
  return `https://formulae.brew.sh/api/formula/${formula}.json`;
}
function homebrewCaskApiUrl(cask) {
  return `https://formulae.brew.sh/api/cask/${cask}.json`;
}
function createBrewQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => void 0);
    return run;
  };
}

// src/updates/json.ts
function parseJsonRecord(text) {
  try {
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function jsonVersion(text) {
  const version2 = parseJsonRecord(text)?.version;
  return typeof version2 === "string" ? parseVersion(version2) : null;
}

// src/updates/paths.ts
import { realpath as realpath2 } from "node:fs/promises";
var slashed = (path) => path.replaceAll("\\", "/").replace(/\/+$/, "");
var followed = (path) => realpath2(path).catch(() => path);
async function pathWithin(real, folder) {
  const start = `${slashed(await followed(folder))}/`;
  const path = slashed(real);
  return path.startsWith(start) ? path.slice(start.length) : void 0;
}

// src/updates/agy-install.ts
var AGY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
var RELEASE_URL_PREFIX = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";
function antigravityCliTarget(platform = process.platform, arch = process.arch, musl2 = false) {
  if (!["darwin", "linux", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) return null;
  const os = platform === "win32" ? "windows" : platform;
  return `${os}_${arch === "x64" ? "amd64" : arch}${platform === "linux" && musl2 ? "_musl" : ""}`;
}
var musl;
function isMusl() {
  if (process.platform !== "linux") return false;
  if (musl === void 0) {
    const report = process.report?.getReport?.();
    musl = !report?.header?.glibcVersionRuntime;
  }
  return musl;
}
function agyManifestUrl(platform = process.platform) {
  const target = antigravityCliTarget(platform, process.arch, platform === "linux" && isMusl());
  return target ? `${AGY_MANIFEST_BASE}/${target}.json` : null;
}
function parseAgyManifest(text) {
  const manifest = parseJsonRecord(text);
  if (!manifest) return null;
  const { version: version2, url, sha512 } = manifest;
  if (typeof version2 !== "string" || !/^\d+\.\d+\.\d+$/.test(version2)) return null;
  if (typeof url !== "string" || !url.startsWith(`${RELEASE_URL_PREFIX}${version2}-`)) return null;
  if (typeof sha512 !== "string" || !/^[a-fA-F0-9]{128}$/.test(sha512)) return null;
  return version2;
}
async function resolveAgyInstall(executable, env, { platform = process.platform } = {}) {
  const real = await resolveRealPath(executable, env, { platform });
  if (!real) return { kind: "unknown" };
  const cask = homebrewCaskAt(real);
  if (cask) return cask.cask === "antigravity-cli" ? { kind: "homebrew", ...cask } : { kind: "unknown" };
  const file = await pathWithin(real, join8(homeFolder(env, platform), ".local", "bin"));
  return { kind: file === "agy" ? "native" : "unknown" };
}

// src/updates/claude-install.ts
import { join as join9 } from "node:path";

// src/updates/npm-global.ts
function nonNpmManagerNamedIn(rawPath) {
  const normalized = slashed(rawPath).toLowerCase();
  if (normalized.includes("/.bun/install/global/")) return "bun";
  if (/\/pnpm\/global\//.test(normalized)) return "pnpm";
  if (normalized.includes("/yarn/global/") || normalized.includes("/yarn/data/global/")) return "yarn";
  return null;
}
function bunGlobalFolders(env, platform) {
  const value = (name) => envValue(env, name, platform) || void 0;
  const home = (platform === "win32" ? value("USERPROFILE") : void 0) ?? homeFolder(env, platform);
  const bun = slashed(value("BUN_INSTALL") ?? `${slashed(value("XDG_CACHE_HOME") ?? home)}/.bun`);
  return {
    packages: `${slashed(value("BUN_INSTALL_GLOBAL_DIR") ?? `${bun}/install/global`)}/node_modules`,
    bin: value("BUN_INSTALL_BIN") ?? `${bun}/bin`
  };
}
var comparable = (path, platform) => platform === "win32" ? slashed(path).toLowerCase() : slashed(path);
var comparableFolder = async (named, platform) => comparable(await followed(named), platform);
var sameFolder = async (one, other, platform) => await comparableFolder(one, platform) === await comparableFolder(other, platform);
async function globalNpmManagerAt(realPath, packageName, { platform, env, globalFolder }) {
  const path = comparable(realPath, platform);
  const at = path.lastIndexOf(`/node_modules/${packageName}/`);
  if (at === -1) return null;
  const copy = `${path.slice(0, at)}/node_modules/${packageName}`;
  const isEntryOf = async (packages) => copy === await comparableFolder(`${slashed(packages)}/${packageName}`, platform);
  if (await isEntryOf(bunGlobalFolders(env, platform).packages)) return "bun";
  const named = nonNpmManagerNamedIn(path);
  if (named === "pnpm" || named === "yarn") {
    const answer = await globalFolder(named);
    if (answer && await isEntryOf(named === "yarn" ? `${slashed(answer)}/node_modules` : answer)) return named;
  }
  if (platform === "win32") {
    const appData = envValue(env, "APPDATA", platform);
    if (appData && await isEntryOf(`${slashed(appData)}/npm/node_modules`)) return "npm";
  } else if (!path.slice(0, at).endsWith("/lib")) {
    return null;
  }
  const global = await globalFolder("npm");
  return global && await isEntryOf(global) ? "npm" : null;
}

// src/updates/claude-install.ts
var CLAUDE_CASKS = /* @__PURE__ */ new Map([
  ["claude-code", "stable"],
  ["claude-code@latest", "latest"]
]);
function line(output, label) {
  const match = output.match(new RegExp(`^${label}:[ \\t]*(.+?)[ \\t]*$`, "im"));
  return match?.[1] ?? null;
}
function parseClaudeDoctor(output) {
  const running2 = line(output, "Running")?.split(/\s/)[0]?.toLowerCase() ?? null;
  const configInstallMethod = line(output, "Config install method")?.split(/\s/)[0]?.toLowerCase() ?? null;
  if (!running2 && !configInstallMethod) return null;
  const rawChannel = line(output, "Auto-update channel")?.toLowerCase();
  return {
    running: running2,
    packageManager: line(output, "Package manager"),
    path: line(output, "Path"),
    invoked: line(output, "Invoked"),
    configInstallMethod,
    channel: rawChannel === "stable" || rawChannel === "latest" ? rawChannel : null
  };
}
function globalPackageManager(path) {
  const manager = nonNpmManagerNamedIn(path);
  if (manager) return manager;
  if (slashed(path).toLowerCase().includes("/.pnpm/")) return "pnpm";
  return null;
}
function classifyClaudeInstall(realPath, doctor) {
  const paths = [realPath, doctor?.path, doctor?.invoked].filter((path) => Boolean(path));
  for (const path of paths) {
    const cask = homebrewCaskAt(path);
    if (!cask) continue;
    const channel2 = CLAUDE_CASKS.get(cask.cask);
    return channel2 ? { kind: "homebrew", ...cask, channel: channel2 } : { kind: "other", manager: "homebrew" };
  }
  for (const path of paths) {
    const manager = globalPackageManager(path);
    if (manager) return { kind: "other", manager };
  }
  if (!doctor) return { kind: "unknown" };
  const { channel } = doctor;
  switch (doctor.running) {
    case "native":
      return { kind: "native", channel };
    case "npm-global":
    case "npm-local":
      return { kind: "npm", channel };
    case "package-manager":
      return { kind: "other", manager: doctor.packageManager ?? "a package manager" };
    case "development":
      return { kind: "other", manager: "development" };
    case null:
      break;
    default:
      return { kind: "unknown" };
  }
  switch (doctor.configInstallMethod) {
    case "native":
      return { kind: "native", channel };
    case "global":
    case "local":
      return { kind: "npm", channel };
    default:
      return { kind: "unknown" };
  }
}
async function isNativeClaudePath(realPath, env, platform) {
  return await pathWithin(realPath, join9(homeFolder(env, platform), ".local", "share", "claude", "versions")) !== void 0;
}
async function resolveClaudeInstall(executable, env, doctorOutput, { platform = process.platform } = {}) {
  const realPath = await resolveRealPath(executable, env, { platform });
  const classified = classifyClaudeInstall(realPath, doctorOutput === null ? null : parseClaudeDoctor(doctorOutput));
  if (doctorOutput === null && classified.kind === "unknown" && realPath && await isNativeClaudePath(realPath, env, platform)) {
    return { kind: "unknown", likelyNative: true };
  }
  return classified;
}

// src/updates/codex-install.ts
var CODEX_GITHUB_LATEST_URL = "https://github.com/openai/codex/releases/latest";
var CODEX_NPM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
var CODEX_NPM_PACKAGE = "@openai/codex";
function parseCodexReleaseTag(location) {
  const match = /\/releases\/tag\/(?:rust-)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[/?#]|$)/.exec(location);
  return match?.[1] ?? null;
}
async function codexInstallAt(real, codexHome2, lookup) {
  const cask = homebrewCaskAt(real);
  if (cask) return cask.cask === "codex" ? { kind: "homebrew", ...cask } : { kind: "other" };
  const inHome = await pathWithin(real, codexHome2);
  if (inHome?.startsWith("packages/standalone/releases/")) return { kind: "standalone" };
  const manager = await globalNpmManagerAt(real, CODEX_NPM_PACKAGE, lookup);
  if (manager === "npm" || manager === "bun" || manager === "pnpm") return { kind: manager };
  return { kind: "other" };
}
async function resolveCodexInstall(executable, env, { platform = process.platform, globalFolder }) {
  const real = await resolveRealPath(executable, env, { platform });
  if (!real) return { kind: "other" };
  return codexInstallAt(real, codexHome(env, platform), { platform, env, globalFolder });
}

// src/updates/opencode-install.ts
import { realpath as realpath3, stat as stat3 } from "node:fs/promises";
import { dirname as dirname2, join as join10 } from "node:path";
var OPENCODE_NPM_PACKAGE = "@opencode/cli";
var OPENCODE_NPM_URL = `https://registry.npmjs.org/${OPENCODE_NPM_PACKAGE}`;
async function opencodeInstallAt(real, home, lookup) {
  const formula = homebrewFormulaAt(real);
  if (formula) return formula.formula === "opencode" ? { kind: "homebrew", ...formula } : { kind: "unknown" };
  if (await pathWithin(real, join10(home, ".opencode", "bin")) === "opencode") return { kind: "curl" };
  const manager = await globalNpmManagerAt(real, OPENCODE_NPM_PACKAGE, lookup);
  return manager ? { kind: manager } : { kind: "unknown" };
}
var isDirectory = (path) => stat3(path).then(
  (info) => info.isDirectory(),
  () => false
);
async function windowsPackageFolder(shim, env) {
  const dir = dirname2(shim);
  const beside = join10(dir, "node_modules", OPENCODE_NPM_PACKAGE);
  if (await isDirectory(beside)) return realpath3(beside);
  const bun = bunGlobalFolders(env, "win32");
  if (!await sameFolder(dir, bun.bin, "win32")) return void 0;
  const global = join10(bun.packages, OPENCODE_NPM_PACKAGE);
  return await isDirectory(global) ? realpath3(global) : void 0;
}
async function resolveOpencodeInstall(executable, env, { platform = process.platform, globalFolder }) {
  const lookup = { platform, env, globalFolder };
  const home = homeFolder(env, platform);
  if (platform === "win32") {
    const found = resolveExecutable(executable, env, { platform });
    if (!found) return { kind: "unknown" };
    const folder = await windowsPackageFolder(await followed(found), env);
    return folder ? opencodeInstallAt(join10(folder, "bin", "opencode"), home, lookup) : { kind: "unknown" };
  }
  const real = await resolveRealPath(executable, env, { platform });
  return real ? opencodeInstallAt(real, home, lookup) : { kind: "unknown" };
}
function stableVersion(value) {
  const parsed = parseVersion(value);
  return parsed?.version === value && parsed.major === OPENCODE_MAJOR && parsed.prerelease.length === 0 ? parsed : void 0;
}
function latestOpencode2(text) {
  const document = parseJsonRecord(text);
  if (!document) return null;
  const tags = isRecord(document["dist-tags"]) ? document["dist-tags"] : {};
  if (typeof tags.latest === "string" && stableVersion(tags.latest)) return tags.latest;
  const versions = isRecord(document.versions) ? Object.keys(document.versions) : [];
  const listed = versions.map(stableVersion).filter((version2) => version2 !== void 0);
  return listed.sort(compareVersions).at(-1)?.version ?? null;
}

// src/updates/results.ts
function status({ provider, checkedAt, canApply }, fields3) {
  return {
    provider,
    state: fields3.state,
    canApply,
    installedVersion: fields3.installedVersion ?? null,
    latestVersion: fields3.latestVersion ?? null,
    channel: fields3.channel ?? null,
    checkedAt,
    reason: fields3.reason
  };
}
function unknownStatus(checked, reason, installed) {
  return status(checked, { state: "unknown", reason, installedVersion: installed.version });
}
function comparedStatus(checked, installed, latest2, channel = null) {
  if (!latest2) return { ...unknownStatus(checked, "version_unavailable", installed), channel };
  return status(checked, {
    state: compareVersions(installed, latest2) < 0 ? "update_available" : "current",
    installedVersion: installed.version,
    latestVersion: latest2.version,
    channel,
    reason: null
  });
}
function refusal(provider, reason, error, output = "") {
  return { provider, ok: false, exitCode: null, output, error, reason };
}
function nothingToInstall(provider, output) {
  return { provider, ok: true, exitCode: null, output, error: null, reason: null };
}
function failureFromError(provider, { executable, args, timeoutMs }, error) {
  const output = printedBefore(error).join("\n");
  if (isMissingExecutable(error)) {
    return refusal(provider, "cli_not_found", `${executable} was not found.`, output);
  }
  if (isTimeoutError(error)) {
    return refusal(
      provider,
      "timed_out",
      `${executable} ${args.join(" ")} timed out after ${formatTimeout(timeoutMs)}.`,
      output
    );
  }
  return refusal(provider, null, errorMessage(error), output);
}
function formatTimeout(timeoutMs) {
  if (timeoutMs % 6e4 === 0) {
    const minutes = timeoutMs / 6e4;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = timeoutMs / 1e3;
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

// src/updates/shared.ts
var CHECK_TIMEOUT_MS = 5e3;
var APPLY_TIMEOUT_MS = 10 * 60 * 1e3;
function createUpdateTools(deps, now) {
  const runCommand = deps.runCommand ?? execCli;
  const fetchText = deps.fetchText ?? defaultFetchText;
  const fetchRedirect = deps.fetchRedirect ?? defaultFetchRedirect;
  const brewQueue = createBrewQueue();
  async function probe(executable, args, env, timeoutMs = CHECK_TIMEOUT_MS) {
    try {
      const { stdout, stderr, exitCode } = await runCommand(executable, args, { env, timeoutMs });
      const output = combinedOutput(stdout, stderr);
      return exitCode === 0 ? { ok: true, exitCode, stdout, output } : { ok: false, exitCode, stdout, output };
    } catch (error) {
      return { ok: false, exitCode: null, error, step: { executable, args, timeoutMs } };
    }
  }
  async function probeVersion({ executable, env }, args = ["--version"]) {
    const answer = await probe(executable, args, env);
    if (!answer.ok) {
      const missing = answer.exitCode === null && isMissingExecutable(answer.error);
      return { ok: false, reason: missing ? "cli_not_found" : "check_failed", probe: answer };
    }
    const version2 = parseVersion(answer.output);
    return version2 ? { ok: true, version: version2 } : { ok: false, reason: "version_unavailable", probe: answer };
  }
  async function globalFolder(manager, env) {
    const answer = await probe(manager, manager === "yarn" ? ["global", "dir"] : ["root", "-g"], env);
    return answer.ok ? answer.stdout.trim() || null : null;
  }
  async function unlessMissing(cli, refused) {
    const version2 = await probeVersion(cli);
    return (version2.ok ? void 0 : notInstalled(refused.provider, version2.probe)) ?? refused;
  }
  async function runInstaller(provider, executable, args, env) {
    let command;
    try {
      command = await runCommand(executable, args, { env, timeoutMs: APPLY_TIMEOUT_MS, keepsEnd: true });
    } catch (error) {
      return failureFromError(provider, { executable, args, timeoutMs: APPLY_TIMEOUT_MS }, error);
    }
    return {
      provider,
      ok: command.exitCode === 0,
      exitCode: command.exitCode,
      output: combinedOutput(command.stdout, command.stderr),
      error: null,
      reason: null
    };
  }
  const upgradeCask = (provider, install, env) => brewQueue(() => runInstaller(provider, install.brew, ["upgrade", "--cask", install.cask], env));
  async function versions(cli, latest2) {
    const pointless = new AbortController();
    const looking = latest2(pointless.signal);
    const installed = await probeVersion(cli);
    if (!installed.ok) pointless.abort();
    return { installed, latest: looking, giveUp: () => pointless.abort() };
  }
  async function latestFrom(url, parse, { signal, accept, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
    try {
      return parse(await fetchText(url, { timeoutMs, ...withoutUndefined({ signal, accept }) }));
    } catch {
      return null;
    }
  }
  async function latestFromRedirect(url, parse, { signal, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
    try {
      const location = await fetchRedirect(url, { timeoutMs, ...withoutUndefined({ signal }) });
      return location ? parse(location) : null;
    } catch {
      return null;
    }
  }
  async function confirmUpdate(name, updated, readVersion, lacking) {
    if (!updated.ok) return updated;
    const after = await readVersion();
    if (!after.ok) return { ...updated, ok: false, error: `${name} reports no version after its update.` };
    const expected = await lacking(after.version);
    if (expected === null) return updated;
    return {
      ...updated,
      ok: false,
      error: `${name} still reports ${after.version.version} after updating to ${expected}.`
    };
  }
  async function updateToNewest(provider, name, cli, update, check) {
    const before = await probeVersion(cli);
    const gone = before.ok ? void 0 : notInstalled(provider, before.probe);
    if (gone) return gone;
    return confirmUpdate(
      name,
      await update(),
      () => probeVersion(cli),
      async (installed) => {
        if (before.ok && compareVersions(before.version, installed) !== 0) return null;
        const { state, latestVersion } = await check(now().toISOString());
        return state === "update_available" ? latestVersion : null;
      }
    );
  }
  return {
    probe,
    probeVersion,
    versions,
    unlessMissing,
    globalFolder,
    runInstaller,
    brewQueue,
    upgradeCask,
    latestFrom,
    latestFromRedirect,
    confirmUpdate,
    updateToNewest
  };
}
function unreadStatus(checked, { reason }) {
  return reason === "cli_not_found" ? status({ ...checked, canApply: false }, { state: "not_installed", reason }) : status(checked, { state: "unknown", reason });
}
function unfinished(provider, { step, error }) {
  return failureFromError(provider, step, error);
}
function notInstalled(provider, probe) {
  return probe.exitCode === null && isMissingExecutable(probe.error) ? unfinished(provider, probe) : void 0;
}
async function resolved(resolve17, fallback) {
  try {
    return await resolve17();
  } catch {
    return fallback;
  }
}
function combinedOutput(stdout, stderr) {
  return stderr ? `${stdout}
${stderr}` : stdout;
}
async function withDeadline({ timeoutMs, signal }, request) {
  const deadline = startDeadline(timeoutMs, signal);
  try {
    return await request(deadline.signal);
  } finally {
    deadline.dispose();
  }
}
function defaultFetchText(url, options) {
  return withDeadline(options, async (signal) => {
    const response = await fetch(url, {
      signal,
      headers: { Accept: options.accept ?? "application/json, text/plain, */*;q=0.8" }
    });
    if (!response.ok) {
      throw new Error(`Provider update check returned HTTP ${response.status}`);
    }
    return await response.text();
  });
}
function defaultFetchRedirect(url, options) {
  return withDeadline(options, async (signal) => {
    const response = await fetch(url, { method: "HEAD", redirect: "manual", signal });
    return response.headers.get("location");
  });
}

// src/updates/agy.ts
var AGY_MANIFEST_TIMEOUT_MS = 1e4;
function createAgyUpdater(cli, tools, resolveInstall, platform) {
  const { executable, env } = cli;
  const readInstall = () => resolved(() => resolveInstall(executable, env), { kind: "unknown" });
  async function latest2(install, signal) {
    if (install.kind === "homebrew") {
      return tools.latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion, { signal });
    }
    const url = agyManifestUrl(platform);
    if (!url) return null;
    return tools.latestFrom(
      url,
      (text) => {
        const version2 = parseAgyManifest(text);
        return version2 ? parseVersion(version2) : null;
      },
      { signal, timeoutMs: AGY_MANIFEST_TIMEOUT_MS }
    );
  }
  async function check(checkedAt) {
    const install = await readInstall();
    const checked = { provider: "agy", checkedAt, canApply: install.kind !== "unknown" };
    const unsupported = install.kind === "unknown" && platform !== "win32";
    const read = await tools.versions(cli, async (signal) => unsupported ? null : latest2(install, signal));
    if (!read.installed.ok) return unreadStatus(checked, read.installed);
    const { version: version2 } = read.installed;
    return unsupported ? unknownStatus(checked, "unsupported_installation", version2) : comparedStatus(checked, version2, await read.latest);
  }
  async function apply() {
    const install = await readInstall();
    switch (install.kind) {
      case "homebrew":
        return confirmed(() => tools.upgradeCask("agy", install, env));
      case "native":
        return confirmed(() => tools.runInstaller("agy", executable, ["update"], env));
      case "unknown":
        return tools.unlessMissing(
          cli,
          refusal("agy", "install_method_unknown", "Could not tell how agy was installed, so its updater was not run.")
        );
    }
  }
  const confirmed = (update) => tools.updateToNewest("agy", "Antigravity", cli, update, check);
  return { check, apply };
}

// src/updates/claude.ts
var CLAUDE_RELEASE_BASE_URL = "https://downloads.claude.ai/claude-code-releases";
var CLAUDE_NPM_BASE_URL = "https://registry.npmjs.org/@anthropic-ai/claude-code";
var isOwn = (install) => install.kind !== "other" && install.kind !== "unknown";
function createClaudeUpdater(cli, tools, resolveInstall) {
  const { executable, env } = cli;
  const probeDoctor = () => tools.probe(executable, ["doctor"], env);
  const installFrom = (doctor) => resolved(() => resolveInstall(executable, env, doctor?.ok ? doctor.output : null), {
    kind: "unknown"
  });
  function latest2(install, channel, signal) {
    const options = withoutUndefined({ signal });
    switch (install.kind) {
      case "native":
        return tools.latestFrom(`${CLAUDE_RELEASE_BASE_URL}/${channel}`, parseVersion, options);
      case "npm":
        return tools.latestFrom(`${CLAUDE_NPM_BASE_URL}/${channel}`, jsonVersion, options);
      case "homebrew":
        return tools.latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion, options);
    }
  }
  async function find() {
    const byPath = await installFrom(null);
    if (byPath.kind === "homebrew")
      return { likely: byPath, settled: Promise.resolve({ install: byPath, doctor: null }) };
    if (byPath.kind === "other") return { likely: null, settled: Promise.resolve({ install: byPath, doctor: null }) };
    return {
      likely: byPath.kind === "unknown" && byPath.likelyNative ? { kind: "native", channel: "latest" } : null,
      settled: probeDoctor().then(async (doctor) => ({ install: await installFrom(doctor), doctor }))
    };
  }
  async function check(checkedAt) {
    const { likely, settled } = await find();
    const [{ installed, latest: prefetched, giveUp }, { install }] = await Promise.all([
      tools.versions(cli, async (signal) => likely ? latest2(likely, likely.channel, signal) : null),
      settled
    ]);
    const confirmed2 = likely !== null && install.kind === likely.kind && install.channel === likely.channel;
    if (!confirmed2) giveUp();
    const checked = { provider: "claude", checkedAt, canApply: isOwn(install) };
    if (!installed.ok) return unreadStatus(checked, installed);
    if (install.kind === "unknown") return unknownStatus(checked, "check_failed", installed.version);
    if (install.kind === "other") return unknownStatus(checked, "unsupported_installation", installed.version);
    const { channel } = install;
    if (!channel) return unknownStatus(checked, "version_unavailable", installed.version);
    const newest = confirmed2 ? await prefetched : await latest2(install, channel);
    return comparedStatus(checked, installed.version, newest, channel);
  }
  async function apply() {
    const { install, doctor } = await (await find()).settled;
    const output = doctor && doctor.exitCode !== null ? doctor.output : "";
    if (install.kind !== "unknown") return update(install, output);
    if (doctor?.exitCode === null) return unfinished("claude", doctor);
    return refusal(
      "claude",
      "install_method_unknown",
      "Could not read how Claude Code was installed, so the updater was not run.",
      output
    );
  }
  async function update(install, output) {
    switch (install.kind) {
      case "other":
        return refusal(
          "claude",
          "unsupported_installation",
          install.manager === "development" ? "This is a development build of Claude Code, which can't be updated." : `Claude Code was installed with ${install.manager}; update it with that package manager.`,
          output
        );
      case "homebrew":
        return confirmed(() => tools.upgradeCask("claude", install, env));
      case "native":
      case "npm":
        return confirmed(() => tools.runInstaller("claude", executable, ["update"], env));
    }
  }
  const confirmed = (update2) => tools.updateToNewest("claude", "Claude Code", cli, update2, check);
  return { check, apply };
}

// src/updates/codex.ts
var CODEX_DOCTOR_TIMEOUT_MS = 3e4;
var CODEX_UNKNOWN_UPDATE_ACTION = "manual or unknown";
function parseCodexDoctor(output) {
  const checks = parseJsonRecord(output)?.checks;
  const updateCheck = isRecord(checks) ? checks["updates.status"] : void 0;
  if (!isRecord(updateCheck) || !isRecord(updateCheck.details)) return { latest: null, updateAction: null };
  const latest2 = updateCheck.details["latest version"];
  const updateAction = updateCheck.details["update action"];
  return {
    latest: typeof latest2 === "string" ? parseVersion(latest2) : null,
    updateAction: typeof updateAction === "string" ? updateAction : null
  };
}
function createCodexUpdater(cli, tools, resolveInstall) {
  const { executable, env } = cli;
  const readInstall = () => resolved(() => resolveInstall(executable, env), { kind: "other" });
  function latest2(install, signal) {
    switch (install.kind) {
      case "homebrew":
        return tools.latestFrom(homebrewCaskApiUrl(install.cask), jsonVersion, { signal });
      case "standalone":
        return tools.latestFromRedirect(
          CODEX_GITHUB_LATEST_URL,
          (location) => {
            const tag = parseCodexReleaseTag(location);
            return tag ? parseVersion(tag) : null;
          },
          { signal }
        );
      case "npm":
      case "bun":
      case "pnpm":
        return tools.latestFrom(CODEX_NPM_LATEST_URL, jsonVersion, { signal });
    }
  }
  const probeDoctor = () => tools.probe(executable, ["doctor", "--json"], env, CODEX_DOCTOR_TIMEOUT_MS);
  function readDoctor(doctor) {
    if (doctor.exitCode === null) return null;
    const { latest: newest, updateAction } = parseCodexDoctor(doctor.stdout);
    return { newest, placed: updateAction !== CODEX_UNKNOWN_UPDATE_ACTION, output: doctor.output };
  }
  async function check(checkedAt) {
    const install = await readInstall();
    if (install.kind !== "other") {
      const checked2 = { provider: "codex", checkedAt, canApply: true };
      const { installed: installed2, latest: looking } = await tools.versions(cli, (signal) => latest2(install, signal));
      if (!installed2.ok) return unreadStatus(checked2, installed2);
      return comparedStatus(checked2, installed2.version, await looking);
    }
    const [installed, answer] = await Promise.all([tools.probeVersion(cli), probeDoctor()]);
    const doctor = readDoctor(answer);
    const checked = { provider: "codex", checkedAt, canApply: doctor?.placed ?? true };
    if (!installed.ok) return unreadStatus(checked, installed);
    if (!doctor) return unknownStatus(checked, "check_failed", installed.version);
    if (!doctor.placed) return unknownStatus(checked, "unsupported_installation", installed.version);
    return comparedStatus(checked, installed.version, doctor.newest);
  }
  async function apply() {
    const install = await readInstall();
    const answer = install.kind === "other" ? await probeDoctor() : null;
    const gone = answer && notInstalled("codex", answer);
    if (gone) return gone;
    const doctor = answer && readDoctor(answer);
    if (doctor?.placed === false) {
      return refusal(
        "codex",
        "unsupported_installation",
        "Codex can't tell how it was installed, so its updater was not run.",
        doctor.output
      );
    }
    const update = () => install.kind === "homebrew" ? tools.upgradeCask("codex", install, env) : tools.runInstaller("codex", executable, ["update"], env);
    return tools.updateToNewest("codex", "Codex", cli, update, check);
  }
  return { check, apply };
}

// src/updates/grok.ts
var GROK_LATEST_URL = "https://x.ai/cli/unified/latest";
function createGrokUpdater(cli, tools) {
  return {
    async check(checkedAt) {
      const checked = { provider: "grok", checkedAt, canApply: false };
      const { installed, latest: latest2 } = await tools.versions(
        cli,
        (signal) => tools.latestFrom(GROK_LATEST_URL, parseVersion, { signal })
      );
      return installed.ok ? comparedStatus(checked, installed.version, await latest2) : unreadStatus(checked, installed);
    },
    apply: () => tools.unlessMissing(cli, refusal("grok", "unsupported_installation", "Update Grok through its installer."))
  };
}

// src/updates/hermes-install.ts
var MANAGED = /* @__PURE__ */ new Set(["docker", "nix", "nixos", "home-manager", "apt", "termux"]);
function parseHermesInstall(output) {
  const method = /^Install method:\s*(\S+)/m.exec(output)?.[1]?.toLowerCase();
  const directory = /^Install directory:\s*(.+)$/m.exec(output)?.[1]?.trim();
  const where = directory ? { directory } : {};
  if (method === "git") return { kind: "git", ...where };
  if (method && MANAGED.has(method)) return { kind: "managed", method, ...where };
  return { kind: "unknown" };
}
function parseHermesUpdateCheck(output) {
  const channel = /Update channel:\s*(\S+)/.exec(output)?.[1];
  const withChannel = withoutUndefined({ channel });
  const version2 = (pattern) => withoutUndefined({ latest: pattern.exec(output)?.[1] });
  const available = /Selected release available:\s*(?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (available.test(output)) return { state: "update_available", ...version2(available), ...withChannel };
  const upToDate = /Up to date with the latest release \((?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (upToDate.test(output)) return { state: "current", ...version2(upToDate), ...withChannel };
  const ahead = /newer than the selected release:\s*(?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (/newer than the selected release/.test(output)) return { state: "ahead", ...version2(ahead), ...withChannel };
  if (/No newer release|Holding at this build|Already up to date/.test(output)) {
    return { state: "current", ...withChannel };
  }
  if (/Update available/.test(output)) return { state: "update_available", ...withChannel };
  return { state: "unknown" };
}

// src/updates/hermes.ts
var HERMES_MANAGED_UPDATE = {
  docker: "docker pull nousresearch/hermes-agent:latest",
  apt: "apt upgrade hermes-agent",
  termux: "pkg upgrade hermes-agent",
  nix: "your Nix configuration",
  nixos: "your NixOS configuration",
  "home-manager": "your Home Manager configuration"
};
var HERMES_MANAGED_EXIT = 2;
var HERMES_CHECK_TIMEOUT_MS = 3e4;
function createHermesUpdater(cli, tools) {
  const { executable, env } = cli;
  const probeVersion = () => tools.probeVersion(cli, ["acp", "--version"]);
  const probeUpdateCheck = () => tools.probe(executable, ["update", "--check"], env, HERMES_CHECK_TIMEOUT_MS);
  async function find() {
    const probe = await tools.probe(executable, ["--version"], env);
    if (probe.exitCode === null) return { reason: "check_failed", refused: unfinished("hermes", probe) };
    const install = probe.ok ? parseHermesInstall(probe.output) : { kind: "unknown" };
    if (install.kind === "unknown") {
      return {
        reason: "check_failed",
        refused: refusal(
          "hermes",
          "install_method_unknown",
          "Could not tell how Hermes was installed, so its updater was not run.",
          probe.output
        )
      };
    }
    if (install.kind === "managed") {
      const how = HERMES_MANAGED_UPDATE[install.method] ?? "its package manager";
      return {
        reason: "unsupported_installation",
        refused: refusal(
          "hermes",
          "unsupported_installation",
          `Hermes was installed with ${install.method}; update it with ${how}.`,
          probe.output
        )
      };
    }
    const answer = await probeUpdateCheck();
    if (answer.exitCode === null) return { reason: "check_failed", refused: unfinished("hermes", answer) };
    if (answer.exitCode === HERMES_MANAGED_EXIT) {
      return {
        reason: "unsupported_installation",
        refused: refusal(
          "hermes",
          "unsupported_installation",
          "Hermes says this install is updated by its package manager, not `hermes update`.",
          answer.output
        )
      };
    }
    const { output } = answer;
    const decided = answer.ok ? parseHermesUpdateCheck(output) : { state: "unknown" };
    if (decided.state === "unknown") {
      return {
        reason: answer.ok ? "version_unavailable" : "check_failed",
        refused: refusal("hermes", null, "Could not read Hermes's update check, so its updater was not run.", output)
      };
    }
    const refused = decided.state === "ahead" ? refusal(
      "hermes",
      "unsupported_installation",
      `This Hermes checkout is newer than the ${decided.latest ? `v${decided.latest} ` : ""}release its channel selects, and \`hermes update\` would move it back, so it was not run.`,
      output
    ) : null;
    return { reason: null, refused, decided, output };
  }
  async function check(checkedAt) {
    const [installed, found] = await Promise.all([probeVersion(), find()]);
    const checked = { provider: "hermes", checkedAt, canApply: found.refused === null };
    if (!installed.ok) return unreadStatus(checked, installed);
    const { version: version2 } = installed;
    if (found.reason !== null) return unknownStatus(checked, found.reason, version2);
    const { decided } = found;
    const state = decided.state === "ahead" ? "current" : decided.state;
    return status(checked, {
      state,
      installedVersion: version2.version,
      latestVersion: decided.latest ?? (state === "current" ? version2.version : null),
      channel: decided.channel === "stable" ? "stable" : null,
      reason: null
    });
  }
  async function apply() {
    const found = await find();
    if (found.reason !== null) return found.refused;
    if (found.refused) return found.refused;
    const { decided, output } = found;
    if (decided.state === "current") return nothingToInstall("hermes", output);
    return confirmed(await tools.runInstaller("hermes", executable, ["update", "--yes"], env), decided.latest);
  }
  async function confirmed(upgraded, target) {
    const expected = target ? parseVersion(target) : null;
    if (expected) {
      return tools.confirmUpdate(
        "Hermes",
        upgraded,
        probeVersion,
        (installed) => compareVersions(installed, expected) >= 0 ? null : expected.version
      );
    }
    if (!upgraded.ok) return upgraded;
    const again = await probeUpdateCheck();
    const { state } = again.ok ? parseHermesUpdateCheck(again.output) : { state: "unknown" };
    if (state === "current") return upgraded;
    if (state === "unknown")
      return {
        ...upgraded,
        ok: false,
        error: "Could not read Hermes's update check after `hermes update`, so whether it updated isn't known."
      };
    return { ...upgraded, ok: false, error: "Hermes's update check still reports an update after `hermes update`." };
  }
  return { check, apply };
}

// src/updates/opencode.ts
var BREW_INFO_TIMEOUT_MS = 3e4;
function formulaVersion(formula) {
  if (!isRecord(formula) || !isRecord(formula.versions)) return null;
  const { stable } = formula.versions;
  return typeof stable === "string" ? parseVersion(stable) : null;
}
function localFormulaVersion(text) {
  const formulae = parseJsonRecord(text)?.formulae;
  return Array.isArray(formulae) ? formulaVersion(formulae[0]) : null;
}
function createOpencodeUpdater(cli, tools, resolveInstall) {
  const { executable, env } = cli;
  const readInstall = () => resolved(() => resolveInstall(executable, env), { kind: "unknown" });
  async function latest2(install, signal) {
    if (install.kind === "unknown") return null;
    const options = withoutUndefined({ signal });
    if (install.kind === "homebrew") {
      return tools.latestFrom(
        homebrewFormulaApiUrl(install.formula),
        (text) => formulaVersion(parseJsonRecord(text)),
        options
      );
    }
    return tools.latestFrom(
      OPENCODE_NPM_URL,
      (text) => {
        const version2 = latestOpencode2(text);
        return version2 ? parseVersion(version2) : null;
      },
      { ...options, accept: "application/vnd.npm.install-v1+json" }
    );
  }
  async function check(checkedAt) {
    const install = await readInstall();
    const { installed, latest: looking, giveUp } = await tools.versions(cli, (signal) => latest2(install, signal));
    const checked = (canApply2) => ({ provider: "opencode", checkedAt, canApply: canApply2 });
    if (!installed.ok) return unreadStatus(checked(false), installed);
    if (installed.version.major !== OPENCODE_MAJOR || install.kind === "unknown") {
      giveUp();
      return unknownStatus(checked(false), "unsupported_installation", installed.version);
    }
    const newest = await looking;
    const inMajor = newest?.major === OPENCODE_MAJOR;
    const canApply = inMajor || newest === null && install.kind === "homebrew";
    return comparedStatus(checked(canApply), installed.version, inMajor ? newest : null);
  }
  async function apply() {
    const before = await tools.probeVersion(cli);
    if (!before.ok) {
      return before.probe.exitCode === null ? unfinished("opencode", before.probe) : refusal(
        "opencode",
        null,
        "Could not read the installed OpenCode version, so its updater was not run.",
        before.probe.output
      );
    }
    const installed = before.version;
    if (installed.major !== OPENCODE_MAJOR) {
      return refusal(
        "opencode",
        "unsupported_installation",
        `This is OpenCode ${installed.version}; this library updates OpenCode 2.x. Install it with \`npm install -g @opencode/cli\`.`
      );
    }
    const install = await readInstall();
    if (install.kind === "unknown") {
      return refusal(
        "opencode",
        "install_method_unknown",
        "Could not tell how OpenCode was installed, so its updater was not run."
      );
    }
    if (install.kind === "homebrew") return tools.brewQueue(() => applyHomebrew(install, installed));
    const target = await latest2(install);
    if (!target) return refusal("opencode", null, "Could not read the newest OpenCode 2.x release.");
    if (compareVersions(installed, target) >= 0) {
      return nothingToInstall("opencode", `OpenCode ${installed.version} is already at or past ${target.version}.`);
    }
    return confirmed(
      await tools.runInstaller("opencode", executable, ["upgrade", target.version, "--method", install.kind], env),
      target
    );
  }
  async function applyHomebrew({ brew, formula }, installed) {
    const brewEnv = { ...env, HOMEBREW_NO_AUTO_UPDATE: "1" };
    const info = await tools.probe(brew, ["info", "--json=v2", formula], brewEnv, BREW_INFO_TIMEOUT_MS);
    if (!info.ok) {
      return info.exitCode === null ? unfinished("opencode", info) : refusal(
        "opencode",
        null,
        "Could not read which OpenCode brew would install, so it was not run.",
        info.output
      );
    }
    const target = localFormulaVersion(info.stdout);
    if (target?.major !== OPENCODE_MAJOR) {
      return refusal(
        "opencode",
        "unsupported_installation",
        `brew would install OpenCode ${target?.version ?? "of an unknown version"}; this library updates OpenCode 2.x only.`
      );
    }
    if (compareVersions(installed, target) >= 0) {
      return nothingToInstall(
        "opencode",
        `OpenCode ${installed.version} is already at or past ${target.version}, the newest version this Homebrew knows. \`brew update\` looks for newer ones.`
      );
    }
    return confirmed(await tools.runInstaller("opencode", brew, ["upgrade", formula], brewEnv), target);
  }
  const confirmed = (upgraded, target) => tools.confirmUpdate(
    "OpenCode",
    upgraded,
    () => tools.probeVersion(cli),
    (installed) => compareVersions(installed, target) === 0 ? null : target.version
  );
  return { check, apply };
}

// src/provider-updates.ts
function createProviderUpdateService(config = {}, deps = {}) {
  refuseFlatOptions(config);
  const now = deps.now ?? (() => /* @__PURE__ */ new Date());
  const baseEnv = config.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const tools = createUpdateTools(deps, now);
  const installs = {
    claude: deps.resolveClaudeInstall ?? ((executable, env, doctorOutput) => resolveClaudeInstall(executable, env, doctorOutput, { platform })),
    codex: deps.resolveCodexInstall ?? ((executable, env) => resolveCodexInstall(executable, env, {
      platform,
      globalFolder: (manager) => tools.globalFolder(manager, env)
    })),
    agy: deps.resolveAgyInstall ?? ((executable, env) => resolveAgyInstall(executable, env, { platform })),
    opencode: deps.resolveOpencodeInstall ?? ((executable, env) => resolveOpencodeInstall(executable, env, {
      platform,
      globalFolder: (manager) => tools.globalFolder(manager, env)
    }))
  };
  const cli = (provider) => {
    const { executable, env = baseEnv } = cliLaunch(provider, config.clis?.[provider]);
    return { executable, env: childEnv(provider, env, platform) };
  };
  const updaters = {
    claude: () => createClaudeUpdater(cli("claude"), tools, installs.claude),
    codex: () => createCodexUpdater(cli("codex"), tools, installs.codex),
    agy: () => createAgyUpdater(cli("agy"), tools, installs.agy, platform),
    opencode: () => createOpencodeUpdater(cli("opencode"), tools, installs.opencode),
    hermes: () => createHermesUpdater(cli("hermes"), tools),
    grok: () => createGrokUpdater(cli("grok"), tools)
  };
  const check = async (provider) => updaters[provider]().check(now().toISOString());
  const applying = /* @__PURE__ */ new Map();
  const apply = (provider) => {
    const running2 = applying.get(provider);
    if (running2) return running2;
    const update = (async () => updaters[provider]().apply())().finally(() => applying.delete(provider));
    applying.set(provider, update);
    return update;
  };
  return {
    check,
    checkAll: () => Promise.all(Object.keys(updaters).map(check)),
    apply
  };
}

// src/grok/options.ts
function checkGrokOptions({ interruptGraceMs }) {
  assertTimerMs("interruptGraceMs", interruptGraceMs, invalidGrokOptions);
}
var invalidGrokOptions = (message, code) => invalidOptions("grok", message, code);

// src/grok/registry.ts
function grokSessionKey(sessionId, env = process.env, platform = process.platform) {
  return sessionKey(sessionId, [dataFolder(env, "GROK_HOME", [".grok"], platform)]);
}
var grokSessions = createSessionRegistry(busyError("grok", "Grok session"));

// src/grok/items.ts
var TOOL_NAMES4 = {
  read_file: "Read",
  write: "Write",
  write_file: "Write",
  edit_file: "Edit",
  str_replace: "Edit",
  run_terminal_command: "Bash",
  list_dir: "LS",
  grep: "Grep",
  glob: "Glob",
  web_search: "WebSearch",
  web_fetch: "WebFetch",
  task: "Agent",
  skill: "Skill",
  tool_search: "ToolSearch"
};
var TODO_TOOL3 = "todo_write";
var MCP_BRIDGE = "use_tool";
var inputPath = (input) => input.target_file ?? input.file_path ?? input.path ?? input.target_directory;
var grokPaths = (call) => acpPaths(call, [inputPath(acpToolInput(call) ?? {})]);
function grokToolUse(call) {
  const meta = call.meta?.["x.ai/tool"];
  const input = acpToolInput(call) ?? {};
  const raw = isRecord(meta) && typeof meta.name === "string" ? meta.name : call.name ?? call.kind ?? "Tool";
  if (raw === MCP_BRIDGE && typeof input.tool_name === "string") {
    const { tool_name: tool, tool_input: args, ...rest } = input;
    const parts = tool.split("__");
    const id = parts.length === 2 ? mcpToolName(parts[0], parts[1]) : void 0;
    return {
      callId: call.toolCallId,
      name: id ?? raw,
      input: isRecord(args) ? args : { ...rest, ...withoutUndefined({ tool_input: args }) }
    };
  }
  const plan = raw === TODO_TOOL3 ? todoToolUse(call.toolCallId, input) : void 0;
  if (plan) return plan;
  const name = Object.hasOwn(TOOL_NAMES4, raw) ? TOOL_NAMES4[raw] : raw;
  const path = inputPath(input) ?? call.locations?.[0]?.path;
  const summary = normalizeSummary(
    name === "Bash" ? input.command : path ?? input.query ?? input.pattern ?? input.url ?? input.description
  );
  const filePaths = name === "Edit" ? acpPaths(call, [path]) : [];
  return {
    callId: call.toolCallId,
    name,
    input,
    ...summary ? { summary } : {},
    ...filePaths.length > 0 ? { filePaths } : {}
  };
}

// src/grok/run.ts
var currentModel = ({ models }) => models.find((choice) => choice.isCurrent)?.id;
var newRun4 = (callbacks) => createAcpRun("turn", callbacks, {
  calls: /* @__PURE__ */ new Map(),
  refinements: createToolRefinements(MCP_BRIDGE)
});

// src/grok/updates.ts
function createGrokUpdates(state) {
  const setUsage = (run, usage) => {
    if (!usage) return;
    run.usage = usage;
    reportUsage(run, usage);
  };
  const report = createAcpOutput({
    tool: createAcpToolReport({
      use: (run, id, call, over) => run.refinements.report(id, grokToolUse(call), over),
      result(run, id, call) {
        const result = acpToolResult(call);
        const refinedUse = run.refinements.refined(id, () => grokToolUse(call));
        return result && refinedUse ? { ...result, refinedUse } : result;
      }
    })
  });
  return {
    update(run, update) {
      const output = acpOutput(update);
      if (output) report(run, output);
      else if (update.kind === "context") setUsage(run, acpUsage(update.context, currentModel(state)));
      else if (update.kind === "other" && update.name === "turn_completed")
        setUsage(run, acpFinalUsage(run.usage, update.fields.usage, currentModel(state)));
    },
    answered(run, usage) {
      setUsage(run, acpFinalUsage(run.usage, usage, currentModel(state)));
    },
    askPermission(run, params) {
      const { sessionId, toolCallId, update, choices } = readPermissionRequest(params);
      const verdict = permissionVerdict({
        kind: "approval",
        foreign: sessionId !== state.sessionId,
        isolated: false,
        stopped: state.muted,
        allowAll: false
      });
      if (verdict === "refuse" || !run) return ACP_CANCELLED;
      const call = mergeAcpToolCall(run.calls.get(toolCallId), update);
      if (!call) return ACP_CANCELLED;
      const { onPermissionRequest } = run.callbacks;
      const use = grokToolUse(call);
      return askAcpPermission({
        kind: "approval",
        toolCall: use,
        paths: use.filePaths ?? grokPaths(call),
        choices,
        ended: run.stopped,
        ...onPermissionRequest ? { callback: onPermissionRequest } : {}
      });
    }
  };
}

// src/grok/session.ts
var GROK_INTERRUPT_GRACE_MS = 3e3;
async function checkGrokLogin({
  cwd,
  env,
  executablePath,
  spawnFn,
  signal
}) {
  try {
    const { stop } = await startGrokAcp({ cwd, ...withoutUndefined({ env, executablePath, spawnFn, signal }) });
    await stop();
    return true;
  } catch (error) {
    if (error instanceof GrokTurnError && error.kind === "auth_required") return false;
    throw error;
  }
}
async function createGrokSession(given) {
  refuseUnsupportedSessionOptions("grok", given);
  const options = ownOptions(given);
  checkGrokOptions(options);
  const { spawnFn, signal, model, effort, appendSystemPrompt, resumeSessionId, env } = options;
  const source = resumeSessionId ? { kind: "resume", sessionId: resumeSessionId } : { kind: "new" };
  return openOwnedSession({
    options,
    label: "Grok",
    provider: "grok",
    source,
    registry: grokSessions,
    key: (id) => grokSessionKey(id, env),
    connect: ({ cwd, executablePath }) => startGrokAcp({
      cwd,
      ...withoutUndefined({ env, spawnFn, signal, model, effort, appendSystemPrompt, executablePath })
    }),
    open: (started, place) => openSession5({ options, source, started, place })
  });
}
async function openSession5({ options, source, started, place }) {
  const { client, agent } = started;
  const { mcpServers = [] } = options;
  if (mcpServers.some((server) => "url" in server && !hasCapability(agent.capabilities, "mcpCapabilities", server.type))) {
    throw grokTurnError("Grok does not support the requested MCP transport.", {
      kind: "unsupported",
      code: "mcp_transport_unsupported"
    });
  }
  const { session, state, updates } = createAcpSession(
    {
      provider: "grok",
      label: "Grok",
      client,
      source,
      own: { models: [] },
      conversation: place.conversation,
      interruptGraceMs: options.interruptGraceMs ?? GROK_INTERRUPT_GRACE_MS,
      toError: grokRequestError,
      fail: grokTurnError,
      diagnose: place.diagnose
    },
    ({ state: state2 }) => {
      const updates2 = createGrokUpdates(state2);
      const handlers = {
        // A saved conversation is replayed as it opens, when there is no run to take it.
        update(update) {
          const run = outputRun(state2);
          if (run) updates2.update(run, update);
        },
        askPermission: (params) => updates2.askPermission(outputRun(state2), params),
        shutdown: { putAway: () => place.putAway(started) }
      };
      return { handlers, state: state2, updates: updates2 };
    }
  );
  await session.open(
    (client2) => openGrokConversation({ client: client2, agent: started.agent }, source, {
      cwd: place.cwd,
      mcpServers: acpMcpServers(mcpServers)
    }),
    {
      snapshot(opened) {
        state.models = grokSessionModels(opened);
      },
      async ready() {
        const { model } = options;
        if (model && model !== "default" && currentModel(state) !== model) {
          throw invalidGrokOptions("Grok did not select the requested model.", "model_unavailable");
        }
      }
    }
  );
  const promptAnswered2 = (run, response, error) => {
    flushText(run);
    const failure = promptFailure(
      run,
      { response, error },
      { label: "Grok", create: grokTurnError, toError: grokRequestError }
    );
    if (failure) {
      session.finish(run, { error: failure });
      return;
    }
    updates.answered(run, optionalRecord(response)?.usage);
    session.finish(run, { result: runResult(run, state.sessionId, run.usage) });
  };
  const { handle } = createAcpHandle({
    provider: "grok",
    label: "Grok",
    isolated: false,
    session,
    cwd: place.cwd,
    hostCwd: options.cwd,
    singleTurn: true,
    newRun: (_kind, turn) => newRun4(turn),
    prompt: ({ prompt }) => ({ text: prompt, capabilities: {}, fail: grokTurnError }),
    send: (run, prompt) => session.sendPrompt(run, prompt, (response, error) => promptAnswered2(run, response, error))
  });
  return Object.assign(handle, { models: structuredClone(state.models) });
}

// src/grok/one-shot.ts
async function runGrok(opts) {
  return runOnOwnSession("grok", opts, createGrokSession);
}
export {
  AGY_INTERRUPT_GRACE_MS,
  AGY_MIN_VERSION,
  AGY_REPLY_QUIET_MS,
  AGY_STRIPPED_ENV_VARS,
  AbortError,
  AgyAuthError,
  AgyTurnError,
  CLAUDE_ABSORBED_FOLLOW_UP_GRACE_MS,
  CLAUDE_CONTEXT_WINDOWS,
  CLAUDE_FOLLOW_UP_GRACE_MS,
  CLAUDE_INTERRUPT_GRACE_MS,
  CLAUDE_MIN_VERSION,
  CLAUDE_STEER_GRACE_MS,
  CLAUDE_STRIPPED_ENV_VARS,
  CODEX_FORK_CONFIG,
  CODEX_STRIPPED_ENV_VARS,
  CodexTurnError,
  GROK_INTERRUPT_GRACE_MS,
  GROK_STRIPPED_ENV_VARS,
  GrokTurnError,
  HERMES_INTERRUPT_GRACE_MS,
  HERMES_MIN_VERSION,
  HERMES_REPLY_QUIET_MS,
  HERMES_STRIPPED_ENV_VARS,
  HermesTurnError,
  JsonRpcError,
  KNOWN_CONTEXT_WINDOWS,
  MissingCliError,
  MissingFolderError,
  OPENCODE_INTERRUPT_GRACE_MS,
  OPENCODE_REPLY_QUIET_MS,
  OPENCODE_STRIPPED_ENV_VARS,
  OPENCODE_SUBAGENT_HOLD_MS,
  OpencodeTurnError,
  PROVIDER_CAPABILITIES,
  ProcessExitedError,
  ProviderTurnError,
  SessionStateError,
  SteerOutcomeUnknownError,
  SteerRejectedError,
  TimeoutError,
  UnsupportedServerRequestError,
  checkGrokLogin,
  collectCodexModels,
  contextWindowForModel,
  createAgySession,
  createClaudeSession,
  createClaudeSessionState,
  createClaudeTurnTranslator,
  createCodexAppServerClient,
  createCodexAppServerSession,
  createGrokSession,
  createHermesSession,
  createModelCatalogService,
  createOpencodeSession,
  createProviderUpdateService,
  deleteAgySession,
  deleteClaudeSession,
  deleteHermesSession,
  deleteOpencodeSession,
  forkAgySession,
  forkClaudeSession,
  forkCodexThread,
  forkHermesSession,
  forkOpencodeSession,
  listAgyModels,
  listGrokModels,
  listHermesModels,
  listOpencodeModels,
  parseClaudeCliHelp,
  runAgy,
  runClaude,
  runCodex,
  runGrok,
  runHermes,
  runOpencode,
  startAgyProcess
};
//# sourceMappingURL=index.js.map