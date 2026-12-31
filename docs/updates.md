# Update checks

`createProviderUpdateService` checks whether a newer version of each CLI is out, and can install it.

```ts
import { createProviderUpdateService } from "agent-cli-runner";

const updates = createProviderUpdateService({ clis: { claude: { path: "/path/to/claude" } } });
const claude = await updates.check("claude");
if (claude.state === "update_available" && claude.canApply) {
  const result = await updates.apply("claude");
  console.log(result.ok, result.output);
}
const all = await updates.checkAll();
```

`checkAll()` checks all six CLIs at the same time.

## Options

| Option | Meaning |
| --- | --- |
| `clis` | How to run each CLI, under its provider's name: `claude`, `codex`, `agy`, `opencode`, `hermes` or `grok`. |
| `clis.<provider>.path` | The binary. Default is the CLI's name on `PATH`, also when the path is blank. |
| `clis.<provider>.env` | The environment for this CLI's commands, instead of `env`. |
| `env` | The environment for every command. Default is this process's. |

The runner removes the same variables from the environment as it does for a run. The second argument of `createProviderUpdateService` replaces commands, network requests, install detection and the platform in tests.

## What a check reports

| Field | Meaning |
| --- | --- |
| `state` | `current`, `update_available`, `not_installed` or `unknown`. |
| `canApply` | Whether `apply` would do anything for this install. |
| `installedVersion`, `latestVersion` | The versions, or `null`. |
| `channel` | `stable` or `latest` when a Claude Code install follows that channel, and `stable` for a Hermes checkout on its stable channel. `null` otherwise. |
| `checkedAt` | When the check started, as an ISO time. |
| `reason` | Why the state is `not_installed` or `unknown`, else `null`. |

| `reason` | Meaning |
| --- | --- |
| `cli_not_found` | The binary isn't there. |
| `unsupported_installation` | This service can't update that kind of install. |
| `version_unavailable` | The latest or installed version couldn't be read. |
| `check_failed` | A command failed. |

A check reports failures of commands, parsing and the network as a status. It never installs anything, and it caches nothing.

Commands and network requests get 5 seconds each. `codex doctor --json` gets 30 seconds, because it checks the whole installation. `brew info` gets 30 seconds too, and so does `hermes update --check`, which waits for GitHub. agy's release manifest gets 10 seconds.

### Whether `apply` can help

A check can find a newer version for an install that `apply` refuses. Show an update button only when `canApply` is `true` too.

`canApply` is `true` when `apply` would run an updater, or would find that there is nothing to install. The updater itself can still fail.

| Provider | `canApply` is `false` when |
| --- | --- |
| Every provider | the CLI isn't installed |
| Claude Code | another package manager owns it, it is a development build, or neither its path nor doctor tells how it was installed |
| Codex | Codex's doctor gives its update action as `manual or unknown` |
| Antigravity | the install isn't recognised, which is every install on Windows |
| OpenCode | the install isn't recognised, it isn't 2.x, its version can't be read, the npm registry can't be read, or its Homebrew formula has left 2.x |
| Hermes Agent | a package manager updates it, the checkout is newer than its channel's release, or Hermes's own answers can't be read |
| Grok Build | always |

For OpenCode from Homebrew, `apply` goes by the metadata on this machine. A check doesn't read that, so `apply` can still refuse when it differs from Homebrew's API or can't be read.

## What an update reports

`apply(provider)` runs the CLI's own updater, or Homebrew. It never throws. An updater that runs past 10 minutes is stopped with `timed_out`. What it had started itself may go on for a while on macOS and Linux, so look before you start another. For a CLI that isn't installed, it answers `cli_not_found` whatever the provider.

| Field | Meaning |
| --- | --- |
| `ok` | Whether the update succeeded, or there was nothing to install. |
| `exitCode` | The updater's exit code, or `null` when no updater ran to its end. A check that `apply` makes first never sets it. |
| `output` | What the commands printed. Of more than a million characters, the last million of each stream. |
| `error` | Why the update was refused or failed, or which version is still there. `null` when the updater itself failed, since `output` says why. |
| `reason` | `cli_not_found`, `unsupported_installation`, `install_method_unknown`, `timed_out` or `null`. |

