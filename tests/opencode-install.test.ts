import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { latestOpencode2, opencodeInstallAt, resolveOpencodeInstall } from "../src/opencode-install.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function executable(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
}

describe("opencodeInstallAt", () => {
  const home = "/Users/u";
  it("tells Homebrew, the curl installer and each package manager apart", () => {
    expect(opencodeInstallAt("/opt/homebrew/Cellar/opencode/2.4.1/bin/opencode", home))
      .toEqual({ kind: "homebrew", formula: "opencode", brew: "/opt/homebrew/bin/brew" });
    expect(opencodeInstallAt("/Users/u/.opencode/bin/opencode", home)).toEqual({ kind: "curl" });
    expect(opencodeInstallAt("/opt/homebrew/lib/node_modules/@opencode/cli/bin/opencode.exe", home)).toEqual({ kind: "npm" });
    expect(opencodeInstallAt("/Users/u/.bun/install/global/node_modules/@opencode/cli/bin/opencode", home)).toEqual({ kind: "bun" });
    expect(opencodeInstallAt("/Users/u/Library/pnpm/global/5/.pnpm/@opencode+cli@2.4.4/node_modules/@opencode/cli/bin/opencode", home))
      .toEqual({ kind: "pnpm" });
    expect(opencodeInstallAt("/Users/u/.config/yarn/global/node_modules/@opencode/cli/bin/opencode", home)).toEqual({ kind: "yarn" });
  });

  it("vouches only for global installs, never a project's own node_modules", () => {
    expect(opencodeInstallAt("/Users/u/code/app/node_modules/@opencode/cli/bin/opencode", home)).toEqual({ kind: "unknown" });
    expect(opencodeInstallAt("C:/Users/u/AppData/Roaming/npm/node_modules/@opencode/cli/bin/opencode.exe", home)).toEqual({ kind: "npm" });
  });

  it("vouches for nothing else, including OpenCode 1.x's package", () => {
    expect(opencodeInstallAt("/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode.exe", home)).toEqual({ kind: "unknown" });
    expect(opencodeInstallAt("/opt/homebrew/Cellar/other/1.0.0/bin/opencode", home)).toEqual({ kind: "unknown" });
    expect(opencodeInstallAt("/usr/local/bin/opencode", home)).toEqual({ kind: "unknown" });
  });
});

describe.skipIf(process.platform === "win32")("resolveOpencodeInstall", () => {
  it("follows PATH and symlinks to the real binary", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-install-"));
    dirs.push(root);
    executable(join(root, ".opencode", "bin", "opencode"));
    expect(await resolveOpencodeInstall("opencode", { PATH: join(root, ".opencode", "bin"), HOME: root })).toEqual({ kind: "curl" });

    const real = join(root, "lib", "node_modules", "@opencode", "cli", "bin", "opencode");
    executable(real);
    mkdirSync(join(root, "bin"));
    symlinkSync(real, join(root, "bin", "opencode"));
    expect(await resolveOpencodeInstall("opencode", { PATH: join(root, "bin"), HOME: root })).toEqual({ kind: "npm" });
    expect(await resolveOpencodeInstall("opencode", { PATH: join(root, "nothing"), HOME: root })).toEqual({ kind: "unknown" });
  });
});

describe("resolveOpencodeInstall on Windows", () => {
  const windows = { platform: "win32" as const };
  const file = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  };

  it("finds the package behind an npm or bun shim", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-install-win-"));
    dirs.push(root);
    const npm = join(root, "AppData", "Roaming", "npm");
    file(join(npm, "opencode.cmd"));
    file(join(npm, "node_modules", "@opencode", "cli", "package.json"));
    expect(await resolveOpencodeInstall("opencode", { Path: npm, HOME: root }, windows)).toEqual({ kind: "npm" });

    const bun = join(root, ".bun", "bin");
    file(join(bun, "opencode.exe"));
    file(join(root, ".bun", "install", "global", "node_modules", "@opencode", "cli", "package.json"));
    expect(await resolveOpencodeInstall("opencode", { Path: bun, HOME: root }, windows)).toEqual({ kind: "bun" });
  });
});

describe("latestOpencode2", () => {
  it("takes the latest tag on major 2, else the newest stable 2.x release", () => {
    expect(latestOpencode2(JSON.stringify({ "dist-tags": { latest: "2.4.4" }, versions: { "2.4.4": {} } }))).toBe("2.4.4");
    expect(latestOpencode2(JSON.stringify({
      "dist-tags": { latest: "3.0.0" },
      versions: { "2.3.9": {}, "2.10.1": {}, "2.11.0-beta.1": {}, "3.0.0": {}, "0.0.0-dev-1392": {} },
    }))).toBe("2.10.1");
    expect(latestOpencode2("not json")).toBeNull();
    expect(latestOpencode2(JSON.stringify({ versions: { "3.0.0": {} } }))).toBeNull();
  });
});
