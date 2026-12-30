import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { agyAcpLaunch } from "../src/agy/client.js";
import { agyGeminiDir } from "../src/agy/paths.js";

/** The variables of `env` that Windows would read as `name`. */
const named = (env: Record<string, string>, name: string) =>
  Object.entries(env)
    .filter(([key]) => key.toUpperCase() === name)
    .map(([, value]) => value);

describe("agy's environment on Windows", () => {
  const given = {
    ssh_connection: "10.0.0.5 51234 10.0.0.9 22",
    Gemini_Home: "/old",
    browser: "edge",
    agy_cli_disable_auto_update: "0",
  };
  const { env } = agyAcpLaunch({ env: given, geminiDir: "/new" }, "win32");

  it("keeps a real SSH_CONNECTION, however it is spelled", () => {
    expect(named(env, "SSH_CONNECTION")).toEqual(["10.0.0.5 51234 10.0.0.9 22"]);
  });

  it("holds each variable the runner sets once, with the runner's value", () => {
    expect(named(env, "GEMINI_HOME")).toEqual([resolve("/new")]);
    expect(named(env, "AGY_CLI_DISABLE_AUTO_UPDATE")).toEqual(["1"]);
    expect(named(env, "BROWSER")).not.toContain("edge");
  });
});

it("starts agy with a relative GEMINI_HOME read from this process's folder, where the runner looks for its files", () => {
  const env = { GEMINI_HOME: "accounts/work" };
  const launched = agyAcpLaunch({ env }).env.GEMINI_HOME;
  expect(launched).toBe(resolve("accounts/work"));
  expect(agyGeminiDir({ env })).toBe(launched);
});
