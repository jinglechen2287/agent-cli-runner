# agent-cli-runner

Stream [Claude Code](https://claude.com/claude-code), [Codex app-server](https://developers.openai.com/codex/app-server), the [Antigravity CLI](https://antigravity.google/product/antigravity-cli) (`agy`), [OpenCode](https://opencode.ai) 2.x, Grok Build and [Hermes Agent](https://github.com/NousResearch/hermes-agent) 0.23.5+ from Node or Bun: session resume, tool events, live usage, and abort/timeout handling. Claude runs over the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) — the package's runtime dependency, along with the SDK's peers (`zod`, `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`) — against your installed `claude` binary.

Extracted from two apps that each talked to both CLIs; this package is the shared protocol layer.

## Install

The `dist/` build is committed, so a plain git dependency works with both pnpm and Bun:

```sh
pnpm add agent-cli-runner@github:jinglechen2287/agent-cli-runner
bun add agent-cli-runner@github:jinglechen2287/agent-cli-runner
```

Requires Node ≥ 18.14 (or Bun — it uses `node:child_process`, which Bun implements) and the `claude` / `codex` / `agy` / `opencode` / `hermes` / `grok` binaries on `PATH` (or pass `executablePath`). OpenCode must be 2.x (`npm install -g @opencode/cli`). Hermes must be 0.23.5 or newer (`hermes update`). Claude Code must be 2.1.327 or newer.

Upgrading past 0.10 needs newer CLIs. Every Claude session needs Claude Code 2.1.327, which takes `settings` and MCP servers over stdin; an older one exits at startup. agy forks need agy 1.5.23.

Upgrading past 0.10 also adds `"hermes"` and `"grok"` to the provider unions. Handle both in exhaustive switches. `checkAll()` now returns six statuses.

Upgrading past 0.9: the provider unions gained `"opencode"`, and `checkAll()` returns four statuses. An exhaustive switch over a provider needs an `"opencode"` case.

Upgrading to 0.8: the provider unions (`AgentProvider`, `ModelCatalogProvider`, `ProviderUpdateProvider`, `BackgroundAgentInfo.provider`) gained `"agy"`, and `checkAll()` returns three statuses. An exhaustive switch over a provider needs an `"agy"` case.

## Usage

```ts
import { runAgy, runClaude, runCodex, runHermes, runOpencode } from "agent-cli-runner";

// First turn: pre-assign a session id.
const first = await runClaude({
  prompt: "Make the button round",
  cwd: "/path/to/project",
  newSessionId: crypto.randomUUID(),
  appendSystemPrompt: "You are editing a running web app.",
  onAssistantText: (text) => console.log(text),
  onToolUse: ({ name }) => console.log(`tool: ${name}`),
  onToolResult: ({ callId }) => console.log(`tool result: ${callId}`),
  onBackgroundAgentUpdate: (agent) => console.log(`${agent.id}: ${agent.status}`),
});

// Follow-up turn: resume it.
const followUp = await runClaude({
  prompt: "Now make it blue",
  cwd: "/path/to/project",
  resumeSessionId: first.sessionId,
});

// Codex works the same way; the thread id arrives in the result.
const codex = await runCodex({
  prompt: "Make the button round",
  cwd: "/path/to/project",
  developerInstructions: "You are editing a running web app.",
  imagePaths: ["/tmp/screenshot.png"],
  dangerouslyBypassApprovalsAndSandbox: true, // opt-in; see below
});
await runCodex({ prompt: "Now blue", cwd: "/path/to/project", resumeSessionId: codex.sessionId });

// agy runs over its ACP server (`agy acp`).
const agy = await runAgy({
  prompt: "Make the button round",
  cwd: "/path/to/project",
  appendSystemPrompt: "You are editing a running web app.",
});
await runAgy({ prompt: "Now blue", cwd: "/path/to/project", resumeSessionId: agy.sessionId });

// OpenCode 2.x runs over its ACP server (`opencode acp`).
const opencode = await runOpencode({
  prompt: "Make the button round",
  cwd: "/path/to/project",
  model: "anthropic/claude-sonnet-5",
  permissionMode: "acceptEdits",
});
await runOpencode({ prompt: "Now blue", cwd: "/path/to/project", resumeSessionId: opencode.sessionId });

// Hermes Agent runs over its ACP viewer (`hermes acp`); the gateway keeps the session.
const hermes = await runHermes({
  prompt: "Make the button round",
  cwd: "/path/to/project",
  model: "openai-codex:gpt-5.5",
  onPermissionRequest: async ({ options }) => options.find((option) => option.kind === "allow_once")?.id ?? "cancel",
});
await runHermes({ prompt: "Now blue", cwd: "/path/to/project", resumeSessionId: hermes.sessionId });
```

Both functions resolve to a `RunResult`:

```ts
interface RunResult {
  text: string;      // final assistant text ("" if none)
  exitCode: number;
  sessionId?: string; // Claude session id / Codex thread id
  usage?: TokenUsage; // latest context occupancy, when reported
}
```

### Common options

| Option | Meaning |
| --- | --- |
| `prompt`, `cwd` | Required. Prompts never appear in argv: Claude uses the Agent SDK's stream-json input, isolated Codex uses stdin, and regular Codex turns use app-server JSON-RPC. |
| `executablePath` | Binary path; defaults to `"claude"` / `"codex"` / `"agy"` / `"opencode"` / `"hermes"` on `PATH`. |
| `signal` | `AbortSignal`; Claude and regular Codex interrupt the turn (a Claude session then closes; if the interrupt goes unanswered for 5 s, shutdown starts anyway, sending the process tree SIGTERM and then SIGKILL after a further 2 s), while isolated Codex terminates its process tree. agy, OpenCode and Hermes send `session/cancel` and wait up to 15 s for the prompt to answer; the session stays usable when it does, and closes when it doesn't. Rejects with `AbortError`, except that a Hermes cancel that goes unanswered rejects with `HermesTurnError` code `cancel_unconfirmed`, with the `AbortError` as its `cause`. |
| `timeoutMs` | Optional wall-clock limit using the provider-appropriate interruption path; rejects `TimeoutError`. For Hermes it bounds opening the session too, and a cancel Hermes leaves unanswered rejects with `HermesTurnError` code `cancel_unconfirmed`, with the `TimeoutError` as its `cause`. No timeout by default. |
| `env` | Base child environment (default `process.env`). Nesting-guard variables (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ACCESS_TOKEN` for Claude; `CODEX_THREAD_ID` for Codex; `ANTIGRAVITY_CONVERSATION_ID` for agy; `OPENCODE`, `OPENCODE_CLIENT`, `OPENCODE_SESSION_ID` and `OPENCODE_TERMINAL` for OpenCode; `HERMES_SESSION_ID`, `HERMES_SESSION_KEY`, `HERMES_GATEWAY_SESSION`, `HERMES_AGENT`, `HERMES_EXEC_ASK`, `HERMES_QUIET` and Hermes's tool-socket variables for Hermes, which keeps `HERMES_HOME`) are always stripped. |
| `spawnFn` | Injectable spawn primitive for tests. |
| `onSessionId`, `onAssistantText`, `onToolUse`, `onToolResult`, `onBackgroundAgentUpdate`, `onUsage`, `onCompaction`, `onCompactionStart`, `onCompactionFailed`, `onStderr` | Streaming callbacks. Tool uses and results share a provider call ID. A Claude tool result also carries the tool's structured output as `structured` (the CLI's `tool_use_result`, opaque and keyed by the tool's name — `EnterWorktree`'s has the `worktreePath` it moved to), and a subagent's tool use and result name the call that started it as `parentToolCallId`. Codex app-server items are mapped to shared names (`commandExecution` → `Bash`, `fileChange` → `Edit`, web page operations → `WebFetch`) and plan notifications become normalized `TodoWrite` snapshots. Background subagents emit replace-in-place snapshots keyed by child thread id; their tool events stay in the parent stream, but their prose is excluded from `onAssistantText` (matching the delta stream). Usage snapshots describe the latest request's context occupancy, never cumulative turn totals; isolated Codex runs report the `codex exec` turn summary, which coincides with occupancy on their single-request metadata turns. The compaction callbacks are described under [Compaction](#compaction). |
| `onAssistantTextDelta` | Assistant prose as the model produces it. Claude always streams partial messages and only forwards them when this is supplied; for Codex, supplying it subscribes to `item/agentMessage/delta`. Fragments exclude extended thinking, streamed tool input, and background-subagent prose, and concatenate to the next `onAssistantText` message — treat them as scratch state that the completed message supersedes. Not emitted by isolated Codex runs. |
| `onThinkingStart`, `onThinkingEnd` | A reasoning step of the parent turn starting and ending, whether or not the model shares its text. Claude and Codex report both, except isolated Codex runs. Antigravity, OpenCode and Hermes report neither: there a step starts with its first `onThinkingDelta`. |

### Provider update checks

`createProviderUpdateService` performs read-only update checks using each CLI's native release metadata:

```ts
import { createProviderUpdateService } from "agent-cli-runner";

const updates = createProviderUpdateService({
  claudePath: "/path/to/claude", // defaults to "claude"
  codexPath: "/path/to/codex",   // defaults to "codex"
});

const claude = await updates.check("claude");
const all = await updates.checkAll(); // Claude, Codex, agy, OpenCode and Hermes concurrently
```

Every check reports `current`, `update_available`, `not_installed`, or `unknown`, together with the installed/latest versions and a stable reason when detection is unavailable. Expected command, parsing, and network failures are returned as status data rather than thrown.

Each CLI is checked and updated the way its install expects:

| CLI and install | Recognised by | Latest version from | `apply` runs |
| --- | --- | --- | --- |
| Claude, native | `claude doctor` prints `Running: native` | `downloads.claude.ai/claude-code-releases/<channel>` | `claude update` |
| Claude, npm global or local | `Running: npm-global` or `npm-local`, and the real path is not under bun, pnpm or yarn | `registry.npmjs.org/@anthropic-ai/claude-code/<channel>` | `claude update`, which runs npm itself |
| Claude, Homebrew | real path under `<prefix>/Caskroom/claude-code` (stable) or `claude-code@latest` (latest) | `formulae.brew.sh/api/cask/<cask>.json` | `<prefix>/bin/brew upgrade --cask <cask>` |
| Claude, anything else | bun, pnpm or yarn global directories, another cask, or `Running: package-manager` / `development` | none: `unknown` with `unsupported_installation` | nothing: refused with `unsupported_installation`, naming the manager |
| Codex, Homebrew | real path under `<prefix>/Caskroom/codex` | `formulae.brew.sh/api/cask/codex.json` | `<prefix>/bin/brew upgrade --cask codex` |
| Codex, standalone installer | real path under `$CODEX_HOME/packages/standalone/releases/` | GitHub latest-release redirect (`github.com/openai/codex/releases/latest`) | `codex update` |
| Codex, npm, bun or pnpm global | real path under a manager's global folder (`lib/node_modules/@openai/codex`, `npm/node_modules/@openai/codex`, `.bun/install/global`, `pnpm/global`) | `registry.npmjs.org/@openai/codex/latest` | `codex update` |
| Codex, unrecognised install (including Windows) | `codex doctor --json` | its `updates.status` `latest version` | `codex update`, which runs npm, bun, pnpm or its standalone installer itself |
| agy, official installer | real path is `~/.local/bin/agy` | agy's auto-updater manifest (`antigravity-cli-auto-updater-…run.app/manifests/<platform>.json`) | `agy update` |
| agy, Homebrew | real path under `<prefix>/Caskroom/antigravity-cli` | `formulae.brew.sh/api/cask/antigravity-cli.json` | `<prefix>/bin/brew upgrade --cask antigravity-cli` |
| OpenCode, npm, pnpm, bun or yarn global | real path under a manager's global folder (`lib/node_modules`, `npm/node_modules`, `.bun/install/global`, `pnpm/global`, `yarn/global`); on Windows, the package beside an npm shim or in bun's global folder. A project's own `node_modules` is not vouched for, unless it sits under a folder named `lib` | `registry.npmjs.org/@opencode/cli`: the `latest` tag while it is 2.x, else the newest stable 2.x | `opencode upgrade <that version> --method <manager>`, then `opencode --version` to confirm. An install already at or past that version is left alone |
| OpenCode, curl installer | real path is `~/.opencode/bin/opencode` | as above | `opencode upgrade <that version> --method curl`, then `opencode --version` |
| OpenCode, Homebrew | real path under `<prefix>/Cellar/opencode` | `formulae.brew.sh/api/formula/opencode.json` (`versions.stable`), while it is 2.x | `<prefix>/bin/brew upgrade opencode` with `HOMEBREW_NO_AUTO_UPDATE=1`, refused unless `brew info` says it would install 2.x, then `opencode --version` to confirm |
| Hermes, git checkout | `hermes --version` prints `Install method: git` | `hermes update --check`: the release Hermes's own channel selects, or none while it holds for its gateway runtime | `hermes update --yes`, then `hermes acp --version` to confirm |
| Hermes, Docker, Nix, Home Manager or Termux | `Install method: docker`, `nix`, `nixos`, `home-manager` or `apt` | none: `unknown` with `unsupported_installation` | nothing: refused with `unsupported_installation`, naming the manager's command |

The channel for native and npm installs is the `Auto-update channel` doctor reports; a Homebrew install's channel comes from its cask. Claude's own detection calls a bun, pnpm or yarn global install `npm-global`, and `claude update` would then run npm and leave that copy alone, so the real path is checked first. Builds whose doctor has no `Running:` line fall back to its `Config install method`. When doctor can't be read and the path says nothing, the check returns `unknown` with `check_failed`, and `apply` refuses with `install_method_unknown`, or reports doctor's own failure when doctor could not run at all.

Recognised Codex installs (Homebrew, standalone, and npm, bun or pnpm global) skip `codex doctor --json` and query their matching release source directly. Unrecognised Codex installs (including Windows, where symlink path resolution is skipped) fall back to `codex doctor --json` and accept its JSON even when unrelated diagnostics make the command exit nonzero. When doctor's `update action` is `manual or unknown`, `codex update` has nothing to run, so the check returns `unknown` with `unsupported_installation`. Older unrecognised Codex versions without update metadata return `unknown`.

A Homebrew install of Claude, Codex or agy reads its latest version from Homebrew's cask API, the one brew itself reads, so it is never offered a release the cask hasn't picked up yet. agy's manifest is accepted only when it points at Google's release bucket. An agy anywhere other than `~/.local/bin/agy` or the antigravity-cli cask is checked as `unknown` with `unsupported_installation`, and `apply` refuses it with `install_method_unknown`.

Checks use five-second command and network timeouts (thirty seconds for `codex doctor --json`, which checks the whole installation, network and database included; ten for agy's manifest) and strip the same provider nesting-guard environment variables as agent runs. They never invoke `claude update`, `codex update`, `agy update`, or an installer, and they do not cache results. `codex doctor --json` may itself query npm (`npm root -g`) on an npm install.

Only OpenCode 2.x is checked or updated. OpenCode 1.x (`opencode-ai`) and an OpenCode installed any other way are `unknown` with `unsupported_installation`; `apply` refuses 1.x with `unsupported_installation` and an unknown install with `install_method_unknown`. The upgrade is pinned to an exact 2.x version, so it never moves to another major, which would convert OpenCode's database again.

Hermes reads its installed version from `hermes acp --version` and reports what `hermes update --check` decided, since Hermes picks its own target: its update channel, or no move while a release predates the gateway runtime its sessions use. A checkout newer than its channel's release checks as `current`, and `apply` refuses it with `unsupported_installation`, since `hermes update` would move it back. `hermes update` restarts Hermes's gateway, which ends Hermes turns still running, with code `turn_outcome_unknown`.

`apply` runs installers with a ten-minute timeout. Brew runs from one service go one at a time, since two `brew upgrade` runs at once contend for brew's lock. Each cask is upgraded with the brew of the prefix it is installed under, not whichever brew comes first on `PATH`.

`ProviderUpdateServiceDeps.resolveAgyInstall` now resolves to an `AgyInstall` object (`{ kind: "native" }`, `{ kind: "homebrew", cask, brew }` or `{ kind: "unknown" }`) instead of a string; 0.9.0 is the release that changed it.

### Claude-specific

`model`, `effort`, `appendSystemPrompt` (appended to the Claude Code system prompt; supply it on every run), `permissionMode`, `tools` (`["default"]` is the full set, `[]` disables every built-in), `allowedTools` (pre-approval only), `disallowedTools`, `settingSources`, `settings`, `hooks` (in-process Agent SDK hook callbacks), `strictMcpConfig` (only the MCP servers the session is given; claude.ai connectors are switched off separately, with `settings: { disableClaudeAiConnectors: true }`), `newSessionId` / `resumeSessionId` (mutually exclusive), and `isolated`. `executablePath` is resolved through `PATH` up front, so a missing binary rejects with `MissingCliError`; the SDK's bundled binary is never used.

A hook callback that throws counts as "no opinion" to the CLI, so a guard hook must catch its own errors and return an explicit `deny`.

`settings` and `mcpServers` reach Claude Code over stdin, never on its command line, where any process on the machine could read them. The first prompt waits until Claude Code has applied them, and the session ends if it can't. Claude Code still puts `settings` on the command line of any Claude Code process it starts itself, so keep credentials out of them.

`isolated: true` is for non-persistent one-shot metadata requests. It enables `--safe-mode`; it also disables built-in tools and MCP servers and prevents session persistence. It cannot resume a session.

`forkSessionId` forks an existing session for a side run, such as a question asked while that session is mid-turn. The fork sees the session's whole history, including the current turn's completed tool results, and the fork's conversation is never saved, so the original session never sees the exchange. With `isolated: true` it has no tools, and a PreToolUse hook denies any it reaches for. Without it, the fork keeps the `tools`, `allowedTools`, `permissionMode`, `settings`, `settingSources` and `hooks` you pass, exactly as a guarded session would — so whatever those tools change on disk stays changed, and the original session can see it. The fork must run from the original session's `cwd`, because Claude finds sessions by project directory. It is mutually exclusive with `newSessionId` and `resumeSessionId`.

`runClaude` starts a session, runs one turn, and closes it. To keep the CLI up between turns, hold a session instead:

```ts
import { createClaudeSession } from "agent-cli-runner";

const session = await createClaudeSession({
  cwd: "/path/to/project",
  newSessionId: crypto.randomUUID(),
  tools: ["default"],
});
await session.runTurn({ prompt: "Make the button round", onAssistantText: console.log });
await session.runTurn({ prompt: "Now make it blue" });
await session.close();
```

Session settings (model, effort, permission mode, tools, hooks, system prompt, environment) are fixed for the life of the session; open a new one, resuming the same id, to change them. Turns run one at a time. Each prompt is stamped with a uuid, and a turn ends only on a `result` that answers it, so the empty result a resumed CLI writes for a task an earlier process left running is not taken for the turn's own (CLIs that do not echo the uuid fall back to treating an empty result before any output as foreign). A turn whose model started a background subagent stays open past its own `result` until every subagent has reported back and the CLI has answered each notification with a further `result` naming its run — whose text becomes the turn's — or until the CLI has gone `followUpGraceMs` (default 60 s) without a message while that result is due. A notification that lands while the CLI is answering another is waited for in its own right; if the CLI then opens no answer for it within `absorbedFollowUpGraceMs` (default 5 s), the answer before took it in, and the turn ends. A session closes itself — firing `onClose` — when its process exits, after an interrupted (aborted or timed-out) turn, when a turn ends with a background shell or Monitor still running, or when the CLI produces output between turns. A live process would hand a stopped request back to the model with the next prompt, so a stop always ends in a resume from disk; stopping a turn that is only waiting on subagents closes the session at once, since an idle CLI writes no result for the interrupt.

### Codex-specific

Regular Codex turns use the app-server V2 `thread/*` and `turn/*` flow. Options include `developerInstructions`, `resumeSessionId`, `imagePaths`, `model`, `reasoningEffort`, `dangerouslyBypassApprovalsAndSandbox`, `appServerClient`, `appServerSession`, and `isolated`. Images become `localImage` inputs, reasoning effort is sent on `turn/start`, usage streams from `thread/tokenUsage/updated`, and cancellation uses `turn/interrupt`.

`dangerouslyBypassApprovalsAndSandbox` is **off by default**. Enabling it maps to app-server's `approvalPolicy: "never"` and `sandbox: "danger-full-access"`; use it only for trusted prompts in environments you accept the agent can modify.

By default each regular `runCodex` call owns one app-server process. For a thread-bound long-running process, create a `CodexAppServerSession` with `createCodexAppServerSession(...)`; it initializes and starts or resumes the thread once, then its `runTurn(...)` method reuses that thread until the owner calls and awaits `session.close()`. Lower-level hosts can instead create a reusable connection with `createCodexAppServerClient(...)` and pass it as `appServerClient`; a shared client can route concurrent turns by thread and turn id. Native in-turn question and approval requests are not enabled; unsupported server requests receive a JSON-RPC method-not-found response.

An abort or timeout while `turn/start` is still unacknowledged cannot be unwound cleanly: the runner best-effort interrupts the turn when it is identifiable, then retires the app-server process if it owns it (per-turn clients, and sessions — the session reports `closed` and its host starts a fresh one). A borrowed `appServerClient` is never closed, since other threads may be mid-turn on it; its owner should treat the affected thread as suspect and decide the client's lifecycle itself.

For new threads, the runner opts into Codex raw response items so hosted web page operations can retain their resolved URL even when the public `webSearch` completion reports only `action: "other"`. It correlates only a single unambiguous `web__run` invocation, extracts the page-header URL, and discards the raw payload. Ambiguous calls fall back to the ordinary completed item without inventing details. Resumed threads created without raw events still receive correct search/fetch classification and any URL or find pattern present in their completed items.

`isolated: true` remains on `codex exec` because app-server cannot currently reproduce both per-run ignore flags. It uses an ephemeral session, ignores user config and exec-policy rules, and enforces a read-only sandbox. `model` and `reasoningEffort` are honored (effort maps to the `model_reasoning_effort` config override, which Codex 0.180 warns about on stderr; its replacement, `--effort`, is refused by every older Codex), and usage is reported from the exec turn summary. It cannot resume a thread, set a `serviceTier` or `sandboxPolicy`, or be combined with `dangerouslyBypassApprovalsAndSandbox`.

`forkSessionId` forks an existing thread for a side run on a one-off app-server, not `codex exec`. It sends `thread/fork` with `ephemeral: true`, a read-only sandbox and `approvalPolicy: "never"`. The fork sees the thread's history, including the current turn's completed items, and nothing it does is written back to the thread. With `isolated: true`, it also sends `CODEX_FORK_CONFIG`, which turns off web search and every tool feature, and switches off each configured MCP server by name. If a tool item starts anyway, the run sends `turn/interrupt` and rejects with `CodexTurnError`. Without `isolated`, the fork keeps Codex's tools, and `turn/start` carries your `sandboxPolicy`, which must be `readOnly`. That bounds the fork's shell, not everything it can reach: network access, exec-policy rules that allow a command outside the sandbox, and MCP tools approved in the user's Codex config can still act, exactly as they could in an ordinary read-only turn. A guarded fork's `forkConfig` goes on `thread/fork` as its config overrides, such as an MCP server for that fork alone. A fork cannot be combined with `resumeSessionId`, `appServerClient`, `appServerSession`, `turnCwd`, or `dangerouslyBypassApprovalsAndSandbox`; an isolated one cannot take a `sandboxPolicy` either.

### agy-specific

agy runs over `agy acp`, its [Agent Client Protocol](https://agentclientprotocol.com) server, one process per session. How the runner talks to agy follows [T3 Code](https://github.com/pingdotgg/t3code)'s agy adapter. `runAgy` opens a session, runs one turn and closes it; `createAgySession` keeps the process up between turns, with `runTurn`, `steer`, `compact`, `onClose` and `close` like the other sessions.

Options: `model`, `effort`, `mode`, `appendSystemPrompt`, `mcpServers`, `eagerMcpServers`, `resumeSessionId`, `forkSessionId`, `dangerouslySkipPermissions`, `isolated`, `ephemeral`, `geminiDir` and `appDataDir` (agy's `--gemini-dir` and `--app-data-dir`), `authMethod` (default `oauth-personal`), and on a session `onContinuation`, `interruptGraceMs`, `replyQuietMs`, `commandHoldMs`, `abandonedCommandHoldMs` and `inactivityTimeoutMs`. A turn can also pass `model`, `effort`, `mode`, `imagePaths` and `onPermissionRequest`.

- **Start.** The runner sends `initialize` and then `authenticate` straight away. It needs agy 1.5.0 or newer. When agy is signed out the runner rejects with `AgyAuthError`, and no browser opens on the host. agy before 1.5.20 prints a sign-in link, which the runner catches, also through a `BROWSER` helper, and passes on as the error's `url`. From 1.5.20 agy opens its sign-in page itself unless it believes it is in an SSH session, so the runner sets `SSH_CONNECTION` unless the caller has one and agy answers that no browser is available here, with no link. The shells agy runs for its tools see that `SSH_CONNECTION` too. Sign in with `agy` or `agy acp --login`. Credentials in `env`, such as `GEMINI_API_KEY`, pass through to agy and decide which account it uses.
- **Keeping the process.** Starting agy takes over a second, most of it spent asking Google about the account and its models. `startAgyProcess({ cwd, … })` starts and signs in a process that `createAgySession({ process, … })` opens sessions on, one at a time and in the same `cwd`, each with its own `appendSystemPrompt` and `mcpServers`. Pass the launch options (`executablePath`, `env`, `spawnFn`, `geminiDir`, `appDataDir`, `authMethod`, `dangerouslySkipPermissions`) to `startAgyProcess`, whose own count for every session. Closing a session leaves the process open for the next, which resumes the conversation in about 20 ms. The process ends with the session instead when a turn, command or daemon still ran, the session launched a subagent, agy left a stop or the close unanswered, or the session failed to open. Before each reuse, ask `process.isCurrent()` and start a new process when it says no: a file agy reads as it starts has changed, agy was updated, something else wrote to a conversation after its session closed, which agy would answer from its own older copy of, or another agy process replaced the tool descriptions its model reads (`mcp/<server>/` in agy's data folder, which all of them share). It doesn't look at the sign-in. Give a kept process the same MCP server config each time: agy reads a changed one as another server, under a new name. `isolated`, `ephemeral` and `forkSessionId` need a process of their own.
- **MCP tools.** From 1.5.26 agy's model reads a file on an MCP tool before it first calls it, which costs a step. All agy processes share those files (`mcp/<server>/` in agy's data folder), so one can replace another's. Name a server in `eagerMcpServers` and the model is given its tools with every prompt, at the cost of the context their descriptions take. Such a call is reported as `mcp__<server>__<tool>` like any other, with agy's own word on it as its `summary`.
- **Model, effort, mode.** These are agy's config options, found by category. A turn's value falls back to the session's, or to what agy picked when the session opened, and the runner only sends a change. `model: "default"` is the model agy opened the session with. An unlisted model rejects with `AgyTurnError` code `model_unavailable`, except a legacy id such as `gemini-3.8-flash-high` whose family is listed. `effort` is agy's thinking level; only Gemini models have one, and other models ignore it. `mode` must be one agy advertises (1.5.13: `default`, `accept-edits`, `auto`, `plan`).
- **Permissions.** agy asks before the tool calls its mode and settings gate. A turn's `onPermissionRequest` answers with an option id, or `"cancel"`. Without a callback the runner picks `reject_once`, as Claude and Codex deny by default. A question agy asks the user (`kind: "question"`) is cancelled. `dangerouslySkipPermissions` answers every approval with `allow_once`, never `allow_always`. It also starts agy with `--dangerously-skip-permissions`, because a subagent's approvals never reach ACP and its turn would wait for them forever.
- **Subagents.** agy reports a subagent launch as an `Agent` tool call and never says when the subagent finishes. The runner reads that from agy's own files under `~/.gemini/antigravity-cli/brain/`, as T3 Code does. A turn whose subagents are still working, or that left a non-daemon command running, stays open past agy's `end_turn` until they report back. A parent follow-up `send_message` to an existing subagent keeps that turn open until the subagent answers again, and a user-canceled subagent is reported as `interrupted`. The replies agy sends by itself are folded into the turn, and the turn's text becomes theirs. agy never says such a reply is over, so the turn ends `replyQuietMs` (default 3 s) after a usage update with no output since, or after 2 minutes of quiet while a reply is still open. A subagent that agy's files still don't show 2 minutes after its launch is reported `failed` and no longer holds the turn. Pass `timeoutMs` to bound such a turn. `commandHoldMs` stops waiting on commands and schedules agy left running: once that long has passed since the turn began to wait for them, and nothing else holds the turn, it ends with the reply it has. A running subagent, a reply agy is still sending, or a question it is asking keeps the turn open and starts the wait over. When agy answers with `end_turn` first, the command keeps running and what agy says once it finishes joins the turn running then, if one is, and otherwise goes to `onContinuation` or is dropped (with the command's result showing up in that later turn's tool events, as a daemon's does). When agy instead holds `session/prompt` open after streaming a final reply and `usage_update` solely because backgrounded non-daemon `execute` commands are still running (with no open daemons, schedules, other tools, or running subagents, and corroborated by a completed planner or error step when `stepReader` is enabled), `commandHoldMs` sends `session/cancel` to stop those background commands and settles the turn cleanly with its reply. When agy acknowledges the cancellation, the session stays open for the next turn; if agy does not answer within `interruptGraceMs`, the runner still returns the flushed reply and closes the session (so a later `runTurn` rejects because the session is closed). It must be a positive number. `abandonedCommandHoldMs` (requires `commandHoldMs`) is a shorter hold used in place of `commandHoldMs` when every open outliving tool holding the turn is a non-daemon `execute` command that stayed open while the model ran a later tool round (`manage_task` and `schedule` calls are exempt so checking, stopping, or waiting on one task does not cut off another).
- **Output with no turn open.** A finished daemon or a late wake can make agy reply on its own. `onContinuation` receives that as a continuation run. Without it the output is dropped, as Codex does, and permission requests are cancelled.
- **Errors.** agy reports quota and API errors as chat text and a plain `end_turn`. After each prompt the runner reads the steps the prompt added to agy's step log (`conversations/<id>.db`, through `node:sqlite` on Node 22.5+ and Bun) and rejects with `AgyTurnError`: `usage_limit` with `resetAt` for quotas and rate limits, `broken: true` for a conversation agy can no longer send, which also closes the session. Without `node:sqlite`, `session.outcomeSource` is `"stop-reason"` and only a `refusal` stop reason fails a turn. A failed resume rejects; the runner never opens a new session in its place.
- **Isolated.** `isolated: true` runs in a fresh temp folder in `default` mode, cancels every permission request, fails the run on any tool call, and deletes the session's conversation, brain and annotation files and the folder afterwards. agy still starts the MCP servers configured in `~/.gemini/config`.
- **Ephemeral.** `ephemeral: true` runs a full session in `cwd`, with tools and MCP servers, and deletes the session's conversation, brain and annotation files when it closes, and those of any subagents it launched. Use it for a side run that should leave no conversation behind. The files go in `close()`, so call it even after agy has exited on its own; `runAgy` always does. It cannot be combined with `resumeSessionId`.
- **Forks.** `forkSessionId` opens a throwaway copy of a saved session with `session/fork`, and deletes the copy's own files when it closes. It needs agy 1.5.23, and rejects with code `fork_unsupported` on an older one. The source may be mid-turn, in this process or another: the copy sees the history so far, does not run the source's unfinished command again, and uses its own `mcpServers` and `appendSystemPrompt` (agy 1.6.4, probed live). It is not read-only, so sandbox the process if it must not write. A subagent the copy launches leaves its files behind, because the copy's records may name the source's subagents too. It cannot be combined with `resumeSessionId`, `isolated` or `ephemeral`.
- **Usage.** Each `usage_update` reports context occupancy and the window; input and output counts are 0 until the prompt answers, then come from its response.

Not supported for agy: per-session `tools`, `allowedTools`, `disallowedTools`, `settings`, `settingSources` and `hooks`, since `agy acp` takes no `--settings` (use `mode`, `onPermissionRequest` and agy's own settings.json rules); `onMcpStatus` and `onMcpElicitation`; `newSessionId`; `serviceTier`, `sandboxPolicy` and `turnCwd`; reasoning text.

### OpenCode-specific

OpenCode runs over `opencode acp`, its [Agent Client Protocol](https://agentclientprotocol.com) server, one process per session. Each `opencode acp` starts its own private OpenCode server, so stopping the session's process tree stops all of its work, and several sessions can share OpenCode's database. `runOpencode` opens a session, runs one turn and closes it; `createOpencodeSession` keeps the process up between turns, with `runTurn`, `steer`, `compact`, `onClose` and `close` like the other sessions. Only OpenCode 2.x is supported (tested on 2.4.4); any other version rejects with `OpencodeTurnError` code `unsupported_version`.

Options: `model` (as `provider/model`), `effort`, `mode`, `permissionMode`, `config`, `appendSystemPrompt`, `mcpServers` (stdio and http), `resumeSessionId`, `forkSessionId`, `isolated`, `ephemeral`, and on a session `interruptGraceMs`, `replyQuietMs`, `subagentHoldMs` and `onDiagnostic`. A turn can also pass `model`, `effort`, `mode`, `imagePaths` and `onPermissionRequest`.

- **Permissions.** OpenCode reads its config once at startup, so `permissionMode` is fixed for a session's life, as Claude's is. The runner writes the mode's rules into the child's `OPENCODE_CONFIG_CONTENT`, merged on top of any the host's environment already holds. It reads that content as JSONC, as OpenCode does, and rejects content it can't read with code `invalid_config`.

  | `permissionMode` | What OpenCode gets |
  | --- | --- |
  | unset | Nothing: OpenCode's own config decides. With none, shell commands and file writes run without asking. |
  | `manual` | Ask for every action, except reads, globs, greps and skills; ask for paths outside the project and for `.env` reads. |
  | `acceptEdits` | `manual`, plus edits allowed. |
  | `plan` | OpenCode's `plan` mode, and policies that deny every tool but reads, globs, greps, web fetches and searches, skills, subagents and outside folders. Shell is denied, since OpenCode has no OS sandbox. |
  | `bypassPermissions` | Every action allowed, and every request answered "allow once". |

  `manual` and `acceptEdits` are permission rules, which the user's own OpenCode agent rules can still override. `plan` is enforced by policies, which only deny and apply after every rule and saved approval. A `plan` session also starts OpenCode with `OPENCODE_DISABLE_PROJECT_CONFIG=1` and `OPENCODE_CONFIG_PROJECT_DISABLE=1`, because a project's `opencode.json` policy can otherwise lift the deny. OpenCode reads both names, so the runner sets both. Such a session ignores the project's models, MCP servers and agents. OpenCode also applies the policies of a file named in `OPENCODE_CONFIG` after `OPENCODE_CONFIG_CONTENT`, so a `plan` session reads that file itself, merges it under the mode's policies, and starts OpenCode without the variable. A file it can't read rejects with code `invalid_config`. `config` takes raw OpenCode config, merged after the mode's: its `permissions` and `policies` lists are appended to the mode's, so a host can allow writes under one folder (`{ action: "edit", resource: "frames/*", effect: "allow" }`) or lift a `plan` deny inside its own sandbox (`policies: [{ action: "tool.use", resource: "shell:*", effect: "allow" }]`). A turn's `onPermissionRequest` answers OpenCode's requests with an option id (`once`, `always`, `reject`) or `"cancel"`. Without a callback the runner picks `reject`. OpenCode stops the whole turn when a request is rejected; the runner resolves that turn with what it said so far rather than rejecting it. `always` saves a lasting, project-wide approval in OpenCode; policies still override it. Every mode denies OpenCode's `question` tool with a permission rule, which hides it from the model: the runner does not declare that it can show forms, so a call could never be answered. Without a `permissionMode` the tool stays visible, and OpenCode tells a model that calls it to ask in its reply.
- **Model, effort, mode.** These are OpenCode's config options, found by category. A turn's own value applies to that turn only: OpenCode saves settings with the session, so the runner puts the session's own back as the turn ends, and `close()` waits for that, so a resume starts from them. The model is set before its effort, since each model has its own efforts (OpenCode's variants). A session's effort that the turn's model lacks is skipped; a turn's own unlisted effort rejects with code `effort_unavailable`, and an unlisted model or mode with `model_unavailable` or `mode_unavailable`, after the settings already changed are put back. A settings request that times out, a restore OpenCode refuses, or a failed rollback closes the session. `model: "default"` is the model OpenCode opened the session with.
- **Tools.** OpenCode announces a call before all its arguments are in (2.4.4 sends a shell call's folder before its command), so `onToolUse` fires once the call starts. A result's `content` is what OpenCode shows for the call, and `structured` its raw output. A shell command OpenCode leaves running in the background ends the turn as usual and then closes the session, as a Claude session does: OpenCode would otherwise reply again by itself when the command exits. The command stops with the process.
- **Steering.** `steer` sends `_session/steering` while the prompt runs. It resolves once OpenCode takes the text and rejects with `SteerRejectedError` otherwise.
- **Subagents.** The runner asks for `opencode/session/child_update` notifications. A subagent becomes a background agent keyed by its child session id, and its tool calls name the `subagent` call that started it as `parentToolCallId`; its prose is left out. OpenCode answers the prompt while a subagent still runs, and replies again by itself, with no end marker, once it finishes. So a turn whose subagents are still running stays open past `end_turn` and takes that reply as its text. A newly launched subagent its call named counts as running before it reports in; a follow-up `subagent` call that targets an existing child from a prior process via its input `sessionID` does not hold past `end_turn`, because OpenCode 2.4.5 sends no child updates for prior-process children. While subagents or post-subagent parent tools remain active, the hold resets on real child or parent activity and pauses during permission prompts; going silent for `subagentHoldMs` (default 10 min) logs a timeout diagnostic to `onDiagnostic`, interrupts running subagents, closes the session, and rejects with `OpencodeTurnError` code `subagent_timeout` (keeping the turn's prose so far as `text`). Once all subagents and open parent tools finish, the turn waits up to 60 s for the reply to start and ends `replyQuietMs` (default 3 s) after the reply's last update. When two subagents start at once, the runner holds back a subagent's tool events until it knows which call started it. Such a turn then closes its session, firing `onClose`, so a late reply can't reach the next turn: resume the session for the next one. Output OpenCode sends with no turn open closes the session the same way.
- **Forks.** `forkSessionId` opens a throwaway copy, read-only under the side-fork policies (`plan`'s, without subagents, whatever `config` says), and deletes it on close. OpenCode copies a turn that is still running, unfinished tool call included, which the copy runs again on its first turn: the policies keep that to reads. `forkOpencodeSession` and `deleteOpencodeSession` are under [Lasting forks](#lasting-forks).
- **Isolated and ephemeral.** `isolated: true` runs in a fresh temp folder with every tool, MCP server and plugin denied by policy and project config off, fails the run on any tool call, and deletes the session and the folder afterwards. It takes no `permissionMode`, `mode`, `mcpServers` or `config`. `ephemeral: true` runs a full session in `cwd` and deletes it on close. Both need an OpenCode that can delete sessions. The runner deletes such a session on `close()`, and on a failed open, through a fresh `opencode acp` for any its own process could not reach; a failure goes to `onDiagnostic` and never throws. A session whose creation reply was lost can't be deleted.
- **Errors.** A JSON-RPC error on a prompt rejects with `OpencodeTurnError`, with the turn's prose so far as `text`. The upstream HTTP status OpenCode puts in the error's data decides the kind, then the message: `usage_limit` (retryable, with `resetAt` when OpenCode says how long to wait) for 429s, rate limits and quotas, such as the free models' `provider.free-limit` and OpenCode's own code -32003 for a used-up quota; `auth_required` for 401, 403 and sign-in errors; otherwise `provider_error`. A stop reason other than `end_turn` rejects with the error's `stopReason`.
- **Usage.** Each `usage_update` reports the latest request's context occupancy and the window, and the turn's result keeps that snapshot. Its input and output counts are 0, because the prompt's answer totals every request in the turn. A turn with no `usage_update` reports those totals, with `contextTokens` as input plus cached input.
- **Models.** The catalog lists OpenCode's models from a throwaway session in `cwd`, which is deleted afterwards. A model OpenCode refuses to switch to is listed without efforts; a timeout fails the list. An empty list falls back to `opencodeModel`, and without one is an error.

Not supported for OpenCode: `onMcpStatus` and `onMcpElicitation`; compaction focus text (OpenCode's `/compact` takes none); per-session `tools`, `hooks`, `settings`, `serviceTier`, `sandboxPolicy` and `turnCwd`; reasoning text.

### Hermes-specific

Hermes runs over `hermes acp`, one viewer per session. Since Hermes 0.23 the viewer is a client of the profile's gateway daemon, which it starts if none is running (allow up to 90 s for a cold start), and which owns sessions, MCP connections, approvals and turns. Closing a session stops its viewer; the gateway keeps the conversation, which `resumeSessionId` loads again. Hermes before 0.23.5, or one with no version stamp (`0.0.0`), rejects with `HermesTurnError` code `unsupported_version`. `runHermes` opens a session, runs one turn and closes it; `createHermesSession` keeps the viewer up between turns, with `runTurn`, `steer`, `compact`, `onClose` and `close` like the other sessions.

Options: `profile` (`hermes -p <profile>`: its own config, tools and sessions), `model` (as `provider:model`), `effort`, `serviceTier`, `mode`, `mcpServers` (stdio, http and sse), `resumeSessionId`, `forkSessionId`, `ephemeral`, `isolated`, `dangerouslySkipPermissions`, `onPermissionRequest`, `onMcpElicitation`, and on a session `onContinuation`, `interruptGraceMs`, `replyQuietMs` and `onDiagnostic`. A turn can also pass `model`, `effort`, `serviceTier`, `mode`, `imagePaths`, `onPermissionRequest` and `onMcpElicitation`.

- **Settings.** `model` is one of Hermes's `provider:model` ids; one Hermes doesn't list is sent with `session/set_model`, which Hermes resolves itself. `effort` is Hermes's reasoning effort (`none` to `ultra`) and `serviceTier` its tier (`fast` and others), offered only by models that have one: the tier is checked after the model switch. `mode` is `default` (ask before edits), `accept_edits` (allow edits in the workspace and temp folder) or `dont_ask` (allow every edit but sensitive paths). Modes govern file edits only. Everything checkable is checked before anything changes, and a failure puts back what changed; a model switch Hermes already made on a resumed session stays when a later step fails. A turn's own settings are put back when it ends, and only those. Hermes reports the effort in force, which on a session that follows its profile is the profile's, so an effort the session never set goes back with Hermes's reset value (`default`), not the value it read. A turn's `serviceTier` rejects with code `override_unrestorable` on a session whose model has no tier. Approvals raised while the session puts its settings back go to the session's callback, never to the next turn's.
- **Permissions.** Hermes asks before a dangerous shell command (`perm-check-…`, reported as `Bash`), a file edit its mode gates (`edit-approval-…`, `Edit`, with the files in `paths`), and a model switch it warns about (`model-confirm-…`, `ModelSwitch`, such as a large-context or expensive model). A turn's `onPermissionRequest` answers during the turn; the session's answers while the session opens, and when a turn or continuation has none. Without a callback the runner picks the reject option. A cancel is never sent, since Hermes would keep waiting on it. A declined model switch rejects with code `model_refused`. Reads, web and MCP tools never ask, and ordinary shell commands don't either. `dangerouslySkipPermissions` starts Hermes with `--yolo`, sets mode `dont_ask` and allows every request once; Hermes fixes yolo when it creates a session, so it can't be combined with `resumeSessionId` or `forkSessionId`.
- **Questions.** The runner declares form elicitation, so Hermes's questions (its `clarify` tool, and MCP servers' elicitations, which Hermes routes through it) arrive at `onMcpElicitation` as forms with `serverName: "hermes"`. Without it a question is declined.
- **Text.** The result's `text` is the turn's last message. A slash command's reply (`/tools`, `/help`, `/undo N`) carries no message id and is the turn's text; in a model turn, text without a message id is a Hermes notice (a tools-changed note) and is left out.
- **Steering.** `steer` cancels the running prompt and sends the new text as the same turn's next prompt, so the turn resolves with the reply to the steer. Hermes's own `/steer` can still be sent as a prompt.
- **Usage.** A prompt's `usage` is Hermes's running total for the session; a turn reports the difference from the previous one, input fresh and cached apart, with the context occupancy of Hermes's last `usage_update`. Fresh input includes cache writes, which Hermes counts only in `totalTokens`. Hermes counts from zero again when it rebuilds its agent, as a model or effort change makes it do; the runner takes the totals as the turn's own when one went down, or when the difference is too small to have read the turn's context once. A cancelled prompt reports zeros, which are skipped. The first turn after a resume or fork has no starting total and reports only the context occupancy. Turns the gateway runs between yours count toward your next turn's difference.
- **Output with no turn open.** Hermes's gateway can start a turn of its own, such as when a background command finishes. `onContinuation` receives its output as a continuation run, which ends `replyQuietMs` (default 3 s) after its last update once no tool or question is pending. A `runTurn` waits for it to end, within its own `signal` and `timeoutMs`. Without `onContinuation` the output is dropped and approvals are declined, without asking the session's callback. The runner assumes it is the only client prompting a session: ACP gives it no way to tell its own turn's output from another viewer's.
- **Forks, ephemeral and isolated.** `forkSessionId` opens a copy with `session/fork` and deletes it on close. It is not read-only: Hermes has no such mode, so the permission callback is the only guard, and ordinary shell commands still run. `ephemeral: true` deletes the session on close. Deleting runs `hermes sessions delete <id> --yes`, since ACP has no delete, and takes only a whole id (`local-<64 hex>`), since Hermes also deletes by a unique prefix; it tries again for a few seconds while Hermes still counts a just-closed session as active, and a failure goes to `onDiagnostic`. `isolated: true` needs a `profile` that offers no tools (`hermes -p <name> config set platform_toolsets.acp '[]'`): it opens a session in a fresh temp folder with no MCP servers, checks that `/tools` says `No tools available.`, fails the run on any tool call, and deletes the session and the folder afterwards. On a profile with tools it rejects with code `isolated_unsupported`.
- **Tools.** Hermes's tools take the shared names (`terminal` → `Bash`, `read_file` → `Read`, `search_files` → `Grep`, `write_file` → `Write`, `patch` → `Edit`, `web_search` → `WebSearch`, `web_extract` → `WebFetch`, `delegate_task` → `Task`), and a call through its tool-search bridge (`tool_call`) is named after the tool it calls. Hermes renames each MCP server the session passes to `editor_<name>_<hash>`; the runner reports its tools as `mcp__<name>__<tool>`, except a name Hermes cut to 64 characters, which stays as Hermes sent it.
- **Closing.** `close()` during a turn cancels the prompt and waits up to `interruptGraceMs` for Hermes to answer before it stops the viewer: the gateway owns the turn and would otherwise run it on.
- **Errors.** A failed turn sends its error as prose and then fails the prompt. The runner rejects with `HermesTurnError` code `admitted_turn_failed` and that prose as `text`, with `kind` `usage_limit` or `auth_required` when the text says so (an expired sign-in reads "Please try signing in again"), and `provider_error` otherwise. A missing session rejects with `session_not_found`. A gateway that fails to start before any prompt rejects with `gateway_unavailable`, the one retryable code. A viewer that exits, or a gateway that drops, during a prompt rejects with `turn_outcome_unknown` and the `sessionId`: the turn may still have run, so it is not retryable. After a gateway restart Hermes may need `/discard <id>` before the session takes another prompt.
- **Models.** The catalog lists every configured provider's models from a throwaway session in a temp folder, which is deleted afterwards, with Hermes's one list of efforts for each. Only the current model lists its service tiers, since Hermes shows the tiers of the selected model alone. It accepts unlisted models (`supportsCustomModel`). `hermesProfile` picks the profile.

Not supported for Hermes: `onMcpStatus` (Hermes reports no MCP connection state over ACP; a server that fails to connect is left out of the session); read-only turns (modes gate file edits only, and the profile fixes the tool list when a session is created); `appendSystemPrompt` (ACP ignores it: put instructions in `HERMES.md` or `AGENTS.md` in the session's `cwd`, or a profile's `agent.system_prompt`); subagent updates (Hermes's ACP layer drops them, so `delegate_task` is an ordinary `Task` tool); compactions Hermes starts on its own mid-turn; tool hooks; reasoning text. Only macOS has been tested live; on Windows, check that stopping a viewer leaves the gateway running.

### Grok Build

Use `runGrok({ cwd, prompt })` with the unified `grok` CLI and a cached device login. Pass the same `env.GROK_HOME` to `checkGrokLogin`, `listGrokModels` and each run to use a separate profile. The runner strips API key overrides. The host owns installation, updates and sandboxing.

Each `createGrokSession` opens a private ACP process for one turn. Call `close()` in a `finally` block. To continue, pass the returned `sessionId` as `resumeSessionId` when opening the next process. Supply fresh MCP server addresses for each turn. The host can answer permission requests with `onPermissionRequest`.

### Provider capabilities

`PROVIDER_CAPABILITIES` states what this library can do with each CLI, so a host can branch on a feature instead of a provider name:

| Capability | claude | codex | agy | opencode | hermes |
| --- | --- | --- | --- | --- | --- |
| `serviceTiers` | no | yes | no | no | yes |
| `compactionFocus` | yes | no | yes | no | yes |
| `sideFork` | yes | yes | yes (not read-only) | yes | yes (not read-only) |
| `lastingFork` | yes | yes | yes | yes | yes |
| `deleteSession` | yes | no | yes | yes | yes |
| `mcpStatus` | yes | yes | no | no | no |
| `mcpElicitation` | yes | yes | no | no | yes |
| `toolHooks` | yes | no | no | no | no |
| `permissionCallback` | no | no | yes | yes | yes |
| `readOnlyTurns` | yes | yes | no | yes | no |
| `images` | no | yes | yes | yes | yes |
| `failedTurn` | `resolves` | `rejects` | `rejects` | `rejects` | `rejects` |

### MCP servers

Claude runs and Codex sessions report their MCP servers through two callbacks. A one-off Codex run reports neither.

`onMcpStatus` receives a snapshot of every server the CLI reports, as `{ name, status, error? }`, where `status` is `connecting`, `connected`, `failed`, `needs-auth` or `disabled`. Claude lists disabled servers; Codex only reports the ones it starts. It fires at the start of each turn on a long-lived session and whenever a server changes during one. Claude's errors come from the SDK's `mcpServerStatus()`, polled every 2 seconds for up to 30 while a server is still connecting; a failed status call keeps the last snapshot and never affects the turn.

`onMcpElicitation` answers a server's request for user input while its tool call waits. It receives a `form` request with a `requestedSchema`, or a `url` request, and returns `{ action, content? }`. Without it the request is declined; a throw cancels it. Its `signal` fires when the request stops mattering, such as when the turn ends.

Claude hands over every form and URL request. Codex decides first, based on its approval policy:

| Codex turn | Forms with fields | Confirm (no fields) | URL |
| --- | --- | --- | --- |
| `approvalPolicy: "never"`, full access | Handed over | Auto-accepted by Codex | Declined by Codex |
| `approvalPolicy: "never"`, restricted sandbox | Declined by Codex | Declined by Codex | Declined by Codex |

To surface forms, a session declares the `openai/standard-form-input` extension and starts its threads with `threadSource: "user"`. A thread that was started without it and later resumed may not surface them. Other policies would surface more, but they also route MCP tool approvals through the same prompts, which changes how unattended turns behave, so the runner leaves the policy alone. Codex-only modes (`openai/form`, `openaiForm`) are declined.

Codex reports MCP tools as `mcp__<server>__<tool>`, the form Claude uses.

### Compaction

Both long-lived sessions can compact their conversation with the CLI's own compaction, as a turn of its own:

```ts
await claudeSession.compact({ instructions: "keep the API decisions", onUsage, onCompaction });
await codexSession.compact({ onUsage, onCompaction });
```

`ClaudeSession.compact` sends Claude Code's `/compact`, with the optional `instructions` after it. Once the CLI's `compact_boundary` arrives, the session counts what is left with the SDK's `getContextUsage({ detail: "full" })`, which takes about 200 ms. It reports that count through `onUsage` and the result's `usage`. If the count fails or takes more than 10 seconds, the turn settles without a size. The boundary's own `post_tokens` is not used: Claude counts it differently from `contextTokens`.

`CodexAppServerSession.compact` sends `thread/compact/start`, which takes no instructions. Its reply names no turn, so the session takes the turn from `turn/started`, waiting as long as a `turn/start` reply may take. After that, it runs like any turn, and Stop sends `turn/interrupt`. Codex reports its estimate of the compacted history through `thread/tokenUsage/updated`, which arrives as `onUsage`.

`AgySession.compact` sends agy's `/compact`, with the optional `instructions` after it, when agy lists that command. agy sends no compaction event, so `onCompactionStart` fires as the `/compact` prompt is sent, and `onCompaction` when the next usage update shows a smaller context.

`OpencodeSession.compact` sends OpenCode's `/compact` when OpenCode lists that command. OpenCode lists its commands just after a session opens, so `compact()` waits up to 5 s for the list. It takes no instructions. OpenCode's `compaction_update` fires `onCompactionStart`, then `onCompaction` or `onCompactionFailed`, for a requested compaction and for one OpenCode starts on its own. A requested compaction that fails, such as one on an empty session, rejects with code `compaction_failed`.

`HermesSession.compact` sends Hermes's `/compress`, with the optional `instructions` after it as the summary's focus. Focus text that starts with `here` or `--` rejects with code `invalid_request`, since Hermes reads those as options. `onCompactionStart` fires as the command is sent, and `onCompaction` when Hermes replies, with `preTokens` from the context before it and `postTokens` from Hermes's usage update during it, when it sent one. A reply that compressed nothing ("No changes from compression.") fires `onCompactionFailed` and rejects with code `compaction_failed`. Compactions Hermes starts on its own are not reported: its ACP layer drops that event.

In every case the result's `text` is empty, and the compaction can't be steered. `onCompaction` receives `{ trigger, preTokens?, postTokens? }` for a requested compaction and for one the CLI starts on its own mid-turn. After an automatic Claude compaction, a turn reports no size until a later request in it measures one.

`onCompactionStart` receives `{ trigger }` when the CLI begins compacting, so a host can show the work before it ends. `trigger` is `manual` for a `compact()` turn and `auto` otherwise. Claude Code reports the start as a `status` line with `status: "compacting"`, and Codex as `item/started` for a `contextCompaction` item. For agy the start is the `compact()` prompt going out, so it fires only for `manual` compactions. Each attempt ends in one of three ways. `onCompaction` fires when it succeeds. `onCompactionFailed` receives `{ trigger, error? }` when OpenCode reports a failed compaction, or when Claude Code closes it without compacting: with `compact_result: "failed"`, or with no result at all, as when a PreCompact hook blocks it. The turn may go on after that. Claude Code closes an attempt before it writes the boundary, so a success arrives as `onCompaction` just after. Codex reports no failed compaction of its own, so a Codex attempt that fails ends when its turn settles, with the turn's error, and so does an agy attempt. A host that tracks an open attempt should close it when the turn settles too. Subagents' compactions are ignored.

### Lasting forks

A run's `forkSessionId` makes a throwaway copy. To copy a conversation that a new session carries on from, fork it without running a turn:

```ts
const claudeCopy = await forkClaudeSession(sessionId, { cwd });
const codexCopy = await forkCodexThread({ threadId, cwd, executablePath, timeoutMs, signal });
```

Each answers the copy's id, which `resumeSessionId` then continues; later turns on the original and the copy don't see each other. `forkClaudeSession` copies the session file under new ids with the SDK's `forkSession`, reading and writing where the CLI keeps sessions for `cwd` (under this process's `CLAUDE_CONFIG_DIR`, or the default). `deleteClaudeSession(sessionId, { cwd })` deletes one, such as a copy nothing took up. `forkCodexThread` starts a one-shot app-server, sends `thread/fork` with `ephemeral: false`, and closes the app-server however the fork ends. `timeoutMs` (default 60 s) bounds the whole fork; an abort rejects with `AbortError`. Codex has no call that deletes a thread. `forkOpencodeSession(sessionId, { cwd })` sends `session/fork` through a short-lived `opencode acp` and closes the copy, and `deleteOpencodeSession(sessionId, { cwd })` deletes a session. Fork only an idle session: OpenCode copies a running turn, and the copy runs its unfinished tool call again. Both refuse a session open in this process with a turn running, with code `session_busy`, and hold it against new turns until they finish. An abort closes their process and rejects with `AbortError`, though a change OpenCode already made stays made. `forkAgySession(sessionId, { cwd, geminiDir, appDataDir })` sends `session/fork` through a short-lived `agy acp` and closes the copy. An abort waits up to 5 s for agy to name a copy it is making, so it can be deleted. `deleteAgySession(sessionId, { geminiDir, appDataDir })` removes the conversation's own files, since agy has no call that deletes. It rejects when a file can't be removed, and leaves its subagents' conversations. `forkHermesSession(sessionId, { cwd, profile })` sends `session/fork` through a short-lived `hermes acp`, and `deleteHermesSession(sessionId, { profile })` runs `hermes sessions delete <id> --yes`, refusing anything but a whole Hermes session id, since Hermes also deletes by a unique prefix. Both hold the session the same way, per profile.

### Errors

`AbortError`, `TimeoutError`, `MissingCliError` (ENOENT; carries `.cli`), `SteerRejectedError`, and the turn errors below.

`ProviderTurnError` is the base of every provider's turn error. It carries `provider`, `kind` (`usage_limit`, `provider_error`, `auth_required`, `unsupported` or `invalid_request`), `retryable`, `resetAt`, `code` and `exitCode`, so a host can handle every failure in one place:

- `CodexTurnError`: fatal Codex turn notifications, `kind: "provider_error"`. Isolated exec failures also carry `.exitCode`.
- `AgyTurnError`: a failed agy turn or a request the session refused, with `stopReason`, `broken` and the turn's last `text`.
- `OpencodeTurnError`: a failed OpenCode turn or a request the session refused, with `stopReason` and the turn's last `text`.
- `HermesTurnError`: a failed Hermes turn or a request Hermes refused, with `stopReason`, the turn's last `text` and the `sessionId`. Its `code` names the case: `session_not_found`, `model_refused`, `admitted_turn_failed`, `turn_outcome_unknown`, `cancel_unconfirmed`, `gateway_unavailable` and others under [Hermes-specific](#hermes-specific).
- `AgyAuthError`: agy needs the user to sign in, `kind: "auth_required"`, with the sign-in `url` when agy printed one, which only agy before 1.5.20 does.

A failed Claude turn does not reject: it resolves with `exitCode: 1`, as `PROVIDER_CAPABILITIES.claude.failedTurn` states.

## Develop

```sh
pnpm install
pnpm test        # vitest
pnpm typecheck
pnpm build       # tsup → dist/ (commit the result), then checks the bundle kept node:sqlite
AGY_LIVE=1 node scripts/agy-live-smoke.mjs  # opt-in smoke test against the installed agy
OPENCODE_LIVE=1 node scripts/opencode-live-smoke.mjs  # opt-in smoke test against OpenCode 2.x, in temp data folders
HERMES_LIVE=1 node scripts/hermes-live-smoke.mjs  # opt-in smoke test against your Hermes 0.23.5+ profile; M steps call the model
```

## License

MIT
