import { describe, expect, it, vi } from "vitest";
import { classifyClaudeInstall, parseClaudeDoctor } from "../src/updates/claude-install.js";
import { createProviderUpdateService, type ProviderUpdateServiceDeps } from "../src/provider-updates.js";
import { NOW, result, makeDeps, moved, claudeAt, claudeDoctor, commandsRun } from "./helpers/provider-updates.js";

describe("Claude updates", () => {
  it("reports native Claude as current on its configured stable channel", async () => {
    const deps = makeDeps(
      {
        "custom-claude --version": result("2.1.212 (Claude Code)"),
        "custom-claude doctor": claudeDoctor("native", "stable"),
      },
      {
        "https://downloads.claude.ai/claude-code-releases/stable": "2.1.212\n",
      },
    );
    const service = createProviderUpdateService({ clis: { claude: { path: "custom-claude" } } }, deps);

    await expect(service.check("claude")).resolves.toEqual({
      provider: "claude",
      state: "current",
      canApply: true,
      installedVersion: "2.1.212",
      latestVersion: "2.1.212",
      channel: "stable",
      checkedAt: NOW.toISOString(),
      reason: null,
    });
    expect(deps.fetchText).toHaveBeenCalledWith("https://downloads.claude.ai/claude-code-releases/stable", {
      timeoutMs: 5_000,
    });
  });

  it("reports a native Claude update from the latest channel", async () => {
    const deps = makeDeps(
      {
        "claude --version": result("2.1.219 (Claude Code)"),
        "claude doctor": claudeDoctor("native", "latest"),
      },
      {
        "https://downloads.claude.ai/claude-code-releases/latest": "2.1.220",
      },
    );

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.219",
      latestVersion: "2.1.220",
      channel: "latest",
      reason: null,
    });
  });

  it("does not compare a Claude another package manager owns with any channel", async () => {
    const deps = makeDeps({
      "claude --version": result("2.1.219 (Claude Code)"),
      "claude doctor": claudeDoctor("package-manager", "latest", { packageManager: "winget" }),
    });

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "unknown",
      installedVersion: "2.1.219",
      latestVersion: null,
      channel: null,
      reason: "unsupported_installation",
    });
    expect(deps.fetchText).not.toHaveBeenCalled();
  });

  it("applies a Claude update only after doctor confirms a native install", async () => {
    const deps = makeDeps({
      ...moved("claude"),
      "claude doctor": claudeDoctor("native", "latest"),
      "claude update": result("Updated to 2.1.220"),
    });

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({
      ok: true,
      exitCode: 0,
      reason: null,
    });
    expect(deps.runCommand).toHaveBeenCalledWith("claude", ["doctor"], {
      timeoutMs: 5_000,
      env: expect.anything(),
    });
  });

  it.each(["winget", "apk", "mise", "asdf"])(
    "refuses to run any installer for a Claude install %s owns",
    async (manager) => {
      const deps = makeDeps({
        "claude doctor": claudeDoctor("package-manager", "stable", { packageManager: manager }),
      });

      const refused = await createProviderUpdateService({}, deps).apply("claude");
      expect(refused).toMatchObject({
        provider: "claude",
        ok: false,
        exitCode: null,
        reason: "unsupported_installation",
      });
      // Naming the manager is the whole point: it tells the user where to go.
      expect(refused.error).toContain(manager);
      expect(commandsRun(deps)).toEqual(["claude doctor"]);
    },
  );

  it("refuses without claiming a package manager when doctor cannot be parsed", async () => {
    const deps = makeDeps({ "claude doctor": result("Claude Code doctor") });

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({
      ok: false,
      reason: "install_method_unknown",
      error: "Could not read how Claude Code was installed, so the updater was not run.",
    });
    expect(deps.runCommand).not.toHaveBeenCalledWith("claude", ["update"], expect.anything());
  });

  it("won't go by a Claude doctor that failed, whatever install it names", async () => {
    const native = claudeDoctor("native", "latest");
    const deps = makeDeps(
      {
        "claude --version": result("2.1.219 (Claude Code)"),
        "claude doctor": { ...native, exitCode: 1 },
        "claude update": result("Updated to 2.1.220"),
      },
      { "https://downloads.claude.ai/claude-code-releases/latest": "2.1.220" },
    );
    const service = createProviderUpdateService({}, deps);

    await expect(service.check("claude")).resolves.toMatchObject({
      state: "unknown",
      reason: "check_failed",
      installedVersion: "2.1.219",
    });
    await expect(service.apply("claude")).resolves.toMatchObject({
      ok: false,
      reason: "install_method_unknown",
      output: native.stdout,
    });
    expect(commandsRun(deps)).not.toContain("claude update");
  });

  it("reports the doctor probe's own deadline, not the installer's", async () => {
    const deps = makeDeps({
      "claude doctor": Object.assign(new Error("Command failed"), {
        killed: true,
        signal: "SIGTERM",
      }),
    });

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({
      ok: false,
      reason: "timed_out",
      error: "claude doctor timed out after 5 seconds.",
    });
  });

  it("keeps the unparseable doctor transcript on an install_method_unknown refusal", async () => {
    const deps = makeDeps({ "claude doctor": result("Claude Code doctor\nsomething new") });

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({
      reason: "install_method_unknown",
      // The transcript that failed to parse is the one artifact that
      // explains the refusal — it must not be dropped.
      output: "Claude Code doctor\nsomething new",
    });
  });

  it("keeps the doctor transcript on an unsupported_installation refusal", async () => {
    const deps = makeDeps({ "claude doctor": claudeDoctor("package-manager", "latest", { packageManager: "mise" }) });

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({
      reason: "unsupported_installation",
      output: expect.stringContaining("Package manager: mise"),
    });
  });

  it("skips claude doctor for Homebrew and bun global Claude installs", async () => {
    const brewDeps: ProviderUpdateServiceDeps = {
      ...makeDeps(
        { "claude --version": result("2.1.320 (Claude Code)") },
        { "https://formulae.brew.sh/api/cask/claude-code.json": JSON.stringify({ version: "2.1.323" }) },
      ),
      resolveClaudeInstall: claudeAt("/opt/homebrew/Caskroom/claude-code/2.1.320/claude"),
    };
    await expect(createProviderUpdateService({}, brewDeps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      latestVersion: "2.1.323",
      channel: "stable",
    });
    expect(commandsRun(brewDeps)).toEqual(["claude --version"]);

    const bunDeps: ProviderUpdateServiceDeps = {
      ...makeDeps({ "claude --version": result("2.1.320 (Claude Code)") }),
      resolveClaudeInstall: claudeAt(
        "/Users/u/.bun/install/global/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
      ),
    };
    await expect(createProviderUpdateService({}, bunDeps).check("claude")).resolves.toMatchObject({
      state: "unknown",
      reason: "unsupported_installation",
      installedVersion: "2.1.320",
    });
    expect(commandsRun(bunDeps)).toEqual(["claude --version"]);
    expect(bunDeps.fetchText).not.toHaveBeenCalled();
  });

  it("speculatively fetches Claude latest alongside doctor only when likelyNative is set, and reuses it on latest", async () => {
    let fetchStartedBeforeDoctorEnded = false;
    let releaseDoctor!: () => void;
    const doctorGate = new Promise<void>((resolve) => {
      releaseDoctor = resolve;
    });
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps({}),
      runCommand: vi.fn(async (_executable, args) => {
        if (args[0] === "--version") return result("2.1.350 (Claude Code)");
        if (args[0] === "doctor") {
          await doctorGate;
          return claudeDoctor("native", "latest");
        }
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      }),
      fetchText: vi.fn(async (url) => {
        fetchStartedBeforeDoctorEnded = true;
        releaseDoctor();
        expect(url).toBe("https://downloads.claude.ai/claude-code-releases/latest");
        return "2.1.353\n";
      }),
      resolveClaudeInstall: vi.fn(async (_exe, _env, doctorOutput) =>
        doctorOutput === null
          ? { kind: "unknown" as const, likelyNative: true as const }
          : classifyClaudeInstall(null, parseClaudeDoctor(doctorOutput)),
      ),
    };

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.350",
      latestVersion: "2.1.353",
      channel: "latest",
    });
    expect(fetchStartedBeforeDoctorEnded).toBe(true);
    expect(deps.fetchText).toHaveBeenCalledTimes(1);
  });

  it("fetches Claude stable if doctor reports stable after a likelyNative speculative latest fetch", async () => {
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps(
        {
          "claude --version": result("2.1.340 (Claude Code)"),
          "claude doctor": claudeDoctor("native", "stable"),
        },
        {
          "https://downloads.claude.ai/claude-code-releases/latest": "2.1.353\n",
          "https://downloads.claude.ai/claude-code-releases/stable": "2.1.345\n",
        },
      ),
      resolveClaudeInstall: vi.fn(async (_exe, _env, doctorOutput) =>
        doctorOutput === null
          ? { kind: "unknown" as const, likelyNative: true as const }
          : classifyClaudeInstall(null, parseClaudeDoctor(doctorOutput)),
      ),
    };

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.340",
      latestVersion: "2.1.345",
      channel: "stable",
    });
  });
});

