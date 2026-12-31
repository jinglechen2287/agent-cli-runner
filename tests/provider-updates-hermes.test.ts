import { describe, expect, it, vi } from "vitest";
import { createProviderUpdateService } from "../src/provider-updates.js";
import { NOW, result, makeDeps } from "./helpers/provider-updates.js";

describe("Hermes updates", () => {
  const version = (method = "git") =>
    result(
      `Hermes Agent v0.23.5 (2026.9.20) · stable · local abc\nInstall directory: /Users/me/.hermes/hermes-agent\nInstall method: ${method}\nPython: 3.14.9\n`,
    );

  it("reports what Hermes's own update check decided", async () => {
    const deps = makeDeps({
      "hermes acp --version": result("0.23.5\n"),
      "hermes --version": version(),
      "hermes update --check": result(
        "→ Update channel: stable\n→ Selected release available: stable v0.23.6 (a6d60eda2aa6)\n  Run `hermes update` to install it.\n",
      ),
    });
    await expect(createProviderUpdateService({}, deps).check("hermes")).resolves.toEqual({
      provider: "hermes",
      state: "update_available",
      canApply: true,
      installedVersion: "0.23.5",
      latestVersion: "0.23.6",
      channel: "stable",
      checkedAt: NOW.toISOString(),
      reason: null,
    });
  });

  it("gives Hermes time for a slow answer from GitHub", async () => {
    const deps = makeDeps({
      "hermes acp --version": result("0.23.5\n"),
      "hermes --version": version(),
      "hermes update --check": result("→ Selected release available: stable v0.23.6 (a6d60eda2aa6)\n"),
    });
    const { runCommand } = deps;
    deps.runCommand = async (executable, args, options) => {
      // GitHub has been seen to take 15 seconds, and Hermes asks it more than once.
      if (args.includes("--check") && options.timeoutMs < 20_000) throw new Error("timed out");
      return runCommand!(executable, args, options);
    };
    await expect(createProviderUpdateService({}, deps).check("hermes")).resolves.toMatchObject({
      state: "update_available",
      latestVersion: "0.23.6",
    });
  });

  it("reads the version and the install at the same time", async () => {
    const deps = makeDeps({});
    const asked: string[] = [];
    let bothAsked = (): void => {};
    const both = new Promise<void>((resolve) => {
      bothAsked = resolve;
    });
    deps.runCommand = vi.fn(async (_executable: string, args: readonly string[]) => {
      asked.push(args.join(" "));
      if (asked.length === 2) bothAsked();
      await both;
      return args[0] === "acp" ? result("0.23.6+3.gabc1234\n") : version("docker");
    });
    await expect(createProviderUpdateService({}, deps).check("hermes")).resolves.toMatchObject({
      installedVersion: "0.23.6",
      reason: "unsupported_installation",
    });
  });

  it("is current when Hermes is up to date, holding, or past its release", async () => {
    for (const answer of [
      "→ Update channel: stable\n✓ Up to date with the latest release (stable v0.23.5 (abc)).\n",
      "→ Update channel: stable\n→ Holding at this build: stable v0.23.6 predates the gateway runtime your sessions use.\n",
      "→ Update channel: stable\n✓ No newer release: stable v0.23.5.\n",
    ]) {
      const deps = makeDeps({
        "hermes acp --version": result("0.23.5"),
        "hermes --version": version(),
        "hermes update --check": result(answer),
      });
      await expect(createProviderUpdateService({}, deps).check("hermes")).resolves.toMatchObject({
        state: "current",
        installedVersion: "0.23.5",
      });
    }
  });

  it("offers nothing for a managed install, and says when Hermes is missing", async () => {
    const managed = makeDeps({ "hermes acp --version": result("0.23.6"), "hermes --version": version("docker") });
    await expect(createProviderUpdateService({}, managed).check("hermes")).resolves.toMatchObject({
      state: "unknown",
      reason: "unsupported_installation",
    });
    const missing = makeDeps({
      "hermes acp --version": Object.assign(new Error("spawn hermes ENOENT"), { code: "ENOENT" }),
    });
    await expect(createProviderUpdateService({}, missing).check("hermes")).resolves.toMatchObject({
      state: "not_installed",
      reason: "cli_not_found",
    });
  });

  it("applies with hermes update --yes and checks the version moved", async () => {
    let updated = false;
    const deps = makeDeps({});
    deps.runCommand = vi.fn(async (_executable: string, args: readonly string[]) => {
      const key = args.join(" ");
      if (key === "--version") return version();
      if (key === "update --check") return result("→ Selected release available: stable v0.23.6 (a6d6)\n");
      if (key === "update --yes") {
        updated = true;
        return result("✓ Update complete! (v0.23.6)\n");
      }
      if (key === "acp --version") return result(updated ? "0.23.6" : "0.23.5");
      throw new Error(`Unexpected command: ${key}`);
    });
    await expect(createProviderUpdateService({}, deps).apply("hermes")).resolves.toMatchObject({
      provider: "hermes",
      ok: true,
      exitCode: 0,
    });
    updated = false;
    deps.runCommand = vi.fn(async (_executable: string, args: readonly string[]) => {
      const key = args.join(" ");
      if (key === "--version") return version();
      if (key === "update --check") return result("→ Selected release available: stable v0.23.6 (a6d6)\n");
      if (key === "update --yes") return result("done");
      return result("0.23.5");
    });
    await expect(createProviderUpdateService({}, deps).apply("hermes")).resolves.toMatchObject({
      ok: false,
      error: "Hermes still reports 0.23.5 after updating to 0.23.6.",
    });
  });

  it("reports a checkout past its release as current, and won't move it back", async () => {
    const ahead =
      "→ Update channel: stable\n→ This checkout is newer than the selected release: stable v0.23.6 (abc).\n  `hermes update` moves it back to that release\n";
    const check = makeDeps({
      "hermes acp --version": result("0.23.7"),
      "hermes --version": version(),
      "hermes update --check": result(ahead),
    });
    await expect(createProviderUpdateService({}, check).check("hermes")).resolves.toMatchObject({
      state: "current",
      installedVersion: "0.23.7",
      latestVersion: "0.23.6",
    });
    const apply = makeDeps({ "hermes --version": version(), "hermes update --check": result(ahead) });
    await expect(createProviderUpdateService({}, apply).apply("hermes")).resolves.toMatchObject({
      ok: false,
      reason: "unsupported_installation",
    });
  });

  it("doesn't run the updater when Hermes's check is unreadable, failed, or says it's current", async () => {
    const run = (answer: ReturnType<typeof result>) => {
      const deps = makeDeps({ "hermes --version": version(), "hermes update --check": answer });
      return { deps, service: createProviderUpdateService({}, deps) };
    };
    const unreadable = run(result("something new\n"));
    await expect(unreadable.service.apply("hermes")).resolves.toMatchObject({
      ok: false,
      error: "Could not read Hermes's update check, so its updater was not run.",
    });
    const failed = run(result("✗ Could not resolve the stable source channel\n", { exitCode: 1 }));
    // No updater ran, so there is no exit code of one.
    await expect(failed.service.apply("hermes")).resolves.toMatchObject({
      ok: false,
      exitCode: null,
      output: "✗ Could not resolve the stable source channel\n",
    });
    const current = run(result("✓ Up to date with the latest release (stable v0.23.5 (abc)).\n"));
    await expect(current.service.apply("hermes")).resolves.toMatchObject({ ok: true, exitCode: null });
    for (const { deps } of [unreadable, failed, current]) {
      expect(vi.mocked(deps.runCommand!).mock.calls.some(([, args]) => args.join(" ") === "update --yes")).toBe(false);
    }
  });

  it("checks again after updating a branch channel that names no version", async () => {
    const behind = "→ Update channel: main\n⚕ Update available: 3 commits behind origin/main.\n";
    const runWith = (after: string) => {
      let updated = false;
      const deps = makeDeps({});
      deps.runCommand = vi.fn(async (_executable: string, args: readonly string[]) => {
        const key = args.join(" ");
        if (key === "--version") return version();
        if (key === "update --check") return result(updated ? after : behind);
        if (key === "update --yes") {
          updated = true;
          return result("done");
        }
        throw new Error(`Unexpected command: ${key}`);
      });
      return createProviderUpdateService({}, deps).apply("hermes");
    };
    await expect(runWith("✓ Already up to date.\n")).resolves.toMatchObject({ ok: true });
    await expect(runWith("gibberish")).resolves.toMatchObject({ ok: false });
    await expect(runWith(behind)).resolves.toMatchObject({
      ok: false,
      error: "Hermes's update check still reports an update after `hermes update`.",
    });
  });

  it("refuses to update a managed or unreadable install", async () => {
    const docker = makeDeps({ "hermes --version": version("docker") });
    await expect(createProviderUpdateService({}, docker).apply("hermes")).resolves.toMatchObject({
      ok: false,
      reason: "unsupported_installation",
      error: "Hermes was installed with docker; update it with docker pull nousresearch/hermes-agent:latest.",
    });
    const termux = await createProviderUpdateService({}, makeDeps({ "hermes --version": version("termux") })).apply(
      "hermes",
    );
    expect(termux).toMatchObject({ ok: false, reason: "unsupported_installation" });
    expect(termux.error).toContain("pkg upgrade hermes-agent");
    expect(termux.output).toContain("Install method: termux");
    const unreadable = makeDeps({ "hermes --version": result("Hermes Agent v0.23.6\n") });
    await expect(createProviderUpdateService({}, unreadable).apply("hermes")).resolves.toMatchObject({
      ok: false,
      reason: "install_method_unknown",
      output: "Hermes Agent v0.23.6\n",
    });
    const failed = makeDeps({ "hermes --version": result("", { stderr: "ModuleNotFoundError: hermes", exitCode: 1 }) });
    await expect(createProviderUpdateService({}, failed).apply("hermes")).resolves.toMatchObject({
      ok: false,
      output: expect.stringContaining("ModuleNotFoundError: hermes"),
    });
    const missing = makeDeps({
      "hermes --version": Object.assign(new Error("spawn hermes ENOENT"), { code: "ENOENT" }),
    });
    await expect(createProviderUpdateService({}, missing).apply("hermes")).resolves.toMatchObject({
      ok: false,
      reason: "cli_not_found",
    });
  });
});
