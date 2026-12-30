/** Claude's models: the aliases and efforts its CLI's `--help` names, or a fixed set when it can't be read. */
import { childEnv } from "../child-env.js";
import { execCli } from "../exec-cli.js";
import { errorMessage, withoutUndefined } from "../internal.js";
import { effortOptions, optionLabel, uniqueValues, type CatalogContents, type CatalogSource } from "./shared.js";
import type { ClaudeCliCapabilities, ModelCatalogDeps, ModelEffortOption, ModelOption } from "./types.js";

const CLAUDE_KNOWN_ALIASES = ["opus", "sonnet", "haiku"];
export const CLAUDE_FALLBACK_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

function optionBlock(help: string, option: string): string {
  const start = help.indexOf(option);
  if (start < 0) return "";
  const remainder = help.slice(start);
  const nextOption = remainder.slice(option.length).search(/\n\s{2}--[a-z]/i);
  return nextOption < 0 ? remainder : remainder.slice(0, option.length + nextOption);
}

export function parseClaudeCliHelp(help: string): ClaudeCliCapabilities {
  const modelHelp = optionBlock(help, "--model <model>");
  const aliasHelp = modelHelp.split(/\bor\s+a\s+model(?:'s)?\b/i)[0] ?? "";
  const aliases = uniqueValues([...aliasHelp.matchAll(/'([^']+)'/g)].map((match) => match[1] ?? "")).filter((alias) =>
    /^[a-z0-9][a-z0-9._[\]-]*$/i.test(alias),
  );
  const effortHelp = optionBlock(help, "--effort <level>");
  const effortList = effortHelp.match(/\(([^)]+)\)/)?.[1] ?? "";
  const efforts = uniqueValues(effortList.split(","));
  return { aliases, efforts };
}

export async function readClaudeCliCapabilities(
  executablePath: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ClaudeCliCapabilities> {
  // Same nesting-guard strip every other claude spawn applies, so
  // discovery still works for hosts running inside a Claude Code
  // session instead of silently degrading to the static fallback.
  const { stdout, stderr, exitCode } = await execCli(executablePath, ["--help"], {
    env: childEnv("claude", env),
    cwd,
    timeoutMs: 5_000,
    ...(signal ? { signal } : {}),
  });
  if (exitCode !== 0) throw new Error(`${executablePath} --help exited with code ${exitCode}`);
  return parseClaudeCliHelp(`${stdout}\n${stderr}`);
}

function claudeModels(capabilities: ClaudeCliCapabilities, hostDefault: string | undefined): ModelOption[] {
  // The help names some as examples only: Claude Code 2.1.358 takes `haiku` and doesn't say so.
  const aliases = uniqueValues([...capabilities.aliases, ...CLAUDE_KNOWN_ALIASES]);
  const discovered = uniqueValues(capabilities.efforts);
  // Claude Code names no default of its own. Where it doesn't say which efforts
  // it takes, the host's is as good as the fallback's.
  const effortIds = discovered.length > 0 ? discovered : uniqueValues([...CLAUDE_FALLBACK_EFFORTS, hostDefault ?? ""]);
  const defaultEffort = effortIds.find((effort) => effort === hostDefault) ?? null;
  // Fresh options for each model, so a host editing one model's leaves the
  // rest alone.
  const efforts = (): ModelEffortOption[] => effortOptions(effortIds);
  return [
    {
      id: "default",
      label: "Default",
      description: "Use the model selected by Claude Code and your account",
      efforts: efforts(),
      serviceTiers: [],
      defaultEffort,
      isDefault: true,
    },
    ...aliases
      .filter((alias) => alias !== "default")
      .map((alias) => ({
        id: alias,
        label: optionLabel(alias),
        description: `Latest model exposed by Claude Code's ${alias} alias`,
        efforts: efforts(),
        serviceTiers: [],
        defaultEffort,
        isDefault: false,
      })),
  ];
}

export async function claudeCatalog(
  { clis: { claude }, defaultEffort, cwd }: CatalogSource,
  discover: NonNullable<ModelCatalogDeps["getClaudeCapabilities"]>,
): Promise<CatalogContents> {
  let source: "claude-cli" | "claude-fallback" = "claude-cli";
  let discoveryError: string | undefined;
  let capabilities: ClaudeCliCapabilities;
  try {
    capabilities = await discover(claude.executable, cwd, claude.env);
  } catch (error) {
    source = "claude-fallback";
    discoveryError = errorMessage(error);
    capabilities = { aliases: [], efforts: [] };
  }
  return {
    source,
    ...withoutUndefined({ discoveryError }),
    supportsCustomModel: true,
    models: claudeModels(capabilities, defaultEffort),
  };
}
