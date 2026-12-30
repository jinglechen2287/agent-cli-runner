import { vi } from "vitest";
import { classifyClaudeInstall, parseClaudeDoctor } from "../../src/updates/claude-install.js";
import { type ProviderUpdateCommandResult, type ProviderUpdateServiceDeps } from "../../src/provider-updates.js";

export const NOW = new Date("2026-07-25T12:00:00.000Z");

export function result(
  stdout: string,
  options: { stderr?: string; exitCode?: number } = {},
): ProviderUpdateCommandResult {
  return {
    stdout,
    stderr: options.stderr ?? "",
    exitCode: options.exitCode ?? 0,
  };
}

export function commandKey(executable: string, args: readonly string[]): string {
  return `${executable} ${args.join(" ")}`;
}

/** The versions `<cli> --version` says before an update and after it. */
export const moved = (cli: string, before = "1.0.0", after = "1.0.1") => ({
  [`${cli} --version`]: [result(before), result(after)],
});

/** `commands` answers each command. One with a list answers from it in turn. */
export function makeDeps(
  commands: Record<string, ProviderUpdateCommandResult | Error | ProviderUpdateCommandResult[]>,
  latest: Record<string, string | Error> = {},
): ProviderUpdateServiceDeps {
  return {
    now: () => NOW,
    runCommand: vi.fn(async (executable, args) => {
      const known = commands[commandKey(executable, args)];
      const value = Array.isArray(known) ? known.shift() : known;
      if (!value) throw new Error(`Unexpected command: ${commandKey(executable, args)}`);
      if (value instanceof Error) throw value;
      return value;
    }),
    fetchText: vi.fn(async (url) => {
      const value = latest[url];
      if (!value) throw new Error(`Unexpected URL: ${url}`);
      if (value instanceof Error) throw value;
      return value;
    }),
    // The real resolvers follow the executable on this machine's PATH; these
    // read only what doctor printed, so a test never depends on the host.
    resolveClaudeInstall: claudeAt(null),
    resolveCodexInstall: vi.fn(async () => ({ kind: "other" as const })),
    resolveAgyInstall: vi.fn(async () => ({ kind: "unknown" as const })),
    resolveOpencodeInstall: vi.fn(async () => ({ kind: "unknown" as const })),
  };
}

/** A Claude install resolver that sees the executable at `realPath`. */
export function claudeAt(realPath: string | null) {
  return vi.fn(async (_executable: string, _env: NodeJS.ProcessEnv, doctorOutput: string | null) =>
    classifyClaudeInstall(realPath, doctorOutput === null ? null : parseClaudeDoctor(doctorOutput)),
  );
}

export const CONFIG_INSTALL_METHOD: Record<string, string> = {
  native: "native",
  "npm-global": "global",
  "npm-local": "local",
};

/** `claude doctor` output. `running` null leaves out the Running line, as
 * builds before it did. */
export function claudeDoctor(
  running: string | null = "native",
  channel = "latest",
  extra: { packageManager?: string; path?: string; configInstallMethod?: string } = {},
): ProviderUpdateCommandResult {
  const config = extra.configInstallMethod ?? CONFIG_INSTALL_METHOD[running ?? ""] ?? "unknown";
  return result(
    [
      "Claude Code doctor",
      "",
      ...(running ? [`Running: ${running} (2.1.219)`] : []),
      ...(extra.packageManager ? [`Package manager: ${extra.packageManager}`] : []),
      ...(extra.path ? [`Path: ${extra.path}`] : []),
      `Config install method: ${config}`,
      "Auto-updates: enabled",
      `Auto-update channel: ${channel}`,
    ].join("\n"),
  );
}

export const commandsRun = (deps: ProviderUpdateServiceDeps) =>
  vi.mocked(deps.runCommand!).mock.calls.map(([executable, args]) => commandKey(executable, args));

export function codexDoctor(latestVersion: string, exitCode = 0): ProviderUpdateCommandResult {
  return result(
    JSON.stringify({
      checks: {
        "updates.status": {
          details: {
            "latest version": latestVersion,
          },
        },
      },
    }),
    { exitCode },
  );
}
