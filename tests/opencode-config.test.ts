import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { opencodeChildEnv, opencodeLaunch, parseJsonc } from "../src/opencode-config.js";

const content = (env: Record<string, string>) => JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "null");

describe("opencodeLaunch", () => {
  it("adds nothing without a permission mode", () => {
    expect(opencodeLaunch({ role: "session" })).toEqual({
      config: {},
      disableProjectConfig: false,
      answerOnce: false,
    });
  });

  it("asks for everything but reads in manual mode, keeping .env reads asked", () => {
    const { config } = opencodeLaunch({ role: "session", permissionMode: "manual" });
    expect(config.permissions).toEqual([
      { action: "*", resource: "*", effect: "ask" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "glob", resource: "*", effect: "allow" },
      { action: "grep", resource: "*", effect: "allow" },
      { action: "skill", resource: "*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: "*.env.*", effect: "ask" },
      { action: "read", resource: "*.env.example", effect: "allow" },
      { action: "external_directory", resource: "*", effect: "ask" },
      { action: "question", resource: "*", effect: "deny" },
    ]);
  });

  it("allows edits in acceptEdits mode before asking for outside folders", () => {
    const rules = opencodeLaunch({ role: "session", permissionMode: "acceptEdits" }).config.permissions as unknown[];
    expect(rules.at(-3)).toEqual({ action: "edit", resource: "*", effect: "allow" });
    expect(rules.at(-2)).toEqual({ action: "external_directory", resource: "*", effect: "ask" });
  });

  it.each([
    { role: "session", permissionMode: "manual" },
    { role: "session", permissionMode: "acceptEdits" },
    { role: "session", permissionMode: "bypassPermissions" },
    { role: "session", permissionMode: "plan" },
    { role: "session", permissionMode: "plan", config: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } },
    { role: "session", permissionMode: "bypassPermissions", config: { permissions: [{ action: "question", resource: "*", effect: "allow" }] } },
    { role: "side-fork", permissionMode: "bypassPermissions", config: { permissions: [{ action: "*", resource: "*", effect: "allow" }] } },
  ] as const)("denies the question tool last, after the host's own rules, in $role $permissionMode", (input) => {
    const { config } = opencodeLaunch(input);
    expect((config.permissions as unknown[]).at(-1)).toEqual({ action: "question", resource: "*", effect: "deny" });
  });

  it("allows everything but the question tool in bypassPermissions mode and answers requests once", () => {
    expect(opencodeLaunch({ role: "session", permissionMode: "bypassPermissions" })).toEqual({
      config: {
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "question", resource: "*", effect: "deny" },
        ],
      },
      disableProjectConfig: false,
      answerOnce: true,
    });
  });

  it("holds plan mode read-only with policies and no project config", () => {
    const launch = opencodeLaunch({ role: "session", permissionMode: "plan" });
    expect(launch.mode).toBe("plan");
    expect(launch.disableProjectConfig).toBe(true);
    expect(launch.config.policies).toEqual([
      { action: "tool.use", resource: "*", effect: "deny" },
      ...["read", "glob", "grep", "webfetch", "websearch", "skill", "subagent", "external_directory"]
        .map((action) => ({ action: "tool.use", resource: `${action}:*`, effect: "allow" })),
    ]);
  });

  it("lets host config follow a preset, appending its rules after the preset's", () => {
    const launch = opencodeLaunch({
      role: "session",
      permissionMode: "plan",
      config: {
        model: "opencode/big-pickle",
        policies: [{ action: "tool.use", resource: "shell:*", effect: "allow" }],
        permissions: [{ action: "edit", resource: "frames/*", effect: "allow" }],
      },
    });
    expect(launch.config.model).toBe("opencode/big-pickle");
    expect((launch.config.policies as unknown[]).at(-1)).toEqual({ action: "tool.use", resource: "shell:*", effect: "allow" });
    expect((launch.config.permissions as unknown[])[0]).toEqual({ action: "edit", resource: "frames/*", effect: "allow" });
  });

  it("keeps a side fork read-only and without subagents whatever host config says", () => {
    const launch = opencodeLaunch({
      role: "side-fork",
      permissionMode: "bypassPermissions",
      config: { policies: [{ action: "tool.use", resource: "*", effect: "allow" }] },
    });
    const policies = launch.config.policies as Array<{ resource: string; effect: string }>;
    expect(policies[0]).toEqual({ action: "tool.use", resource: "*", effect: "allow" });
    expect(policies[1]).toEqual({ action: "tool.use", resource: "*", effect: "deny" });
    expect(policies.some((policy) => policy.resource === "subagent:*")).toBe(false);
    expect(launch).toMatchObject({ mode: "plan", disableProjectConfig: true, answerOnce: false });
  });

  it("denies every tool, MCP server and plugin in an isolated run", () => {
    expect(opencodeLaunch({ role: "isolated" })).toEqual({
      config: {
        policies: [
          { action: "tool.use", resource: "*", effect: "deny" },
          { action: "mcp.use", resource: "*", effect: "deny" },
          { action: "plugin.use", resource: "*", effect: "deny" },
        ],
      },
      disableProjectConfig: true,
      answerOnce: false,
    });
  });
});

