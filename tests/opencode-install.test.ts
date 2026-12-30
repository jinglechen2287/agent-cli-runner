import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { latestOpencode2, opencodeInstallAt, resolveOpencodeInstall } from "../src/updates/opencode-install.js";
import { globalNpmManagerAt } from "../src/updates/npm-global.js";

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
  /** What each manager answers when asked where its global packages are. */
  const folders = {
    npm: "/opt/homebrew/lib/node_modules",
    pnpm: "/Users/u/Library/pnpm/global/5/node_modules",
    yarn: "/Users/u/.config/yarn/global",
  };
  const answering = (answers: Partial<typeof folders>) => async (manager: keyof typeof folders) =>
    answers[manager] ?? null;
  const at = (path: string, answers: Partial<typeof folders> = folders, env: NodeJS.ProcessEnv = {}) =>
    opencodeInstallAt(path, home, {
      platform: "darwin",
      env: { HOME: home, ...env },
      globalFolder: answering(answers),
    });
  const onWindows = (path: string, answers: Partial<typeof folders> = {}, env: NodeJS.ProcessEnv = {}) =>
    opencodeInstallAt(path, "C:/Users/u", {
      platform: "win32",
      env: { UserProfile: "C:\\Users\\u", AppData: "C:\\Users\\u\\AppData\\Roaming", ...env },
      globalFolder: answering(answers),
    });

  it("tells Homebrew, the curl installer and each package manager apart", async () => {
    expect(await at("/opt/homebrew/Cellar/opencode/2.4.1/bin/opencode")).toEqual({
      kind: "homebrew",
      formula: "opencode",
      brew: "/opt/homebrew/bin/brew",
    });
    expect(await at("/Users/u/.opencode/bin/opencode")).toEqual({ kind: "curl" });
    expect(await at("/opt/homebrew/lib/node_modules/@opencode/cli/bin/opencode.exe")).toEqual({ kind: "npm" });
    expect(await at("/Users/u/.bun/install/global/node_modules/@opencode/cli/bin/opencode")).toEqual({ kind: "bun" });
    expect(await at("/Users/u/Library/pnpm/global/5/node_modules/@opencode/cli/bin/opencode")).toEqual({
      kind: "pnpm",
    });
    expect(await at("/Users/u/.config/yarn/global/node_modules/@opencode/cli/bin/opencode")).toEqual({ kind: "yarn" });
  });

  it("finds each folder of a home that is named with a slash at its end", async () => {
    const slashed = (path: string) =>
      opencodeInstallAt(path, `${home}/`, {
        platform: "darwin",
        env: { HOME: `${home}/` },
        globalFolder: answering(folders),
      });
    expect(await slashed("/Users/u/.opencode/bin/opencode")).toEqual({ kind: "curl" });
    expect(await slashed("/Users/u/.bun/install/global/node_modules/@opencode/cli/bin/opencode")).toEqual({
      kind: "bun",
    });
  });

  it.each([
    "/Users/u/code/app/node_modules/@opencode/cli/bin/opencode",
    // Projects in folders npm's own global layouts are named after.
    "/work/npm/node_modules/@opencode/cli/bin/opencode",
    "/work/lib/node_modules/@opencode/cli/bin/opencode",
    // And in folders named after the other managers' own.
    "/work/.bun/install/global/project/node_modules/@opencode/cli/bin/opencode",
    "/work/pnpm/global/project/node_modules/@opencode/cli/bin/opencode",
    "/work/yarn/global/project/node_modules/@opencode/cli/bin/opencode",
    // And within the other managers' own.
    "/Users/u/.bun/install/global/project/node_modules/@opencode/cli/bin/opencode",
    "/Users/u/Library/pnpm/global/5/project/node_modules/@opencode/cli/bin/opencode",
    "/Users/u/.config/yarn/global/project/node_modules/@opencode/cli/bin/opencode",
    // A copy another global package depends on.
    "/Users/u/.bun/install/global/node_modules/other/node_modules/@opencode/cli/bin/opencode",
  ])("leaves a project's own copy at %s to the project", async (path) => {
    expect(await at(path)).toEqual({ kind: "unknown" });
  });

  it.each([
    ["npm", "/opt/homebrew/lib/node_modules/@opencode/cli/bin/opencode"],
    ["pnpm", "/Users/u/Library/pnpm/global/5/node_modules/@opencode/cli/bin/opencode"],
    ["yarn", "/Users/u/.config/yarn/global/node_modules/@opencode/cli/bin/opencode"],
  ])("vouches for no %s install when it doesn't say where it keeps them", async (_manager, path) => {
    expect(await at(path, {})).toEqual({ kind: "unknown" });
  });

  it.each([
    ["BUN_INSTALL_GLOBAL_DIR", { BUN_INSTALL_GLOBAL_DIR: "/opt/globals", BUN_INSTALL: "/opt/bun" }, "/opt/globals"],
    ["BUN_INSTALL", { BUN_INSTALL: "/opt/bun", XDG_CACHE_HOME: "/cache" }, "/opt/bun/install/global"],
    ["XDG_CACHE_HOME", { XDG_CACHE_HOME: "/cache" }, "/cache/.bun/install/global"],
  ])("looks for bun's global folder where %s puts it", async (_name, env, folder) => {
    expect(await at(`${folder}/node_modules/@opencode/cli/bin/opencode`, folders, env)).toEqual({ kind: "bun" });
    expect(await at("/Users/u/.bun/install/global/node_modules/@opencode/cli/bin/opencode", folders, env)).toEqual({
      kind: "unknown",
    });
  });

  it("takes npm's folder in APPDATA on Windows, the one npm names, or bun's own, and no other", async () => {
    expect(
      await onWindows("C:\\Users\\U\\AppData\\Roaming\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe"),
    ).toEqual({ kind: "npm" });
    expect(await onWindows("C:\\work\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe")).toEqual({
      kind: "unknown",
    });
    expect(
      await onWindows("D:\\node\\node_modules\\@opencode\\cli\\bin\\opencode.exe", { npm: "D:\\node\\node_modules" }),
    ).toEqual({ kind: "npm" });
    expect(
      await onWindows("C:\\Users\\U\\.bun\\install\\global\\node_modules\\@opencode\\cli\\bin\\opencode.exe"),
    ).toEqual({ kind: "bun" });
  });

  it("looks for bun's global folder on Windows in XDG_CACHE_HOME, else in the user's profile whatever HOME says", async () => {
    const bunAt = (folder: string) =>
      `${folder}\\.bun\\install\\global\\node_modules\\@opencode\\cli\\bin\\opencode.exe`;
    expect(await onWindows(bunAt("D:\\cache"), {}, { XDG_CACHE_HOME: "D:\\cache" })).toEqual({ kind: "bun" });
    expect(await onWindows(bunAt("C:\\Users\\u"), {}, { HOME: "D:\\msys\\u" })).toEqual({ kind: "bun" });
  });

  it("vouches for nothing else, including OpenCode 1.x's package", async () => {
    expect(await at("/opt/homebrew/lib/node_modules/opencode-ai/bin/opencode.exe")).toEqual({ kind: "unknown" });
    expect(await at("/opt/homebrew/Cellar/other/1.0.0/bin/opencode")).toEqual({ kind: "unknown" });
    expect(await at("/usr/local/bin/opencode")).toEqual({ kind: "unknown" });
  });
});