Calling `apply` again for a CLI whose update is still running starts no second updater. Both calls get the same result. This holds within one service, so keep one for the whole host.

An updater gets 10 minutes. It counts as finished once it exits, even when something it started is still running. Homebrew updates from one service go one at a time, because two at once compete for Homebrew's lock. Each install is upgraded with the `brew` of its own prefix, not the first one on `PATH`.

### When the version did not change

An updater can exit with 0 and leave the old version in place. After each update that exits with 0, the service reads the version again.

- OpenCode must report the version it was asked to install, and Hermes the release it was moving to or a later one.
- Claude Code, Codex and Antigravity choose their own target. The update counts when the version changed. When it did not, the service runs the provider's check, and the update fails if the check finds a newer version. It succeeds if the check finds none, or can't tell.
- An update also fails when the CLI can't report its version afterwards.

A host then sees `ok: false` with `exitCode: 0`, and `error` names the version that is still there. For example, "Claude Code still reports 2.1.219 after updating to 2.1.220."

An updater may also keep the new version aside until the CLI starts next. The check starts the CLI a second time, so a version that takes effect on the first start counts. One that takes longer shows as this failure. Run `check` again later before you tell the user to update by hand.

A Homebrew install can fail this way when the metadata on this machine is older than Homebrew's API. Run `brew update` and try again.

## Claude Code

| Install | Recognised by | Latest version from | `apply` runs |
| --- | --- | --- | --- |
| Native | `Running: native` in `claude doctor` | `downloads.claude.ai` | `claude update` |
| npm, global or local | `Running: npm-global` or `npm-local` | the npm registry | `claude update` |
| Homebrew | a path under `Caskroom/claude-code` or `Caskroom/claude-code@latest` | Homebrew's cask API | `brew upgrade --cask` |
| Anything else | bun, pnpm or yarn folders, another cask, or `Running: package-manager` or `development` | none | nothing |

The last row checks as `unknown` with `unsupported_installation`. `apply` refuses it and names the manager.

The channel is the `Auto-update channel` that doctor reports. A Homebrew install follows its cask instead. `claude-code` is `stable` and `claude-code@latest` is `latest`.

The path counts before doctor's report. When the path alone names Homebrew, bun, pnpm or yarn, neither the check nor `apply` runs doctor. Claude Code calls a bun, pnpm or yarn install `npm-global`, and `claude update` would then run npm and leave that copy as it was.

Older versions of doctor print no `Running:` line. The service then reads `Config install method`. When neither the path nor doctor tells, the check reports `check_failed`. `apply` refuses with `install_method_unknown`, or reports why doctor could not run.

## Codex

