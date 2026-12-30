import { describe, expect, it, vi } from "vitest";
import { agyManifestUrl } from "../src/updates/agy-install.js";
import { classifyClaudeInstall, parseClaudeDoctor } from "../src/updates/claude-install.js";
import { createProviderUpdateService, type ProviderUpdateServiceDeps } from "../src/provider-updates.js";
import {
  result,
  commandKey,
  makeDeps,
  moved,
  claudeAt,
  claudeDoctor,
  commandsRun,
  codexDoctor,
} from "./helpers/provider-updates.js";

describe("provider update service", () => {
  it("uses SemVer prerelease ordering", async () => {
    const deps = makeDeps(
      {
        "claude --version": result("2.1.220-beta.1 (Claude Code)"),
        "claude doctor": claudeDoctor(),
      },
      {
        "https://downloads.claude.ai/claude-code-releases/latest": "2.1.220",
      },
    );

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.220-beta.1",
      latestVersion: "2.1.220",
    });
  });

  it("compares arbitrarily large numeric SemVer prerelease identifiers", async () => {
    const deps = makeDeps(
      {
        "claude --version": result("2.1.220-beta.9007199254740992 (Claude Code)"),
        "claude doctor": claudeDoctor(),
      },
      {
        "https://downloads.claude.ai/claude-code-releases/latest": "2.1.220-beta.9007199254740993",
      },
    );

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.220-beta.9007199254740992",
      latestVersion: "2.1.220-beta.9007199254740993",
    });
  });

  it("looks a CLI up by its own name when the host's path for it is blank", async () => {
    const deps = makeDeps({ "grok --version": result("grok 0.1.0") }, { "https://x.ai/cli/unified/latest": "0.1.0" });
    await expect(
      createProviderUpdateService({ clis: { grok: { path: "" } } }, deps).check("grok"),
    ).resolves.toMatchObject({ state: "current" });
  });

  it("returns not_installed when the version command is missing", async () => {
    const missing = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    const deps = makeDeps({
      "claude --version": missing,
    });

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "not_installed",
      installedVersion: null,
      latestVersion: null,
      reason: "cli_not_found",
    });
  });

  it.each([
    {
      name: "a command timeout",
      commands: {
        "claude --version": result("2.1.219 (Claude Code)"),
        "claude doctor": Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      },
      latest: {},
      reason: "check_failed",
    },
    {
      name: "malformed installed-version output",
      commands: {
        "claude --version": result("Claude Code development build"),
      },
      latest: {},
      reason: "version_unavailable",
    },
    {
      name: "an unavailable latest version",
      commands: {
        "claude --version": result("2.1.219 (Claude Code)"),
        "claude doctor": claudeDoctor(),
      },
      latest: {
        "https://downloads.claude.ai/claude-code-releases/latest": new Error("offline"),
      },
      reason: "version_unavailable",
    },
    {
      name: "older Codex doctor output without update metadata",
      commands: {
        "codex --version": result("codex-cli 0.100.0"),
        "codex doctor --json": result(JSON.stringify({ checks: {} })),
      },
      latest: {},
      reason: "version_unavailable",
    },
  ])("returns an unknown result for $name", async ({ commands, latest, reason }) => {
    const provider = Object.keys(commands)[0]?.startsWith("codex") ? "codex" : "claude";
    const deps = makeDeps(commands, latest);

    await expect(createProviderUpdateService({}, deps).check(provider)).resolves.toMatchObject({
      provider,
      state: "unknown",
      latestVersion: null,
      reason,
    });
  });

  it("treats an unsuccessful Grok version probe as a failed check", async () => {
    const deps = makeDeps({ "grok --version": result("grok 2.0.25", { exitCode: 1 }) });
    expect(await createProviderUpdateService({}, deps).check("grok")).toMatchObject({
      state: "unknown",
      reason: "check_failed",
    });
  });

  it("checks Grok against its one release feed and leaves updates to the host", async () => {
    const service = createProviderUpdateService(
      { clis: { grok: { path: "my-grok" } } },
      makeDeps(
        {
          "my-grok --version": result("grok 2.0.25"),
        },
        { "https://x.ai/cli/unified/latest": "2.0.26" },
      ),
    );
    expect(await service.check("grok")).toMatchObject({
      state: "update_available",
      latestVersion: "2.0.26",
      channel: null,
    });
    expect(await service.apply("grok")).toMatchObject({ ok: false, reason: "unsupported_installation" });
  });

  it("checks every provider independently when one fails", async () => {
    const deps = makeDeps({
      "claude --version": new Error("Claude probe failed"),
      "codex --version": result("codex-cli 0.145.0"),
      "codex doctor --json": codexDoctor("0.145.0"),
    });

    const statuses = await createProviderUpdateService({}, deps).checkAll();

    expect(statuses).toHaveLength(6);
    expect(statuses[0]).toMatchObject({
      provider: "claude",
      state: "unknown",
      reason: "check_failed",
    });
    expect(statuses[1]).toMatchObject({
      provider: "codex",
      state: "current",
    });
    expect(statuses[2]).toMatchObject({ provider: "agy", state: "unknown", reason: "check_failed" });
    expect(statuses[3]).toMatchObject({ provider: "opencode", state: "unknown", reason: "check_failed" });
    expect(statuses[4]).toMatchObject({ provider: "hermes", state: "unknown", reason: "check_failed" });
  });

  it("refuses to update a development build", async () => {
    const deps = makeDeps({ "claude doctor": claudeDoctor("development") });

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({
      ok: false,
      reason: "unsupported_installation",
    });
    expect(commandsRun(deps)).toEqual(["claude doctor"]);
  });

  it("preserves a nonzero installer exit without treating it as a refusal", async () => {
    const deps = makeDeps({
      "codex update": result("", { stderr: "network unreachable", exitCode: 1 }),
    });

    await expect(createProviderUpdateService({}, deps).apply("codex")).resolves.toEqual({
      provider: "codex",
      ok: false,
      exitCode: 1,
      output: "\nnetwork unreachable",
      error: null,
      reason: null,
    });
  });

  it("reports a missing CLI rather than a failed install", async () => {
    const deps = makeDeps({
      "codex update": Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
    });

    await expect(createProviderUpdateService({}, deps).apply("codex")).resolves.toMatchObject({
      ok: false,
      exitCode: null,
      reason: "cli_not_found",
      error: "codex was not found.",
    });
  });

  it("reports an installer killed by the timeout", async () => {
    const deps = makeDeps({
      "codex update": Object.assign(new Error("Command failed"), {
        killed: true,
        signal: "SIGTERM",
      }),
    });

    await expect(createProviderUpdateService({}, deps).apply("codex")).resolves.toMatchObject({
      ok: false,
      exitCode: null,
      reason: "timed_out",
      error: "codex update timed out after 10 minutes.",
    });
  });

  it("does not mistake a maxBuffer overflow for a timeout", async () => {
    const deps = makeDeps({
      "codex update": Object.assign(new Error("stdout maxBuffer length exceeded"), {
        killed: true,
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      }),
    });

    await expect(createProviderUpdateService({}, deps).apply("codex")).resolves.toMatchObject({
      ok: false,
      reason: null,
      error: "stdout maxBuffer length exceeded",
    });
  });

  it("keeps what a killed installer printed before it died", async () => {
    // The deadline alone explains nothing; the last lines are the diagnosis.
    const deps = makeDeps({
      "codex update": Object.assign(new Error("Command failed"), {
        killed: true,
        signal: "SIGTERM",
        stdout: "downloading 0.145.1... 47%",
        stderr: "warning: slow mirror",
      }),
    });

    await expect(createProviderUpdateService({}, deps).apply("codex")).resolves.toMatchObject({
      ok: false,
      reason: "timed_out",
      output: "downloading 0.145.1... 47%\nwarning: slow mirror",
    });
  });

  it("keeps the output an overflowing installer produced", async () => {
    const deps = makeDeps({
      "codex update": Object.assign(new Error("stdout maxBuffer length exceeded"), {
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
        killed: true,
        stdout: "installing...",
        stderr: "",
      }),
    });

    await expect(createProviderUpdateService({}, deps).apply("codex")).resolves.toMatchObject({
      ok: false,
      // The fixture is killed with a signal like a timeout is, so pinning the
      // reason is the point: this must not be blamed on the deadline.
      reason: null,
      output: "installing...",
    });
  });

  it("reports a missing CLI without inventing output", async () => {
    const deps = makeDeps({
      "codex update": Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
    });

    await expect(createProviderUpdateService({}, deps).apply("codex")).resolves.toMatchObject({
      ok: false,
      reason: "cli_not_found",
      output: "",
    });
  });

  it("honours configured executable paths when applying updates", async () => {
    const deps = makeDeps({
      ...moved("/opt/codex"),
      ...moved("custom-claude"),
      "/opt/codex update": result("done"),
      "custom-claude doctor": claudeDoctor("native"),
      "custom-claude update": result("done"),
    });
    const service = createProviderUpdateService(
      { clis: { claude: { path: "custom-claude" }, codex: { path: "/opt/codex" } } },
      deps,
    );

    await expect(service.apply("codex")).resolves.toMatchObject({ ok: true });
    await expect(service.apply("claude")).resolves.toMatchObject({ ok: true });
  });

  it.each(["claude", "codex", "agy", "opencode", "hermes", "grok"] as const)(
    "runs %s's commands in its own environment, and the others' in the shared one",
    async (provider) => {
      const deps = makeDeps({});
      await createProviderUpdateService(
        {
          env: { PATH: "/shared" },
          clis: { [provider]: { env: { PATH: "/own" } } },
        },
        deps,
      ).checkAll();

      const paths = new Map(
        vi.mocked(deps.runCommand!).mock.calls.map(([executable, , { env }]) => [executable, env.PATH]),
      );
      expect(paths.size).toBe(6);
      for (const [executable, path] of paths) expect(path).toBe(executable === provider ? "/own" : "/shared");
    },
  );

  it("strips provider nesting guards from the installer environment", async () => {
    const deps = makeDeps({ "codex update": result("done") });
    const service = createProviderUpdateService(
      {
        env: {
          PATH: "/usr/bin",
          CODEX_THREAD_ID: "parent-thread",
          CLAUDECODE: "1",
        },
      },
      deps,
    );

    await service.apply("codex");

    expect(deps.runCommand).toHaveBeenCalledWith("codex", ["update"], {
      timeoutMs: 600_000,
      keepsEnd: true,
      env: { PATH: "/usr/bin", CLAUDECODE: "1" },
    });
  });

  it("strips nesting guards in any case for a Windows service", async () => {
    const deps = { ...makeDeps({ "codex update": result("done") }), platform: "win32" as const };
    await createProviderUpdateService({ env: { Path: "C:\\bin", Codex_Thread_Id: "parent-thread" } }, deps).apply(
      "codex",
    );
    expect(deps.runCommand).toHaveBeenCalledWith("codex", ["update"], {
      timeoutMs: 600_000,
      keepsEnd: true,
      env: { Path: "C:\\bin" },
    });
  });

  it("uses five-second checks and strips provider nesting guards", async () => {
    const deps = makeDeps({
      "claude --version": result("2.1.219 (Claude Code)"),
      "claude doctor": claudeDoctor("package-manager", "latest", { packageManager: "mise" }),
      "codex --version": result("codex-cli 0.145.0"),
      "codex doctor --json": codexDoctor("0.145.0"),
    });
    const service = createProviderUpdateService(
      {
        env: {
          PATH: "/usr/bin",
          CLAUDECODE: "1",
          CLAUDE_CODE_ENTRYPOINT: "parent",
          CLAUDE_CODE_SESSION_ACCESS_TOKEN: "secret",
          CODEX_THREAD_ID: "parent-thread",
        },
      },
      deps,
    );

    await service.checkAll();

    expect(deps.runCommand).toHaveBeenCalledWith("claude", ["--version"], {
      timeoutMs: 5_000,
      env: {
        PATH: "/usr/bin",
        CODEX_THREAD_ID: "parent-thread",
      },
    });
    expect(deps.runCommand).toHaveBeenCalledWith("codex", ["--version"], {
      timeoutMs: 5_000,
      env: {
        PATH: "/usr/bin",
        CLAUDECODE: "1",
        CLAUDE_CODE_ENTRYPOINT: "parent",
        CLAUDE_CODE_SESSION_ACCESS_TOKEN: "secret",
      },
    });
  });

  it("treats numerically-equal prerelease identifiers with leading zeros as equal", async () => {
    const deps = makeDeps(
      {
        "claude --version": result("2.1.220-beta.01 (Claude Code)"),
        "claude doctor": claudeDoctor("native", "latest"),
      },
      {
        // beta.01 == beta.1, and the extra .5 identifier makes latest newer.
        "https://downloads.claude.ai/claude-code-releases/latest": "2.1.220-beta.1.5\n",
      },
    );

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.220-beta.01",
      latestVersion: "2.1.220-beta.1.5",
    });
  });

  it("treats a resolver that throws outright like one that rejects", async () => {
    const boom = () => {
      throw new Error("resolver exploded");
    };
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps({
        ...moved("codex"),
        "claude --version": result("2.1.219 (Claude Code)"),
        "claude doctor": claudeDoctor(),
        "codex update": result("done"),
      }),
      resolveClaudeInstall: boom,
      resolveCodexInstall: boom,
      resolveAgyInstall: boom,
    };
    const service = createProviderUpdateService({}, deps);

    await expect(service.check("claude")).resolves.toMatchObject({ state: "unknown", reason: "check_failed" });
    await expect(service.apply("claude")).resolves.toMatchObject({ ok: false, reason: "install_method_unknown" });
    await expect(service.apply("codex")).resolves.toMatchObject({ ok: true });
    await expect(service.apply("agy")).resolves.toMatchObject({ ok: false, reason: "install_method_unknown" });
  });

  it("runs agy and opencode --version concurrently with their latest-version fetches", async () => {
    const agyUrl = agyManifestUrl();
    if (agyUrl) {
      let agyFetchStarted = false;
      let releaseAgy!: () => void;
      const agyGate = new Promise<void>((resolve) => {
        releaseAgy = resolve;
      });
      const agyDeps: ProviderUpdateServiceDeps = {
        ...makeDeps({}),
        runCommand: vi.fn(async (_exe, args) => {
          expect(args).toEqual(["--version"]);
          await agyGate;
          return result("1.6.0");
        }),
        fetchText: vi.fn(async (url) => {
          agyFetchStarted = true;
          releaseAgy();
          expect(url).toBe(agyUrl);
          return JSON.stringify({
            version: "1.6.1",
            url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-123/darwin-arm/cli.tar.gz",
            sha512: "a".repeat(128),
          });
        }),
        resolveAgyInstall: vi.fn(async () => ({ kind: "native" as const })),
      };
      await expect(createProviderUpdateService({}, agyDeps).check("agy")).resolves.toMatchObject({
        state: "update_available",
        installedVersion: "1.6.0",
        latestVersion: "1.6.1",
      });
      expect(agyFetchStarted).toBe(true);
    }

    let ocFetchStarted = false;
    let releaseOc!: () => void;
    const ocGate = new Promise<void>((resolve) => {
      releaseOc = resolve;
    });
    const ocDeps: ProviderUpdateServiceDeps = {
      ...makeDeps({}),
      runCommand: vi.fn(async (_exe, args) => {
        expect(args).toEqual(["--version"]);
        await ocGate;
        return result("2.1.0");
      }),
      fetchText: vi.fn(async () => {
        ocFetchStarted = true;
        releaseOc();
        return JSON.stringify({ "dist-tags": { latest: "2.2.0" } });
      }),
      resolveOpencodeInstall: vi.fn(async () => ({ kind: "npm" as const })),
    };
    await expect(createProviderUpdateService({}, ocDeps).check("opencode")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.0",
      latestVersion: "2.2.0",
    });
    expect(ocFetchStarted).toBe(true);
  });

  it("returns terminal version results without waiting on a hanging release lookup", async () => {
    const never = new Promise<never>(() => {});
    const missing = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });

    const codexMissing: ProviderUpdateServiceDeps = {
      ...makeDeps({ "codex --version": missing }),
      fetchRedirect: vi.fn(() => never),
      resolveCodexInstall: vi.fn(async () => ({ kind: "standalone" as const })),
    };
    await expect(createProviderUpdateService({}, codexMissing).check("codex")).resolves.toMatchObject({
      state: "not_installed",
      reason: "cli_not_found",
    });

    const claudeStable: ProviderUpdateServiceDeps = {
      ...makeDeps({
        "claude --version": result("2.1.340 (Claude Code)"),
        "claude doctor": claudeDoctor("native", "stable"),
      }),
      fetchText: vi.fn((url) => (url.endsWith("/stable") ? Promise.resolve("2.1.345\n") : never)),
      resolveClaudeInstall: vi.fn(async (_exe, _env, doctorOutput) =>
        doctorOutput === null
          ? { kind: "unknown" as const, likelyNative: true as const }
          : classifyClaudeInstall(null, parseClaudeDoctor(doctorOutput)),
      ),
    };
    await expect(createProviderUpdateService({}, claudeStable).check("claude")).resolves.toMatchObject({
      state: "update_available",
      latestVersion: "2.1.345",
      channel: "stable",
    });
  });
});

