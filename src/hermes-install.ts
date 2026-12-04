/**
 * How Hermes Agent was installed, and what `hermes update --check` decided,
 * read from Hermes's own output. Hermes updates only its git installs itself;
 * Docker, Nix and Termux installs belong to their package managers.
 */

/** How the Hermes at a path was installed. */
export type HermesInstall =
  | { kind: "git"; directory?: string }
  | { kind: "managed"; method: string; directory?: string }
  | { kind: "unknown" };

const MANAGED = new Set(["docker", "nix", "nixos", "home-manager", "apt", "termux"]);

/** The install from `hermes --version`'s `Install method:` and
 * `Install directory:` lines. */
export function parseHermesInstall(output: string): HermesInstall {
  const method = /^Install method:\s*(\S+)/m.exec(output)?.[1]?.toLowerCase();
  const directory = /^Install directory:\s*(.+)$/m.exec(output)?.[1]?.trim();
  const where = directory ? { directory } : {};
  if (method === "git") return { kind: "git", ...where };
  if (method && MANAGED.has(method)) return { kind: "managed", method, ...where };
  return { kind: "unknown" };
}

/** The bare version `hermes acp --version` prints, e.g. `0.23.6` or
 * `0.23.6+3.gabc1234`. */
export function parseHermesVersion(output: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(output)?.[1];
}

/** What `hermes update --check` decided. `latest` is the release it would
 * install, when it names one. `ahead`: the checkout is newer than the
 * release its channel selects, and `hermes update` would move it back. */
export type HermesUpdateCheck =
  | { state: "current"; latest?: string; channel?: string }
  | { state: "update_available"; latest?: string; channel?: string }
  | { state: "ahead"; latest?: string; channel?: string }
  | { state: "unknown" };

/** `hermes update --check`'s answer. It exits 0 whether or not an update is
 * waiting, so its words decide. */
export function parseHermesUpdateCheck(output: string): HermesUpdateCheck {
  const channel = /Update channel:\s*(\S+)/.exec(output)?.[1];
  const withChannel = channel ? { channel } : {};
  const version = (pattern: RegExp) => {
    const found = pattern.exec(output)?.[1];
    return found ? { latest: found } : {};
  };
  const available = /Selected release available:\s*(?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (available.test(output)) return { state: "update_available", ...version(available), ...withChannel };
  const upToDate = /Up to date with the latest release \((?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (upToDate.test(output)) return { state: "current", ...version(upToDate), ...withChannel };
  const ahead = /newer than the selected release:\s*(?:\S+\s+)?v(\d+\.\d+\.\d+)/;
  if (/newer than the selected release/.test(output)) return { state: "ahead", ...version(ahead), ...withChannel };
  // No newer release, or a hold for the gateway: `hermes update` stays put.
  if (/No newer release|Holding at this build|Already up to date/.test(output)) {
    return { state: "current", ...withChannel };
  }
  if (/Update available/.test(output)) return { state: "update_available", ...withChannel };
  return { state: "unknown" };
}
