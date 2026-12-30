# Antigravity

`runAgy` and `createAgySession` drive `agy acp`, the [Agent Client Protocol](https://agentclientprotocol.com) server of the Antigravity CLI. Each session has its own process, unless you [keep one](#keeping-a-process). They need agy 1.5.0 or newer, and 1.5.23 or newer for forks.

The way the runner talks to agy follows the agy adapter of [T3 Code](https://github.com/pingdotgg/t3code).

The options every provider takes are in the [README](../README.md#options).

## Options

| Option | Meaning |
| --- | --- |
| `resumeSessionId` | Continues a saved session. A failed resume rejects. |
| `forkSessionId` | Runs on a throwaway copy of a session. See [Side forks](#side-forks). |
| `model` | One of the models agy lists. `"default"` is the one agy opened the session with. |
| `effort` | agy's thinking level. Models without one ignore it. |
| `mode` | A mode agy offers. agy 1.5.13 offers `default`, `accept-edits`, `auto` and `plan`. |
| `appendSystemPrompt` | Instructions added to agy's own. |
| `mcpServers` | MCP servers for the session, over stdio, http or sse. |
| `eagerMcpServers` | Names of `mcpServers` whose tools the model gets with every prompt. |
| `dangerouslySkipPermissions` | Approves every tool call once. |
| `isolated` | Runs in an empty temp folder without tools, and leaves nothing behind. |
| `ephemeral` | Deletes the conversation when the session closes. |
| `geminiDir` | agy's `--gemini-dir`. |
| `appDataDir` | agy's `--app-data-dir`. |
| `authMethod` | Sign-in method. Default `oauth-personal`. |
| `replyQuietMs` | How long agy must be quiet before a reply it sent by itself counts as over. Default 3 s. |
| `commandHoldMs` | How long a turn waits for commands left running. Without it, there is no limit. |
| `abandonedCommandHoldMs` | A shorter wait for commands the model has left behind. |
| `interruptGraceMs` | How long a cancelled prompt may take to answer. Default 15 s. |
| `inactivityTimeoutMs` | Closes the session when a turn gets no update for this long. Off by default. |
| `onDiagnostic` | Receives notes about reading the step log, or that it can't be read, retries, released commands and files that couldn't be deleted. |
| `process` | Opens the session on a process you keep. |
| `stepReader`, `outcomePollDelaysMs` | Replace the step log reader and its delays in tests. The reader's methods may answer at once or with a promise. One that throws or rejects counts as a log that can't be read, and `onDiagnostic` hears why. |

`createAgySession` also takes these:

| Option | Meaning |
| --- | --- |
| `signal` | Gives up on opening the session. |
| `onContinuation` | Receives output that agy sends with no turn open. |

A turn can pass its own `model`, `effort` and `mode`. It also takes `imagePaths` and `onPermissionRequest`, as `runAgy` does. A relative image path starts from the `cwd` you passed. Images can be bmp, jpeg, png or webp files of up to 10 MiB each.

A turn without its own `model`, `effort` or `mode` uses the session's. agy saves settings with the conversation, so the runner puts the session's back when the turn ends, and `close()` waits for that. A turn on another model skips the session's effort. An unlisted value rejects with code `model_unavailable`, `effort_unavailable` or `mode_unavailable`. A legacy id such as `gemini-3.8-flash-high` is accepted when its family is listed.

The runner removes `ANTIGRAVITY_CONVERSATION_ID` from the child's environment.

## Signing in

A signed-out agy rejects with `AgyAuthError`, and no browser opens on the host. Sign in with `agy` or `agy acp --login`.

- agy before 1.5.20 prints a sign-in link. The runner catches it and puts it in the error's `url`.
- agy from 1.5.20 opens the page itself unless it runs over SSH. The runner sets `SSH_CONNECTION` when you haven't, so agy opens nothing. The error then has no `url`. The shells agy runs for its tools see that variable too. They also see a `BROWSER` of the runner's own, which it sets to catch the link that an older agy prints. A tool that opens a page through `$BROWSER` opens none.

Credentials in `env`, such as `GEMINI_API_KEY`, reach agy and decide which account it uses.

## Permissions

agy asks before the tool calls that its mode and settings restrict. `onPermissionRequest` answers with the id of one of the request's `options`, or `"cancel"`. Without the callback, the runner declines approvals.

A request with `kind: "question"` is a question from agy to the user. Without the callback, the runner cancels it.

`dangerouslySkipPermissions` answers every approval with `allow_once`, also one that comes between turns. It refuses only what a turn you stopped still asks for. It also starts agy with `--dangerously-skip-permissions`, because approvals for subagents never reach the runner and a turn would wait for them forever.

## Background work

A turn stays open after agy answers while its subagents still work, or while a command or scheduled wake it started still runs. It does not wait for a daemon, such as a dev server.

agy then replies by itself when that work finishes. Those replies belong to the turn, and the last one becomes the turn's text. agy doesn't mark where such a reply ends. The turn therefore ends after `replyQuietMs` without output, or after 2 minutes when agy never closed the reply.

Pass `timeoutMs` to limit such a turn. An abort or timeout during this wait ends the turn at once, and the background work keeps running.

### Subagents

agy reports the launch of a subagent as an `Agent` tool call and never says when it finishes. The runner reads that from agy's files under `~/.gemini/antigravity-cli/brain/`.

- A `send_message` to a finished subagent makes it `running` again, and the turn waits for its answer.
- A subagent that the user cancelled is reported as `interrupted`.
- When a subagent has reported and agy says nothing about it for 2 minutes, the turn stops waiting for that reply.
- A subagent that outlives its turn is reported to the turn that runs when it ends, or to nobody when none does.
- A subagent with no record in agy's files after 2 minutes, or whose records can't be read for 2 minutes, is reported as `failed`, and the turn stops waiting for it. In a session with hundreds of subagents or messages this can take longer, because the runner looks through all the older records first, a part of them at each check.

### Commands left running

`commandHoldMs` limits how long a turn waits for commands and scheduled wakes. When it passes and nothing else holds the turn, the turn ends with the reply it has. While agy holds the prompt open, the wait starts once agy has replied and only commands are left, and starts over when agy goes on. Once agy has answered the prompt, the wait runs on. If a subagent runs, agy replies or a question is with the user as it passes, a whole new wait follows. A question that was answered in the meantime doesn't make it longer.

What happens to the command depends on agy:

- agy may have answered the prompt already. The command then keeps running. What agy says when it finishes goes to the turn running at that time, else to `onContinuation`, else nowhere.
- agy may hold the prompt open only because of background commands. The runner then sends `session/cancel`, which stops them, and the turn ends with agy's reply. It does this only after a finished reply, and not while a daemon, scheduled wake, subagent or other tool runs.

If agy doesn't answer that cancel within `interruptGraceMs`, the turn still ends with its reply, and the session closes.

`abandonedCommandHoldMs` replaces `commandHoldMs` when the model went on to later tool calls while every open command kept running. Calls to `manage_task` and `schedule` don't count as going on. It needs `commandHoldMs`.

## Output with no turn open

agy can reply between turns, for example when a daemon exits. `onContinuation({ reason })` returns the callbacks for that output, and `reason` is `"output"` or `"permission"`. The callbacks may include `onPermissionRequest` and `onEnd`. A new turn ends the continuation.

Without `onContinuation`, the runner drops the output and cancels permission requests. It does the same for `replyQuietMs` after agy answered a cancelled prompt, because agy may still send some of what it was doing.

## Steering

`steer({ prompt })` sends a second prompt while the first runs. It resolves when agy takes the prompt, and rejects with `SteerRejectedError` when agy refuses it or no prompt is running. Once agy has taken it, the steer is the turn's prompt. If agy then fails it, the turn fails. If agy exits, or the turn or session ends, before agy says either, it rejects with `SteerOutcomeUnknownError`. A turn that only waits on background work has no prompt running.

## Compaction

`compact({ instructions })` sends `/compact`, followed by the instructions. It rejects with code `compaction_unsupported` when agy doesn't list that command.

`onCompactionStart` fires as the prompt goes out, because agy doesn't report a start. `onCompaction` fires when agy sends a `compaction_update` that says it completed. Without such an update it fires when the prompt ends well, even if agy never reported a smaller context. `postTokens` is set only when agy measured a drop.

The result has no `usage` when agy measured nothing after compacting. The next prompt measures the new size.

A failed compaction rejects with `AgyTurnError`, for example when agy answers with a quota warning. `onCompactionFailed` fires first.

A `compaction_update` during an ordinary turn fires `onCompaction` with `trigger: "auto"`, without `onCompactionStart`.

## Errors

agy reports a failed API call as chat text and then ends the turn normally. After each prompt, the runner reads the steps that agy added to its log, `conversations/<id>.db`. A failed step rejects with `AgyTurnError`.

| Case | Error |
| --- | --- |
| Quota or rate limit | `kind: "usage_limit"`, with `resetAt` when agy gives one |
| A conversation the model can no longer read | `broken: true`, and the session closes |
| Any other API error | `provider_error`, with agy's status name as `code` |

A 404 after the model has started to answer is usually brief. The runner sends `continue` once in the same turn. It doesn't do this for isolated or ephemeral sessions.

Reading the log needs `node:sqlite`, which Node 22.5 and Bun have. Without it, `session.outcomeSource` is `"stop-reason"` instead of `"steps-db"`, and `onDiagnostic` says so once per session. A turn then fails when its text ends in one of agy's `⚠` error lines, even if the reply only quotes it. A failure without such a line can pass as a normal turn, and a 404 is not retried.

A stop reason other than `end_turn`, such as `refusal` or `max_tokens`, always rejects. `refusal` is reported as a usage limit, because agy uses it for a used-up quota.

A session that is closed during a turn rejects that turn with code `session_closed`.

## Usage

Each update reports how full the context is and the size of the window. Input and output counts are 0 until the prompt is answered.

## MCP servers

From 1.5.26, agy's model reads a file about an MCP tool before it first calls it, which costs a step. All agy processes share those files, in `mcp/<server>/` under agy's data folder, so one process can replace another's.

Name a server in `eagerMcpServers` to give the model its tools with every prompt instead. Their descriptions then take up context. Their calls keep the name `mcp__<server>__<tool>`, with agy's own description of the call as `summary`.

## Keeping a process

Starting agy takes over a second. `startAgyProcess` starts and signs in a process that sessions can share, one at a time.

```ts
import { createAgySession, startAgyProcess } from "agent-cli-runner";

const cwd = "/path/to/project";
const kept = await startAgyProcess({ cwd });
const session = await createAgySession({ process: kept, cwd });
await session.runTurn({ prompt: "Make the button round" });
await session.close(); // the process stays open

if (!(await kept.isCurrent())) {
  await kept.close(); // start another before the next session
}
```

Every session must use the `cwd` that the process was started in. Pass `executablePath`, `env`, `spawnFn`, `geminiDir`, `appDataDir`, `authMethod` and `dangerouslySkipPermissions` to `startAgyProcess`. Its values apply to every session. A session that asks for another data folder, binary, sign-in or `dangerouslySkipPermissions`, or whose `env` has other `GEMINI_*`, `GOOGLE_*` or `ANTIGRAVITY_*` variables, rejects with `kind: "invalid_request"`. The same values are fine, so you can use one set of options for both. Each session can have its own `appendSystemPrompt` and `mcpServers`.

The next session resumes a conversation in about 20 ms.

Closing a session ends the process too when:

- a turn, command or daemon was still running
- the session launched a subagent
- agy did not answer a cancel or the close
- the settings of a turn did not go back

A session that fails to open also ends the process.

`isCurrent()` answers `false` when a new process would behave differently:

- agy was updated, or a file it reads at startup changed
- something else wrote to a conversation after its session closed
- another agy process replaced the tool descriptions of an MCP server
- the tool descriptions can't be compared, for example because they are over 16 MiB together
- the process has closed, or a session is open on it

It doesn't check the sign-in. Give the process the same MCP server config each time, because agy treats a changed one as a new server.

`isolated`, `ephemeral` and `forkSessionId` can't be combined with `process`.

## Isolated and ephemeral sessions

`isolated: true` runs in an empty temp folder in `default` mode. It cancels every permission request. The folder and the conversation's files are deleted afterwards. agy still starts the MCP servers in `~/.gemini/config`. The run rejects `resumeSessionId`, `mcpServers`, `mode` and `dangerouslySkipPermissions`.

The run fails with one of these codes:

- `tool_used` when agy calls a tool
- `workspace_modified` when it changes the folder
- `output_too_large` when it writes more than 128,000 characters

The session closes after `tool_used` and `output_too_large`, since agy may still be running the prompt.

`ephemeral: true` runs an ordinary session in `cwd`. Closing deletes its conversation, brain and annotation files, and those of its subagents. That also happens when agy exits by itself. A conversation that another session has open is kept. It rejects `resumeSessionId`.

A subagent's files are deleted only when its own records show that the session launched it. A conversation that agy lists as a subagent without such a record, or that is open in another session, is kept, and `onDiagnostic` names it.

## Side forks

`forkSessionId` opens a copy of a saved session and deletes the copy's files on close. An agy that can't fork rejects with code `fork_unsupported`.

The source may be mid-turn, in this process or another. The copy sees the history so far and doesn't run the source's unfinished command again. This was tested with agy 1.6.4. The copy uses its own `mcpServers` and `appendSystemPrompt`.

The copy is not read-only. Sandbox the process if the fork must not write.

A subagent that the copy launches leaves its files behind, because the copy's records may name the source's subagents too.

`forkSessionId` can't be combined with `resumeSessionId` or `isolated`. For a copy that you keep, see [Forks and deletes](forks-and-deletes.md).

## Not supported

- `newSessionId`, `serviceTier`, `sandboxPolicy` and `turnCwd`.
- `tools`, `allowedTools`, `disallowedTools`, `settings`, `settingSources` and `hooks`. `agy acp` takes no `--settings`. Use `mode`, `onPermissionRequest` and the rules in agy's own `settings.json`.
- `onMcpStatus` and `onMcpElicitation`.
- `onThinkingStart` and `onThinkingEnd`. `onThinkingDelta` works.