describe("globalNpmManagerAt", () => {
  it.each(["@opencode/cli", "opencode-cli"])("goes by the copy of %s that is nearest to the binary", async (name) => {
    const modules = "/opt/homebrew/lib/node_modules";
    const at = (path: string) =>
      globalNpmManagerAt(`${modules}/${name}/${path}`, name, {
        platform: "darwin",
        env: { HOME: "/Users/u" },
        globalFolder: async (manager) => (manager === "npm" ? modules : null),
      });
    expect(await at("bin/opencode")).toBe("npm");
    expect(await at("node_modules/other/bin/opencode")).toBe("npm");
    expect(await at(`example/node_modules/${name}/bin/opencode`)).toBeNull();
    // Its folder is named as npm's global ones are.
    expect(await at(`example/lib/node_modules/${name}/bin/opencode`)).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("resolveOpencodeInstall", () => {
  it("follows PATH and symlinks to the real binary", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-install-"));
    dirs.push(root);
    // Named through a link on macOS, where the temp folder is one.
    const npm = { globalFolder: async () => join(root, "lib", "node_modules") };
    executable(join(root, ".opencode", "bin", "opencode"));
    expect(await resolveOpencodeInstall("opencode", { PATH: join(root, ".opencode", "bin"), HOME: root }, npm)).toEqual(
      { kind: "curl" },
    );

    const real = join(root, "lib", "node_modules", "@opencode", "cli", "bin", "opencode");
    executable(real);
    mkdirSync(join(root, "bin"));
    symlinkSync(real, join(root, "bin", "opencode"));
    expect(await resolveOpencodeInstall("opencode", { PATH: join(root, "bin"), HOME: root }, npm)).toEqual({
      kind: "npm",
    });
    expect(await resolveOpencodeInstall("opencode", { PATH: join(root, "nothing"), HOME: root }, npm)).toEqual({
      kind: "unknown",
    });
  });

  it("follows pnpm's link to the version it has installed, and takes no other in its store", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencode-install-pnpm-"));
    dirs.push(root);
    const modules = join(root, "pnpm", "global", "5", "node_modules");
    const stored = (version: string) =>
      join(root, "pnpm", "global", "5", ".pnpm", `@opencode+cli@${version}`, "node_modules", "@opencode", "cli");
    for (const version of ["2.4.3", "2.4.4"]) executable(join(stored(version), "bin", "opencode"));
    mkdirSync(join(modules, "@opencode"), { recursive: true });
    symlinkSync(stored("2.4.4"), join(modules, "@opencode", "cli"));
    const installed = (version: string) =>
      resolveOpencodeInstall(
        "opencode",
        { PATH: join(stored(version), "bin"), HOME: root },
        { globalFolder: async () => modules },
      );
    expect(await installed("2.4.4")).toEqual({ kind: "pnpm" });
    expect(await installed("2.4.3")).toEqual({ kind: "unknown" });
  });
});

describe("resolveOpencodeInstall on Windows", () => {
  const windows = { platform: "win32" as const, globalFolder: async () => null };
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
    expect(
      await resolveOpencodeInstall(
        "opencode",
        { Path: npm, UserProfile: root, AppData: join(root, "AppData", "Roaming") },
        windows,
      ),
    ).toEqual({ kind: "npm" });

    const bun = join(root, ".bun", "bin");
    file(join(bun, "opencode.exe"));
    file(join(root, ".bun", "install", "global", "node_modules", "@opencode", "cli", "package.json"));
    expect(await resolveOpencodeInstall("opencode", { Path: bun, UserProfile: root }, windows)).toEqual({
      kind: "bun",
    });

    const project = join(root, "work", "npm");
    file(join(project, "opencode.cmd"));
    file(join(project, "node_modules", "@opencode", "cli", "package.json"));
    expect(
      await resolveOpencodeInstall(
        "opencode",
        { Path: project, UserProfile: root, AppData: join(root, "AppData", "Roaming") },
        windows,
      ),
    ).toEqual({ kind: "unknown" });
  });
});