describe("Claude installed through npm", () => {
  it("checks the npm dist-tag for the doctor's channel", async () => {
    const deps = makeDeps(
      {
        "claude --version": result("2.1.219 (Claude Code)"),
        "claude doctor": claudeDoctor("npm-global", "latest"),
      },
      {
        "https://registry.npmjs.org/@anthropic-ai/claude-code/latest": JSON.stringify({
          name: "@anthropic-ai/claude-code",
          version: "2.1.220",
        }),
      },
    );

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.219",
      latestVersion: "2.1.220",
      channel: "latest",
      reason: null,
    });
  });

  it("lets claude update run npm itself", async () => {
    const deps = makeDeps({
      ...moved("claude"),
      "claude doctor": claudeDoctor("npm-local"),
      "claude update": result("Successfully updated"),
    });

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({
      ok: true,
      exitCode: 0,
    });
    expect(commandsRun(deps)).toEqual(["claude doctor", "claude --version", "claude update", "claude --version"]);
  });

  it("treats an older build's global config install method as npm", async () => {
    const deps = makeDeps(
      {
        "claude --version": result("2.1.100 (Claude Code)"),
        "claude doctor": claudeDoctor(null, "stable", { configInstallMethod: "global" }),
      },
      { "https://registry.npmjs.org/@anthropic-ai/claude-code/stable": JSON.stringify({ version: "2.1.100" }) },
    );

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "current",
      channel: "stable",
    });
  });

  it.each([
    {
      manager: "bun",
      realPath: "/Users/u/.bun/install/global/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
      path: undefined,
    },
    {
      manager: "pnpm",
      realPath: "/Users/u/Library/pnpm/claude",
      path: "/Users/u/Library/pnpm/global/5/.pnpm/@anthropic-ai+claude-code@2.1.219/node_modules/@anthropic-ai/claude-code/bin/claude.exe",
    },
  ])(
    "refuses a $manager global install, asking doctor only when the path alone doesn't tell",
    async ({ manager, realPath, path }) => {
      const doctor = claudeDoctor("npm-global", "latest", path ? { path } : {});
      const checking = {
        ...makeDeps({ "claude --version": result("2.1.219 (Claude Code)"), "claude doctor": doctor }),
        resolveClaudeInstall: claudeAt(realPath),
      };
      await expect(createProviderUpdateService({}, checking).check("claude")).resolves.toMatchObject({
        state: "unknown",
        reason: "unsupported_installation",
        installedVersion: "2.1.219",
      });
      expect(checking.fetchText).not.toHaveBeenCalled();

      const applying = { ...makeDeps({ "claude doctor": doctor }), resolveClaudeInstall: claudeAt(realPath) };
      const refused = await createProviderUpdateService({}, applying).apply("claude");
      expect(refused).toMatchObject({ ok: false, reason: "unsupported_installation" });
      expect(refused.error).toContain(manager);
      expect(commandsRun(applying)).toEqual(path ? ["claude doctor"] : []);
    },
  );
});

