/** What every provider's update check and apply promise, however its CLI was installed. */
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createProviderUpdateService,
  type ProviderUpdateCommandResult,
  type ProviderUpdateProvider,
  type ProviderUpdateServiceDeps,
} from "../src/provider-updates.js";
import { PROVIDER_CAPABILITIES } from "../src/providers.js";
import { agyManifestUrl, type AgyInstall } from "../src/updates/agy-install.js";
import type { ClaudeInstall } from "../src/updates/claude-install.js";
import type { CodexInstall } from "../src/updates/codex-install.js";
import type { HermesInstall } from "../src/updates/hermes-install.js";
import type { OpencodeInstall } from "../src/updates/opencode-install.js";
import { claudeDoctor, commandKey, makeDeps, result } from "./helpers/provider-updates.js";

const providers = Object.keys(PROVIDER_CAPABILITIES) as ProviderUpdateProvider[];
const missing = () => Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });

const BREW = "/opt/homebrew/bin/brew";

describe.each(providers)("%s that is not installed", (provider) => {
  it.each(["darwin", "linux", "win32"] as const)(
    "is cli_not_found to a check and to an apply on %s",
    async (platform) => {
      const service = createProviderUpdateService(
        { clis: { [provider]: { path: resolve("/no/such/folder", provider) } }, env: {} },
        {
          platform,
          runCommand: async () => {
            throw missing();
          },
          fetchText: async () => {
            throw new Error("offline");
          },
          fetchRedirect: async () => null,
        },
      );
      expect(await service.apply(provider)).toMatchObject({ ok: false, exitCode: null, reason: "cli_not_found" });
      expect(await service.check(provider)).toMatchObject({
        state: "not_installed",
        reason: "cli_not_found",
        canApply: false,
      });
    },
  );

  it("is started once by an apply, and never given its updater to run", async () => {
    const ran: string[] = [];
    let starts = 0;
    const service = createProviderUpdateService(
      { env: {} },
      {
        platform: "darwin",
        runCommand: async (executable, args) => {
          ran.push(args.join(" "));
          if (executable === provider) starts += 1;
          throw missing();
        },
        fetchText: async () => {
          throw new Error("offline");
        },
        fetchRedirect: async () => null,
      },
    );
    await service.apply(provider);
    expect(ran.filter((args) => /\b(update|upgrade)\b/.test(args))).toEqual([]);
    expect(starts).toBe(1);
  });

  it("leaves no lookup of the latest version running", async () => {
    let running = 0;
    const lookUp = (_url: string, { signal }: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        running += 1;
        signal?.addEventListener("abort", () => {
          running -= 1;
          reject(new Error("given up"));
        });
      });
    // Placed by hand, since a CLI that isn't there can't be: only a placed one has its latest version looked up.
    const service = createProviderUpdateService(
      { env: {} },
      {
        platform: "darwin",
        runCommand: async () => {
          throw missing();
        },
        fetchText: lookUp,
        fetchRedirect: lookUp,
        resolveClaudeInstall: async () => ({ kind: "homebrew", cask: "claude-code", brew: BREW, channel: "stable" }),
        resolveCodexInstall: async () => ({ kind: "npm" }),
        resolveAgyInstall: async () => ({ kind: "native" }),
        resolveOpencodeInstall: async () => ({ kind: "npm" }),
      },
    );
    await service.check(provider);
    expect(running).toBe(0);
  });
});

const OLD = "2.1.0";
const NEW = "2.3.0";

/** One install as this machine shows it. */
interface Installed {
  provider: ProviderUpdateProvider;
  canApply: boolean;
  /** The commands it answers, besides its version and its updater. */
  commands?: Record<string, ProviderUpdateCommandResult | Error>;
  /** What each URL answers. The rest are offline. */
  latest?: Record<string, string>;
  deps?: Partial<ProviderUpdateServiceDeps>;
  /** What the CLI says for its version before the update, instead of the old one. */
  version?: ProviderUpdateCommandResult;
}

/** An installer is the only thing that gets ten minutes. */
const INSTALLER_MS = 600_000;

