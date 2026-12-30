# Model catalogs

`createModelCatalogService` lists the models, efforts and service tiers that a host can offer its users.

```ts
import { createModelCatalogService } from "agent-cli-runner";

const models = createModelCatalogService({
  clis: { codex: { path: "/path/to/codex" } },
  defaultEffort: "high",
});
const catalog = await models.getCatalog("codex", "/path/to/project");
for (const model of catalog.models) {
  console.log(model.id, model.efforts.map((effort) => effort.id));
}

const choice = models.validateSelection(catalog, { model: "gpt-5.5", effort: "high" });
```

`getCatalog(provider, cwd)` reads the list from the CLI each time. It keeps no cache, and two calls at once each read their own.

Pass `{ signal }` as the last argument to stop a call. It then rejects with `AbortError`, even when a fallback is configured. For agy, OpenCode, Hermes and Grok it rejects once the throwaway session is cleaned up. A [reader of your own](#options) is not waited for. Other calls go on.

## Where a list comes from

| Provider | Read from | When reading fails |
| --- | --- | --- |
| Claude | The aliases and efforts in `claude --help`, with `opus`, `sonnet` and `haiku` where it leaves them out | `opus`, `sonnet`, `haiku` and the efforts from `low` to `max` |
| Codex | The app-server's `model/list` | `clis.codex.model` |
| agy | A throwaway session in a temp folder | `clis.agy.model` |
| OpenCode | A throwaway session in `cwd`, so that project models count | `clis.opencode.model` |
| Hermes | A throwaway session in a temp folder | `clis.hermes.model` |
| Grok | A throwaway session in a temp folder | `clis.grok.model` |

Claude never fails. For the others, the error is thrown when you configured no model.

The configured model of agy, OpenCode, Hermes or Grok also stands in for an empty list. Without one, an empty list is an error for OpenCode, Hermes and Grok. The agy catalog then holds only its `default` entry.

`clis.codex.model` is always in the Codex catalog, marked as the default.

The throwaway session is deleted afterwards, as far as the CLI allows. A cleanup that fails doesn't change the result. Grok saves nothing for it.

## Options

| Option | Meaning |
| --- | --- |
| `clis` | How to read each CLI, under its provider's name: `claude`, `codex`, `agy`, `opencode`, `hermes` or `grok`. |
| `clis.<provider>.path` | The binary. Default is the CLI's name on `PATH`, for a blank one too. |
| `clis.<provider>.env` | The environment the CLI is read in. Default is this process's. |
| `clis.<provider>.model` | Your configured model, used as described above. Claude takes none. |
| `clis.agy.appDataDir`, `clis.agy.geminiDir` | agy's data folders, to match your sessions. |
| `clis.hermes.profile` | The Hermes profile to list. |
| `configuredModelDescription` | The description of the configured model's entry. Default "Configured model". |
| `defaultEffort` | The effort your host sends when the user chose none. |

`clis` can be the same object that you give [`createProviderUpdateService`](updates.md#options).

The second argument of `createModelCatalogService` replaces the readers and the clock in tests. `listAgyModels`, `listOpencodeModels`, `listHermesModels` and `listGrokModels` get one object with `cwd`, `executablePath`, `signal` and the provider's own options. `listCodexModels` and `getClaudeCapabilities` get `(executablePath, cwd, env, signal)`. When the call is stopped, it rejects at once, whether or not your reader listens to `signal`. A reader that starts something has to stop it itself.

## Catalog entries

A catalog has `provider`, `source`, `fetchedAt`, `supportsCustomModel` and `models`. `source` tells a list from the CLI, such as `codex-app-server`, from a fallback, such as `codex-config` or `claude-fallback`. When a fallback stands in because the CLI could not be read, `discoveryError` says why.

| Field of a model | Meaning |
| --- | --- |
| `id` | The value to pass as `model`. |
| `label`, `description` | Text for a menu. |
| `efforts` | The efforts the model takes. |
| `effortsKnown` | `false` when the CLI didn't say which efforts the model takes. |
| `serviceTiers` | The service tiers the model offers. |
| `defaultEffort` | Your `defaultEffort` or the CLI's own, else `null`. |
| `isDefault` | Whether this is the default entry. |

Claude, agy, OpenCode, Hermes and Grok catalogs start with an entry whose id is `default`. It keeps the model the CLI chooses. A catalog that fell back to your configured model has only that entry.

Your `defaultEffort` is used only for models that offer it, where the CLI says which efforts a model takes.

- An empty `efforts` means the model has no effort setting, unless `effortsKnown` is `false`.
- OpenCode and Grok can refuse to switch to a model. That model is listed with `effortsKnown: false`.
- Hermes has one list of efforts for every model. Only its current model lists service tiers.

## Checking a choice

`validateSelection(catalog, { model, effort, serviceTier })` returns the choice, with `null` for anything unset. An `effort` of `undefined` becomes the model's default.

It throws when:

- the model isn't listed and `supportsCustomModel` is `false`
- the model doesn't take the effort, which includes a model without any efforts
- the model doesn't offer the service tier

Any effort passes when `effortsKnown` is `false`. Claude and Hermes accept models that aren't listed, and check the effort against the `default` entry. agy accepts a legacy id whose family is listed, such as `gemini-3.8-flash-high`. Without an `effort`, it gets the one its id names, or `null` when the family doesn't offer that.

## Listing models directly

| Function | Limit |
| --- | --- |
| `listAgyModels({ cwd, ...options })` | 60 s |
| `listOpencodeModels({ cwd, ...options })` | 60 s |
| `listHermesModels({ cwd, ...options })` | 120 s |
| `listGrokModels({ cwd, ...options })` | 60 s |

Each resolves to a list of `{ id, label, efforts, effortsKnown?, defaultEffort?, isCurrent, serviceTiers? }`. When the time runs out, it rejects with the provider's turn error and `code: "timeout"`.

All four take `cwd`, `executablePath`, `env`, `spawnFn` and `signal`. Only `cwd` is required. `executablePath` defaults to the CLI's name on `PATH`.

- `listAgyModels` also takes `geminiDir` and `appDataDir`.
- `listHermesModels` also takes `profile`.
- All but `listGrokModels` take `onDiagnostic`, which hears of cleanup that failed.

For Codex, `collectCodexModels(requestPage)` reads every page of `model/list` through a client you hold. It rejects when a page comes back twice, or after 50 pages. `parseClaudeCliHelp(help)` reads the aliases and efforts from Claude Code's help text.
