# agent-cli-runner

Run coding agent CLIs from Node or Bun. The library starts the CLI you have installed, streams its text, tool calls and token usage to your callbacks, and gives every provider the same result. A failed turn rejects with an [error](#errors) that has the same fields for each.

| Provider | One-shot run | Long-lived session | CLI version |
| --- | --- | --- | --- |
| [Claude Code](docs/claude-code.md) | `runClaude` | `createClaudeSession` | 2.1.327 or newer |
| [Codex](docs/codex.md) | `runCodex` | `createCodexAppServerSession` | not checked |
| [Antigravity (`agy`)](docs/agy.md) | `runAgy` | `createAgySession` | 1.5.0 or newer |
| [OpenCode](docs/opencode.md) | `runOpencode` | `createOpencodeSession` | 2.x |
| [Hermes Agent](docs/hermes.md) | `runHermes` | `createHermesSession` | 0.23.5 or newer |
| [Grok Build](docs/grok.md) | `runGrok` | `createGrokSession`, one turn each | not checked |

## Install

The repository contains the built `dist/`, so a git dependency works:

```sh
pnpm add agent-cli-runner@github:jinglechen2287/agent-cli-runner
bun add agent-cli-runner@github:jinglechen2287/agent-cli-runner
```

You need Node 18.14 or newer, or Bun. Install the CLIs you use and sign in to them.

Without a commit in the address, an update takes whatever is newest, breaking changes included. Add `#` and a commit id to stay on one version. Read the [changelog](CHANGELOG.md) before you upgrade.

## One-shot run

```ts
import { runClaude } from "agent-cli-runner";

const first = await runClaude({
  prompt: "Make the button round",
  cwd: "/path/to/project",
  permissionMode: "acceptEdits",
  onAssistantText: (text) => console.log(text),
  onToolUse: ({ name, summary }) => console.log(name, summary),
});

if (first.sessionId) {
  await runClaude({ prompt: "Now make it blue", cwd: "/path/to/project", resumeSessionId: first.sessionId });
}
```

The other `run*` functions work the same way.

## Long-lived session

A session keeps the CLI running between turns, so a later turn doesn't wait for it to start.

```ts
import { createClaudeSession } from "agent-cli-runner";

const session = await createClaudeSession({ cwd: "/path/to/project", permissionMode: "acceptEdits" });
try {
  await session.runTurn({ prompt: "Make the button round", onAssistantText: console.log });
  await session.runTurn({ prompt: "Now make it blue" });
} finally {
  await session.close();
}
```

Every session is an `AgentSession`:

| Member | Meaning |
| --- | --- |
| `sessionId`, `cwd`, `closed` | The id to resume by, the folder and the state. |
| `runTurn(options)` | Runs one turn at a time. It takes `prompt`, `signal`, `timeoutMs` and the callbacks, and `imagePaths`, `model` and `effort` where [the capabilities](#capabilities) say so. |
| `steer({ prompt })` | Adds input to the running turn. On Hermes it replaces the prompt that runs. Grok has none. |
| `compact(options?)` | Compacts the conversation. Grok has none. |
| `onClose(handler)` | Calls the handler once with the reason, at once if the session has already closed. It is the error a running turn rejects with, unless you stopped that turn first or Hermes can't tell how it ended. |
| `close()` | Ends the running turn and stops the CLI. An agy session on [a process you keep](docs/agy.md#keeping-a-process) leaves that running. |

## Options

Every `run*` function takes these. A session takes `cwd`, `executablePath`, `env` and `spawnFn` when it opens, and the rest per turn.

| Option | Meaning |
| --- | --- |
| `prompt` | Required. It never appears on a command line. |
| `cwd` | Required. The folder the agent works in. |
| `executablePath` | The CLI binary. Default is its name on `PATH`. |
| `env` | The environment for the CLI. Default is `process.env`. |
| `signal` | An `AbortSignal` that stops the run. |
| `timeoutMs` | A time limit in milliseconds, from 0 to 2,147,483,647. No limit by default. |
| `spawnFn` | Replaces `spawn` in tests. On Windows it gets the name of a CLI that isn't on `PATH` as it is, while the library itself never starts one from the working folder. |

The library removes variables from `env` that would make a CLI think it runs inside another session. Each provider's list is exported, such as `CLAUDE_STRIPPED_ENV_VARS`. For Grok it also removes API keys and server addresses, because [Grok](docs/grok.md) runs on its own login.

A provider refuses an option that it doesn't know when the option says what the agent may do, whose conversation it has, where it works, as whom, or what it costs. These are `isolated`, `ephemeral`, `forkSessionId`, `appendSystemPrompt`, `mcpServers`, `permissionMode`, `mode`, `sandboxPolicy`, `tools`, `allowedTools`, `disallowedTools`, `dangerouslySkipPermissions`, `dangerouslyBypassApprovalsAndSandbox`, `hooks`, `serviceTier`, `config`, `settings`, `settingSources`, `strictMcpConfig`, `newSessionId`, `resumeSessionId`, `model`, `effort`, `turnCwd`, `forkConfig`, `profile`, `geminiDir`, `appDataDir`, `authMethod`, `eagerMcpServers`, `process`, `appServerClient` and `appServerSession`. The code is `option_unsupported`. A turn refuses those that its session was to be opened with, too.

System instructions do appear on the command line for Grok and for isolated Codex runs. Keep secrets out of them.

## Callbacks

| Callback | Called with |
| --- | --- |
| `onSessionId` | The session id, once per turn. |
| `onAssistantText` | Each finished message of the agent. |
| `onAssistantTextDelta` | Each piece of a message as it arrives. The finished message replaces them. |
| `onThinkingDelta` | Reasoning text, when the model shares it. |
| `onThinkingStart`, `onThinkingEnd` | A reasoning step. Claude and Codex only. |
| `onToolUse`, `onToolResult` | A tool call and its result, with the same `callId`. |
| `onBackgroundAgentUpdate` | The state of a subagent. Not for Hermes and Grok. |
| `onUsage` | How full the context is. |
| `onCompactionStart`, `onCompaction`, `onCompactionFailed` | The progress of a compaction. |
| `onMcpStatus` | The state of the MCP servers. Claude and Codex sessions. |
| `onMcpElicitation` | A question from an MCP server. Claude, Codex sessions and Hermes. |
| `onStderr` | Raw stderr output. A Codex run on an `appServerClient` of yours doesn't call it. |

An error thrown in a callback doesn't stop the run. [Callbacks](docs/callbacks.md) describes the fields. It also covers `onPermissionRequest`, which agy, OpenCode, Hermes and Grok ask before restricted tool calls.

## Result

| Field | Meaning |
| --- | --- |
| `text` | The agent's final message, or `""`. |
| `exitCode` | Always 0. |
| `sessionId` | The id to resume by. |
| `usage` | The last usage reported. |

A failed turn has no result. It rejects with a [`ProviderTurnError`](#errors), and `onSessionId` and `onUsage` have told you the rest by then.

## Timeouts and aborts

An abort rejects with `AbortError`, and a timeout with `TimeoutError`. When both happen, the first one counts. On a `run*` call, `timeoutMs` includes the time the CLI takes to start.

| Provider | How a turn stops | The session afterwards |
| --- | --- | --- |
| Claude | Interrupts, and waits up to 5 s | Closes |
| Codex | Interrupts, and waits up to 11 s, or 1 s longer than the client's own request timeout | Stays open if Codex confirms that the turn stopped, else closes |
| agy, OpenCode, Hermes | Cancels, and waits up to 15 s | Stays open if the CLI answers in time, else closes |
| Grok | Cancels, and waits up to 3 s | Takes no more turns |

An isolated Codex run stops its process instead. The library stops a process with SIGTERM, then SIGKILL 2 seconds later. Both reach what the CLI has started too. On Windows a CLI that refuses to stop is forced at once. There, stopping Hermes stops only its viewer, because the gateway may be the viewer's own child.

A CLI runs in a process group of its own, so Ctrl-C in your terminal doesn't reach it, and it can go on working after your process has exited. Close your sessions, or abort your runs, when your process gets SIGINT or SIGTERM:

```ts
process.once("SIGINT", () => void session.close().finally(() => process.exit(130)));
```

A Hermes cancel without an answer rejects with `HermesTurnError` code `cancel_unconfirmed` instead.

## Errors

| Error | When |
| --- | --- |
| `AbortError`, `TimeoutError` | The run was stopped, or a request to the CLI took too long. |
| `MissingCliError` | The binary wasn't found. `cli` names it. |
| `MissingFolderError` | The working folder doesn't exist. `cwd` names it. |
| `SessionStateError` | The session has `code` `"busy"` or `"closed"`. A session that closed by itself has the reason as its `cause`. |
| `SteerRejectedError` | The running turn didn't take the input. Send it as the next turn. |
| `SteerOutcomeUnknownError` | The input went out and was never answered. The turn may have taken it, so sending it again could run it twice. |
| `ProviderTurnError` | The provider failed the turn, or refused the options. |

`CodexTurnError`, `AgyTurnError`, `AgyAuthError`, `OpencodeTurnError`, `HermesTurnError` and `GrokTurnError` extend `ProviderTurnError`. Claude has no class of its own, so check `provider`. All have these fields:

| Field | Meaning |
| --- | --- |
| `provider` | Which provider failed. |
| `kind` | `usage_limit`, `auth_required`, `invalid_request`, `unsupported` or `provider_error`. |
| `code` | The provider's own code, or the library's. |
| `retryable` | Whether the same turn may succeed later. `true` for most usage limits, and for a provider that is overloaded, out of reach, or fails with status 408 or 5xx. |
| `resetAt` | When a usage limit resets, if the provider says. |
| `stopReason`, `text` | Why the turn stopped, and what the agent last said, when known. |
| `exitCode` | The exit code of the process, when it exited by itself and had one. |

Options that don't go together, a `timeoutMs` out of range, and `instructions` for a compaction that takes none, reject with `kind: "invalid_request"`. So do other time options at 0 or below, or above the same limit.

Closing a session under a turn rejects the turn with code `session_closed`.

When the CLI exits by itself, the turn, or the call that was opening the session, rejects with a `ProviderTurnError` whose `code` is `process_exited`. A Hermes turn whose prompt was sent has code `turn_outcome_unknown` instead, since the gateway may finish it. When the library itself fails on what a CLI sent, the turn rejects with code `internal_error` and the session closes. A Hermes turn whose prompt was sent has code `turn_outcome_unknown` then too.

## Capabilities

`PROVIDER_CAPABILITIES` tells a host what the library can do with each CLI:

| Capability | claude | codex | agy | opencode | hermes | grok |
| --- | --- | --- | --- | --- | --- | --- |
| `serviceTiers` | no | yes | no | no | yes | no |
| `multiTurn` | yes | yes | yes | yes | yes | no |
| `steering` | yes | yes | yes | yes | yes | no |
| `compaction` | yes | yes | yes | yes | yes | no |
| `compactionFocus` | yes | no | yes | no | yes | no |
| `turnSettings` | no | yes | yes | yes | yes | no |
| `sideFork` | yes | yes | yes | yes | yes | no |
| `lastingFork` | yes | yes | yes | yes | yes | no |
| `deleteSession` | yes | no | yes | yes | yes | no |
| `mcpStatus` | yes | yes | no | no | no | no |
| `mcpElicitation` | yes | yes | no | no | yes | no |
| `toolHooks` | yes | no | no | no | no | no |
| `permissionCallback` | no | no | yes | yes | yes | yes |
| `readOnlyTurns` | yes | yes | no | yes | no | no |
| `images` | no | yes | yes | yes | yes | no |

`compactionFocus` means that `compact()` takes `instructions`. `turnSettings` means that a turn takes a `model` and an `effort` of its own. Side forks of agy and Hermes are not read-only.

## More

- [Callbacks](docs/callbacks.md): tool events, usage, compaction, MCP servers and permission requests
- [Forks and deletes](docs/forks-and-deletes.md)
- [Model catalogs](docs/models.md)
- [Update checks](docs/updates.md)
- [Changelog](CHANGELOG.md)

## Development

```sh
pnpm install
pnpm test
pnpm typecheck
pnpm lint
pnpm format
pnpm build
```

CI fails on code that `pnpm lint` or `pnpm format:check` complains about.

Commit `dist/` after a build, because consumers import it directly.

Each provider has a script that tests against the installed CLI:

```sh
CLAUDE_LIVE=1 node scripts/claude-live-smoke.mjs
CODEX_LIVE=1 node scripts/codex-live-smoke.mjs
GROK_LIVE=1 node scripts/grok-live-smoke.mjs
AGY_LIVE=1 node scripts/agy-live-smoke.mjs
OPENCODE_LIVE=1 node scripts/opencode-live-smoke.mjs
HERMES_LIVE=1 node scripts/hermes-live-smoke.mjs
```

The scripts import `dist/`, use your own login and spend some of your quota. The Claude script last passed with Claude Code 2.1.358 and the Codex script with Codex 0.180.0, both on macOS. The Grok script has not been run against a real CLI yet. Pass `--record <folder>` to these three to keep what the runner and the CLI wrote to each other. The recorder takes out tokens, home paths and email addresses as well as it can recognise them, but it can miss some. Read a recording before you share or commit it.

The OpenCode script uses temp data folders. The Hermes script uses your own profile, and its steps that start with M call the model.

## License

MIT