describe("opencodeChildEnv", () => {
  it("strips nesting guards and writes no config when there is none", () => {
    const env = opencodeChildEnv({ PATH: "/bin", OPENCODE: "1", OPENCODE_SESSION_ID: "s" }, opencodeLaunch({ role: "session" }));
    expect(env).toEqual({ PATH: "/bin" });
  });

  it("merges the host's config content under the launch config and sets the project flag", () => {
    const env = opencodeChildEnv(
      {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          theme: "dark",
          policies: [{ action: "tool.use", resource: "shell:*", effect: "allow" }],
          agents: { build: { model: "a" } },
        }),
      },
      opencodeLaunch({ role: "session", permissionMode: "plan", config: { agents: { build: { prompt: "p" } } } }),
    );
    const merged = content(env);
    expect(merged.theme).toBe("dark");
    expect(merged.agents).toEqual({ build: { model: "a", prompt: "p" } });
    expect(merged.policies[0]).toEqual({ action: "tool.use", resource: "shell:*", effect: "allow" });
    expect(merged.policies[1]).toEqual({ action: "tool.use", resource: "*", effect: "deny" });
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
  });

  it("reads host config content written as JSONC, and refuses content it cannot read", () => {
    const env = opencodeChildEnv(
      { OPENCODE_CONFIG_CONTENT: '{\n  // a comment\n  "theme": "dark", /* more */\n  "url": "http://x//y",\n}' },
      opencodeLaunch({ role: "session", permissionMode: "bypassPermissions" }),
    );
    expect(content(env)).toMatchObject({ theme: "dark", url: "http://x//y", permissions: [{ action: "*", effect: "allow" }, { action: "question", effect: "deny" }] });
    expect(() => opencodeChildEnv({ OPENCODE_CONFIG_CONTENT: "not json" }, opencodeLaunch({ role: "session", permissionMode: "manual" })))
      .toThrow("OPENCODE_CONFIG_CONTENT");
  });

  it("switches project config off under both of OpenCode's names", () => {
    const env = opencodeChildEnv({ OPENCODE_CONFIG_PROJECT_DISABLE: "false" }, opencodeLaunch({ role: "session", permissionMode: "plan" }));
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1");
  });

  it("folds an inherited config file under a read-only mode's policies, so they still win", () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-config-"));
    try {
      const file = join(dir, "opencode.jsonc");
      writeFileSync(file, '{ "model": "anthropic/x", "policies": [{ "action": "tool.use", "resource": "*", "effect": "allow" }] }');
      const env = opencodeChildEnv({ OPENCODE_CONFIG: file }, opencodeLaunch({ role: "session", permissionMode: "plan" }));
      expect(env.OPENCODE_CONFIG).toBeUndefined();
      const merged = content(env);
      expect(merged.model).toBe("anthropic/x");
      expect(merged.policies[0]).toEqual({ action: "tool.use", resource: "*", effect: "allow" });
      expect(merged.policies[1]).toEqual({ action: "tool.use", resource: "*", effect: "deny" });
      // Outside a read-only mode the file stays OpenCode's to read.
      expect(opencodeChildEnv({ OPENCODE_CONFIG: file }, opencodeLaunch({ role: "session" })).OPENCODE_CONFIG).toBe(file);
      expect(() => opencodeChildEnv({ OPENCODE_CONFIG: join(dir, "missing.json") }, opencodeLaunch({ role: "isolated" })))
        .toThrow("OPENCODE_CONFIG");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("parseJsonc", () => {
  it("drops comments and trailing commas outside strings", () => {
    expect(parseJsonc('{"a": [1, 2,], "b": "/* kept */", // gone\n}')).toEqual({ a: [1, 2], b: "/* kept */" });
  });
});
