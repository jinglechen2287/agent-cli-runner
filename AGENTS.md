# agent-cli-runner

Streaming runners and session wrappers for Claude Code, Codex app-server, Antigravity (`agy`), OpenCode, Hermes Agent, and Grok Build.

## Dev

- `npm run typecheck` checks the types of the source, the tests and `scripts/`.
- `npm run lint` runs oxlint with type information, by `.oxlintrc.json`. It also holds the imports that only one file may make. `npm run format` formats all but the Markdown with Prettier. CI checks both.
- `npm test` runs `scripts/check-test-paths.mjs` and the Vitest suite.
- `npm run build` bundles `dist/` with `tsup` and runs `scripts/check-dist.mjs`. `scripts/check-consumer.mjs` imports the built package as a consumer does, and compiles `scripts/consumer/index.mts` against its types. Always rebuild `dist/` whenever `src/` changes, because downstream GitHub-pinned consumers import `dist/` directly.

## Layout

Each provider has a folder in `src/`: `claude/`, `codex/`, `agy/`, `opencode/`, `hermes/` and `grok/`. The same file name means the same job in each:

- `options.ts` holds what a session and a turn take, and refuses options that don't go together. Codex refuses them in `one-shot.ts`.
- `client.ts` starts the CLI and turns its failures into typed errors.
- `session.ts` opens a session and starts its turns. Codex sessions are in `app-server.ts`, and one turn is in `turn*.ts`.
- `runtime.ts` builds the parts of an agy, OpenCode or Hermes session and connects them.
- `run.ts` declares the state those parts share. `endings.ts` decides how a run ends, which in agy is `conductor.ts`, and `updates.ts` handles what the CLI reports. Hermes and agy send their prompts and read the answers in `prompts.ts`. `records.ts` reads the folders of small files agy keeps. `agy/subagents/` holds what follows agy's subagents: `subagents.ts` there tells the host of them, and `children.ts` reads what became of them from the parent's inbox. `child-inboxes.ts` finds the subagent of a launch in the subagents' own inboxes, and alone changes which launches are followed. `launches.ts` works out from the messages what became of each launch, and reads no files. `process.ts` is a kept agy process, and refuses a session that asks for another launch. `staleness.ts` tells whether a new process would read something else.
- `items.ts` translates tool calls and usage, with no state.
- `one-shot.ts` is the `run*` function, on `src/run-options.ts`. How long a run may take, and the signal that stops it, are in `src/run-limits.ts`. Every provider with sessions of its own runs through `runOnOwnSession` in `src/run-options.ts`, whose `TAKERS` table says what goes to the session, the turn, both or the run itself. An isolated Codex run is in `codex/exec.ts`.
- `fork.ts` copies and deletes saved sessions. In `opencode/` and `hermes/`, `account.ts` says how a process starts, what names a session and how one is deleted, for sessions, model lists and `fork.ts` alike. `registry.ts` tracks the open ones.

An agy turn starts in `conductor.begin`, which notes the newest step in agy's log and sends the prompt through `prompts.ts`. `prompts.ts` reads agy's answer and the step log, and answers with a `PromptOutcome`. `conductor.ts` alone acts on that: it ends the run, sends the prompt again, or holds the run for background work. When commands hold an open prompt for too long, it reads agy's files again and may let go of the prompt. While a run is open, `updates.ts` tells the conductor what agy does, and `waits.ts` tells it that a wait has passed. Each time, the conductor asks `standing.ts` what that means, and carries it out. `createNextStep` there gathers what the session's parts know. `context.ts` holds the size of the context and what a compaction made of it.

Change an agy run's phase and prompt state only through `run.progress`, whose legal phase changes are in `NEXT_PHASES` in `agy/run.ts`. Whether an agy run is over is decided in `agy/standing.ts` alone. Add a case there, and to the table in `tests/agy-standing.test.ts`, instead of another condition where the question comes up. How far a reply has come is one value there, which `replyOf` alone works out. Whether a Claude turn is over is decided the same way in `claude/standing.ts`, with its table in `tests/claude-standing.test.ts`. Whether an OpenCode turn is over is decided in `opencode/standing.ts`, with its table in `tests/opencode-standing.test.ts`. `endings.ts` asks it when the prompt answers, when the run fails, when a held turn shows a sign of work and when its wait has passed. A handler in `opencode/updates.ts` returns the sign its update showed, and `takeIn` there passes it on, so a new kind of update only has to return one. What a sighting in agy's files makes of a subagent is decided the same way in `agy/subagents/agent-state.ts`, with its table in `tests/agy-agent-state.test.ts`.

Words the code uses in one sense only:

