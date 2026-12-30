# Codex

`runCodex` and `createCodexAppServerSession` drive `codex app-server --stdio`. Only an [isolated run](#isolated-runs) without a fork uses `codex exec`.

A run or fork that starts its own app-server settles once that app-server has exited. You can then delete its folder, on Windows too.

The options every provider takes are in the [README](../README.md#options).

## Run options

| Option | Meaning |
| --- | --- |
| `resumeSessionId` | Continues a saved thread. |
| `forkSessionId` | Runs on a throwaway copy of a thread. See [Side forks](#side-forks). |
| `forkConfig` | Codex config for a fork that keeps its tools. |
| `appendSystemPrompt` | Developer instructions for the thread. |
| `model` | Model for the turn. |
| `effort` | Reasoning effort for the turn. |
| `serviceTier` | Service tier for the turn. `null` clears the one the thread keeps. |
| `imagePaths` | Local images to send with the prompt. A relative path starts from `cwd`. |
| `contextWindow` | Context window to report when Codex reports none. Default is the usual one of the `model`. |
| `sandboxPolicy` | Sandbox for this turn and later ones on the thread. |
| `turnCwd` | Working folder for this turn alone. A relative path starts from `cwd`. |
| `dangerouslyBypassApprovalsAndSandbox` | Gives the agent full access without approvals. Off by default. |
| `isolated` | Runs without the user's config, and saves nothing. |
| `appServerSession` | Runs the turn on a session you hold. |
| `appServerClient` | Runs the turn over a connection you hold. |

`dangerouslyBypassApprovalsAndSandbox` sends `approvalPolicy: "never"` and `sandbox: "danger-full-access"`. Use it only for prompts you trust, in an environment the agent may change.

An empty `model`, `effort`, `appendSystemPrompt` or `executablePath` counts as left out.

The runner copies the options when you call it, `env` included, so later changes to your objects have no effect.

An option of another provider that says what the agent may do, such as `permissionMode` or `mcpServers`, rejects with code `option_unsupported` before Codex starts. The same goes for `isolated`, `forkSessionId` and `sandboxPolicy` on `createCodexAppServerSession`. Pass the first two to `runCodex`, and `sandboxPolicy` to a turn. `createCodexAppServerSession` also refuses `effort`, `appServerClient` and `appServerSession`. Pass `effort` to a turn, and the other two to `runCodex`.

Codex keeps `sandboxPolicy` for the turns that follow. If you change it between turns, pass it on every turn.

The runner declines Codex's own questions and approval requests by answering that it has no such method. A host that passes `appServerClient` can answer them with the client's `onServerRequest`.

The runner removes `CODEX_THREAD_ID` from the child's environment.

## Sessions

A session starts one app-server, opens one thread and runs its turns there.

```ts
import { createCodexAppServerSession } from "agent-cli-runner";

const session = await createCodexAppServerSession({ cwd: "/path/to/project" });
try {
  await session.runTurn({ prompt: "Make the button round" });
  await session.runTurn({ prompt: "Now make it blue", effort: "high" });
} finally {
  await session.close();
}
```

| Option | Meaning |
| --- | --- |
| `resumeSessionId` | Continues a saved thread. |
| `model` | Model the thread opens with. |
| `appendSystemPrompt` | Developer instructions for the thread. |
| `dangerouslyBypassApprovalsAndSandbox` | As on a run, for the whole session. |
| `config` | Codex config for the thread, such as `{ mcp_servers: { name: { url } } }`. |
| `requestTimeoutMs` | Limit for each request to the app-server. Default 10 s, and 60 s for starting the app-server, opening the thread and starting a turn or compaction. |
| `signal` | Stops the opening. It has no effect once the session is open. |
| `archive` | Archives the thread on `close()`, once a turn has started on it. A turn that is still running ends first. |
| `archiveTimeoutMs` | How long `close()` waits for the archive. Default 2 s. |
| `onArchiveError` | Called with the thread id and the error when the thread was not archived. |

An archived thread stays on disk, and Codex clients leave it out of their history by default. The session closes even when archiving fails.

If the app-server exits or the runner closes the session, the thread is not archived, and `onArchiveError` is called then. The thread is not archived either while another session or run of this process has a turn running on it, and the error has code `session_busy`. During the archive, a turn on another session of the thread is refused the same way.

A session that can't open closes the app-server and waits for it to exit before it rejects. An abort while it opens rejects with `AbortError`. If the app-server exits before the session is open, the call rejects with code `process_exited`.

`onClose` receives a `CodexTurnError`. Its `code` is `session_closed` when you or the runner closed the session, `process_exited` when the app-server exited by itself, and `internal_error` when the runner itself failed on something Codex sent. When you close the session or the app-server exits, a running turn rejects with the same error, unless it was already being stopped. Later turns reject with `SessionStateError` of code `closed`. Unless you closed the session, its `cause` is the error that `onClose` received.

A turn takes `prompt`, `signal`, `timeoutMs`, the callbacks, `model`, `effort`, `serviceTier`, `imagePaths`, `contextWindow`, `sandboxPolicy` and `turnCwd`. `session.threadId` is the same id as `session.sessionId`. `session.cwd` is the absolute path of the `cwd` you passed.

`runCodex` with `appServerSession` runs one turn on that session. The `cwd` must match the session's. It rejects `resumeSessionId`, `appendSystemPrompt`, `dangerouslyBypassApprovalsAndSandbox`, `env`, `executablePath` and `spawnFn`, because the session has fixed them.

### One turn at a time on a thread

Two sessions of this process can have the same saved thread open, but only one of them runs a turn at a time. A turn or `compact()` on the other rejects with a `CodexTurnError` of code `session_busy`, and that session stays open. A `runCodex` that resumes the thread is refused the same way, before Codex hears of it. It holds the thread from then until it settles. So of two runs that resume a thread at once, one is refused. The refusal lasts until the turn is over or, when its session closes, until the app-server has exited.

Opening a session on a thread that is in use works as long as it asks for no settings. With `model`, `appendSystemPrompt`, `config` or `dangerouslyBypassApprovalsAndSandbox` it rejects with `session_busy` while a turn runs there. Such a session also holds the thread until it is open.

Resuming a thread waits while a session of this process is still closing on it. The run's `timeoutMs` and `signal` end that wait, and so does the `signal` of a session being opened.

A thread is known by its id, in any case, and by the Codex home it is saved in: `CODEX_HOME` in the `env` of the session, run or client, else `.codex` in the home folder. If you pass an `appServerClient` that didn't come straight from `createCodexAppServerClient`, the runner doesn't know its home. It then compares threads only between runs on that client.

[Side forks](#side-forks) and `forkCodexThread` only read the thread, so they work while a turn runs on it. The runner can't see sessions of other processes.

## Sharing one app-server

`createCodexAppServerClient({ cwd })` starts and initializes an app-server. Pass the client to `runCodex` as `appServerClient`. Several threads can run turns over it at the same time, [one each](#one-turn-at-a-time-on-a-thread). The runner never closes a client that you pass. `env`, `executablePath` and `spawnFn` reject with `kind: "invalid_request"` next to `appServerClient`, because its app-server has already started.

If the app-server can't start, the call waits for it to exit and rejects with a `CodexTurnError`. A missing CLI or folder and an abort keep their own errors.

The client offers `request`, `notify`, `onNotification`, `onServerRequest`, `onStderr`, `onClose` and `close`. Only one `onServerRequest` handler can be registered at a time. A handler that throws `UnsupportedServerRequestError` answers "method not found". One that throws anything else answers with an internal error. An error in any other handler of yours is ignored, and the client stays open. You can add and remove handlers from inside a handler. One you remove hears nothing more, and one you add hears only what comes next.

A run on a client that you pass never calls its `onStderr`. The app-server doesn't say which thread its stderr is about, so listen with the client's own `onStderr`. A run or session that starts its own app-server does call it.

`request` rejects with the error as it came, not with a `CodexTurnError`:

| `name` | When |
| --- | --- |
| `JsonRpcError` | Codex refused the request. `code` and `data` are the ones Codex sent, if it sent any. |
| `TimeoutError` | Codex didn't answer in time. |
| `ProcessExitedError` | The app-server exited by itself. `exitCode` is set when it exited with a code. |
| `Error` | You closed the client, or its connection broke. The runner stops an app-server whose connection broke. |

## Stopping a turn

An abort or timeout sends `turn/interrupt`. Codex confirms the stop by answering it or by reporting the end of the turn, whichever comes first. The session then stays open. The turn rejects with `AbortError` or `TimeoutError`, even if Codex fails the turn, exits before it answers or you close the session meanwhile.

Codex can also refuse the interrupt, or leave it unanswered until the request times out. The runner then waits another second for the turn to end. If it doesn't end, it may still be running, so the runner closes the app-server if it owns it.

Sometimes the runner can't tell whether Codex started the turn:

- An abort or timeout arrives before Codex has acknowledged the start.
- Codex reports a fatal error for the thread before it acknowledges the start.
- Codex acknowledges the start without naming the turn.
- Codex sends more than 10,000 events, or about 64 million characters, without acknowledging the start.

The runner then closes the app-server if it owns it. When Codex refuses the start, no turn is running and the session stays open.

A session that the runner closed this way reports `closed`, and the turn keeps its own error.

The runner can also fail itself on something Codex sent. The turn is then interrupted and rejects with code `internal_error` and the original error as `cause`. The session closes. On a client that several runs share, a message that the runner fails to read ends all of them, since any of them could have missed something.

A client that you passed always stays open. The run's error doesn't say whether Codex confirmed the start or the stop. Listen with the client's `onNotification` for `turn/completed` with the thread's id. Until it arrives, a turn may still be running on that thread. Don't start another one there, and decide yourself whether to close the client.

The runner waits up to 60 seconds for the app-server to start, for each request that opens a thread, and for Codex to acknowledge a turn or start a compaction. If you set `requestTimeoutMs` on the session or the client, it waits that long instead, whether that is shorter or longer. None of these waits goes past the run's `timeoutMs`.

Codex can acknowledge a turn as already completed. The runner then waits up to a second for events still on their way, and answers with what Codex said. That includes the items the acknowledgement lists. If Codex gave no answer by then, the turn rejects with code `turn_result_missing`. The session stays open.

## Steering and compaction

`steer({ prompt })` waits until the turn is known, then sends `turn/steer`.

- Before it is sent, it rejects with `SteerRejectedError` when no turn is running, or when the turn ends or is being stopped.
- Once it is sent, it resolves when Codex accepts it, even if the turn has ended by then. It rejects with `SteerRejectedError` when Codex refuses it.
- It rejects with `SteerOutcomeUnknownError` when Codex doesn't answer in time, or the connection closes first. The turn may have taken the input, so sending it again could repeat the work. `cause` holds the original error.

`compact()` sends `thread/compact/start`, which takes no instructions. If you pass `instructions` with any text, it rejects with `kind: "invalid_request"`, unless the session is busy or closed. Codex reports its estimate of the compacted history through `onUsage`. Without an estimate or a later request, the result has no `usage`. Codex reports no failed compaction, so a failed one ends with the turn's error and without `onCompactionFailed`. An error of another turn on the thread doesn't take the place of the compaction's own.

## Tool events

| Codex item | Reported as |
| --- | --- |
| `commandExecution` | `Bash` |
| `fileChange` | `Edit` with `filePaths` |
| `webSearch` that searches | `WebSearch` |
| `webSearch` that opens or searches a page | `WebFetch` |
| MCP tool call | `mcp__<server>__<tool>` |
| Plan update | `TodoWrite` with `planItems` |

Codex can report a call without an id. The runner then makes up a `callId`. It pairs a result with an earlier start of the same tool that has the same command, files, query or arguments.

When a turn ends, Codex can list items that it reported in no event. The runner reports those then, each once. It matches a message or call without an id to a reported one with the same text, command, files, query or arguments. The result's `text` is the turn's last message. Where the events and the list disagree on the order, the list decides.

Codex can report an opened page without its URL. The runner also asks for Codex's raw response items, takes the URL from them and discards the rest. It does this only when one raw `web__run` call matches the item. Otherwise it reports the item as Codex sent it.

`onBackgroundAgentUpdate` reports each subagent under its thread id. The subagents' tool events stay in the turn's own stream, and their prose is left out.

## Isolated runs

`isolated: true` runs `codex exec` with an ephemeral session and a read-only sandbox. It ignores the user's config and exec-policy rules. It uses `codex exec` because the app-server can't ignore both.

- `appendSystemPrompt` goes on the command line, where other local processes can read it.
- `effort` sets the `model_reasoning_effort` config value. Codex 0.180 warns about that on stderr. Its replacement, `--effort`, is refused by older versions.
- `usage` comes from the summary at the end of the turn.
- It reports no text or reasoning fragments, subagents, compactions or MCP servers.
- Codex can report an error and get over it, such as a dropped stream. The run rejects with the failure that ended the turn. It rejects with the last error Codex reported only when Codex never said how the turn ended.
- If the runner itself fails on something `codex exec` wrote, it stops the process, and the run rejects with code `internal_error` and the original error as `cause`.

It rejects `resumeSessionId`, `sandboxPolicy`, `turnCwd`, `serviceTier`, `appServerClient`, `appServerSession` and `dangerouslyBypassApprovalsAndSandbox`. It also rejects an image whose path has a comma, because `codex exec` splits paths there.

## Side forks

`forkSessionId` runs on an ephemeral copy of a thread, on an app-server of its own. The copy sees the thread's history, including the current turn's finished items. Nothing is written back to the thread. The copy has a read-only sandbox and `approvalPolicy: "never"`. If Codex answers the fork without an id, or with the id of the thread itself, the run rejects with code `fork_failed` and starts no turn.

With `isolated: true`, the fork can only answer from its history. The runner sends `CODEX_FORK_CONFIG`, a frozen object which turns off web search and every tool feature, and turns off each configured MCP server by name. If Codex reports the start or the end of a tool anyway, or lists one among the turn's items, the runner interrupts the run, which rejects with `CodexTurnError`. Your callbacks don't hear of the tool.

Without `isolated`, the fork keeps Codex's tools. You can pass `forkConfig`, and a `sandboxPolicy` of type `readOnly`. The sandbox limits only the fork's shell. Network access, exec-policy rules that allow a command outside the sandbox, and MCP tools approved in the user's Codex config can still act.

A fork rejects `resumeSessionId`, `appServerClient`, `appServerSession`, `turnCwd` and `dangerouslyBypassApprovalsAndSandbox`. An isolated fork also rejects `sandboxPolicy` and `forkConfig`.

`forkCodexThread(threadId, { cwd })` makes a copy that you keep. Once Codex has made it, you get its id even if you abort. See [Forks and deletes](forks-and-deletes.md).

## MCP servers

`onMcpStatus` and `onMcpElicitation` work on sessions. A one-off run reports neither. Codex reports only the servers it starts.

Codex decides first which requests reach `onMcpElicitation`:

| Codex turn | Form with fields | Form without fields | URL |
| --- | --- | --- | --- |
| `approvalPolicy: "never"`, full access | Your callback answers | Codex accepts | Codex declines |
| `approvalPolicy: "never"`, restricted sandbox | Codex declines | Codex declines | Codex declines |

A question reaches the turn that Codex names in it. The runner declines one from any other turn. If Codex hasn't acknowledged the running turn yet, the question waits until it has. If Codex names no turn, the running turn gets the question.

A session declares the `openai/standard-form-input` extension and starts its thread with `threadSource: "user"`, because Codex needs both to send forms. A thread that was started without them may not send forms after a resume.

Other approval policies would send more requests, and would also send MCP tool approvals the same way. The runner therefore leaves the policy alone. It declines the `openai/form` and `openaiForm` modes, which only Codex's own clients understand.

## Errors

A failed turn rejects with `CodexTurnError`. So does a request that Codex refuses, or an app-server that exits, with the original error as `cause`.

| `kind` | When |
| --- | --- |
| `usage_limit` | Codex reports a usage, rate or spend limit, or HTTP status 429. |
| `auth_required` | Codex reports `unauthorized`, or HTTP status 401 or 403. |
| `invalid_request` | The options don't go together, Codex refuses a parameter (JSON-RPC code -32602), or it reports `badRequest`. |
| `unsupported` | Codex doesn't know the request (JSON-RPC code -32601). |
| `provider_error` | Anything else. |

When Codex gives no such detail, the runner reads the kind from the message. `code` holds Codex's name for the error, such as `usageLimitExceeded`. A usage limit is `retryable`, except `sessionBudgetExceeded`, because waiting doesn't refill that budget. An overloaded or unreachable provider is `retryable` too, such as HTTP status 408 or 5xx, or `serverOverloaded`. A thread that has a turn running in this process is refused with code `session_busy` and `kind: "invalid_request"`. When the app-server exits by itself, or `codex exec` fails without saying why, `code` is `process_exited`. `exitCode` is set when the process that failed has exited with a code. A turn that Codex fails while the app-server keeps running has none.
