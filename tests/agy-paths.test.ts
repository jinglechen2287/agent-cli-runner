import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agyDataPlace, agyDataRoot, isAgyId, literalPath } from "../src/agy/paths.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("agyDataRoot", () => {
  it("finds the home variables in any case on Windows, whose names have none", () => {
    const root = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => agyDataRoot({ env, platform });
    expect(root({ Gemini_Home: "/h", HOME: "/home/u" }, "win32")).toBe(resolve("/h", "antigravity-cli"));
    expect(root({ UserProfile: "/users/u" }, "win32")).toBe(join("/users/u", ".gemini", "antigravity-cli"));
    expect(root({ Gemini_Home: "/h", HOME: "/home/u" }, "linux")).toBe(join("/home/u", ".gemini", "antigravity-cli"));
  });

  it("prefers geminiDir, then GEMINI_HOME, then HOME/.gemini", () => {
    expect(agyDataRoot({ geminiDir: "/g", env: { GEMINI_HOME: "/h", HOME: "/home/u" } })).toBe(
      resolve("/g", "antigravity-cli"),
    );
    expect(agyDataRoot({ env: { GEMINI_HOME: "/h", HOME: "/home/u" } })).toBe(resolve("/h", "antigravity-cli"));
    expect(agyDataRoot({ env: { HOME: "/home/u" } })).toBe(join("/home/u", ".gemini", "antigravity-cli"));
    expect(agyDataRoot({ env: { USERPROFILE: "C:/Users/u" } })).toBe(join("C:/Users/u", ".gemini", "antigravity-cli"));
  });

  it("joins appDataDir beneath the gemini dir", () => {
    // agy is told nothing of an empty one, so it uses its own.
    expect(agyDataRoot({ geminiDir: "/g", appDataDir: "", env: {} })).toBe(agyDataRoot({ geminiDir: "/g", env: {} }));
    expect(agyDataRoot({ geminiDir: "/g", appDataDir: "antigravity-acp", env: {} })).toBe(
      resolve("/g", "antigravity-acp"),
    );
  });
});

describe("isAgyId", () => {
  it("accepts uuids and refuses anything that could leave a directory", () => {
    expect(isAgyId("9fa4d9a3-4137-4cbe-a8c6-5818dbac6560")).toBe(true);
    expect(isAgyId("call_12156881786425950430")).toBe(true);
    for (const bad of ["", "..", "../x", "a/b", "a\\b", "a.b"]) expect(isAgyId(bad)).toBe(false);
  });
});

describe("literalPath", () => {
  it("returns an existing path whose segments are not links", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-paths-"));
    roots.push(root);
    mkdirSync(join(root, "brain", "s1"), { recursive: true });
    writeFileSync(join(root, "brain", "s1", "f.json"), "{}");
    await expect(literalPath(root, ["brain", "s1", "f.json"])).resolves.toBe(join(root, "brain", "s1", "f.json"));
    await expect(literalPath(root, ["brain", "missing"])).resolves.toBeUndefined();
  });

  it("refuses a link anywhere below the root, and segments that climb out", async () => {
    const root = mkdtempSync(join(tmpdir(), "agy-paths-"));
    const outside = mkdtempSync(join(tmpdir(), "agy-outside-"));
    roots.push(root, outside);
    mkdirSync(join(root, "brain"));
    symlinkSync(outside, join(root, "brain", "s1"), "junction");
    await expect(literalPath(root, ["brain", "s1"])).resolves.toBeUndefined();
    await expect(literalPath(root, ["..", "x"])).resolves.toBeUndefined();
    await expect(literalPath(root, ["brain/s1"])).resolves.toBeUndefined();
  });
});

it("keeps a relative GEMINI_HOME where it led when it was read, though this process moves to another folder", () => {
  const before = process.cwd();
  const elsewhere = mkdtempSync(join(tmpdir(), "agy-elsewhere-"));
  const { data, root } = agyDataPlace({ env: { GEMINI_HOME: "accounts/work" } });
  try {
    process.chdir(elsewhere);
    expect(agyDataPlace(data).root).toBe(root);
  } finally {
    process.chdir(before);
    rmSync(elsewhere, { recursive: true, force: true });
  }
});
