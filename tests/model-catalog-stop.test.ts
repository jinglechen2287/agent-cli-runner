import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createModelCatalogService } from "../src/index.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A CLI that notes its process id once it has been asked for its models, and never answers. */
function stuckCli(asked: string): { path: string; folder: string; pid: () => number | undefined } {
  const folder = mkdtempSync(join(tmpdir(), "stuck-cli-"));
  folders.push(folder);
  const path = join(folder, "cli.mjs");
  const noted = join(folder, "pid");
  writeFileSync(
    path,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
const note = () => writeFileSync(${JSON.stringify(noted)}, String(process.pid));
if (process.argv.includes(${JSON.stringify(asked)})) note();
process.stdin.on("data", (chunk) => {
  for (const line of String(chunk).split("\\n").filter(Boolean)) {
    const { id, method } = JSON.parse(line);
    if (method === ${JSON.stringify(asked)}) note();
    else if (id !== undefined) process.stdout.write(JSON.stringify({ id, result: {} }) + "\\n");
  }
});
setInterval(() => {}, 1_000);
`,
  );
  chmodSync(path, 0o755);
  return {
    path,
    folder,
    pid: () => (existsSync(noted) ? Number(readFileSync(noted, "utf8")) || undefined : undefined),
  };
}

/** A Codex that lists its models, and takes a while to go when it is told to. */
function slowToExit(): { path: string; folder: string; exited: () => boolean } {
  const folder = mkdtempSync(join(tmpdir(), "slow-cli-"));
  folders.push(folder);
  const path = join(folder, "cli.mjs");
  const noted = join(folder, "exited");
  writeFileSync(
    path,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => setTimeout(() => {
  writeFileSync(${JSON.stringify(noted)}, "");
  process.exit();
}, 200));
process.stdin.on("data", (chunk) => {
  for (const line of String(chunk).split("\\n").filter(Boolean)) {
    const { id } = JSON.parse(line);
    if (id !== undefined) process.stdout.write(JSON.stringify({ id, result: { data: [{ model: "gpt-live" }] } }) + "\\n");
  }
});
setInterval(() => {}, 1_000);
`,
  );
  chmodSync(path, 0o755);
  return { path, folder, exited: () => existsSync(noted) };
}

const runs = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The CLI is a script with a shebang line, which Windows doesn't run.
describe.skipIf(process.platform === "win32")("stopping a catalog that a CLI is being asked for", () => {
  it.each([
    ["codex", "model/list"],
    ["claude", "--help"],
  ] as const)("stops %s itself", async (provider, asked) => {
    const cli = stuckCli(asked);
    const controller = new AbortController();
    const service = createModelCatalogService({ clis: { codex: { path: cli.path }, claude: { path: cli.path } } });
    const catalog = service.getCatalog(provider, cli.folder, { signal: controller.signal });
    const stopped = expect(catalog).rejects.toMatchObject({ name: "AbortError" });
    try {
      await vi.waitFor(() => expect(cli.pid()).toBeDefined(), { timeout: 4_000 });
    } finally {
      controller.abort();
      await stopped;
    }
    await vi.waitFor(() => expect(runs(cli.pid()!)).toBe(false), { timeout: 2_000 });
  });

  it.each(["agy", "opencode", "hermes", "grok"] as const)(
    "rejects once %s has gone, which its throwaway session is cleaned up with",
    async (provider) => {
      const cli = stuckCli("initialize");
      const controller = new AbortController();
      const service = createModelCatalogService({
        clis: {
          agy: { path: cli.path },
          opencode: { path: cli.path },
          hermes: { path: cli.path },
          grok: { path: cli.path },
        },
      });
      const catalog = service.getCatalog(provider, cli.folder, { signal: controller.signal });
      const stopped = expect(catalog).rejects.toMatchObject({ name: "AbortError" });
      try {
        await vi.waitFor(() => expect(cli.pid()).toBeDefined(), { timeout: 4_000 });
      } finally {
        controller.abort();
        await stopped;
      }
      expect(runs(cli.pid()!)).toBe(false);
    },
  );
});

describe.skipIf(process.platform === "win32")("a Codex catalog", () => {
  it("comes once the app-server that listed it has exited", async () => {
    const cli = slowToExit();
    const { models } = await createModelCatalogService({ clis: { codex: { path: cli.path } } }).getCatalog(
      "codex",
      cli.folder,
    );
    expect(models.map(({ id }) => id)).toEqual(["gpt-live"]);
    expect(cli.exited()).toBe(true);
  });
});
