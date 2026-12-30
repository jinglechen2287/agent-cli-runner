# OpenCode

`runOpencode` and `createOpencodeSession` drive `opencode acp`, OpenCode's [Agent Client Protocol](https://agentclientprotocol.com) server. Each session has its own process with a private OpenCode server, so stopping the process stops all of its work. Several sessions can share OpenCode's database.

They need OpenCode 2.x, which `npm install -g @opencode/cli` installs. Any other version rejects with code `unsupported_version`. The library was tested on 2.4.4, and hiding the `question` tool on 2.6.5.

The options every provider takes are in the [README](../README.md#options).

## Options

| Option | Meaning |
| --- | --- |
| `resumeSessionId` | Continues a saved session. |
| `forkSessionId` | Runs on a read-only, throwaway copy of a session. |
| `model` | A model as `provider/model`. `"default"` is the one OpenCode opened the session with. |
| `effort` | A thinking level the model offers. OpenCode calls it a variant. |
| `mode` | An OpenCode agent, such as `build` or `plan`. |
| `permissionMode` | `manual`, `acceptEdits`, `plan` or `bypassPermissions`. Fixed for the session. |
| `config` | Raw OpenCode config, added after the permission mode's. |
| `appendSystemPrompt` | Instructions sent in front of each prompt, except slash commands. |
| `mcpServers` | MCP servers for the session, over stdio or http. An sse server rejects with code `mcp_sse_unsupported`. |
| `isolated` | Runs in an empty temp folder without tools, and leaves nothing behind. |
| `ephemeral` | Deletes the session when it closes. |
| `interruptGraceMs` | How long a cancelled prompt may take to answer. Default 15 s. |
| `replyQuietMs` | How long OpenCode must be quiet before a reply to a subagent counts as over. Default 3 s. |
| `subagentHoldMs` | How long a turn waits for silent subagents. Default 10 minutes. |
| `onDiagnostic` | Receives notes about failed cleanup and subagent timeouts. |

`createOpencodeSession` also takes a `signal`, which gives up on opening the session.

A turn can pass its own `model`, `effort` and `mode`. It also takes `imagePaths` and `onPermissionRequest`, as `runOpencode` does. A relative image path starts from the `cwd` you passed. Images can be bmp, jpeg, png or webp files of up to 10 MiB each.

The runner removes `OPENCODE`, `OPENCODE_CLIENT`, `OPENCODE_SESSION_ID` and `OPENCODE_TERMINAL` from the child's environment. On Windows it matches these and OpenCode's config variables in any case, as Windows does.

## Permission modes

| `permissionMode` | What OpenCode may do |
| --- | --- |
| unset | OpenCode's own config decides. Without one, shell commands and file writes run without asking. |
| `manual` | Reads, globs, greps and skills run. Everything else asks, and so do `.env` reads and paths outside the project. |
| `acceptEdits` | As `manual`, and edits run too. |
| `plan` | Only reads, globs, greps, web fetches and searches, skills, subagents and outside folders. |
| `bypassPermissions` | Everything runs. The runner answers every request with "allow once". |

The runner writes the mode's rules into `OPENCODE_CONFIG_CONTENT`, on top of any content already there. OpenCode reads that once at startup. Content that isn't valid JSONC rejects with code `invalid_config`.

`manual` and `acceptEdits` are permission rules. The user's own OpenCode agent rules can override them.

`plan` is enforced by policies, which apply after every rule and saved approval. It denies the shell, because OpenCode has no OS sandbox. A project's `opencode.json` could lift the policies, so a `plan` session ignores project config. That includes the project's models, MCP servers and agents. The runner sets both `OPENCODE_DISABLE_PROJECT_CONFIG` and `OPENCODE_CONFIG_PROJECT_DISABLE` for this, because OpenCode reads both.

OpenCode would also apply the policies of an `OPENCODE_CONFIG` file after the mode's. A `plan` session therefore reads that file itself, puts it under the mode's policies and starts OpenCode without the variable. A relative path starts from the session's `cwd`, as it does for OpenCode. A file it can't read rejects with code `invalid_config`.

Every mode hides OpenCode's `question` tool from the model, because the runner can't show its forms. Without a `permissionMode` the tool stays visible. OpenCode then tells a model that calls it to ask in its reply.

### Adding your own rules

The `permissions` and `policies` lists in `config` are appended to the mode's. Nested objects merge, and any other value replaces the one before it.

```ts
import { createOpencodeSession } from "agent-cli-runner";

const session = await createOpencodeSession({
  cwd: "/path/to/project",
  permissionMode: "plan",
  // Lets a plan session use the shell, for a host with a sandbox of its own.
  config: { policies: [{ action: "tool.use", resource: "shell:*", effect: "allow" }] },
});
await session.close();
```

### Answering requests

`onPermissionRequest` answers with an option id, which is `once`, `always` or `reject`, or with `"cancel"`. Without the callback, the runner rejects.

OpenCode stops the whole turn when a request is rejected. The turn then resolves with what it said so far.

`always` saves an approval for the whole project in OpenCode. Policies still override it.

## Model, effort and mode

A turn's own settings last for that turn. OpenCode saves settings with the session, so the runner puts the session's back when the turn ends. `close()` waits for that.

- An unlisted model or mode rejects with code `model_unavailable` or `mode_unavailable`.
- An effort that the model doesn't offer rejects with code `effort_unavailable`.
- A turn on another model skips the session's effort when that model doesn't offer it.

After such an error, the runner puts back what it had changed. The session closes when a settings request times out or OpenCode refuses to put a setting back.

## Tool events

`onToolUse` fires once a call is under way, because OpenCode announces it before all its arguments are known. A result's `content` is what OpenCode shows for the call, and `structured` is its raw output.

An `execute` call that ran one tool is renamed to that tool through `refinedUse`. One that ran several becomes `ExecuteBatch`, with `nestedToolNames`. See [Refined tool uses](callbacks.md#refined-tool-uses).

A `todowrite` call is reported as `TodoWrite` with the list as `planItems`. When the list is empty or can't be read, the call keeps the name `todowrite`. A plan that OpenCode sends beside its tool calls is a `TodoWrite` with a `callId` of its own.

A shell command that is still running when the turn ends closes the session, and the command stops with it. OpenCode would otherwise reply again by itself when the command exits.

## Subagents

A subagent is reported under its child session's id. Its tool calls carry `agentId`, which is that id, and `parentToolCallId`. Its prose is left out. Two sessions of OpenCode's can give calls the same `callId`, so match a result to its use by both `callId` and `agentId`. When several subagents start at once, the runner holds back a subagent's tool events until it knows which call started it. When OpenCode never says, or there is too much to hold, they are reported under the likeliest call, in launch order. A permission request can't wait for that. It always has the subagent's `agentId`, even before the first `onBackgroundAgentUpdate`, but no `parentToolCallId` until the call is known.

OpenCode answers the prompt while subagents still run, and replies again when they finish. The turn stays open for that reply and takes it as its text.

A subagent holds the turn once OpenCode reports its session, or once the call that started it says that it runs in the background. A session id that a subagent only mentions in its answer doesn't count.

- The turn waits up to 60 seconds for the reply to start, and ends `replyQuietMs` after its last update.
- Every sign of work starts the `subagentHoldMs` wait again. A permission request pauses it.
- When `subagentHoldMs` passes, the turn rejects with code `subagent_timeout`, and `text` holds what it said so far.

A session that held a turn for subagents then closes, so that a late reply can't reach the next turn. Resume it for the next turn. Output that OpenCode sends with no turn open also closes the session.

A follow-up that runs in the background holds the turn too, until the subagent has finished the new work. It keeps the `parentToolCallId` of the call that first started it. A follow-up to a subagent that an earlier process started doesn't hold the turn, because OpenCode 2.4.5 sends no updates for it.

An abort or timeout closes the session when subagents or a background command were still running.

## Steering

`steer({ prompt })` hands text to the running prompt. It resolves once OpenCode takes the text, and rejects with `SteerRejectedError` when OpenCode refuses it or no prompt is running. If OpenCode exits or never answers, it rejects with `SteerOutcomeUnknownError`. OpenCode may have taken the text then, so sending it again could repeat it.

## Compaction

`compact()` sends `/compact`, which takes no instructions. OpenCode lists its commands shortly after a session opens, so `compact()` waits up to 5 seconds for the list. Without that command it rejects with code `compaction_unsupported`.

The three compaction callbacks fire for a compaction you ask for and for one OpenCode starts by itself. A requested one that fails, such as one on an empty session, rejects with code `compaction_failed`.

## Isolated and ephemeral sessions

`isolated: true` runs in an empty temp folder with every tool, MCP server and plugin denied and project config off. A tool call fails the run with code `tool_used`. The session and the folder are deleted afterwards. It rejects `resumeSessionId`, `forkSessionId`, `permissionMode`, `mode`, `mcpServers` and `config`.

`ephemeral: true` runs an ordinary session in `cwd` and deletes it on close, unless another session has the conversation open. It rejects `resumeSessionId`.

Both need an OpenCode that can delete sessions, and so does a fork. Another one rejects with code `delete_unsupported`. A delete that fails goes to `onDiagnostic` and never throws. A session can't be deleted when OpenCode's reply to creating it was lost.

## Side forks

`forkSessionId` opens a copy that is deleted on close. The copy is read-only under the policies of `plan`, without subagents. `config` and `permissionMode` can't lift them.

OpenCode also copies a turn that is still running. The copy runs its unfinished tool call again on its first turn, and the policies limit that to reads.

For a copy that you keep, see [Forks and deletes](forks-and-deletes.md).

## Errors

A failed turn rejects with `OpencodeTurnError`. Its `text` holds what the turn said so far.

| `kind` | When |
| --- | --- |
| `usage_limit` | HTTP status 429, a rate limit or quota message, or OpenCode's code -32003. `resetAt` is set when OpenCode says how long to wait. |
| `auth_required` | HTTP status 401 or 403, or a sign-in message. |
| `unsupported` | The version or a needed feature is missing. |
| `invalid_request` | The options don't go together, or OpenCode refused the parameters. |
| `provider_error` | Anything else. |

A stop reason other than `end_turn` rejects with that `stopReason`, except after a rejected permission.

## Usage

Each update reports the latest request's context and the window. Its input and output counts are 0, because OpenCode's final counts add up every request in the turn. A turn without an update reports those totals, and `contextTokens` is then input plus cached input.

## Not supported

- `tools`, `hooks`, `settings`, `serviceTier`, `sandboxPolicy` and `turnCwd`.
- Instructions for `compact()`.
- `onMcpStatus` and `onMcpElicitation`.
- `onThinkingStart` and `onThinkingEnd`. `onThinkingDelta` works.
