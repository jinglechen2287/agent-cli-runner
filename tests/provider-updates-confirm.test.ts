import { describe, expect, it, vi } from "vitest";
import { agyManifestUrl } from "../src/updates/agy-install.js";
import { createProviderUpdateService, type ProviderUpdateServiceDeps } from "../src/provider-updates.js";
import { claudeDoctor, codexDoctor, commandKey, makeDeps, result } from "./helpers/provider-updates.js";

const BEFORE = "2.1.0";
const NEWEST = "2.3.0";
const brew = "/opt/homebrew/bin/brew";

/** How a provider's newest version is told, and which command updates it. */
interface Updating {
  provider: "claude" | "codex" | "agy";
  how: string;
  update: string;
  deps: (newest: string) => ProviderUpdateServiceDeps;
}

const manifest = (version: string) =>
  JSON.stringify({
    version,
    url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-1/cli.tar.gz`,
    sha512: "a".repeat(128),
  });
const providers: Updating[] = [
  {
    provider: "claude",
    how: "natively",
    update: "claude update",
    deps: (newest) =>
      makeDeps(
        { "claude doctor": claudeDoctor() },
        { "https://downloads.claude.ai/claude-code-releases/latest": newest },
      ),
  },
  {
    provider: "codex",
    how: "by a means it knows itself",
    update: "codex update",
    deps: (newest) => makeDeps({ "codex doctor --json": codexDoctor(newest) }),
  },
  {
    provider: "codex",
    how: "with Homebrew",
    update: `${brew} upgrade --cask codex`,
    deps: (newest) => ({
      ...makeDeps({}, { "https://formulae.brew.sh/api/cask/codex.json": JSON.stringify({ version: newest }) }),
      resolveCodexInstall: async () => ({ kind: "homebrew", cask: "codex", brew }),
    }),
  },
  {
    provider: "agy",
    how: "by its installer",
    update: "agy update",
    deps: (newest) => ({
      ...makeDeps({}, { [agyManifestUrl("darwin")!]: manifest(newest) }),
      resolveAgyInstall: async () => ({ kind: "native" }),
      platform: "darwin",
    }),
  },
];

/** Applies an update that exits 0, after which the CLI says each of `after` in turn, then the last of them. */
function apply({ provider, update, deps: makeOwn }: Updating, after: string[], newest = NEWEST) {
  const deps = makeOwn(newest);
  const others = deps.runCommand!;
  const left = [...after];
  let updated = false;
  deps.runCommand = vi.fn(async (executable, args, options) => {
    const key = commandKey(executable, args);
    if (key === update) {
      updated = true;
      return result("done");
    }
    if (key !== `${provider} --version`) return others(executable, args, options);
    return result(!updated ? BEFORE : left.length > 1 ? left.shift()! : left[0]!);
  });
  return createProviderUpdateService({}, deps).apply(provider);
}

describe.each(providers)("an update of a $provider installed $how that exits 0", (updating) => {
  it("fails when the version stayed while a newer one is out", async () => {
    const outcome = await apply(updating, [BEFORE]);
    expect(outcome).toMatchObject({ ok: false, exitCode: 0, output: "done", reason: null });
    expect(outcome.error).toContain(BEFORE);
    expect(outcome.error).toContain(NEWEST);
  });

  it("succeeds when there was nothing newer to install", async () => {
    await expect(apply(updating, [BEFORE], BEFORE)).resolves.toMatchObject({ ok: true, exitCode: 0, error: null });
  });

  it("succeeds when it got to a version short of the newest", async () => {
    await expect(apply(updating, ["2.2.0"])).resolves.toMatchObject({ ok: true, error: null });
  });

  it("succeeds when the CLI only takes the new version up as it is first started", async () => {
    await expect(apply(updating, [BEFORE, NEWEST])).resolves.toMatchObject({ ok: true, error: null });
  });

  it("fails when the CLI can't say its version any more", async () => {
    await expect(apply(updating, ["Segmentation fault"])).resolves.toMatchObject({
      ok: false,
      exitCode: 0,
      error: expect.any(String),
    });
  });
});