function serviceFor({ commands = {}, latest = {}, deps = {}, version }: Installed) {
  let installerRan = false;
  const others = makeDeps(commands, latest).runCommand!;
  const runCommand = vi.fn<NonNullable<ProviderUpdateServiceDeps["runCommand"]>>(async (executable, args, options) => {
    if (options.timeoutMs === INSTALLER_MS) {
      installerRan = true;
      return result("done");
    }
    if (args.at(-1) === "--version" && !(commandKey(executable, args) in commands)) {
      return installerRan ? result(NEW) : (version ?? result(OLD));
    }
    return others(executable, args, options);
  });
  const service = createProviderUpdateService(
    { env: {} },
    {
      ...makeDeps({}, latest),
      platform: "darwin",
      fetchRedirect: async () => null,
      ...deps,
      runCommand,
    },
  );
  return { service, installerRan: () => installerRan };
}

const claude = (install: ClaudeInstall, canApply: boolean): Installed => ({
  provider: "claude",
  canApply,
  commands: { "claude doctor": claudeDoctor() },
  deps: { resolveClaudeInstall: async () => install },
});
const claudeInstalls: Record<ClaudeInstall["kind"], Installed> = {
  native: claude({ kind: "native", channel: "latest" }, true),
  npm: claude({ kind: "npm", channel: null }, true),
  homebrew: claude({ kind: "homebrew", cask: "claude-code", brew: BREW, channel: "stable" }, true),
  other: claude({ kind: "other", manager: "pnpm" }, false),
  unknown: claude({ kind: "unknown" }, false),
};

const codex = (install: CodexInstall, canApply: boolean, updateAction?: string): Installed => ({
  provider: "codex",
  canApply,
  deps: { resolveCodexInstall: async () => install },
  commands: updateAction
    ? {
        "codex doctor --json": result(
          JSON.stringify({
            checks: { "updates.status": { details: { "latest version": NEW, "update action": updateAction } } },
          }),
        ),
      }
    : {},
});
const codexInstalls: Record<CodexInstall["kind"], Installed> = {
  homebrew: codex({ kind: "homebrew", cask: "codex", brew: BREW }, true),
  standalone: codex({ kind: "standalone" }, true),
  npm: codex({ kind: "npm" }, true),
  bun: codex({ kind: "bun" }, true),
  pnpm: codex({ kind: "pnpm" }, true),
  other: codex({ kind: "other" }, true, "npm install -g @openai/codex"),
};

const agy = (install: AgyInstall, canApply: boolean): Installed => ({
  provider: "agy",
  canApply,
  deps: { resolveAgyInstall: async () => install },
});
const agyInstalls: Record<AgyInstall["kind"], Installed> = {
  native: agy({ kind: "native" }, true),
  homebrew: agy({ kind: "homebrew", cask: "antigravity-cli", brew: BREW }, true),
  unknown: agy({ kind: "unknown" }, false),
};

const registryUrl = "https://registry.npmjs.org/@opencode/cli";
const formulaUrl = "https://formulae.brew.sh/api/formula/opencode.json";
const registry = JSON.stringify({ "dist-tags": { latest: NEW } });
const opencode = (
  install: OpencodeInstall,
  canApply: boolean,
  latest: Record<string, string> = { [registryUrl]: registry },
): Installed => ({
  provider: "opencode",
  canApply,
  latest,
  deps: { resolveOpencodeInstall: async () => install },
});
/** A Homebrew whose formula is at `stable`, as its API and its own metadata both say. */
const opencodeFormula = (stable: string, canApply: boolean): Installed => ({
  ...opencode({ kind: "homebrew", formula: "opencode", brew: BREW }, canApply, {
    [formulaUrl]: JSON.stringify({ versions: { stable } }),
  }),
  commands: { [`${BREW} info --json=v2 opencode`]: result(JSON.stringify({ formulae: [{ versions: { stable } }] })) },
});
const opencodeInstalls: Record<OpencodeInstall["kind"], Installed> = {
  homebrew: opencodeFormula(NEW, true),
  curl: opencode({ kind: "curl" }, true),
  npm: opencode({ kind: "npm" }, true),
  pnpm: opencode({ kind: "pnpm" }, true),
  bun: opencode({ kind: "bun" }, true),
  yarn: opencode({ kind: "yarn" }, true),
  unknown: opencode({ kind: "unknown" }, false),
};