- A run is one turn, one compaction or one continuation. A continuation is output the agent sends by itself, with no turn open.
- `over` is a boolean: the turn has settled. `stopped` is the signal that ends whatever the turn waits for. `interruption` is why it was stopped early.
- To retire a run is to end it and close its session, because the process can't be trusted with another turn.
- A hold keeps a turn open after the model has answered, because its subagents or commands still run.
- A standing is what a turn waits on at one moment. The `standing.ts` tables decide by it.
- A launch is the tool call that starts a subagent. A sighting is one look at that subagent in the CLI's files.

Shared code:

- `acp/` holds what the ACP providers have in common, which are agy, OpenCode, Hermes and Grok. Put behaviour that all of them have there, and test it in `tests/session-contract.test.ts`. What every provider promises is tested in `tests/agent-session-contract.test.ts`. `tests/turn-interleavings.test.ts` stops a turn at every step on every provider. Code that waits and then acts has to pass it.
- `acp/handle.ts` makes what every ACP session gives its host, and starts its turns and compactions. It checks them with `admission.ts`, and `steerableRun` finds the turn that a steer goes into. A provider passes what is its own, such as how its prompt and its slash command read.
- `acp/session.ts` owns the life of an ACP session: opening, listening and closing. It owns `session.state` too, whose phase only `acp/` changes. A provider passes `createAcpSession` a function that builds its parts and answers the handlers for what the process says. `acp/runs.ts` owns its runs: one at a time, stopped early or not, each ended once. What a run is at (`over`, `stopped`, `interruption`, `outstanding`) is read-only. `controlsOf` in `acp/run.ts` moves a run on, and only `acp/runs.ts` may import it. Send a prompt with `sendPrompt` and end a run with `finish`. `state.phase` alone says whether another turn may start: `spend` ends a session's turns and leaves it as it is, and `distrust` also keeps other sessions off the conversation until the process is gone. When the session has to close with the run, end it with `retire`, so that no callback of the run can start another turn. A failure on the way to a run's end is the runner's own: the run still ends, and the session closes. Close a session from inside with `requestClose`. What a provider adds as a run ends is `RunEnding` in `acp/runs.ts`, and as a session closes `SessionShutdown` in `acp/session.ts`. Each lists its steps in order, and says what still holds at each.
- `acp/items.ts` reads each `session/update` once, with `readAcpUpdate`. A provider switches over the typed result, and reads raw fields only for what its own agent adds.
- `acp/short-lived.ts` runs a fork or a delete on an agent started only for that.
- `acp/lifecycle.ts` opens a session with `openOwnedSession`, and puts away what was made for it. `acp/conversation.ts` holds its conversation: that it is open, and whether the session may delete it. `stopAndDiscard` in `acp/lifecycle.ts` stops the agent and deletes the conversation in the order its provider needs, also for the session that `acp/discovery.ts` lists models from.
- `own-options.ts` copies what the host passes, and says which blank options count as none, for every provider. `acp/options.ts` refuses what every ACP provider refuses.
- `acp/settings.ts` holds what the agent last reported of its settings, and makes one change of one of them. `acp/session-settings.ts` owns the life of the settings: a turn's own go back when it ends, each of them whatever becomes of the others. A provider's `settings.ts` lists them by name, in the order its agent needs, and passes them to `session.keepSettings`. The session puts them back as a run ends and before it closes. A change counts only if neither the agent's answer nor a report after it has another value in force. An answer is taken in as it is received, with `onAnswer` of `request`, so that it doesn't undo a report that came right behind it. After a whole change, the settings marked `grants` must still be as they were sent.
- `acp/output.ts` tells the host what an agent writes, thinks and plans, and its usage. It also refuses an isolated run its tool calls. A provider adds how it reports a tool call.
- `acp/permission.ts` decides with `permissionVerdict` whether a permission request is refused, allowed or put to the host, in one order for every ACP provider, and asks the host.
- `acp/prompt.ts` gets a turn's prompt ready: its text and images as ACP blocks, then its settings applied. Nothing may be waited for between those and the prompt.
- `claude/messages.ts` reads what the SDK sends in a turn. Streamed text and thoughts are in `claude/streaming.ts`, and what the result comes to in `claude/outcome.ts`. `claude/version.ts` tells an old CLI from one that crashed.
- `claude/sdk.ts` loads the Claude Agent SDK on first use. Import only types from it elsewhere.
- `session-life.ts` is the life of a session on every provider: it closes once, for one reason, refuses turns by that, and tells its listeners and the registry.
- `turn-life.ts` is the life of one turn on every provider: whether it is over, being stopped and why, and how it ended. The first of each counts.
- `callbacks.ts` guards a turn's callbacks for every provider. It silences them once the turn is over, stops what the host throws, and gives the host its own copy of each snapshot. Code that calls one needs no guard of its own. A callback that isn't in there goes through `safeCallback`.
- `admission.ts` refuses a turn or a compaction that can't start, in the same order on every provider: closed or busy, then its limits, then its options.
- `supported-options.ts` refuses the options of a session, a turn or a compaction that its provider can't take, by `PROVIDER_CAPABILITIES` and by its own list of those that say what the agent may do. A new option fails to compile until it is in `LISTED` or among the harmless ones there. So does a list that doesn't name exactly the providers whose types have the option.
- `acp/errors.ts` reads an ACP agent's failures. A provider adds only what its own agent says. `failure-kind.ts` reads what a failure is about and whether it is `retryable`, for every provider.
- `codex/item-reporter.ts` tells the host of messages and tool calls, for the app-server and `codex exec` alike. `codex/item-tracker.ts` decides which message or call an event or a list without an id is about. It matches by a call's `gist` only when one side has no details. It keeps Codex's ids apart from the ids the host sees. `codex/session-life.ts` holds the run under way and the archive, on top of `session-life.ts`.
- `codex/turn-gate.ts` alone decides whose an event is, once for each. Dispatch and reporting get an event that is the turn's own.
- `codex/turn-feed.ts` reads each notification once for all the turns on a client.
- `codex/stream.ts` types the events that Codex sends and `codex/stream-items.ts` the items in them. Code past them doesn't read raw JSON.
- `listeners.ts` tells a set of listeners something while any of them may leave or join. `timing.ts` has the clocks, and `startDeadline` for work that may take only so long.
- `jsonrpc-peer.ts` is the JSON-RPC conversation, and `jsonrpc-process.ts` the process behind it.
- `cli-options.ts` reads which binary and environment the two services run each CLI with.
- `exec-cli.ts` runs a CLI to completion, for a version or an update.
- `process.ts` starts and stops every CLI. `superviseChild` decides when one is over. Each way of running a CLI keeps the promises in `tests/process-end-contract.test.ts`.
- `concurrency.ts` works on many things at once within a limit, and `folders.ts` finds the home folder and a folder's real path.
- `ask-host.ts` asks a host's callback until it answers or the question no longer matters.
- `tool-calls.ts` notes which tool calls a turn has reported, so that each is reported once, for every provider.
- `backlog.ts` holds messages until it is known whose they are, and limits their number and size.
- `text-stream.ts` splits a CLI's output into lines and limits how long an unfinished one may get. Whoever reads messages from it passes `onTooLong`, which ends the conversation or the run.
- `models/` holds each provider's part of the model catalog. `model-catalog.ts` is the service.
- `updates/` holds each provider's update check and apply, and how each CLI is installed (`<provider>-install.ts`, `homebrew.ts`, `npm-global.ts`). `provider-updates.ts` is the service.

