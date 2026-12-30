/** Finding a CLI on PATH, and the command line that runs it, which on Windows goes through cmd.exe for a batch shim. */
import { accessSync, constants, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { extname, posix, resolve as resolvePath, win32 } from "node:path";
import { envValue } from "./child-env.js";

export interface ResolveExecutableOptions {
  /** The child's working directory: relative names and PATH entries resolve
   * against it, as spawn would resolve them. Defaults to `process.cwd()`. */
  cwd?: string | undefined;
  platform?: NodeJS.Platform;
}

/** Resolve a CLI name to an absolute path through `env.PATH`, the way a shell
 * would; a name that already contains a path separator is checked in place.
 * Returns undefined when nothing executable is found. */
export function resolveExecutable(
  name: string,
  env: NodeJS.ProcessEnv,
  { cwd = process.cwd(), platform = process.platform }: ResolveExecutableOptions = {},
): string | undefined {
  if (platform === "win32") return resolveWindowsExecutable(name, env, cwd);
  const isExecutable = (candidate: string): boolean => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  if (name.includes("/")) {
    const candidate = resolvePath(cwd, name);
    return isExecutable(candidate) ? candidate : undefined;
  }
  for (const dir of (env.PATH ?? "").split(posix.delimiter)) {
    if (!dir) continue;
    const candidate = resolvePath(cwd, dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** Where an executable really lives once PATH and links are followed, or null
 * when it can't be found. Null on Windows too: PATH holds shims there, and a
 * shim's own place says nothing of the program it runs. */
export async function resolveRealPath(
  executable: string,
  env: NodeJS.ProcessEnv,
  options: ResolveExecutableOptions = {},
): Promise<string | null> {
  if ((options.platform ?? process.platform) === "win32") return null;
  const found = resolveExecutable(executable, env, options);
  if (!found) return null;
  return realpath(found).catch(() => null);
}

/** Windows lookup: a file is runnable by its extension, so a bare name is
 * tried with each PATHEXT extension — never alone, which would pick the
 * extensionless shell script npm installs beside its `.cmd` shim. A name
 * that already has an extension is tried as it is first. */
function resolveWindowsExecutable(name: string, env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const extensions = (envValue(env, "PATHEXT", "win32") ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean)
    .map((extension) => extension.toLowerCase());
  const candidates = (base: string): string[] => [
    ...(extname(base) ? [base] : []),
    ...extensions.map((extension) => base + extension),
  ];
  const isFile = (candidate: string): boolean => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  if (/[\\/]/.test(name)) return candidates(resolvePath(cwd, name)).find(isFile);
  // Windows accepts quoted entries (`"C:\Program Files\x"`); a path itself
  // cannot contain a quote.
  for (const entry of (envValue(env, "PATH", "win32") ?? "").split(win32.delimiter)) {
    const dir = entry.replace(/"/g, "");
    if (!dir) continue;
    const found = candidates(resolvePath(cwd, dir, name)).find(isFile);
    if (found) return found;
  }
  return undefined;
}

/** cmd.exe metacharacters, escaped with `^` (the set cross-spawn uses). */
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

/** Quote one argument for the program a batch file runs, then caret-escape
 * it twice: once for the `cmd.exe /c` line, once more for the batch file's
 * own line where its `%*` expands — npm shims forward arguments that way. */
function escapeBatchArgument(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  return quoted.replace(CMD_META_CHARS, "^$1").replace(CMD_META_CHARS, "^$1");
}

/** A program of Windows's own, by its whole path: a bare name would be looked
 * for in the working folder first. */
export function systemProgram(name: string): string {
  return win32.join(envValue(process.env, "SystemRoot", "win32") ?? "C:\\Windows", "System32", name);
}

export interface LaunchCommand {
  command: string;
  args: string[];
  options: { windowsVerbatimArguments?: boolean };
}

/** `executablePath` with a relative path made absolute against `cwd`, so a
 * process started elsewhere (a temp folder, a cleanup) runs the same CLI. A
 * bare command name stays a `PATH` lookup. */
export function executableFrom(cwd: string, executablePath: string | undefined): string | undefined {
  return executablePath && /[\\/]/.test(executablePath) ? resolvePath(cwd, executablePath) : executablePath;
}

/** The command line that actually runs `command` with `args`. Off Windows
 * that is the call unchanged. On Windows, spawn finds only `.exe`/`.com`
 * files on PATH and refuses `.cmd`/`.bat` ones outright without a shell,
 * while npm installs CLIs as `.cmd` shims; so the name is resolved through
 * PATHEXT, and a batch file runs under cmd.exe with its arguments escaped
 * to arrive intact.
 *
 * A bare name that isn't on PATH is missing on Windows: spawn would look for it
 * in the working folder, and run whatever program of that name a project holds.
 * Only a spawn that replaces Node's gets such a name as it is. */
export function launchCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  {
    cwd = process.cwd(),
    platform = process.platform,
    replacedSpawn = false,
  }: ResolveExecutableOptions & { replacedSpawn?: boolean } = {},
): LaunchCommand {
  if (platform !== "win32") return { command, args: [...args], options: {} };
  const found = resolveWindowsExecutable(command, env, cwd);
  if (!found && !replacedSpawn && !/[\\/]/.test(command)) {
    // As spawn reports it.
    throw Object.assign(new Error(`spawn ${command} ENOENT`), {
      code: "ENOENT",
      syscall: `spawn ${command}`,
      path: command,
    });
  }
  const resolved = found ?? command;
  if (!/\.(cmd|bat)$/i.test(resolved)) return { command: resolved, args: [...args], options: {} };
  if (args.some((arg) => /[\r\n]/.test(arg))) {
    throw new Error(`cmd.exe cannot pass a line break in an argument to ${resolved}`);
  }
  const line = [win32.normalize(resolved).replace(CMD_META_CHARS, "^$1"), ...args.map(escapeBatchArgument)].join(" ");
  return {
    command: envValue(env, "ComSpec", "win32") || envValue(process.env, "ComSpec", "win32") || systemProgram("cmd.exe"),
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}