const hermes = (
  method: string,
  canApply: boolean,
  answer = result(`→ Selected release available: stable v${NEW} (abc)`),
): Installed => ({
  provider: "hermes",
  canApply,
  commands: {
    "hermes --version": result(`Hermes Agent v${OLD}\nInstall method: ${method}\n`),
    "hermes update --check": answer,
  },
});
const hermesInstalls: Record<HermesInstall["kind"], Installed> = {
  git: hermes("git", true),
  managed: hermes("docker", false),
  unknown: hermes("carrier-pigeon", false),
};

const unreadable = result("Segmentation fault");
/** What an install's kind alone doesn't settle. */
const others: Record<string, Installed> = {
  "claude, whose doctor fails": { ...claudeInstalls.unknown, commands: { "claude doctor": new Error("boom") } },
  "a native claude that can't say its version": { ...claudeInstalls.native, version: unreadable },
  "a claude of another manager that can't say its version": { ...claudeInstalls.other, version: unreadable },
  "a codex its own doctor can't place": codex({ kind: "other" }, false, "manual or unknown"),
  "a codex whose doctor fails": codex({ kind: "other" }, true),
  "a codex that can't say its version": { ...codexInstalls.npm, version: unreadable },
  "an unplaced codex that can't say its version": {
    ...codex({ kind: "other" }, false, "manual or unknown"),
    version: unreadable,
  },
  "an agy that can't say its version": { ...agyInstalls.native, version: unreadable },
  "an agy on Windows": {
    ...agyInstalls.unknown,
    latest: {
      [agyManifestUrl("win32")!]: JSON.stringify({
        version: NEW,
        url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${NEW}-1/cli.zip`,
        sha512: "a".repeat(128),
      }),
    },
    deps: { ...agyInstalls.unknown.deps, platform: "win32" },
  },
  "an opencode 1.x": { ...opencodeInstalls.npm, version: result("1.19.6"), canApply: false },
  "an opencode that can't say its version": { ...opencodeInstalls.npm, version: unreadable, canApply: false },
  "an opencode already at the newest release": { ...opencodeInstalls.npm, version: result(NEW) },
  "an opencode while the registry is offline": opencode({ kind: "npm" }, false, {}),
  "an opencode whose formula has left 2.x": opencodeFormula("3.0.0", false),
  "a hermes with nothing to update to": hermes("git", true, result("✓ Already up to date.")),
  "a hermes past its channel's release": hermes(
    "git",
    false,
    result(`→ This checkout is newer than the selected release: stable v${NEW} (abc).`),
  ),
  "a hermes that leaves updates to its manager": hermes("git", false, result("managed", { exitCode: 2 })),
  "a hermes whose update check says nothing known": hermes("git", false, result("something new")),
  "a hermes whose update check fails": hermes("git", false, result("", { exitCode: 1 })),
  "a hermes that can't say its version": {
    ...hermesInstalls.git,
    commands: { ...hermesInstalls.git.commands, "hermes acp --version": unreadable },
  },
  "a grok": { provider: "grok", canApply: false, latest: { "https://x.ai/cli/unified/latest": NEW } },
};

const kinds = Object.entries({
  claude: claudeInstalls,
  codex: codexInstalls,
  agy: agyInstalls,
  opencode: opencodeInstalls,
  hermes: hermesInstalls,
}).flatMap(([provider, installs]) =>
  Object.entries(installs).map(([kind, installed]): [string, Installed] => [`${provider}, ${kind}`, installed]),
);

describe("canApply", () => {
  it.each([...kinds, ...Object.entries(others)])("says of %s what apply then does", async (_name, installed) => {
    const checking = serviceFor(installed);
    const { canApply } = await checking.service.check(installed.provider);
    expect(checking.installerRan()).toBe(false);

    const applying = serviceFor(installed);
    const outcome = await applying.service.apply(installed.provider);
    // Whether the installer then succeeded is another matter.
    expect({ canApply, didSomething: applying.installerRan() || outcome.ok }).toEqual({
      canApply: installed.canApply,
      didSomething: installed.canApply,
    });
  });
});
