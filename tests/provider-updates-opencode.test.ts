import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createProviderUpdateService, type ProviderUpdateServiceDeps } from "../src/provider-updates.js";
import { NOW, result, commandKey, makeDeps, commandsRun } from "./helpers/provider-updates.js";

it("gives up looking for the newest OpenCode 2.x once the installed one is a 1.x", async () => {
  let given: AbortSignal | undefined;
  const service = createProviderUpdateService(
    { env: {} },
    {
      ...makeDeps({ "opencode --version": result("1.4.0") }),
      resolveOpencodeInstall: async () => ({ kind: "npm" }),
      fetchText: (_url, { signal }) => {
        given = signal;
        return new Promise(() => {});
      },
    },
  );
  expect(await service.check("opencode")).toMatchObject({ state: "unknown", reason: "unsupported_installation" });
  expect(given?.aborted).toBe(true);
});

describe("OpenCode updates", () => {
  const npmUrl = "https://registry.npmjs.org/@opencode/cli";
  const formulaUrl = "https://formulae.brew.sh/api/formula/opencode.json";
  const registry = (latest: string, versions: string[] = [latest]) =>
    JSON.stringify({ "dist-tags": { latest }, versions: Object.fromEntries(versions.map((version) => [version, {}])) });
  const formula = (stable: string) => JSON.stringify({ name: "opencode", versions: { stable } });
  const install = (kind: "npm" | "curl" | "homebrew" | "unknown") =>
    vi.fn(async () => (kind === "homebrew" ? { kind, formula: "opencode", brew: "/opt/homebrew/bin/brew" } : { kind }));

  it.skipIf(process.platform === "win32")(
    "updates an npm install only where npm says it keeps global packages",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "opencode-npm-root-"));
      try {
        const modules = join(root, "lib", "node_modules");
        const opencodePath = join(modules, "@opencode", "cli", "bin", "opencode");
        mkdirSync(join(opencodePath, ".."), { recursive: true });
        writeFileSync(opencodePath, "#!/bin/sh\n");
        chmodSync(opencodePath, 0o755);
        const check = (npmRoot: string) => {
          const { resolveOpencodeInstall: _own, ...deps } = makeDeps(
            {
              [`${opencodePath} --version`]: result("opencode v2.4.3"),
              "npm root -g": result(`${npmRoot}\n`),
            },
            { [npmUrl]: registry("2.4.4") },
          );
          return createProviderUpdateService({ clis: { opencode: { path: opencodePath } } }, deps).check("opencode");
        };
        expect(await check(modules)).toMatchObject({ state: "update_available", latestVersion: "2.4.4" });
        expect(await check("/opt/homebrew/lib/node_modules")).toMatchObject({
          state: "unknown",
          reason: "unsupported_installation",
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    {
      manager: "pnpm",
      folder: ["pnpm", "global", "5"],
      asked: "pnpm root -g",
      answer: (folder: string) => join(folder, "node_modules"),
    },
    { manager: "yarn", folder: ["yarn", "global"], asked: "yarn global dir", answer: (folder: string) => folder },
  ])(
    "updates a $manager install only where $manager says it keeps global packages",
    async ({ folder: names, asked, answer }) => {
      const root = mkdtempSync(join(tmpdir(), "opencode-global-"));
      try {
        const folder = join(root, ...names);
        const opencodePath = join(folder, "node_modules", "@opencode", "cli", "bin", "opencode");
        mkdirSync(join(opencodePath, ".."), { recursive: true });
        writeFileSync(opencodePath, "#!/bin/sh\n");
        chmodSync(opencodePath, 0o755);
        const check = (global: string) => {
          const { resolveOpencodeInstall: _own, ...deps } = makeDeps(
            {
              [`${opencodePath} --version`]: result("opencode v2.4.3"),
              [asked]: result(`${answer(global)}\n`),
            },
            { [npmUrl]: registry("2.4.4") },
          );
          return createProviderUpdateService({ clis: { opencode: { path: opencodePath } } }, deps).check("opencode");
        };
        expect(await check(folder)).toMatchObject({ state: "update_available", latestVersion: "2.4.4" });
        expect(await check(join(root, "elsewhere"))).toMatchObject({
          state: "unknown",
          reason: "unsupported_installation",
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("compares an npm install with the newest 2.x release", async () => {
    const deps = {
      ...makeDeps(
        { "opencode --version": result("opencode v2.4.3") },
        { [npmUrl]: registry("3.0.0", ["2.4.3", "2.4.4", "3.0.0"]) },
      ),
      resolveOpencodeInstall: install("npm"),
    };
    await expect(createProviderUpdateService({}, deps).check("opencode")).resolves.toEqual({
      provider: "opencode",
      state: "update_available",
      canApply: true,
      installedVersion: "2.4.3",
      latestVersion: "2.4.4",
      channel: null,
      checkedAt: NOW.toISOString(),
      reason: null,
    });
  });

  it("asks npm for the short form of its document", async () => {
    const asked: unknown[] = [];
    const { fetchText, ...deps } = makeDeps(
      { "opencode --version": result("opencode v2.4.3") },
      { [npmUrl]: registry("2.4.4") },
    );
    await createProviderUpdateService(
      {},
      {
        ...deps,
        resolveOpencodeInstall: install("npm"),
        fetchText: (url, options) => {
          asked.push(options.accept);
          return fetchText!(url, options);
        },
      },
    ).check("opencode");
    expect(asked).toEqual(["application/vnd.npm.install-v1+json"]);
  });

  it("reads a Homebrew install's version from its formula", async () => {
    const deps = {
      ...makeDeps({ "opencode --version": result("opencode v2.4.1") }, { [formulaUrl]: formula("2.4.1") }),
      resolveOpencodeInstall: install("homebrew"),
    };
    await expect(createProviderUpdateService({}, deps).check("opencode")).resolves.toMatchObject({
      state: "current",
      latestVersion: "2.4.1",
    });
  });

  it("offers nothing for OpenCode 1.x, an unknown install, or a formula past major 2", async () => {
    const old = { ...makeDeps({ "opencode --version": result("1.19.6") }), resolveOpencodeInstall: install("npm") };
    await expect(createProviderUpdateService({}, old).check("opencode")).resolves.toMatchObject({
      state: "unknown",
      reason: "unsupported_installation",
      installedVersion: "1.19.6",
    });
    const unknown = {
      ...makeDeps({ "opencode --version": result("opencode v2.4.4") }),
      resolveOpencodeInstall: install("unknown"),
    };
    await expect(createProviderUpdateService({}, unknown).check("opencode")).resolves.toMatchObject({
      state: "unknown",
      reason: "unsupported_installation",
    });
    const brew = {
      ...makeDeps({ "opencode --version": result("opencode v2.4.4") }, { [formulaUrl]: formula("3.0.0") }),
      resolveOpencodeInstall: install("homebrew"),
    };
    await expect(createProviderUpdateService({}, brew).check("opencode")).resolves.toMatchObject({
      state: "unknown",
      reason: "version_unavailable",
    });
  });

  it("upgrades to the exact 2.x release with the install's own method, then checks the version", async () => {
    const versions = [result("opencode v2.4.3"), result("opencode v2.4.4")];
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps({}, { [npmUrl]: registry("2.4.4") }),
      runCommand: vi.fn(async (executable: string, args: readonly string[]) => {
        const key = commandKey(executable, args);
        if (key === "opencode --version") return versions.shift()!;
        if (key === "opencode upgrade 2.4.4 --method curl") return result("Upgraded to 2.4.4");
        throw new Error(`Unexpected command: ${key}`);
      }),
      resolveOpencodeInstall: install("curl"),
    };
    await expect(createProviderUpdateService({}, deps).apply("opencode")).resolves.toEqual({
      provider: "opencode",
      ok: true,
      exitCode: 0,
      output: "Upgraded to 2.4.4",
      error: null,
      reason: null,
    });
    expect(deps.runCommand).toHaveBeenCalledWith(
      "opencode",
      ["upgrade", "2.4.4", "--method", "curl"],
      expect.objectContaining({ timeoutMs: 600_000 }),
    );
  });

  it("leaves an install at or past the newest release alone rather than downgrade it", async () => {
    // Only --version answers: running the upgrader would fail the apply.
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps({}, { [npmUrl]: registry("2.4.4") }),
      runCommand: vi.fn(async (executable: string, args: readonly string[]) => {
        const key = commandKey(executable, args);
        if (key === "opencode --version") return result("opencode v2.5.0");
        throw new Error(`Unexpected command: ${key}`);
      }),
      resolveOpencodeInstall: install("npm"),
    };
    await expect(createProviderUpdateService({}, deps).apply("opencode")).resolves.toMatchObject({
      ok: true,
      exitCode: null,
    });
  });

  it("reports an upgrade that left the old version in place", async () => {
    const deps: ProviderUpdateServiceDeps = {
      ...makeDeps(
        {
          "opencode --version": result("opencode v2.4.3"),
          "opencode upgrade 2.4.4 --method npm": result("done"),
        },
        { [npmUrl]: registry("2.4.4") },
      ),
      resolveOpencodeInstall: install("npm"),
    };
    await expect(createProviderUpdateService({}, deps).apply("opencode")).resolves.toMatchObject({
      ok: false,
      exitCode: 0,
      error: "OpenCode still reports 2.4.3 after updating to 2.4.4.",
    });
  });

  it("upgrades a Homebrew install to the version brew has, without refreshing brew first, then checks it", async () => {
    const versions = [result("opencode v2.4.0"), result("opencode v2.4.1")];
    const local = JSON.stringify({ formulae: [{ name: "opencode", versions: { stable: "2.4.1" } }] });
    const brew: ProviderUpdateServiceDeps = {
      ...makeDeps({}),
      runCommand: vi.fn(async (executable: string, args: readonly string[]) => {
        const key = commandKey(executable, args);
        if (key === "opencode --version") return versions.shift()!;
        if (key === "/opt/homebrew/bin/brew info --json=v2 opencode") return result(local);
        if (key === "/opt/homebrew/bin/brew upgrade opencode") return result("==> Upgrading opencode");
        throw new Error(`Unexpected command: ${key}`);
      }),
      resolveOpencodeInstall: install("homebrew"),
    };
    await expect(createProviderUpdateService({}, brew).apply("opencode")).resolves.toMatchObject({
      ok: true,
      output: "==> Upgrading opencode",
    });
    for (const args of [
      ["info", "--json=v2", "opencode"],
      ["upgrade", "opencode"],
    ]) {
      expect(brew.runCommand).toHaveBeenCalledWith(
        "/opt/homebrew/bin/brew",
        args,
        expect.objectContaining({ env: expect.objectContaining({ HOMEBREW_NO_AUTO_UPDATE: "1" }) }),
      );
    }
  });

  it.each(["2.4.1", "2.5.0"])(
    "has nothing to install for a Homebrew install on %s when brew has 2.4.1",
    async (installed) => {
      // brew upgrade isn't among the commands: running it would fail the apply.
      const deps = {
        ...makeDeps({
          "opencode --version": result(`opencode v${installed}`),
          "/opt/homebrew/bin/brew info --json=v2 opencode": result(
            JSON.stringify({ formulae: [{ name: "opencode", versions: { stable: "2.4.1" } }] }),
          ),
        }),
        resolveOpencodeInstall: install("homebrew"),
      };
      await expect(createProviderUpdateService({}, deps).apply("opencode")).resolves.toMatchObject({
        ok: true,
        exitCode: null,
        error: null,
        reason: null,
      });
    },
  );

  it("runs no upgrade when the installed CLI can't say its version", async () => {
    const deps = {
      ...makeDeps(
        { "opencode --version": result("failed to run OpenCode 2.4.3", { exitCode: 1 }) },
        { [npmUrl]: registry("2.4.4", ["2.4.4"]) },
      ),
      resolveOpencodeInstall: install("npm"),
    };
    await expect(createProviderUpdateService({}, deps).apply("opencode")).resolves.toMatchObject({ ok: false });
    expect(commandsRun(deps)).toEqual(["opencode --version"]);
  });

  it("keeps what the installed CLI printed when no version can be read from it", async () => {
    const deps = {
      ...makeDeps({ "opencode --version": result("opencode, built from source") }),
      resolveOpencodeInstall: install("npm"),
    };
    await expect(createProviderUpdateService({}, deps).apply("opencode")).resolves.toMatchObject({
      ok: false,
      reason: null,
      output: "opencode, built from source",
    });
  });

  it("runs no Homebrew upgrade when brew can't say what it would install", async () => {
    const local = JSON.stringify({ formulae: [{ name: "opencode", versions: { stable: "2.4.4" } }] });
    const deps = {
      ...makeDeps({
        "opencode --version": result("opencode v2.4.3"),
        "/opt/homebrew/bin/brew info --json=v2 opencode": result(local, { exitCode: 1 }),
      }),
      resolveOpencodeInstall: install("homebrew"),
    };
    await expect(createProviderUpdateService({}, deps).apply("opencode")).resolves.toMatchObject({ ok: false });
    expect(commandsRun(deps)).not.toContain("/opt/homebrew/bin/brew upgrade opencode");
  });

  it("refuses a Homebrew upgrade that would leave major 2, and OpenCode 1.x and unknown installs", async () => {
    const local = JSON.stringify({ formulae: [{ name: "opencode", versions: { stable: "3.0.0" } }] });
    const brew = {
      ...makeDeps({
        "opencode --version": result("opencode v2.4.0"),
        "/opt/homebrew/bin/brew info --json=v2 opencode": result(local),
      }),
      resolveOpencodeInstall: install("homebrew"),
    };
    await expect(createProviderUpdateService({}, brew).apply("opencode")).resolves.toMatchObject({
      ok: false,
      reason: "unsupported_installation",
    });
    const old = { ...makeDeps({ "opencode --version": result("1.19.6") }), resolveOpencodeInstall: install("npm") };
    await expect(createProviderUpdateService({}, old).apply("opencode")).resolves.toMatchObject({
      ok: false,
      reason: "unsupported_installation",
    });
    const unknown = {
      ...makeDeps({ "opencode --version": result("opencode v2.4.4") }),
      resolveOpencodeInstall: install("unknown"),
    };
    await expect(createProviderUpdateService({}, unknown).apply("opencode")).resolves.toMatchObject({
      ok: false,
      reason: "install_method_unknown",
    });
  });
});
