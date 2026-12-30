import { describe, expect, it } from "vitest";
import { createCodexAppServerClient, forkCodexThread, runCodex, type CodexAppServerClient } from "../src/index.js";
import { onCodexTurnEvent } from "../src/codex/turn-feed.js";
import type { SpawnFn } from "../src/types.js";
import { rest, watch } from "./helpers/clock.js";
import { fakeCodex, type FakeCodex, type FakeCodexOptions } from "./helpers/fake-codex.js";

const cwd = "/tmp";

/** An app-server that refuses one method. */
const refusing = (method: string): FakeCodexOptions => ({
  onRequest(message, codex) {
    if (message.method !== method) return false;
    codex.fail(message.id, { code: -32600, message: "no" });
    return true;
  },
});

describe("an app-server started for one job", () => {
  const run = (spawnFn: SpawnFn) => runCodex({ prompt: "x", cwd, spawnFn });
  const fork = (spawnFn: SpawnFn) => forkCodexThread("thread-9", { cwd, spawnFn });
  const jobs: Array<[string, FakeCodexOptions, (spawnFn: SpawnFn) => Promise<unknown>]> = [
    ["a run", { onTurn: (codex) => codex.reply("Done") }, run],
    ["a run that fails", refusing("turn/start"), run],
    ["a run that can't start", refusing("initialize"), run],
    ["a fork", {}, fork],
    ["a fork that fails", refusing("thread/fork"), fork],
    ["a client that can't start", refusing("initialize"), (spawnFn) => createCodexAppServerClient({ cwd, spawnFn })],
  ];

  it.each(jobs)("has exited when %s settles, so its folder can go", async (_name, options, start) => {
    const codex: FakeCodex = fakeCodex({ ...options, exitOnKill: false });
    const job = watch(start(codex.spawnFn));
    await rest();
    expect(codex.child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(job.settled).toBe(false);
    codex.exit();
    await rest();
    expect(job.settled).toBe(true);
    await job.promise.catch(() => {});
  });
});

describe("a Codex client that can't start", () => {
  it("rejects with Codex's refusal as a CodexTurnError", async () => {
    await expect(
      createCodexAppServerClient({ cwd, spawnFn: fakeCodex(refusing("initialize")).spawnFn }),
    ).rejects.toMatchObject({ name: "CodexTurnError", code: -32600 });
  });

  it("says that the app-server exited", async () => {
    const codex = fakeCodex({
      onRequest(_message, server) {
        server.exit(7);
        return true;
      },
    });
    await expect(createCodexAppServerClient({ cwd, spawnFn: codex.spawnFn })).rejects.toMatchObject({
      name: "CodexTurnError",
      code: "process_exited",
      exitCode: 7,
    });
  });
});

describe("a host's handlers on a Codex client", () => {
  it("break nothing when they throw or reject", async () => {
    const codex = fakeCodex({ onTurn: (server) => server.reply("Done") });
    const client = await createCodexAppServerClient({ cwd, spawnFn: codex.spawnFn });
    const heard: string[] = [];
    const fail = (what: string) => (): never => {
      heard.push(what);
      throw new Error("host");
    };
    client.onNotification(fail("notification"));
    client.onNotification((() => Promise.reject(new Error("host"))) as () => void);
    client.onStderr(fail("stderr"));
    client.onStdoutNonJson(fail("line"));
    client.onServerRequest(fail("request"));
    codex.child.stderr.write("warning");
    codex.child.stdout.write("not JSON\n");
    codex.ask(7, "item/tool/call", {});
    await expect(codex.answerTo(7)).resolves.toMatchObject({ error: { code: -32603 } });
    await expect(runCodex({ prompt: "x", cwd, appServerClient: client })).resolves.toMatchObject({ text: "Done" });
    expect(new Set(heard)).toEqual(new Set(["notification", "stderr", "line", "request"]));
    expect(codex.child.kill).not.toHaveBeenCalled();
    client.close();
  });

  it("are no longer called once removed", async () => {
    const codex = fakeCodex();
    const client = await createCodexAppServerClient({ cwd, spawnFn: codex.spawnFn });
    const heard: string[] = [];
    client.onNotification((method) => heard.push(method))();
    codex.notify("thread/started", {});
    await rest();
    expect(heard).toEqual([]);
    client.close();
  });

  it("leave the request timeout of the client's maker in force", async () => {
    const codex = fakeCodex({ onRequest: (message) => message.method === "thread/start" });
    const client = await createCodexAppServerClient({ cwd, spawnFn: codex.spawnFn, requestTimeoutMs: 20 });
    await expect(runCodex({ prompt: "x", cwd, appServerClient: client })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    client.close();
  });
});

/** Each way to listen on a client, and what makes the app-server tell its listeners once. */
const channels: Array<
  [string, (client: CodexAppServerClient, heard: () => void) => () => void, (codex: FakeCodex) => void]
> = [
  ["a notification", (client, heard) => client.onNotification(heard), (codex) => codex.startTurn("turn-1")],
  ["stderr", (client, heard) => client.onStderr(heard), (codex) => void codex.child.stderr.write("warning")],
  [
    "a line that is not JSON",
    (client, heard) => client.onStdoutNonJson(heard),
    (codex) => void codex.child.stdout.write("not JSON\n"),
  ],
  ["an event of a turn", onCodexTurnEvent, (codex) => codex.startTurn("turn-1")],
  ["the close", (client, heard) => client.onClose(heard), (codex) => codex.exit()],
];

/** Those that can tell of something more than once. */
const repeating = channels.filter(([channel]) => channel !== "the close");

describe("the listeners on a Codex client", () => {
  async function listening() {
    const codex = fakeCodex();
    const client = await createCodexAppServerClient({ cwd, spawnFn: codex.spawnFn });
    return { codex, client };
  }

  it.each(repeating)(
    "hear %s once when one replaces itself, and the replacement hears the next",
    async (_channel, listen, tell) => {
      const { codex, client } = await listening();
      const heard: string[] = [];
      let made = 0;
      const replaceable = (): void => {
        const name = `listener ${++made}`;
        const remove = listen(client, () => {
          heard.push(name);
          remove();
          // Endless otherwise, should the replacement hear the same thing.
          if (made < 5) replaceable();
        });
      };
      replaceable();
      const stop = listen(client, () => heard.push("other"));
      tell(codex);
      await rest();
      expect(heard).toEqual(["listener 1", "other"]);
      tell(codex);
      await rest();
      expect(heard.slice(2).sort()).toEqual(["listener 2", "other"]);
      stop();
      client.close();
    },
  );

  it.each(channels)("hear nothing of %s once another has removed them", async (_channel, listen, tell) => {
    const { codex, client } = await listening();
    const heard: string[] = [];
    listen(client, () => {
      heard.push("first");
      removeSecond();
    });
    const removeSecond = listen(client, () => heard.push("second"));
    tell(codex);
    await rest();
    expect(heard).toEqual(["first"]);
    client.close();
  });
});