describe("an update service configured by CLI", () => {
  it("runs each CLI with its own options, or else in the environment for all", async () => {
    const seen: Record<string, unknown> = {};
    const service = createProviderUpdateService(
      {
        env: { FROM: "all" },
        clis: { claude: { path: "/bin/claude" }, grok: { env: { FROM: "clis" } } },
      },
      {
        ...makeDeps({}),
        runCommand: async (executable, _args, { env }) => {
          seen[executable] = env.FROM;
          return result("1.0.0");
        },
      },
    );
    await Promise.all([service.check("claude"), service.check("grok"), service.check("agy")]);
    expect(seen).toEqual({ "/bin/claude": "all", grok: "clis", agy: "all" });
  });
});

describe("an update asked for again while it runs", () => {
  it("runs once and answers both, and a later one runs anew", async () => {
    const installers: Array<() => void> = [];
    const service = createProviderUpdateService(
      { env: {} },
      {
        runCommand: async (_executable, args) => {
          if (args[0] === "update")
            await new Promise<void>((finish) => {
              installers.push(finish);
            });
          return result("1.0.0");
        },
        fetchText: async () => JSON.stringify({ version: "1.0.0" }),
        resolveCodexInstall: async () => ({ kind: "npm" }),
      },
    );
    const both = [service.apply("codex"), service.apply("codex")];
    await vi.waitFor(() => expect(installers).toHaveLength(1));
    installers[0]!();
    const [first, second] = await Promise.all(both);
    expect(first).toMatchObject({ ok: true });
    expect(second).toEqual(first);
    expect(installers).toHaveLength(1);
    const later = service.apply("codex");
    await vi.waitFor(() => expect(installers).toHaveLength(2));
    installers[1]!();
    expect(await later).toMatchObject({ ok: true });
  });
});

