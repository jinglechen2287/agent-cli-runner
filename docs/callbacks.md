# Callbacks

Every run and turn takes the same callbacks. The [README](../README.md#callbacks) lists them. This page describes what they carry.

No callback fires once its run or turn has settled.

What `onToolUse`, `onToolResult`, `onUsage`, `onBackgroundAgentUpdate`, `onMcpStatus` and `onPermissionRequest` receive is yours to keep or change. You can redact a call's `input` in place, for example. It changes nothing for the runner, and the CLI still runs the call as it was.

## Tool events

`onToolUse` fires once per call, and `onToolResult` once per result. They share a `callId`. A plan is the exception. Each change to it repeats `onToolUse` with the same `callId` and the whole new plan. On agy, OpenCode, Hermes and Grok a plan keeps its `callId` for the whole session. On Codex it keeps it for the turn, in an isolated run too, and has no result. agy's `update_steps` tool is different: each call has a `callId` of its own, and a result.

| Field of a tool use | Meaning |
| --- | --- |
| `callId` | The provider's id for the call. When Codex starts a call without one, the runner makes one up and keeps it for the result. |
| `name` | A name shared by the providers, such as `Bash`, `Edit` or `mcp__<server>__<tool>`. |
| `summary` | One line about what the call acts on, such as a path, command or query. |
| `input` | The raw input, when the CLI reports it. |
| `filePaths` | The files of an edit, in the provider's order, for one file too. Set on `Edit` and Claude's `MultiEdit`, but not on `Write` or `NotebookEdit`. |
| `nestedToolNames` | The tools of an OpenCode `ExecuteBatch` call, in order and with repeats. |
| `planItems` | The whole plan, on a `TodoWrite` call. |
| `parentToolCallId` | The call that started the subagent making this call. Set by Claude and OpenCode. |
| `agentId` | The subagent making this call, by the `id` of its `onBackgroundAgentUpdate`. Set by OpenCode, whose subagents can use a `callId` that the turn uses too. |
| `traceId` | A number that ties the use to a later `refinedUse`. Unique within the turn. |

| Field of a tool result | Meaning |
| --- | --- |
| `callId` | The id of the call. |
| `content` | The result as the provider sent it. |
| `isError` | `true` when the call failed. |
| `structured` | Structured output, whose shape depends on the tool. Codex sends none. |
| `parentToolCallId`, `agentId` | As on the tool use. |
| `refinedUse` | A replacement for the use you were told of. |

Claude's `structured` output is its `tool_use_result`. For `EnterWorktree`, for example, it holds the `worktreePath` it moved to. The ACP providers put the call's raw output there.

### Refined tool uses

OpenCode and Grok sometimes say only at the end which MCP tool a call ran, or which files it edited. The first `onToolUse` then has a `traceId`, and the result may have a `refinedUse` with the same `traceId`. Replace the call you are showing with it. It is never a new call. It has no `input`.

## Subagents

`onBackgroundAgentUpdate` fires for Claude, Codex, agy and OpenCode. Each call is a complete snapshot that replaces the last one with the same `id`. `status` is `pending`, `running`, `completed`, `failed` or `interrupted`.

A subagent's prose never reaches `onAssistantText`.

The pieces that `onAssistantTextDelta` gets are provisional. The finished message in `onAssistantText` is what counts, and replaces every piece since the last one. A message can come without any pieces, or with only part of its text in them.

## Usage

`onUsage` reports how full the context is. Each call replaces the last, and the last one matches the result's `usage`. A compaction makes the earlier calls out of date. When the CLI measures nothing after it, the result has no `usage`, and the next turn reports the new size.

| Field | Meaning |
| --- | --- |
| `contextTokens` | Tokens in the context at the latest model request. When an ACP agent sends only the counts of the whole turn, it is what the turn read, which can be more. |
| `inputTokens` | Input that did not come from the cache. |
| `cachedInputTokens` | Input read from the cache. |
| `outputTokens` | Output, as the provider counts it. |
| `model` | The model, when known. |
| `contextWindow` | The size of the window, when known. |

- Claude reports each message's usage, then the last one again with the confirmed window.
- Codex reports each count as it arrives. An isolated run reports once, from the summary at the end.
- agy, OpenCode, Hermes and Grok report the context and window while they work, with input and output at 0. agy, Hermes and Grok fill those in when the prompt ends.

`contextWindowForModel(model)` guesses the window of a Claude or Codex model from its id. `KNOWN_CONTEXT_WINDOWS` holds the sizes it knows, and `CLAUDE_CONTEXT_WINDOWS` the Claude models that differ from the rule for their family.

## Compaction

`compact()` compacts the conversation as a turn of its own. A compaction that succeeds has empty `text`. One that fails rejects as a failed turn does. A compaction can't be steered. The three compaction callbacks also report a compaction that the CLI starts itself, where the CLI says so.

- `onCompactionStart` receives `{ trigger }`. `trigger` is `manual` for `compact()` and `auto` otherwise.
- `onCompaction` receives `{ trigger, preTokens?, postTokens? }` when it succeeds. The sizes are there when the CLI measured them.
- `onCompactionFailed` receives `{ trigger, error? }` when it ends without compacting.

| Provider | `compact()` sends | Start | Failure |
| --- | --- | --- | --- |
| Claude | `/compact` | reported | `onCompactionFailed` |
| Codex | `thread/compact/start` | reported | the turn's error |
| agy | `/compact` | only for `compact()` | `onCompactionFailed` |
| OpenCode | `/compact` | reported | `onCompactionFailed` |
| Hermes | `/compress` | only for `compact()` | `onCompactionFailed` |

A host that shows an open compaction should also close it when the turn settles, because a failure may arrive only as the turn's error. Compactions of subagents are left out.

## MCP servers

`onMcpStatus` receives a snapshot of the MCP servers as `{ name, status, error? }`. `status` is `connecting`, `connected`, `failed`, `needs-auth` or `disabled`. It fires at the start of a turn when the status is known, and whenever a server changes during the turn. Claude and Codex sessions report it.

`onMcpElicitation` answers a server's question to the user while its tool call waits. The request is a `form` with a `requestedSchema`, or a `url`. Return `{ action, content? }`, where `action` is `accept`, `decline` or `cancel`.

- Without the callback, the request is declined.
- When the callback throws, the request is cancelled.
- `context.signal` fires when the answer no longer matters, such as when the turn ends.

Claude, Codex sessions and Hermes ask it. [Codex](codex.md#mcp-servers) answers most requests itself.

## Permission requests

agy, OpenCode, Hermes and Grok ask `onPermissionRequest(request, { signal })` before a restricted tool call. The request has a `kind`, the `toolCall`, the `options` to choose from, and `paths` when the CLI names the files it is about. Return the `id` of an option, or `"cancel"`.

Each option has a `kind`, such as `allow_once` or `reject_once`, so you can choose without knowing the provider's ids. Without the callback, or when it throws, the request is declined. Claude and Codex never call it.
