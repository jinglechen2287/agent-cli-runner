import { describe, expect, it, vi } from "vitest";
import { agyManifestUrl } from "../src/updates/agy-install.js";
import { createProviderUpdateService } from "../src/provider-updates.js";
import { NOW, result, makeDeps, moved, commandsRun } from "./helpers/provider-updates.js";

describe("agy updates", () => {
  const manifest = (version: string, overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      version,
      url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-5999302598852608/darwin-arm/cli_mac_arm64.tar.gz`,
      sha512: "a".repeat(128),
      ...overrides,
    });
  const manifestUrl = agyManifestUrl()!;
  const install = (kind: "native" | "homebrew" | "unknown") =>
    vi.fn(async () =>
      kind === "homebrew" ? { kind, cask: "antigravity-cli", brew: "/opt/homebrew/bin/brew" } : { kind },
    );
  const caskUrl = "https://formulae.brew.sh/api/cask/antigravity-cli.json";
  const cask = (version: string) => JSON.stringify({ token: "antigravity-cli", version });

  it("reports an update from the auto-updater manifest on an official install", async () => {
    const deps = {
      ...makeDeps({ "agy --version": result("1.5.13") }, { [manifestUrl]: manifest("1.5.14") }),
      resolveAgyInstall: install("native"),
    };
    await expect(createProviderUpdateService({}, deps).check("agy")).resolves.toEqual({
      provider: "agy",
      state: "update_available",
      canApply: true,
      installedVersion: "1.5.13",
      latestVersion: "1.5.14",
      channel: null,
      checkedAt: NOW.toISOString(),
      reason: null,
    });
    expect(deps.fetchText).toHaveBeenCalledWith(manifestUrl, expect.objectContaining({ timeoutMs: 10_000 }));
  });

  it("offers no update for an agy whose install it can't vouch for, since apply would refuse it", async () => {
    const deps = { ...makeDeps({ "agy --version": result("1.5.13") }), platform: "darwin" as const };

    await expect(createProviderUpdateService({}, deps).check("agy")).resolves.toMatchObject({
      state: "unknown",
      reason: "unsupported_installation",
      installedVersion: "1.5.13",
    });
  });

  it("keeps comparing agy with its manifest on Windows, where the install can't be placed", async () => {
    const deps = {
      ...makeDeps({ "agy --version": result("1.5.14") }, { [agyManifestUrl("win32")!]: manifest("1.5.14") }),
      platform: "win32" as const,
    };
    await expect(createProviderUpdateService({}, deps).check("agy")).resolves.toMatchObject({ state: "current" });
  });

  it("reports a Homebrew update from the cask, not the manifest", async () => {
    const deps = {
      ...makeDeps({ "agy --version": result("1.5.13") }, { [caskUrl]: cask("1.5.14,5302690847260672") }),
      resolveAgyInstall: install("homebrew"),
    };
    await expect(createProviderUpdateService({}, deps).check("agy")).resolves.toMatchObject({
      state: "update_available",
      installedVersion: "1.5.13",
      latestVersion: "1.5.14",
      reason: null,
    });
    expect(vi.mocked(deps.fetchText!).mock.calls.map(([url]) => url)).toEqual([caskUrl]);
  });

  it("calls a Homebrew agy current while the cask has not caught up with the manifest", async () => {
    const deps = {
      ...makeDeps(
        { "agy --version": result("1.5.14") },
        { [caskUrl]: cask("1.5.14,5302690847260672"), [manifestUrl]: manifest("1.5.15") },
      ),
      resolveAgyInstall: install("homebrew"),
    };
    await expect(createProviderUpdateService({}, deps).check("agy")).resolves.toMatchObject({
      state: "current",
      installedVersion: "1.5.14",
      latestVersion: "1.5.14",
    });
    expect(vi.mocked(deps.fetchText!).mock.calls.map(([url]) => url)).toEqual([caskUrl]);
  });

  it("answers version_unavailable for a bad manifest or a failed fetch", async () => {
    for (const latest of [
      manifest("1.5.14", { url: "https://evil.example/agy.tar.gz" }),
      manifest("1.5.14", { sha512: "nope" }),
      new Error("offline"),
    ]) {
      const deps = {
        ...makeDeps({ "agy --version": result("1.5.13") }, { [manifestUrl]: latest }),
        resolveAgyInstall: install("native"),
      };
      await expect(createProviderUpdateService({}, deps).check("agy")).resolves.toMatchObject({
        state: "unknown",
        reason: "version_unavailable",
      });
    }
  });

  it("reports a failing agy --version like the other providers", async () => {
    const deps = { ...makeDeps({ "agy --version": new Error("boom") }), resolveAgyInstall: install("native") };
    await expect(createProviderUpdateService({}, deps).check("agy")).resolves.toMatchObject({
      state: "unknown",
      reason: "check_failed",
    });
    const missing = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
    const absent = { ...makeDeps({ "agy --version": missing }), resolveAgyInstall: install("native") };
    await expect(createProviderUpdateService({}, absent).check("agy")).resolves.toMatchObject({
      state: "not_installed",
      reason: "cli_not_found",
    });
  });

  it("runs agy update on an official install and brew on a Homebrew one", async () => {
    const native = {
      ...makeDeps({ ...moved("agy"), "agy update": result("Updated to 1.5.14") }),
      resolveAgyInstall: install("native"),
    };
    await expect(createProviderUpdateService({}, native).apply("agy")).resolves.toMatchObject({
      provider: "agy",
      ok: true,
      exitCode: 0,
      output: "Updated to 1.5.14",
    });
    expect(native.runCommand).toHaveBeenCalledWith("agy", ["update"], expect.objectContaining({ timeoutMs: 600_000 }));

    const brew = {
      ...makeDeps({
        ...moved("agy"),
        "/opt/homebrew/bin/brew upgrade --cask antigravity-cli": result("==> Upgrading antigravity-cli"),
      }),
      resolveAgyInstall: install("homebrew"),
    };
    await expect(createProviderUpdateService({}, brew).apply("agy")).resolves.toMatchObject({
      provider: "agy",
      ok: true,
      exitCode: 0,
      output: "==> Upgrading antigravity-cli",
    });
    expect(brew.runCommand).toHaveBeenCalledWith(
      "/opt/homebrew/bin/brew",
      ["upgrade", "--cask", "antigravity-cli"],
      expect.objectContaining({ timeoutMs: 600_000 }),
    );

    const unknown = { ...makeDeps({}), resolveAgyInstall: install("unknown") };
    await expect(createProviderUpdateService({}, unknown).apply("agy")).resolves.toMatchObject({
      ok: false,
      reason: "install_method_unknown",
    });
    expect(commandsRun(unknown)).toEqual(["agy --version"]);
  });
});
