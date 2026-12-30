import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hermesSessionKey } from "../src/hermes/registry.js";

describe("a Hermes session's key", () => {
  const key = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = "linux", profile?: string) =>
    hermesSessionKey({ env, platform, profile }, "s1").text;
  const home = join("/no-such-home", ".hermes");

  it("is the same for the default home, named or not", () => {
    expect(key({ HOME: "/no-such-home" })).toBe(key({ HOME: "/no-such-home", HERMES_HOME: home }));
    expect(key({ HOME: "/no-such-home" })).toBe(key({ HERMES_HOME: join(home, ".", "x", "..") }));
  });

  it("reads HERMES_HOME in any case on Windows, and only there", () => {
    expect(key({ hermes_home: home }, "win32")).toBe(key({ HERMES_HOME: home }, "win32"));
    expect(key({ hermes_home: "/other", HOME: "/no-such-home" })).toBe(key({ HOME: "/no-such-home" }));
  });

  it("tells homes and profiles apart", () => {
    expect(key({ HERMES_HOME: "/a" })).not.toBe(key({ HERMES_HOME: "/b" }));
    expect(key({ HERMES_HOME: "/a" }, "linux", "work")).not.toBe(key({ HERMES_HOME: "/a" }));
  });
});