Every test file gets a home folder of its own from `tests/helpers/private-home.ts`, so that no test reaches the CLIs' real data.

A suite that moves the clock past file reads mocks `node:fs/promises` with `watchFiles()`, as `tests/helpers/file-work.ts` shows.

`tests/helpers/providers.ts` holds what the shared suites need of each provider. A new provider goes in there. What a suite expects of it stays in the suite.

`tests/*-transcript.test.ts` replay what a real CLI wrote, from `tests/fixtures/`. `tests/helpers/replay.ts` reads the files. Make a new one from what a live script recorded with `--record`: keep only the fields that the test is about, and make up the ids.

Tests are named after the provider and the file or behaviour they cover, such as `tests/agy-session-subagents.test.ts`.

The docs are `README.md`, one page per provider and topic in `docs/`, and `CHANGELOG.md`. Update them with the code. Claude's page is `claude-code.md`, because a case-insensitive disk would take a `claude.md` for agent instructions.

## Cross-platform CI

GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, test, and build on `ubuntu-latest`, `macos-latest`, and `windows-latest` across Node 20, 22 and 24. Follow these rules so tests written on macOS do not break on Windows:

- Wrap expected paths in `path.resolve(...)` whenever the code under test resolves `cwd` or a relative `executablePath`. On Windows, `resolve("/tmp/project")` evaluates to `"D:\\tmp\\project"`, not `"/tmp/project"`. `scripts/check-test-paths.mjs` enforces this for ACP `session/*`, `session.cwd` and relative `executablePath` assertions.
- Skip POSIX-only symlink or `PATH` resolution tests on Windows with `process.platform !== "win32"` (or `it.skipIf(process.platform === "win32")`), and add explicit Windows shim coverage separately.
- Pass an explicit `platform` parameter when testing OS-specific branches instead of assuming `process.platform === "darwin"`.
- Never use `new URL(...).pathname` with `path.join(...)` in Node scripts; use `fileURLToPath(new URL(...))` so Windows drive letters work.
- Check CI after pushing (`gh run list --limit 3`) to confirm all 9 OS/Node jobs pass.
