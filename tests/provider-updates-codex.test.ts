import { describe, expect, it, vi } from "vitest";
import { createProviderUpdateService, type ProviderUpdateServiceDeps } from "../src/provider-updates.js";
import { NOW, result, makeDeps, moved, commandsRun, codexDoctor } from "./helpers/provider-updates.js";

describe("Codex updates", () => {
  it("reports Codex update state from doctor JSON despite a nonzero doctor exit", async () => {
    const deps = makeDeps({
      "/opt/codex --version": result("codex-cli 0.144.6"),
      "/opt/codex doctor --json": codexDoctor("0.145.0", 1),
    });
    const service = createProviderUpdateService({ clis: { codex: { path: "/opt/codex" } } }, deps);

    await expect(service.check("codex")).resolves.toEqual({
      provider: "codex",
      state: "update_available",
      canApply: true,
      installedVersion: "0.144.6",
      latestVersion: "0.145.0",
      channel: null,
      checkedAt: NOW.toISOString(),
      reason: null,
    });
  });

  it("reports Codex as current when it is not older than the latest version", async () => {
    const deps = makeDeps({
      "codex --version": result("codex-cli 0.145.0"),
      "codex doctor --json": codexDoctor("0.145.0"),
    });

    await expect(createProviderUpdateService({}, deps).check("codex")).resolves.toMatchObject({
      state: "current",
      installedVersion: "0.145.0",
      latestVersion: "0.145.0",
      reason: null,
    });
  });

  it("applies a Codex update with the long installer timeout", async () => {
    const deps = makeDeps({
      ...moved("codex"),
      "codex update": result("Updated codex to 0.145.1", { stderr: "downloading" }),
    });
    const service = createProviderUpdateService({}, deps);

    await expect(service.apply("codex")).resolves.toEqual({
      provider: "codex",
      ok: true,
      exitCode: 0,
      output: "Updated codex to 0.145.1\ndownloading",
      error: null,
      reason: null,
    });
    expect(deps.runCommand).toHaveBeenCalledWith("codex", ["update"], {
      timeoutMs: 600_000,
      keepsEnd: true,
      env: expect.anything(),
    });
  });

  it("gives Codex doctor thirty seconds, since it checks the whole installation", async () => {
    const deps = makeDeps({
      "codex --version": result("codex-cli 0.145.0"),
      "codex doctor --json": codexDoctor("0.145.0"),
    });

    await createProviderUpdateService({ env: { PATH: "/usr/bin" } }, deps).check("codex");

    expect(deps.runCommand).toHaveBeenCalledWith("codex", ["doctor", "--json"], {
      timeoutMs: 30_000,
      env: { PATH: "/usr/bin" },
    });
  });

  it("upgrades a Homebrew Codex with the brew that owns its cask, not whichever brew is on PATH", async () => {
    const deps = {
      ...makeDeps({ ...moved("codex"), "/usr/local/bin/brew upgrade --cask codex": result("==> Upgrading codex") }),
      resolveCodexInstall: vi.fn(async () => ({
        kind: "homebrew" as const,
        cask: "codex",
        brew: "/usr/local/bin/brew",
      })),
    };

    await expect(createProviderUpdateService({}, deps).apply("codex")).resolves.toMatchObject({
      ok: true,
      exitCode: 0,
    });
    expect(commandsRun(deps)).toEqual([
      "codex --version",
      "/usr/local/bin/brew upgrade --cask codex",
      "codex --version",
    ]);
  });

  it("checks a Homebrew Codex against the cask, so it is offered only what brew can install", async () => {
    const deps = {
      ...makeDeps(
        {
          "codex --version": result("codex-cli 0.170.0"),
          "codex doctor --json": codexDoctor("0.171.0"),
        },
        { "https://formulae.brew.sh/api/cask/codex.json": JSON.stringify({ version: "0.170.0" }) },
      ),
      resolveCodexInstall: vi.fn(async () => ({
        kind: "homebrew" as const,
        cask: "codex",
        brew: "/opt/homebrew/bin/brew",
      })),
    };

    await expect(createProviderUpdateService({}, deps).check("codex")).resolves.toMatchObject({
      state: "current",
      installedVersion: "0.170.0",
      latestVersion: "0.170.0",
    });
  });

  it("skips codex doctor for Homebrew Codex and fetches the cask in parallel with --version", async () => {
    let fetchStarted = false;
    let releaseVersion!: () => void;
    const versionGate = new Promise<void>((resolve) => {
      releaseVersion = resolve;
    });
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps(
        {},
        {
          "https://formulae.brew.sh/api/cask/codex.json": JSON.stringify({ version: "0.180.0" }),
        },
      ),
      runCommand: vi.fn(async (_executable, args) => {
        if (args[0] === "--version") {
          await versionGate;
          return result("codex-cli 0.179.0");
        }
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      }),
      fetchText: vi.fn(async (url) => {
        fetchStarted = true;
        releaseVersion();
        expect(url).toBe("https://formulae.brew.sh/api/cask/codex.json");
        return JSON.stringify({ version: "0.180.0" });
      }),
      resolveCodexInstall: vi.fn(async () => ({
        kind: "homebrew" as const,
        cask: "codex",
        brew: "/opt/homebrew/bin/brew",
      })),
    };

    await expect(createProviderUpdateService({}, deps).check("codex")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "0.179.0",
      latestVersion: "0.180.0",
    });
    expect(fetchStarted).toBe(true);
    expect(commandsRun(deps)).toEqual(["codex --version"]);
  });

  it("skips codex doctor for standalone Codex and resolves the GitHub latest-release redirect", async () => {
    let redirectStarted = false;
    let releaseVersion!: () => void;
    const versionGate = new Promise<void>((resolve) => {
      releaseVersion = resolve;
    });
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps({}),
      runCommand: vi.fn(async (_executable, args) => {
        if (args[0] === "--version") {
          await versionGate;
          return result("codex-cli 0.179.0");
        }
        throw new Error(`Unexpected command: ${args.join(" ")}`);
      }),
      fetchRedirect: vi.fn(async (url) => {
        redirectStarted = true;
        releaseVersion();
        expect(url).toBe("https://github.com/openai/codex/releases/latest");
        return "https://github.com/openai/codex/releases/tag/rust-v0.180.0";
      }),
      resolveCodexInstall: vi.fn(async () => ({ kind: "standalone" as const })),
    };

    await expect(createProviderUpdateService({}, deps).check("codex")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "0.179.0",
      latestVersion: "0.180.0",
    });
    expect(redirectStarted).toBe(true);
    expect(commandsRun(deps)).toEqual(["codex --version"]);
  });

  it.each(["npm", "bun", "pnpm"] as const)(
    "skips codex doctor for %s global Codex and checks npm latest",
    async (kind) => {
      const deps: ProviderUpdateServiceDeps = {
        ...makeDeps(
          { "codex --version": result("codex-cli 0.179.0") },
          { "https://registry.npmjs.org/@openai/codex/latest": JSON.stringify({ version: "0.179.0" }) },
        ),
        resolveCodexInstall: vi.fn(async () => ({ kind })),
      };

      await expect(createProviderUpdateService({}, deps).check("codex")).resolves.toMatchObject({
        state: "current",
        installedVersion: "0.179.0",
        latestVersion: "0.179.0",
      });
      expect(commandsRun(deps)).toEqual(["codex --version"]);
    },
  );

  it("reports not_installed when a known Codex install disappears before --version runs", async () => {
    const missing = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps({ "codex --version": missing }),
      fetchRedirect: vi.fn(async () => "https://github.com/openai/codex/releases/tag/rust-v0.180.0"),
      resolveCodexInstall: vi.fn(async () => ({ kind: "standalone" as const })),
    };

    await expect(createProviderUpdateService({}, deps).check("codex")).resolves.toMatchObject({
      state: "not_installed",
      reason: "cli_not_found",
    });
  });
});

describe("Codex update actions", () => {
  const doctorWith = (updateAction: string) =>
    result(
      JSON.stringify({
        checks: { "updates.status": { details: { "latest version": "0.171.0", "update action": updateAction } } },
      }),
    );

  it("offers no update when Codex can't tell how it was installed", async () => {
    const deps = makeDeps({
      "codex --version": result("codex-cli 0.144.3"),
      "codex doctor --json": doctorWith("manual or unknown"),
    });

    await expect(createProviderUpdateService({}, deps).check("codex")).resolves.toMatchObject({
      state: "unknown",
      reason: "unsupported_installation",
      installedVersion: "0.144.3",
    });
  });

  it.each([
    "npm install -g @openai/codex",
    "bun install -g @openai/codex",
    "brew upgrade --cask codex",
    "standalone installer",
  ])("offers the update when Codex updates itself with %s", async (updateAction) => {
    const deps = makeDeps({
      "codex --version": result("codex-cli 0.144.3"),
      "codex doctor --json": doctorWith(updateAction),
    });

    await expect(createProviderUpdateService({}, deps).check("codex")).resolves.toMatchObject({
      state: "update_available",
      latestVersion: "0.171.0",
    });
  });
});
