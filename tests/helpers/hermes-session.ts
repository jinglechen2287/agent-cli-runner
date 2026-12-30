import { createHermesSession, type CreateHermesSessionOptions } from "../../src/hermes/session.js";
import type { HermesExec } from "../../src/hermes/options.js";
import type { SpawnFn } from "../../src/types.js";
import { fakeHermes, type FakeHermes, type FakeHermesOptions } from "./fake-hermes.js";

/** A spawnFn that starts a new fake for every process, recording each. */
export function fleet(options: FakeHermesOptions = {}) {
  const spawned: FakeHermes[] = [];
  const args: string[][] = [];
  const spawnFn: SpawnFn = (command, spawnArgs, spawnOptions) => {
    const hermes = fakeHermes(options);
    spawned.push(hermes);
    args.push([...spawnArgs]);
    return hermes.spawnFn(command, spawnArgs, spawnOptions);
  };
  return { spawned, args, spawnFn };
}

/** An exec that deletes whatever it is asked to, recording each call. */
export function deleter() {
  const calls: string[][] = [];
  const exec: HermesExec = async (args) => {
    calls.push([...args]);
    const id = args[args.indexOf("delete") + 1];
    return { stdout: `Deleted session '${id}'.\n`, stderr: "", exitCode: 0 };
  };
  return { calls, exec };
}

export function open(hermes: FakeHermes, options: Partial<CreateHermesSessionOptions> = {}) {
  return createHermesSession({ cwd: "/tmp/project", spawnFn: hermes.spawnFn, env: { PATH: "/bin" }, ...options });
}
