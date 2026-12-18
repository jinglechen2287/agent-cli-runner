import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { codexInstallAt, parseCodexReleaseTag, resolveCodexInstall } from "../src/codex-install.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("codexInstallAt", () => {
  const codexHome = "/Users/u/.codex";

  it("identifies a Homebrew codex cask", () => {
    expect(codexInstallAt("/opt/homebrew/Caskroom/codex/0.179.0/codex-aarch64-apple-darwin", codexHome)).toEqual({
      kind: "homebrew",
      cask: "codex",
      brew: "/opt/homebrew/bin/brew",
    });
  });

  it("ignores a non-codex Homebrew cask", () => {
    expect(codexInstallAt("/opt/homebrew/Caskroom/other-codex/0.179.0/codex", codexHome)).toEqual({ kind: "other" });
  });

  it("identifies the standalone installer under codexHome", () => {
    expect(codexInstallAt("/Users/u/.codex/packages/standalone/releases/0.179.0-aarch64-apple-darwin/bin/codex", codexHome)).toEqual({
      kind: "standalone",
    });
  });

  it.each([
    ["bun", "/Users/u/.bun/install/global/node_modules/@openai/codex/bin/codex.js"],
    ["pnpm", "/Users/u/Library/pnpm/global/5/node_modules/@openai/codex/bin/codex.js"],
    ["npm", "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js"],
    ["npm", "/usr/local/npm/node_modules/@openai/codex/bin/codex.js"],
  ] as const)("identifies a global %s install", (kind, path) => {
    expect(codexInstallAt(path, codexHome)).toEqual({ kind });
  });

  it("leaves yarn and unrecognized paths to the doctor fallback", () => {
    expect(codexInstallAt("/Users/u/.config/yarn/global/node_modules/@openai/codex/bin/codex.js", codexHome)).toEqual({ kind: "other" });
    expect(codexInstallAt("/Users/u/project/node_modules/@openai/codex/bin/codex.js", codexHome)).toEqual({ kind: "other" });
    expect(codexInstallAt("/usr/local/bin/codex", codexHome)).toEqual({ kind: "other" });
  });
});

describe("parseCodexReleaseTag", () => {
  it("extracts the version from a GitHub latest-release redirect", () => {
    expect(parseCodexReleaseTag("https://github.com/openai/codex/releases/tag/rust-v0.179.0")).toBe("0.179.0");
    expect(parseCodexReleaseTag("https://github.com/openai/codex/releases/tag/v0.180.0-alpha.1")).toBe("0.180.0-alpha.1");
    expect(parseCodexReleaseTag("/openai/codex/releases/tag/rust-v0.181.2?foo=1")).toBe("0.181.2");
  });

  it("returns null for non-release URLs", () => {
    expect(parseCodexReleaseTag("https://github.com/openai/codex/releases")).toBeNull();
    expect(parseCodexReleaseTag("")).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("resolveCodexInstall", () => {
  it("follows symlinks on PATH to detect standalone installs under CODEX_HOME", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-install-"));
    dirs.push(root);
    const codexHome = join(root, "custom-codex");
    const releaseBin = join(codexHome, "packages", "standalone", "releases", "0.179.0-aarch64-apple-darwin", "bin");
    mkdirSync(releaseBin, { recursive: true });
    const real = join(releaseBin, "codex");
    writeFileSync(real, "#!/bin/sh\n");
    chmodSync(real, 0o755);
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    symlinkSync(real, join(binDir, "codex"));

    await expect(resolveCodexInstall("codex", { PATH: binDir, HOME: root, CODEX_HOME: codexHome })).resolves.toEqual({
      kind: "standalone",
    });
    // Also works when HOME is behind a symlink (such as /var -> /private/var on macOS).
    await expect(resolveCodexInstall("codex", { PATH: binDir, HOME: realpathSync(root), CODEX_HOME: codexHome })).resolves.toEqual({
      kind: "standalone",
    });
  });
});
