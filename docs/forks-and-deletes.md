# Forks and deletes

There are two kinds of fork. A side fork is a throwaway copy for one run or session. A lasting fork is a copy that a new session continues.

## Side forks

Pass `forkSessionId` to a run, or to a new session. A Codex session doesn't take it, but `runCodex` does. Grok has no forks.

| Provider | The copy may write | Afterwards |
| --- | --- | --- |
| [Claude](claude-code.md#side-forks) | as your permission mode and tools allow | never saved |
| [Codex](codex.md#side-forks) | not through its shell | never saved |
| [agy](agy.md#side-forks) | yes | deleted on close |
| [OpenCode](opencode.md#side-forks) | no | deleted on close |
| [Hermes](hermes.md#side-forks) | yes | deleted on close |

With `isolated: true`, a Claude or Codex fork has no tools and answers only from the history.

## Lasting forks

```ts
import { createClaudeSession, forkClaudeSession } from "agent-cli-runner";

const cwd = "/path/to/project";
const copy = await forkClaudeSession("the-session-id", { cwd });
const session = await createClaudeSession({ cwd, resumeSessionId: copy });
await session.close();
```

Each function resolves to the id of the copy, which `resumeSessionId` continues. No model turn runs. Later turns on the original and the copy don't see each other.

| Function | Other options | A running turn |
| --- | --- | --- |
| `forkClaudeSession(sessionId, { cwd })` | none | not checked |
| `forkCodexThread(threadId, { cwd })` | `executablePath`, `env`, `signal`, `timeoutMs` | not checked |
| `forkAgySession(sessionId, { cwd })` | `executablePath`, `env`, `signal`, `timeoutMs`, `geminiDir`, `appDataDir` | allowed |
| `forkOpencodeSession(sessionId, { cwd })` | `executablePath`, `env`, `signal`, `timeoutMs` | refused |
| `forkHermesSession(sessionId, { cwd })` | `executablePath`, `env`, `signal`, `timeoutMs`, `profile` | refused |

"Refused" means that a session open in this process with a turn running rejects with code `session_busy`. No turn can start on it until the fork is done. The runner can't see sessions of other processes, so fork an OpenCode or Hermes session only while it is idle. OpenCode copies a running turn, and the copy runs its unfinished tool call again.

- Claude's functions copy and delete session files where Claude Code keeps them for `cwd`. That is under this process's `CLAUDE_CONFIG_DIR`, or the default folder.
- `forkCodexThread` starts an app-server for the fork, and settles once that has exited.
- `forkAgySession` needs agy 1.5.23. When you stop it while agy makes the copy, it waits up to 5 seconds for agy to name the copy, so that it can delete it.

`timeoutMs` covers starting the CLI and making the copy, and is 60 seconds by default. Past it the call rejects with `TimeoutError`. With `timeoutMs: 0` it starts nothing. An abort rejects with `AbortError`.

Once the CLI has named the copy, the call resolves with its id, whatever the limit and the signal do. Stopping the CLI afterwards can take a few seconds more. A copy that OpenCode or Hermes made without naming it in time stays.

## Deleting a session

| Function | Options |
| --- | --- |
| `deleteClaudeSession(sessionId, { cwd })` | `signal` |
| `deleteAgySession(sessionId, options)` | `env`, `signal`, `geminiDir`, `appDataDir` |
| `deleteOpencodeSession(sessionId, { cwd })` | `executablePath`, `env`, `signal`, `timeoutMs` |
| `deleteHermesSession(sessionId, options)` | `executablePath`, `env`, `signal`, `timeoutMs`, `profile` |

Codex and Grok have no delete. A Codex session can [archive its thread](codex.md#sessions) instead.

Forking, deleting or resuming a session that is closing in this process waits until it has closed. `forkClaudeSession`, `forkCodexThread` and `forkAgySession` don't wait.

Each function refuses a session that is open in this process with a turn running, or that is still being opened, with code `session_busy`. Until the delete is done, no turn can start on the session, and opening it rejects with the same code.

- `deleteAgySession` removes the conversation's own files, because agy has no delete. It keeps the conversations of its subagents. It rejects when a file can't be removed, and refuses an invalid id with code `invalid_session_id`.
- `deleteOpencodeSession` rejects with code `delete_unsupported` when OpenCode can't delete. Its limit is 60 seconds by default.
- `deleteHermesSession` runs `hermes sessions delete <id> --yes`. It takes only a whole id, which is `local-` and 64 hexadecimal digits, because Hermes also deletes by a unique prefix. It tries again for a few seconds while Hermes still counts the session as active. After the last try it rejects with code `session_busy`. Each try has a limit of 30 seconds by default. The wait for a session that is closing has the same limit. Past it, the delete rejects with `TimeoutError`. With `timeoutMs: 0` it runs nothing.

An abort rejects with `AbortError`. Before the delete itself has begun, nothing is deleted then, also when it waits for a session that is closing. Once the delete has begun, the session may be gone. For Claude and agy the call then goes on to its end and the abort does nothing. For OpenCode and Hermes it still rejects. An abort stops the `hermes` command that `deleteHermesSession` runs.
