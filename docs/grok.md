# Grok Build

`runGrok` and `createGrokSession` drive `grok agent stdio`, with the login that the `grok` CLI has cached. Each session has its own process. The host installs, updates and sandboxes Grok.

The options every provider takes are in the [README](../README.md#options).

## Options

| Option | Meaning |
| --- | --- |
| `resumeSessionId` | Continues a saved session. |
| `model` | One of the models Grok offers. `"default"` keeps Grok's own choice. |
| `effort` | Grok's reasoning effort. |
| `appendSystemPrompt` | Instructions added to Grok's own. |
| `mcpServers` | MCP servers for the session. |
| `interruptGraceMs` | How long a cancelled prompt may take to answer. Default 3 s. |

`createGrokSession` also takes a `signal`, which gives up on opening the session. `onPermissionRequest` is an option of `runGrok` and of a session's turn.

`appendSystemPrompt` goes on the command line as `--rules=`, because Grok offers no other way. Other local processes can read it, so keep secrets out of it. On Windows, a line break in it makes the start fail when `grok` is a `.cmd` shim.

Grok takes stdio MCP servers, and http or sse servers when it supports that transport. Any other server rejects with code `mcp_transport_unsupported`.

## One turn per session

A Grok session runs one turn. A second `runTurn` rejects with `SessionStateError`. Close the session, then pass its `sessionId` as `resumeSessionId` to open the next one. Pass fresh MCP server addresses each time.

```ts
import { createGrokSession } from "agent-cli-runner";

const session = await createGrokSession({ cwd: "/path/to/project" });
try {
  await session.runTurn({ prompt: "Make the button round" });
} finally {
  await session.close();
}

const next = await createGrokSession({ cwd: "/path/to/project", resumeSessionId: session.sessionId });
await next.close();
```

`session.models` lists the models Grok reported as the session opened. Only the current one has known efforts.

## Login

`checkGrokLogin({ cwd })` resolves to `true` when Grok has a cached login and `false` when it needs one. It rejects when it can't tell.

To use another profile, pass the same `env.GROK_HOME` to `checkGrokLogin`, `listGrokModels` and each run.

The runner removes API keys, server addresses and the default model from the child's environment, because they would override the cached login or the model you chose. `GROK_STRIPPED_ENV_VARS` lists them.

## Permissions

`onPermissionRequest` answers with the id of one of the request's `options`, or `"cancel"`. Without the callback, the runner declines.

## Stopping a turn

An abort or timeout sends `session/cancel`. The runner stops the process when the prompt hasn't answered within `interruptGraceMs`.

## Errors

Failures reject with `GrokTurnError`. The message is Grok's own, except for a missing login, which reads "Sign in to Grok Build." The original error is the `cause`.

| Case | Error |
| --- | --- |
| Missing login | `kind: "auth_required"` |
| Usage limit | `kind: "usage_limit"`, `retryable: true` |
| Unknown session | `code: "session_not_found"` |
| Another session of this process has a turn running on the conversation | `code: "session_busy"` |
| Grok is overloaded or out of reach, or fails with status 408 or 5xx | `kind: "provider_error"`, `retryable: true` |
| Grok chose another model than you asked for | `code: "model_unavailable"` |

Any stop reason but `end_turn` rejects, with the `stopReason` on the error.

## Not supported

- Steering, compaction, forks and deletes.
- `imagePaths`, `isolated` and `ephemeral`. A turn rejects `imagePaths` with `kind: "invalid_request"`.
- A `model` or `effort` of a turn's own, which rejects in the same way. Set them on the session.
- `onBackgroundAgentUpdate`, `onMcpStatus` and `onMcpElicitation`.
- `onThinkingStart` and `onThinkingEnd`. `onThinkingDelta` works.
