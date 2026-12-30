import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  createAgySession,
  listAgyModels,
  listGrokModels,
  listHermesModels,
  listOpencodeModels,
  type HermesExec,
  type ListAgyModelsOptions,
  type ListGrokModelsOptions,
  type ListHermesModelsOptions,
  type ListOpencodeModelsOptions,
  type SpawnFn,
} from "../src/index.js";
import type { FakeAcp, FakeAcpScript } from "./helpers/fake-acp.js";
import { fakeAgy, SESSION as AGY_SESSION } from "./helpers/fake-agy.js";
import { fakeSpawn, makeFakeChild } from "./helpers/fake-child.js";
import { fakeGrok } from "./helpers/fake-grok.js";
import { fakeHermes, SESSION as HERMES_SESSION } from "./helpers/fake-hermes.js";
import { fakeOpencode } from "./helpers/fake-opencode.js";

const cwd = "/tmp/project";
const deleted: HermesExec = async () => ({ stdout: `Deleted session '${HERMES_SESSION}'.\n`, stderr: "", exitCode: 0 });
interface Listing {
  name: string;
  fake: (script: FakeAcpScript<FakeAcp>) => FakeAcp;
  list: (options: {
    spawnFn: SpawnFn;
    signal: AbortSignal;
    env: NodeJS.ProcessEnv;
    executablePath?: string;
  }) => Promise<unknown>;
}
// `satisfies` keeps each exported type whole: it must take all that the call does.
const listings: Listing[] = [
  { name: "agy", fake: fakeAgy, list: (options) => listAgyModels({ cwd, ...options } satisfies ListAgyModelsOptions) },
  {
    name: "opencode",
    fake: fakeOpencode,
    list: (options) => listOpencodeModels({ cwd, ...options } satisfies ListOpencodeModelsOptions),
  },
  {
    name: "hermes",
    fake: fakeHermes,
    list: (options) => listHermesModels({ cwd, exec: deleted, ...options } satisfies ListHermesModelsOptions),
  },
  {
    name: "grok",
    fake: fakeGrok,
    list: (options) => listGrokModels({ cwd, ...options } satisfies ListGrokModelsOptions),
  },
];

describe.each(listings)("listing $name's models", ({ name, fake, list }) => {
  it("starts the CLI by its own name unless told otherwise, and lists what it offers", async () => {
    const agent = fake({});
    const models = await list({ spawnFn: agent.spawnFn, signal: new AbortController().signal, env: {} });
    expect(agent.launch?.command).toBe(name);
    expect(models).toContainEqual(expect.objectContaining({ isCurrent: true }));
  });

  it("stops, and stops the CLI, on its signal", async () => {
    const controller = new AbortController();
    const agent = fake({
      onRequest({ method }) {
        if (method !== "session/new") return false;
        controller.abort();
        return true;
      },
    });
    await expect(list({ spawnFn: agent.spawnFn, signal: controller.signal, env: {} })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(agent.child.kill).toHaveBeenCalled();
  });
});

it("deletes the session it listed Hermes's models from through the spawnFn it is given", async () => {
  const agent = fakeHermes();
  const ran: Array<readonly string[]> = [];
  const spawnFn: SpawnFn = (command, args, options) => {
    if (args.includes("acp")) return agent.spawnFn(command, args, options);
    ran.push(args);
    const child = makeFakeChild();
    setImmediate(() => {
      child.stdout.write(`Deleted session '${HERMES_SESSION}'.\n`);
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    });
    return fakeSpawn(child)(command, args, options);
  };
  const notes: string[] = [];
  await listHermesModels({ cwd, spawnFn, env: {}, onDiagnostic: (note) => notes.push(note) });
  expect(ran).toEqual([["sessions", "delete", HERMES_SESSION, "--yes"]]);
  expect(notes).toEqual([]);
});

it("cleans up where agy was started, though the host changes its environment meanwhile", async () => {
  const [mine, other] = [mkdtempSync(join(tmpdir(), "agy-mine-")), mkdtempSync(join(tmpdir(), "agy-other-"))];
  onTestFinished(() => [mine, other].forEach((folder) => rmSync(folder, { recursive: true, force: true })));
  const conversation = (home: string) => join(home, "antigravity-cli", "conversations", `${AGY_SESSION}.db`);
  for (const home of [mine, other]) {
    mkdirSync(dirname(conversation(home)), { recursive: true });
    writeFileSync(conversation(home), "");
  }
  const env: NodeJS.ProcessEnv = { GEMINI_HOME: mine };
  const agent = fakeAgy({
    onRequest({ method }) {
      if (method === "session/new") env.GEMINI_HOME = other;
      return false;
    },
  });
  await listAgyModels({ cwd, spawnFn: agent.spawnFn, env });
  expect([existsSync(conversation(mine)), existsSync(conversation(other))]).toEqual([false, true]);
});

it("keeps agy's conversation when a session has it open, and says so", async () => {
  const home = mkdtempSync(join(tmpdir(), "agy-open-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const env = { GEMINI_HOME: home };
  const conversation = join(home, "antigravity-cli", "conversations", `${AGY_SESSION}.db`);
  mkdirSync(dirname(conversation), { recursive: true });
  writeFileSync(conversation, "");
  const session = await createAgySession({ cwd, env, spawnFn: fakeAgy().spawnFn, stepReader: null });
  const notes: string[] = [];
  const list = () => listAgyModels({ cwd, env, spawnFn: fakeAgy().spawnFn, onDiagnostic: (note) => notes.push(note) });
  await list();
  expect(existsSync(conversation)).toBe(true);
  expect(notes).toEqual([expect.stringContaining(AGY_SESSION)]);
  await session.close();
  await list();
  expect(existsSync(conversation)).toBe(false);
});
