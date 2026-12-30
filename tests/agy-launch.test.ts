import { describe, expect, it } from "vitest";
import { launchDifferences } from "../src/agy/process.js";

describe("launchDifferences", () => {
  const HOME = "/home/ada";

  it("ignores what agy is never handed", () => {
    expect(launchDifferences({ env: { HOME } }, { env: { HOME, ANTIGRAVITY_CONVERSATION_ID: "c1" } }, "linux")).toEqual(
      [],
    );
  });

  it("reads a variable's name in any case on Windows, and only there", () => {
    const [asked, launch] = [{ env: { HOME, gemini_api_key: "k" } }, { env: { HOME, GEMINI_API_KEY: "k" } }];
    expect(launchDifferences(asked, launch, "win32")).toEqual([]);
    expect(launchDifferences(asked, launch, "linux")).toHaveLength(2);
  });

  it("tells two launches apart whose data folder is the same, but not the settings agy reads", () => {
    expect(
      launchDifferences(
        { env: { HOME }, geminiDir: "/p/a", appDataDir: "data" },
        { env: { HOME }, geminiDir: "/p", appDataDir: "a/data" },
      ),
    ).toEqual(["data folder"]);
  });

  it("names an account variable that differs", () => {
    expect(
      launchDifferences({ env: { HOME, GEMINI_API_KEY: "a" } }, { env: { HOME, GEMINI_API_KEY: "b" } }, "win32"),
    ).toEqual(["`GEMINI_API_KEY`"]);
  });

  it("finds the data folder that a variable names in any case on Windows", () => {
    const [asked, launch] = [{ env: { HOME, gemini_home: "/data" } }, { env: { HOME, GEMINI_HOME: "/data" } }];
    expect(launchDifferences(asked, launch, "win32")).toEqual([]);
  });
});
