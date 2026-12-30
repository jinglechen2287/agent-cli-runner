# Claude Code

`runClaude` and `createClaudeSession` drive your installed `claude` through the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk). They need Claude Code 2.1.327 or newer, which `CLAUDE_MIN_VERSION` names. An older one exits at startup, and the first turn then rejects with code `unsupported_version`. If you pass a `spawnFn` or `queryFn`, the runner can't ask for the version, and the code is `process_exited`.

The options every provider takes are in the [README](../README.md#options).

## Options

`runClaude` and `createClaudeSession` take the same options. They hold for the life of the session. To change one, open a new session that resumes the same id. A turn with a `model`, an `effort` or `imagePaths` rejects with `invalid_request`, and the session stays open. `runClaude` with `imagePaths` rejects the same way, before it starts Claude Code.

An option of another provider that says what the agent may do, such as `sandboxPolicy` or `mode`, rejects with code `option_unsupported` before Claude Code starts.

The session copies its options, so later changes to your objects have no effect. It uses your hook callbacks and in-process MCP servers as they are. `session.cwd` is the absolute path of the `cwd` you passed.

| Option | Meaning |
| --- | --- |
| `newSessionId` | Assigns the id of a new session. |
| `resumeSessionId` | Continues a saved session. |
| `forkSessionId` | Runs on a throwaway copy of a session. See [Side forks](#side-forks). |
| `model` | Alias or full id. Without it, Claude Code uses its own default. |
| `effort` | `low`, `medium`, `high`, `xhigh` or `max`. |
| `permissionMode` | `acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk` or `plan`. `manual` is Claude Code's `default` mode. |
| `tools` | Built-in tools. `["default"]` is the full set and `[]` turns every one off. |
| `allowedTools` | Tools approved in advance. It does not limit the tool set. |
| `disallowedTools` | Tools removed from the model's context. |
| `appendSystemPrompt` | Text added to Claude Code's system prompt. Pass it again when you resume. |
| `settingSources` | Any of `user`, `project` and `local`. Without it, Claude Code loads all three. |
| `settings` | Extra settings, as an object, a JSON string or a file path. |
| `hooks` | Agent SDK hook callbacks, which run in your process. |
| `mcpServers` | MCP servers by name, added to those the settings configure. |
| `strictMcpConfig` | Uses only the servers in `mcpServers`. |
| `isolated` | Runs without tools, MCP servers or a saved session. See [Isolated runs](#isolated-runs). |
| `interruptGraceMs` | How long an interrupted turn may take to end. Default 5 s. |
| `followUpGraceMs` | How long to wait in silence for Claude to begin an answer to a finished subagent. Default 60 s. Once it has begun, the turn waits until it ends. |
| `absorbedFollowUpGraceMs` | The same wait when the last answer may have covered that subagent. Default 5 s. |
| `steerGraceMs` | How long to wait in silence for Claude Code to take up [steered input](#steering). Default 60 s. |
| `signal` | Stops the opening of a session. It has no effect once the session is open. On a run, it stops the whole run. |
| `queryFn` | Replaces the SDK's `query()` in tests. |

`newSessionId`, `resumeSessionId` and `forkSessionId` exclude each other.

An empty id, `executablePath`, `model` or `effort` counts as none, and so does an empty `mcpServers`.

The runner finds `executablePath` on `PATH` before it starts, so a missing binary rejects with `MissingCliError`. With a `spawnFn` of yours, it passes on the name of one it can't find. It never uses the SDK's bundled binary. It loads the SDK itself when you first open, fork or delete a Claude session. A `cwd` that doesn't exist rejects with `MissingFolderError`, from `createClaudeSession` or from the first turn.

`strictMcpConfig` leaves claude.ai connectors on. Turn them off with `settings: { disableClaudeAiConnectors: true }`.

The runner removes `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and `CLAUDE_CODE_SESSION_ACCESS_TOKEN` from the child's environment. `CLAUDE_STRIPPED_ENV_VARS` lists them.

## Hooks and settings

Claude Code treats a hook that throws as having no opinion. A guard hook must catch its own errors and return an explicit `deny`.

`settings` and `mcpServers` reach Claude Code over stdin, because any process on the machine could read them on its command line. The first prompt waits until Claude Code has applied them. The session ends if it can't.

Claude Code puts `settings` on the command line of any Claude Code process that it starts itself. Keep credentials out of them.

## When a turn ends

A turn ends on the `result` that answers its prompt. A resumed Claude Code can first write a `result` for a task that an earlier process left running. The runner ignores that one.

A turn that started a background subagent stays open after its own `result`. It ends once every subagent has reported back and Claude Code has answered each report. The turn's text is then the last answer that has any.

A failed turn rejects with a `ProviderTurnError`, and the session stays open, unless the turn left a background task running. The `message` is Claude Code's own when it gives one. The other fields say why the turn failed:

| Field | Meaning |
| --- | --- |
| `kind` | `usage_limit`, `auth_required`, `invalid_request` or `provider_error`. |
| `retryable` | `true` for a usage limit, which resets, and for an API that is overloaded, down or out of reach, such as HTTP status 408, 5xx or `overloaded`. |
| `code` | Claude Code's name for the API error, such as `rate_limit`. Without one, the subtype of the result, such as `error_max_turns`, or else the HTTP status. |
| `resetAt` | When the usage limit resets, as an ISO time. Claude Code reports it for claude.ai accounts. |
| `text` | What Claude last said in the turn. |

`code`, `resetAt` and `text` are absent when there is none. The `kind` comes from the API error, then the HTTP status. Without either, the runner reads Claude Code's error message, unless the subtype names the reason, as `error_max_turns` does. It never reads what the model wrote.

## When a session closes

A session closes itself and calls `onClose` when:

- its process exits
- a turn was aborted or timed out
- a turn left [steered input](#steering) unanswered
- a turn ends with a background shell or Monitor still running
- Claude Code writes output between turns

An aborted turn closes the session. A process kept alive would give the stopped request to the model again with the next prompt. To go on, resume the session by id. You can do that at once, also from `onClose`. `createClaudeSession` and `deleteClaudeSession` wait until the old Claude Code has exited. An abort of their `signal` ends that wait with `AbortError`, and an abort or timeout ends that of `runClaude`. Claude Code is then not started, and nothing is deleted.

If Claude Code hasn't read the prompt yet, the runner takes it back, sends no interrupt and closes the session at once. Input from `steer` that it hasn't read is taken back too.

Otherwise the runner waits `interruptGraceMs` for the interrupted turn to end, then stops the process tree. It sends SIGTERM, and SIGKILL 2 seconds later. The turn ends on the `result` that Claude Code writes for the interrupt, even when a subagent is still running or [steered input](#steering) is unanswered.

A turn that already has its `result` may only be waiting on a subagent or on steered input. Claude Code is idle then and writes no `result` for the interrupt, so the runner closes the session at once. If Claude Code has started to answer a subagent's report or the steered input, the runner waits up to `interruptGraceMs` for that answer to end.

`onClose` receives a `ProviderTurnError`. Its `code` is `session_closed` when you or the runner closed the session, `process_exited` when Claude Code exited by itself or its output could not be read, `unsupported_version` when it exited at startup because it is too old, and `internal_error` when the runner itself failed on something Claude Code sent. That error has the original one as its `cause`. When Claude Code can't be started, `onClose` receives the `MissingCliError` or `MissingFolderError` instead. A turn that was running rejects with the same error, unless it was already being stopped or left a steer unanswered.

Later turns reject with `SessionStateError` of code `closed`. Unless you closed the session, its `cause` is the error that `onClose` received. For an exit, the message of that error includes the end of Claude Code's stderr, and its `exitCode` holds the exit code when it is known.

When Claude Code could not start at all, every turn rejects with the reason itself, such as `MissingCliError` or `MissingFolderError`.

A turn or compaction with a `timeoutMs` of 0 rejects with `TimeoutError`. The runner sends nothing, and the session stays open.

## Steering

`steer({ prompt })` adds input to the running turn. Claude Code reads it at the next tool round, or answers it right after the turn. The turn ends once the input is answered.

Claude Code can finish the turn without taking the input up. When it then writes nothing for `steerGraceMs`, the turn rejects with a `ProviderTurnError` of code `steer_unanswered`, and the session closes. The error's `text` is what the turn had said. Claude Code may still have read the input, so sending it again could repeat the work. Once Claude Code starts on an answer, the runner waits for it without a limit of its own.

It rejects with `SteerRejectedError` when no turn is running, the turn already has its `result`, the turn is being interrupted, or the turn is a compaction. The runner sent nothing then. Once it has sent the input, `steer` resolves.

## Compaction

`compact({ instructions })` sends `/compact`, followed by the instructions.

The session then asks Claude Code to count what is left, which takes about 200 ms. It reports the count through `onUsage` and the result's `usage`. The `contextWindow` is the one an earlier turn reported for the model, or else the one Claude Code counts against. If counting fails or takes more than 10 seconds, the result has no `usage`. An abort while it counts leaves the session open.

`postTokens` in `onCompaction` is Claude Code's own estimate. It counts differently from `contextTokens`, so don't compare the two.

`onCompactionFailed` fires when Claude Code ends a compaction without compacting, for example when a PreCompact hook blocks it. The turn may continue.

When the compaction you asked for ends that way, `compact()` rejects as a [failed turn](#when-a-turn-ends) does, with `code: "compaction_failed"`. The `message` is the reason.

After an automatic compaction, the turn reports no size until its next model request.

## Isolated runs

`isolated: true` is for one-off requests such as a chat title. It starts Claude Code with `--safe-mode`, turns off built-in tools and MCP servers, and saves no session. It rejects `resumeSessionId`, `permissionMode`, `tools`, `allowedTools` and `mcpServers`.

## Side forks

`forkSessionId` copies a session for one side run, such as a question asked while that session is mid-turn. The copy sees the whole history, including the current turn's finished tool results. It is never saved, and the original never sees the exchange.

Run the fork from the original session's `cwd`, because Claude Code finds sessions by project folder.

With `isolated: true`, the fork has no tools, and a PreToolUse hook denies any it tries to call. Without it, the fork keeps the tools, permission mode, settings and hooks you pass. Changes those tools make on disk are real.

For a copy that you keep, see [Forks and deletes](forks-and-deletes.md).

## Lasting forks and deletes

`forkClaudeSession` and `deleteClaudeSession` run in your process, through the Agent SDK. They use the `CLAUDE_CONFIG_DIR` of your process, or the default folder. They take no `env`, so they can't reach a session that you ran with another `CLAUDE_CONFIG_DIR` in its `env`.

`forkClaudeSession` works while the session has a turn running. `deleteClaudeSession` rejects with code `session_busy` while the session is being opened or has a turn running in this process. It waits for one that is closing. While it deletes, a turn on that session, or opening it, is refused the same way. It can't see sessions of other processes. When the Agent SDK can't copy or delete a session, both reject with a `ProviderTurnError` that has the SDK's error as its `cause`.

When two sessions in this process have the same id open, only one turn runs at a time. The other rejects with code `session_busy`.

## MCP servers

`onMcpStatus` receives every server Claude Code reports, disabled ones included. While a server is still connecting, the session asks again every 2 seconds for up to 30 seconds. A failed status call keeps the last snapshot and never affects the turn.

`onMcpElicitation` receives every form and URL request, except in isolated runs.

## Reading stream-json yourself

`createClaudeTurnTranslator(callbacks, options)` turns Claude Code's stream-json messages into the shared callbacks, for a host that runs the CLI itself. Make one translator per turn. Pass the same `createClaudeSessionState()` to each turn of a session.

| Member | Meaning |
| --- | --- |
| `handle(message)` | Takes in one message. |
| `expectUserMessage(uuid)` | Says that you sent more input into the turn under this `uuid`. |
| `done` | `true` once Claude Code has answered the prompt, the input you added and every subagent's report. Claude Code may never answer a report that another answer already covered, so give the wait a limit. |
| `liveTaskIds` | The subagents, background shells and Monitors that still run. |
| `echoedPromptUuid` | `true` when a `result` named the prompt it answers. Pass it to the next turn as `cliEchoesPromptUuid`. |
| `finish()` | What the turn came to. |
