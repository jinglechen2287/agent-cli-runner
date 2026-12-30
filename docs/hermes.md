# Hermes Agent

`runHermes` and `createHermesSession` drive `hermes acp`, the [Agent Client Protocol](https://agentclientprotocol.com) viewer of [Hermes Agent](https://github.com/NousResearch/hermes-agent). They need Hermes 0.23.5 or newer, which `HERMES_MIN_VERSION` names. An older one, or one that reports version `0.0.0`, rejects with code `unsupported_version`.

Each session has its own viewer. The viewer is a client of the profile's gateway, a daemon that owns the sessions, MCP connections, approvals and turns. The viewer starts the gateway when none is running, which can take up to 90 seconds. Closing a session stops the viewer, and the gateway keeps the conversation.

Only macOS has been tested live. On Windows only the viewer itself is stopped, so that the gateway goes on. Check there that it does, and that no viewer is left behind a `.cmd` shim.

The options every provider takes are in the [README](../README.md#options).

## Options

| Option | Meaning |
| --- | --- |
| `profile` | A Hermes profile, with its own config, tools and sessions. |
| `resumeSessionId` | Continues a saved session. |
| `forkSessionId` | Runs on a throwaway copy of a session. See [Side forks](#side-forks). |
| `model` | A model as `provider:model`. `"default"` is the one the session opened with. |
| `effort` | Hermes's reasoning effort, such as `low` or `high`. |
| `serviceTier` | A service tier the model offers, such as `fast`. |
| `mode` | `default`, `accept_edits` or `dont_ask`. |
| `mcpServers` | MCP servers for the session, over stdio, http or sse. |
| `onPermissionRequest` | Answers approvals. |
| `dangerouslySkipPermissions` | Approves everything. New sessions only. |
| `isolated` | Runs in an empty temp folder on a profile without tools, and leaves nothing behind. It takes no `mode`. |
| `ephemeral` | Deletes the session when it closes. |
| `interruptGraceMs` | How long a cancelled prompt may take to answer. Default 15 s. |
| `replyQuietMs` | How long Hermes must be quiet before a [continuation](#output-with-no-turn-open) ends. Default 3 s. |
| `onDiagnostic` | Receives notes about cleanup that failed. |
| `exec` | Replaces the `hermes` command that deletes sessions, in tests. |

`createHermesSession` also takes these:

| Option | Meaning |
| --- | --- |
| `signal` | Gives up on opening the session. |
| `onMcpElicitation` | Answers questions that reach no turn. |
| `onContinuation` | Receives output that Hermes sends with no turn open. |

A turn can pass its own `model`, `effort`, `serviceTier`, `mode`, `onPermissionRequest` and `onMcpElicitation`. It also takes `imagePaths`, as `runHermes` does. A relative image path starts from the `cwd` you passed. Hermes takes at most 10 images per prompt. They can be jpeg, png or webp files of up to 10 MiB each.

Two MCP servers can't have names that differ only in characters other than letters, digits and underscores. Hermes would mix up their tools.

The runner removes Hermes's session, quiet mode and tool socket variables from the child's environment. `HERMES_STRIPPED_ENV_VARS` lists them. It keeps `HERMES_HOME`, and resolves a relative one from the folder of your own process.

## Modes and settings

| `mode` | File edits |
| --- | --- |
| `default` | Hermes asks before each edit. |
| `accept_edits` | Edits in the workspace and the temp folder run without asking. |
| `dont_ask` | Every edit runs without asking, except on sensitive paths. |

Modes cover only file edits.

A model that Hermes doesn't list is sent all the same, and Hermes resolves it. The runner checks the other settings before it changes anything, except the service tier, which depends on the model. When a change fails, it puts back what it had changed.

A turn's own settings go back when the turn ends. Two of them reject with code `override_unrestorable` when they could not go back:

- `effort` on a resumed or forked session that was opened without an `effort`
- `serviceTier` on a session whose model has no tier

Approvals that Hermes asks for because of a turn's settings reach that turn's `onPermissionRequest`. Those it asks for while settings go back reach the session's, never the next turn's. That is so while the session closes too: `close()` waits up to 10 seconds for the settings.

When one setting won't go back, the others still do, `onDiagnostic` says why, and the session closes.

## Permissions

Hermes asks in three cases, and `toolCall.name` tells them apart:

| `toolCall.name` | Hermes asks before |
| --- | --- |
| `Bash` | a dangerous shell command |
| `Edit` | a file edit that the mode restricts, with the files in `paths` |
| `ModelSwitch` | a model switch it warns about, such as an expensive model |

Ordinary shell commands, reads, web tools and MCP tools never ask.

A turn's `onPermissionRequest` answers during the turn. The session's answers while the session opens, and when a turn or continuation has none. Without a callback, the runner declines. It also declines when the callback answers `"cancel"`, because Hermes would keep waiting on a cancelled request.

A declined model switch rejects with code `model_refused`.

`dangerouslySkipPermissions` starts Hermes with `--yolo`, uses mode `dont_ask` unless you set another, and allows every request once, also one that comes between turns. It refuses only what a turn you stopped still asks for. Hermes fixes this when it creates a session, so it can't be combined with `resumeSessionId` or `forkSessionId`.

## Questions

Hermes's own questions and those of MCP servers reach `onMcpElicitation` as forms with `serverName: "hermes"`. Without the callback, the runner declines them.

## Text and tools

The result's `text` is the turn's last message. The reply to a slash command such as `/tools` counts as one. Notices from Hermes, such as a note that the tools changed, are left out.

| Hermes tool | Reported as |
| --- | --- |
| `terminal` | `Bash` |
| `read_file` | `Read` |
| `search_files` | `Grep` |
| `write_file` | `Write` |
| `patch` | `Edit` |
| `web_search` | `WebSearch` |
| `web_extract` | `WebFetch` |
| `delegate_task` | `Agent` |
| `todo`, when it carries the whole list | `TodoWrite` |

A call through Hermes's `tool_call` bridge has the name of the tool it calls. Hermes renames each MCP server you pass, and the runner reports its tools as `mcp__<name>__<tool>` under your name. A tool name that Hermes cut to 64 characters stays as Hermes sent it.

## Steering

`steer({ prompt })` cancels the running prompt and sends the new text as the next prompt of the same turn. The turn resolves with the reply to that text. You can still send Hermes's own `/steer` as a prompt.

It rejects with `SteerRejectedError` when no prompt is running, or when the turn ends before Hermes was sent the text.

## Compaction

`compact({ instructions })` sends `/compress`, with the instructions as the focus of the summary. Instructions that start with `here`, or hold a word that starts with `--`, reject with code `invalid_options`, because Hermes reads those as options.

`onCompactionStart` fires as the command goes out, and `onCompaction` when Hermes replies. `preTokens` is the context before it. `postTokens` is set when Hermes reported a new size.

When Hermes compressed nothing, `onCompactionFailed` fires and the call rejects with code `compaction_failed`.

Hermes doesn't report compactions that it starts itself.

## Output with no turn open

The gateway can start a turn of its own, for example when a background command finishes. `onContinuation({ reason })` returns the callbacks for that output, and `reason` is `"output"` or `"permission"`. The callbacks may include `onPermissionRequest` and `onEnd`.

A continuation ends `replyQuietMs` after its last update, once no tool or question is open. It stops waiting for a tool that Hermes has said nothing of for 10 minutes. A `runTurn` waits for it to end, within its own `signal` and `timeoutMs`.

Without `onContinuation`, the runner drops the output and declines approvals without asking the session's callback.

The runner assumes that nobody else prompts the session. It can't tell its own turn's output from another viewer's.

## Stopping and closing

An abort or timeout cancels the prompt. If Hermes doesn't answer within `interruptGraceMs`, the runner stops the viewer and the turn rejects with `HermesTurnError` code `cancel_unconfirmed`. Its `cause` is the `AbortError` or `TimeoutError`. The turn may still run on the gateway.

`close()` during a turn also cancels the prompt first and waits the same time, because the gateway would otherwise finish the turn.

## Errors

A failed turn rejects with `HermesTurnError`, which carries the `sessionId` and the turn's last `text`. Common codes:

| `code` | Meaning |
| --- | --- |
| `admitted_turn_failed` | The turn failed. `text` says why. |
| `session_not_found` | Hermes has no such session. |
| `session_busy` | Another open handle runs a turn on the session, or a fork or delete holds it. |
| `gateway_unavailable` | The gateway didn't start, and no prompt was sent. `retryable` is `true`. |
| `turn_outcome_unknown` | The viewer or gateway went away during a prompt. The turn may have run. |
| `cancel_unconfirmed` | Hermes didn't confirm a cancel. |
| `model_refused` | The model switch was declined. |
| `isolated_unsupported` | An isolated run has no `profile`, or its profile offers tools. |

`kind` is `usage_limit` or `auth_required` when the text says so. A usage limit is also `retryable`, and so is a provider that is overloaded or down.

After a gateway restart, Hermes may need `/discard <id>` before the session takes another prompt.

## Usage

Hermes reports running totals for the session, and the runner reports the difference since the previous prompt. Fresh input includes cache writes.

- Hermes counts from zero again after a model or effort change. The runner notices that and takes the totals as the turn's own.
- The first turn after a resume or fork has no starting total, so it reports only the context and the window.
- Turns that the gateway runs between yours count towards your next turn.

## Isolated and ephemeral sessions

`isolated: true` needs a `profile` without tools. Make one with this command:

```sh
hermes -p <name> config set platform_toolsets.acp '[]'
```

The run opens a session in an empty temp folder and checks that `/tools` answers `No tools available.` It fails with code `tool_used` when Hermes calls a tool. The session and the folder are deleted afterwards. It rejects `resumeSessionId`, `forkSessionId`, `mcpServers` and `dangerouslySkipPermissions`.

`ephemeral: true` deletes the session on close, unless another session has the conversation open. It rejects `resumeSessionId`.

The runner deletes with `hermes sessions delete <id> --yes`, because the protocol has no delete. It tries again for a few seconds while Hermes still counts the session as active. A failure goes to `onDiagnostic`.

## Side forks

`forkSessionId` opens a copy and deletes it on close. The copy is not read-only, because Hermes has no such mode. Only the permission callback guards it, and ordinary shell commands still run.

For a copy that you keep, see [Forks and deletes](forks-and-deletes.md).

## Not supported

- `appendSystemPrompt`, because Hermes ignores it over this protocol. Put instructions in `HERMES.md` or `AGENTS.md` in `cwd`, or in a profile's `agent.system_prompt`.
- Read-only turns. Modes cover only file edits, and the profile fixes the tools when a session is created.
- `onMcpStatus`. A server that fails to connect is left out of the session.
- `onBackgroundAgentUpdate`. Hermes doesn't report subagents over this protocol, so `delegate_task` is an ordinary `Agent` call.
- Tool hooks.
- `onThinkingStart` and `onThinkingEnd`. `onThinkingDelta` works.