| Install | Recognised by | Latest version from | `apply` runs |
| --- | --- | --- | --- |
| Homebrew | a path under `Caskroom/codex` | Homebrew's cask API | `brew upgrade --cask codex` |
| Standalone installer | a path under `$CODEX_HOME/packages/standalone/releases/` | the latest release on GitHub | `codex update` |
| npm, bun or pnpm, global | a path in the [manager's global folder](#global-npm-installs) | the npm registry | `codex update` |
| Anything else, and every install on Windows | none of the above | `codex doctor --json` | `codex update` |

`codex update` runs npm, bun, pnpm or the standalone installer itself.

The service reads doctor's JSON even when doctor exits with an error, because unrelated problems cause that. When doctor gives the update action as `manual or unknown`, the check reports `unsupported_installation` and `apply` refuses with it. An older Codex without update details reports `version_unavailable`. Doctor may itself ask npm on an npm install.

## Antigravity

| Install | Recognised by | Latest version from | `apply` runs |
| --- | --- | --- | --- |
| Official installer | the path `~/.local/bin/agy` | agy's auto-updater manifest | `agy update` |
| Homebrew | a path under `Caskroom/antigravity-cli` | Homebrew's cask API | `brew upgrade --cask antigravity-cli` |
| Anything else | none of the above | none | nothing |

The last row checks as `unknown` with `unsupported_installation`, and `apply` refuses it with `install_method_unknown`. On Windows the service can't recognise any install. The check still compares the version with the manifest there, but `apply` refuses and `canApply` is `false`.

The manifest counts only when it points at Google's release bucket.

A Homebrew install of Claude Code, Codex or agy is never offered a version that its cask doesn't have yet.

## OpenCode

| Install | Recognised by | Latest version from | `apply` runs |
| --- | --- | --- | --- |
| npm, pnpm, bun or yarn, global | a path in the [manager's global folder](#global-npm-installs) | the npm registry | `opencode upgrade <version> --method <manager>` |
| curl installer | the path `~/.opencode/bin/opencode` | the npm registry | `opencode upgrade <version> --method curl` |
| Homebrew | a path under `Cellar/opencode` | Homebrew's formula API | `brew upgrade opencode` |

Only OpenCode 2.x is checked or updated. OpenCode 1.x and any other install check as `unknown` with `unsupported_installation`. `apply` refuses 1.x with that reason, and an unrecognised install with `install_method_unknown`. A copy in a project's own `node_modules` is not recognised. On Windows, only global npm and bun installs are.

From the npm registry, the service takes the `latest` tag while it is 2.x, else the newest stable 2.x version. It pins the upgrade to that version, because another major would convert OpenCode's database again. It leaves an install at or past that version alone.

For Homebrew, it sets `HOMEBREW_NO_AUTO_UPDATE=1` for `brew info` and `brew upgrade`, and no other Homebrew update runs between the two. It refuses unless `brew info` says that it would install 2.x. When the install is at or past that version, there is nothing to install. `brew info` reads the metadata on this machine, so `apply` can find nothing to install while `check` reports an update. Run `brew update` first in that case.

When `opencode --version` can't be read, `apply` runs no upgrade and `output` has what OpenCode printed.

After an upgrade, `opencode --version` must report [the expected version](#when-the-version-did-not-change).

## Global npm installs

For OpenCode and Codex, the service must know that a copy is the global one. The updater would otherwise change another copy.

- For npm, it runs `npm root -g` with the `npm` on the CLI's `PATH`.
- On Windows, `%APPDATA%\npm` counts without asking npm.
- For pnpm and yarn, it runs `pnpm root -g` or `yarn global dir` in the same way. It asks only when the path contains the name of that manager's global folder, such as `pnpm/global`.
- bun has no such command. The service looks in the folder that `BUN_INSTALL_GLOBAL_DIR`, `BUN_INSTALL` or `XDG_CACHE_HOME` leads to in the CLI's environment, or else in `~/.bun/install/global`. It doesn't see a folder set in `bunfig.toml`.
- On Windows, bun's commands are in the folder that `BUN_INSTALL_BIN`, `BUN_INSTALL` or `XDG_CACHE_HOME` leads to, or else in `~/.bun/bin`.

The package in that folder must be the copy that runs. The service follows links, because pnpm links to its store. A project inside a manager's global folder doesn't count, and neither does a copy inside a global package, even one of the same name.

When a manager can't be run or its folder has another copy, the install counts as unrecognised. So does an install by pnpm 11, which keeps each global package in a folder of its own.

## Hermes Agent

| Install | Recognised by | Latest version from | `apply` runs |
| --- | --- | --- | --- |
| Git checkout | `Install method: git` in `hermes --version` | `hermes update --check` | `hermes update --yes` |
| Docker, Nix, NixOS, Home Manager, apt or Termux | another `Install method` | none | nothing |

The second row checks as `unknown` with `unsupported_installation`. `apply` refuses it and names the way to update. For Termux that is `pkg upgrade hermes-agent`, and for apt `apt upgrade hermes-agent`.

Hermes picks its own target through its update channel, and may stay where it is while a release predates the gateway it uses. The service reports that decision.

A checkout newer than its channel's release checks as `current`. `apply` refuses it with `unsupported_installation`, because `hermes update` would move it back.

After an update, the service checks that Hermes has [reached the target](#when-the-version-did-not-change). A channel that names no version has reached it when `hermes update --check` finds nothing more. `hermes update` restarts the gateway, which ends running turns with code `turn_outcome_unknown`.

## Grok Build

The check compares `grok --version` with `x.ai/cli/unified/latest`. `apply` always refuses with `unsupported_installation`, so `canApply` is `false`. Update Grok through its installer.