describe("a bun shim on Windows", () => {
  const install = async (shims: string[], packages: string[], env: (root: string) => NodeJS.ProcessEnv) => {
    const root = mkdtempSync(join(tmpdir(), "opencode-install-bun-"));
    dirs.push(root);
    const bin = join(root, ...shims);
    for (const file of [
      join(bin, "opencode.exe"),
      join(root, ...packages, "node_modules", "@opencode", "cli", "package.json"),
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "");
    }
    return resolveOpencodeInstall(
      "opencode",
      { Path: bin, UserProfile: root, ...env(root) },
      { platform: "win32", globalFolder: async () => null },
    );
  };

  it.each([
    [
      "BUN_INSTALL",
      ["tools", "Bun", "bin"],
      ["tools", "Bun", "install", "global"],
      (root: string) => ({ Bun_Install: join(root, "tools", "Bun") }),
    ],
    [
      "BUN_INSTALL_BIN and BUN_INSTALL_GLOBAL_DIR",
      ["shims"],
      ["globals"],
      (root: string) => ({
        BUN_INSTALL_BIN: join(root, "shims"),
        BUN_INSTALL_GLOBAL_DIR: join(root, "globals"),
      }),
    ],
  ])("leads to the package where %s says", async (_name, shims, packages, env) => {
    expect(await install(shims, packages, env)).toEqual({ kind: "bun" });
  });

  it("is told by its folder in any case", async () => {
    expect(await install([".Bun", "Bin"], [".bun", "install", "global"], () => ({}))).toEqual({ kind: "bun" });
  });

  it("vouches for nothing from a folder that isn't bun's", async () => {
    expect(await install(["elsewhere"], [".bun", "install", "global"], () => ({}))).toEqual({ kind: "unknown" });
  });
});

describe("latestOpencode2", () => {
  it("takes the latest tag on major 2, else the newest stable 2.x release", () => {
    expect(latestOpencode2(JSON.stringify({ "dist-tags": { latest: "2.4.4" }, versions: { "2.4.4": {} } }))).toBe(
      "2.4.4",
    );
    expect(
      latestOpencode2(
        JSON.stringify({
          "dist-tags": { latest: "3.0.0" },
          versions: { "2.3.9": {}, "2.10.1": {}, "2.11.0-beta.1": {}, "3.0.0": {}, "0.0.0-dev-1392": {} },
        }),
      ),
    ).toBe("2.10.1");
    expect(latestOpencode2("not json")).toBeNull();
    expect(latestOpencode2(JSON.stringify({ versions: { "3.0.0": {} } }))).toBeNull();
  });
});