describe("Homebrew updates run one at a time", () => {
  it("starts each brew run only after the one before it finishes", async () => {
    const events: string[] = [];
    const pending = new Map<string, () => void>();
    let version = 0;
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps({}),
      runCommand: vi.fn(async (executable: string, args: readonly string[]) => {
        const key = commandKey(executable, args);
        // Every update moves its CLI on.
        if (args[0] === "--version") return result(`1.0.${(version += 1)}`);
        events.push(`start ${key}`);
        await new Promise<void>((resolve) => pending.set(key, resolve));
        events.push(`end ${key}`);
        return result("done");
      }),
      resolveClaudeInstall: claudeAt("/opt/homebrew/Caskroom/claude-code/2.1.320/claude"),
      resolveCodexInstall: vi.fn(async () => ({
        kind: "homebrew" as const,
        cask: "codex",
        brew: "/opt/homebrew/bin/brew",
      })),
      resolveAgyInstall: vi.fn(async () => ({
        kind: "homebrew" as const,
        cask: "antigravity-cli",
        brew: "/opt/homebrew/bin/brew",
      })),
    };
    const service = createProviderUpdateService({}, deps);

    const runs = Promise.all([service.apply("claude"), service.apply("codex"), service.apply("agy")]);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    for (let step = 0; step < 3; step += 1) {
      await settle();
      // Exactly one run is in flight at every step: the next waits for it.
      expect(pending.size).toBe(1);
      const [key, finish] = [...pending.entries()][0]!;
      pending.delete(key);
      finish();
    }
    const results = await runs;

    expect(results.every((outcome) => outcome.ok)).toBe(true);
    expect(events.map((event) => event.split(" ")[0])).toEqual(["start", "end", "start", "end", "start", "end"]);
    expect(new Set(events.map((event) => event.replace(/^(start|end) /, "")))).toEqual(
      new Set([
        "/opt/homebrew/bin/brew upgrade --cask claude-code",
        "/opt/homebrew/bin/brew upgrade --cask codex",
        "/opt/homebrew/bin/brew upgrade --cask antigravity-cli",
      ]),
    );
  });

  it("lets no other upgrade in between reading OpenCode's version from brew and upgrading to it", async () => {
    const cask = (name: string) => `/opt/homebrew/bin/brew upgrade --cask ${name}`;
    const info = "/opt/homebrew/bin/brew info --json=v2 opencode";
    const upgrade = "/opt/homebrew/bin/brew upgrade opencode";
    const started: string[] = [];
    const versions = ["2.4.0", "2.4.1"];
    let others = 0;
    let finishCodex!: () => void;
    const codexDone = new Promise<void>((resolve) => {
      finishCodex = resolve;
    });
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps({}),
      runCommand: vi.fn(async (executable: string, args: readonly string[]) => {
        const key = commandKey(executable, args);
        if (key === "opencode --version") return result(versions.shift()!);
        if (args[0] === "--version") return result(`1.0.${(others += 1)}`);
        started.push(key);
        if (key === cask("codex")) await codexDone;
        return result(JSON.stringify({ formulae: [{ versions: { stable: "2.4.1" } }] }));
      }),
      resolveCodexInstall: vi.fn(async () => ({
        kind: "homebrew" as const,
        cask: "codex",
        brew: "/opt/homebrew/bin/brew",
      })),
      resolveAgyInstall: vi.fn(async () => ({
        kind: "homebrew" as const,
        cask: "antigravity-cli",
        brew: "/opt/homebrew/bin/brew",
      })),
      resolveOpencodeInstall: vi.fn(async () => ({
        kind: "homebrew" as const,
        formula: "opencode",
        brew: "/opt/homebrew/bin/brew",
      })),
    };
    const service = createProviderUpdateService({}, deps);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    const codex = service.apply("codex");
    const opencode = service.apply("opencode");
    await settle();
    const agy = service.apply("agy");
    await settle();
    expect(started).toEqual([cask("codex")]);
    finishCodex();
    const outcomes = await Promise.all([codex, opencode, agy]);

    expect(outcomes.every((outcome) => outcome.ok)).toBe(true);
    expect(started).toEqual([cask("codex"), info, upgrade, cask("antigravity-cli")]);
  });
});