describe("Claude installed through Homebrew", () => {
  const brewDoctor = claudeDoctor("package-manager", "latest", { packageManager: "homebrew" });

  it("checks the claude-code cask on the stable channel", async () => {
    const deps = {
      ...makeDeps(
        { "claude --version": result("2.1.320 (Claude Code)"), "claude doctor": brewDoctor },
        {
          "https://formulae.brew.sh/api/cask/claude-code.json": JSON.stringify({
            token: "claude-code",
            version: "2.1.323",
          }),
        },
      ),
      resolveClaudeInstall: claudeAt("/opt/homebrew/Caskroom/claude-code/2.1.320/claude"),
    };

    await expect(createProviderUpdateService({}, deps).check("claude")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "2.1.320",
      latestVersion: "2.1.323",
      channel: "stable",
      reason: null,
    });
  });

  it("upgrades the cask with that prefix's brew", async () => {
    const deps = {
      ...makeDeps({
        ...moved("claude"),
        "claude doctor": brewDoctor,
        "/opt/homebrew/bin/brew upgrade --cask claude-code": result("==> Upgrading 1 outdated package"),
      }),
      resolveClaudeInstall: claudeAt("/opt/homebrew/Caskroom/claude-code/2.1.320/claude"),
    };

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({
      ok: true,
      exitCode: 0,
    });
    expect(deps.runCommand).toHaveBeenCalledWith(
      "/opt/homebrew/bin/brew",
      ["upgrade", "--cask", "claude-code"],
      expect.objectContaining({ timeoutMs: 600_000 }),
    );
    expect(commandsRun(deps)).toEqual([
      "claude --version",
      "/opt/homebrew/bin/brew upgrade --cask claude-code",
      "claude --version",
    ]);
  });

  it("checks and upgrades claude-code@latest on the latest channel", async () => {
    const realPath = "/opt/homebrew/Caskroom/claude-code@latest/2.1.330/claude";
    const checking = {
      ...makeDeps(
        {
          "claude --version": result("2.1.330 (Claude Code)"),
          "claude doctor": claudeDoctor("package-manager", "stable", { packageManager: "homebrew" }),
        },
        { "https://formulae.brew.sh/api/cask/claude-code@latest.json": JSON.stringify({ version: "2.1.330" }) },
      ),
      resolveClaudeInstall: claudeAt(realPath),
    };
    await expect(createProviderUpdateService({}, checking).check("claude")).resolves.toMatchObject({
      state: "current",
      channel: "latest",
    });

    const applying = {
      ...makeDeps({
        "claude doctor": brewDoctor,
        "/opt/homebrew/bin/brew upgrade --cask claude-code@latest": result(""),
      }),
      resolveClaudeInstall: claudeAt(realPath),
    };
    await createProviderUpdateService({}, applying).apply("claude");
    expect(commandsRun(applying)).toContain("/opt/homebrew/bin/brew upgrade --cask claude-code@latest");
  });

  it("upgrades a cask that only doctor's report shows", async () => {
    const deps = makeDeps({
      ...moved("claude"),
      "claude doctor": claudeDoctor("package-manager", "latest", {
        packageManager: "homebrew",
        path: "/usr/local/Caskroom/claude-code/2.1.320/claude",
      }),
      "/usr/local/bin/brew upgrade --cask claude-code": result("done"),
    });

    await expect(createProviderUpdateService({}, deps).apply("claude")).resolves.toMatchObject({ ok: true });
    expect(commandsRun(deps)).toEqual([
      "claude doctor",
      "claude --version",
      "/usr/local/bin/brew upgrade --cask claude-code",
      "claude --version",
    ]);
  });

  it("reports a missing brew as brew, not as claude", async () => {
    const deps = {
      ...makeDeps({
        "claude doctor": brewDoctor,
        "/opt/homebrew/bin/brew upgrade --cask claude-code": Object.assign(new Error("spawn ENOENT"), {
          code: "ENOENT",
        }),
      }),
      resolveClaudeInstall: claudeAt("/opt/homebrew/Caskroom/claude-code/2.1.320/claude"),
    };

    const failed = await createProviderUpdateService({}, deps).apply("claude");
    expect(failed).toMatchObject({ ok: false, exitCode: null, reason: "cli_not_found" });
    expect(failed.error).toContain("/opt/homebrew/bin/brew");
  });

  it("names the brew step and keeps what brew printed when it runs out of time", async () => {
    const deps = {
      ...makeDeps({
        "claude doctor": brewDoctor,
        "/opt/homebrew/bin/brew upgrade --cask claude-code": Object.assign(new Error("Command failed"), {
          killed: true,
          signal: "SIGTERM",
          stdout: "==> Downloading claude-code 47%",
        }),
      }),
      resolveClaudeInstall: claudeAt("/opt/homebrew/Caskroom/claude-code/2.1.320/claude"),
    };

    const failed = await createProviderUpdateService({}, deps).apply("claude");
    expect(failed).toMatchObject({ ok: false, reason: "timed_out", output: "==> Downloading claude-code 47%" });
    expect(failed.error).toContain("brew upgrade --cask claude-code");
    expect(failed.error).toContain("10 minutes");
  });
});
