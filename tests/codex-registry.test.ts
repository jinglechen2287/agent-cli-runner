/** Two holders of one saved Codex thread in this process. */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCodexAppServerClient,
  createCodexAppServerSession,
  forkCodexThread,
  runCodex,
  type CreateCodexAppServerSessionOptions,
} from "../src/index.js";
import { advance, fakeClock, playOut, rest, watch } from "./helpers/clock.js";
import { fakeCodex, type FakeCodex, type FakeCodexOptions } from "./helpers/fake-codex.js";

afterEach(() => vi.useRealTimers());

const SAVED = "0199aaaa-1111-7222-8333-444444444444";
const cwd = "/tmp/project";
const home = join(tmpdir(), "codex-registry-home");
const env = { CODEX_HOME: home };
const BUSY = { name: "CodexTurnError", kind: "invalid_request", code: "session_busy" };
const answering: FakeCodexOptions = { onTurn: (codex) => codex.reply("ok") };

async function open(options: FakeCodexOptions = answering, given: Partial<CreateCodexAppServerSessionOptions> = {}) {
  const codex = fakeCodex(options);
  const session = await createCodexAppServerSession({
    cwd,
    env,
    resumeSessionId: SAVED,
    spawnFn: codex.spawnFn,
    ...given,
  });
  return { codex, session };
}

/** A session with a turn running that the test ends. */
async function openRunning(given: Partial<CreateCodexAppServerSessionOptions> = {}, options: FakeCodexOptions = {}) {
  const { codex, session } = await open(options, given);
  const turn = watch(session.runTurn({ prompt: "one" }));
  await codex.received("turn/start");
  await rest();
  return { codex, session, turn };
}

const starts = (codex: FakeCodex): number =>
  codex.method("turn/start").length + codex.method("thread/compact/start").length;

describe("a Codex thread that another session has a turn running on", () => {
  it("starts no app-server for a run that can't have it", async () => {
    const first = await openRunning();
    const spawnFn = vi.fn(fakeCodex(answering).spawnFn);
    await expect(runCodex({ prompt: "two", cwd, env, resumeSessionId: SAVED, spawnFn })).rejects.toMatchObject(BUSY);
    expect(spawnFn).not.toHaveBeenCalled();
    first.codex.reply("ok");
    await first.turn.promise;
    await first.session.close();
  });

  it("takes no turn or compaction from a second session until that turn is over", async () => {
    const first = await openRunning();
    const second = await open();
    await expect(second.session.runTurn({ prompt: "two" })).rejects.toMatchObject(BUSY);
    await expect(second.session.compact()).rejects.toMatchObject(BUSY);
    expect(starts(second.codex)).toBe(0);
    expect(second.session.closed).toBe(false);
    first.codex.reply("ok");
    await first.turn.promise;
    await expect(second.session.runTurn({ prompt: "two" })).resolves.toMatchObject({ text: "ok" });
    await Promise.all([first.session.close(), second.session.close()]);
  });

  it("is the same one whatever the case of its id, and however its home is given", async () => {
    const first = await openRunning({ env: { HOME: home } });
    const second = await open(answering, {
      env: { CODEX_HOME: join(home, "x", "..", ".codex") },
      resumeSessionId: SAVED.toUpperCase(),
    });
    await expect(second.session.runTurn({ prompt: "two" })).rejects.toMatchObject(BUSY);
    await Promise.all([first.session.close(), second.session.close()]);
    await expect(first.turn.promise).rejects.toMatchObject({ code: "session_closed" });
  });

  it("is another one in another home", async () => {
    const first = await openRunning();
    const second = await open(answering, { env: { CODEX_HOME: join(home, "other") } });
    await expect(second.session.runTurn({ prompt: "two" })).resolves.toMatchObject({ text: "ok" });
    await Promise.all([first.session.close(), second.session.close()]);
    await expect(first.turn.promise).rejects.toMatchObject({ code: "session_closed" });
  });

  it("takes no turn from a run that resumes it", async () => {
    const first = await openRunning();
    const once = fakeCodex(answering);
    const onSessionId = vi.fn();
    await expect(
      runCodex({ prompt: "two", cwd, env, resumeSessionId: SAVED, spawnFn: once.spawnFn, onSessionId }),
    ).rejects.toMatchObject(BUSY);
    expect(once.methods).not.toContain("thread/resume");
    expect(onSessionId).not.toHaveBeenCalled();
    await first.session.close();
    await expect(first.turn.promise).rejects.toMatchObject({ code: "session_closed" });
    const again = fakeCodex(answering);
    await expect(
      runCodex({ prompt: "two", cwd, env, resumeSessionId: SAVED, spawnFn: again.spawnFn }),
    ).resolves.toMatchObject({ text: "ok" });
  });

  it("can be forked, for a side run and for good", async () => {
    const first = await openRunning();
    for (const isolated of [true, false]) {
      const side = fakeCodex(answering);
      await expect(
        runCodex({ prompt: "aside", cwd, env, forkSessionId: SAVED, isolated, spawnFn: side.spawnFn }),
      ).resolves.toMatchObject({ text: "ok" });
    }
    await expect(forkCodexThread(SAVED, { cwd, env, spawnFn: fakeCodex().spawnFn })).resolves.toEqual(
      expect.any(String),
    );
    first.codex.reply("ok");
    await expect(first.turn.promise).resolves.toMatchObject({ text: "ok" });
    await first.session.close();
  });
});

describe("a Codex thread that a one-off run works on", () => {
  it("takes no turn from a session that resumes it", async () => {
    const once = fakeCodex({ threadId: SAVED });
    const run = watch(runCodex({ prompt: "one", cwd, env, spawnFn: once.spawnFn }));
    await once.received("turn/start");
    await rest();
    const { session } = await open();
    await expect(session.runTurn({ prompt: "two" })).rejects.toMatchObject(BUSY);
    once.reply("ok");
    await run.promise;
    await expect(session.runTurn({ prompt: "two" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });

  it.each(["a shared client", "app-servers of their own"])(
    "is resumed by one of two runs that start at once, on %s",
    async (on) => {
      // Nobody answers the first request until the second run has had its chance.
      const withheld = () => fakeCodex({ onRequest: ({ method }) => method === "thread/resume" });
      const codexes = [withheld(), withheld()];
      const client =
        on === "a shared client"
          ? await createCodexAppServerClient({ cwd, env, spawnFn: codexes[0]!.spawnFn })
          : undefined;
      const run = (index: number) =>
        watch(
          runCodex({
            prompt: "x",
            cwd,
            model: `model-${index}`,
            resumeSessionId: SAVED,
            ...(client ? { appServerClient: client } : { env, spawnFn: codexes[index]!.spawnFn }),
          }),
        );
      const [first, second] = [run(0), run(1)];
      await expect(second.promise).rejects.toMatchObject(BUSY);
      const asked = codexes.flatMap((codex) => codex.method("thread/resume"));
      expect(asked.map(({ params }) => params?.model)).toEqual(["model-0"]);
      codexes[0]!.respond(asked[0]!.id, { thread: { id: SAVED } });
      await codexes[0]!.received("turn/start");
      await rest();
      codexes[0]!.threadId = SAVED;
      codexes[0]!.reply("ok");
      await expect(first.promise).resolves.toMatchObject({ text: "ok" });
      client?.close();
    },
  );

  it("is free again once Codex refused to resume it, or the run was stopped before it did", async () => {
    const shared = fakeCodex({
      ...answering,
      onRequest: ({ id, method }, codex) => {
        if (method !== "thread/resume") return false;
        const count = codex.method("thread/resume").length;
        if (count === 1) codex.fail(id, { code: -32600, message: "no rollout" });
        return count < 3;
      },
    });
    const client = await createCodexAppServerClient({ cwd, env, spawnFn: shared.spawnFn });
    const resume = (signal?: AbortSignal) =>
      runCodex({ prompt: "x", cwd, resumeSessionId: SAVED, appServerClient: client, ...(signal ? { signal } : {}) });
    await expect(resume()).rejects.toThrow("no rollout");
    const controller = new AbortController();
    const stopped = watch(resume(controller.signal));
    await shared.received("thread/resume", 2);
    controller.abort();
    await expect(stopped.promise).rejects.toMatchObject({ name: "AbortError" });
    await expect(resume()).resolves.toMatchObject({ text: "ok" });
    client.close();
  });

  it("stays with the run that holds it when an idle session on it starts to close", async () => {
    const idle = await open({ ...answering, exitOnKill: false });
    const codex = fakeCodex({ ...answering, onRequest: ({ method }) => method === "thread/resume" });
    const run = watch(runCodex({ prompt: "x", cwd, env, resumeSessionId: SAVED, spawnFn: codex.spawnFn }));
    const { id } = await codex.received("thread/resume");
    const closing = idle.session.close();
    codex.threadId = SAVED;
    codex.respond(id, { thread: { id: SAVED } });
    await expect(run.promise).resolves.toMatchObject({ text: "ok" });
    idle.codex.exit();
    await closing;
  });

  it("can be resumed by an id in another case than Codex answers with", async () => {
    const codex = fakeCodex({
      ...answering,
      onRequest: ({ id, method }, fake) => {
        if (method !== "thread/resume") return false;
        fake.threadId = SAVED;
        fake.respond(id, { thread: { id: SAVED } });
        return true;
      },
    });
    await expect(
      runCodex({ prompt: "x", cwd, env, resumeSessionId: SAVED.toUpperCase(), spawnFn: codex.spawnFn }),
    ).resolves.toMatchObject({ text: "ok" });
  });

  it("is told from others by its home on a client that was made here", async () => {
    const shared = fakeCodex();
    const client = await createCodexAppServerClient({ cwd, env, spawnFn: shared.spawnFn });
    const run = watch(runCodex({ prompt: "one", cwd, resumeSessionId: SAVED, appServerClient: client }));
    await shared.received("turn/start");
    await rest();
    const { session } = await open();
    await expect(session.runTurn({ prompt: "two" })).rejects.toMatchObject(BUSY);
    shared.reply("ok");
    await run.promise;
    await expect(session.runTurn({ prompt: "two" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
    client.close();
  });

  it("takes one run at a time on a client whose home is not known", async () => {
    const shared = fakeCodex();
    const client = { ...(await createCodexAppServerClient({ cwd, env, spawnFn: shared.spawnFn })) };
    const run = (resumeSessionId: string) =>
      watch(runCodex({ prompt: "x", cwd, resumeSessionId, appServerClient: client }));
    const first = run(SAVED);
    await shared.received("turn/start");
    await rest();
    await expect(run(SAVED).promise).rejects.toMatchObject(BUSY);
    expect(shared.method("thread/resume")).toHaveLength(1);
    shared.reply("ok");
    await expect(first.promise).resolves.toMatchObject({ text: "ok" });
    client.close();
  });
});

describe("opening a session that changes the settings of the Codex thread it resumes", () => {
  const settings: Array<Partial<CreateCodexAppServerSessionOptions>> = [
    { model: "gpt-5.5" },
    { appendSystemPrompt: "Be brief." },
    { config: { model_verbosity: "low" } },
    { dangerouslyBypassApprovalsAndSandbox: true },
  ];

  it.each(settings)("is refused while a turn runs on it: %j", async (given) => {
    const first = await openRunning();
    const codex = fakeCodex(answering);
    const opening = () =>
      createCodexAppServerSession({ cwd, env, resumeSessionId: SAVED, spawnFn: codex.spawnFn, ...given });
    await expect(opening()).rejects.toMatchObject(BUSY);
    expect(codex.methods).toEqual([]);
    first.codex.reply("ok");
    await first.turn.promise;
    await (await open(answering, given)).session.close();
    await first.session.close();
  });

  it("holds the thread until it is open", async () => {
    const codex = fakeCodex({ ...answering, onRequest: ({ method }) => method === "thread/resume" });
    const opening = watch(
      createCodexAppServerSession({ cwd, env, resumeSessionId: SAVED, model: "gpt-5.5", spawnFn: codex.spawnFn }),
    );
    const { id } = await codex.received("thread/resume");
    const run = () =>
      runCodex({ prompt: "x", cwd, env, resumeSessionId: SAVED, spawnFn: fakeCodex(answering).spawnFn });
    await expect(run()).rejects.toMatchObject(BUSY);
    codex.respond(id, { thread: { id: SAVED } });
    const session = await opening.promise;
    await expect(run()).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });

  it("lets go of the thread when it can't open", async () => {
    const codex = fakeCodex({
      onRequest: ({ id, method }, fake) => {
        if (method !== "thread/resume") return false;
        fake.fail(id, { code: -32600, message: "no rollout" });
        return true;
      },
    });
    await expect(
      createCodexAppServerSession({ cwd, env, resumeSessionId: SAVED, model: "gpt-5.5", spawnFn: codex.spawnFn }),
    ).rejects.toThrow("no rollout");
    const { session } = await open(answering, { model: "gpt-5.5" });
    await expect(session.runTurn({ prompt: "x" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });
});

describe("resuming a Codex thread that a session is closing", () => {
  it("waits until its app-server has gone", async () => {
    const first = await open({ ...answering, exitOnKill: false });
    const closing = first.session.close();
    const codex = fakeCodex(answering);
    const opening = watch(createCodexAppServerSession({ cwd, env, resumeSessionId: SAVED, spawnFn: codex.spawnFn }));
    const once = fakeCodex(answering);
    const run = watch(runCodex({ prompt: "x", cwd, env, resumeSessionId: SAVED, spawnFn: once.spawnFn }));
    await rest();
    expect(codex.methods).not.toContain("thread/resume");
    expect(once.methods).not.toContain("thread/resume");
    first.codex.exit();
    await closing;
    await expect(run.promise).resolves.toMatchObject({ text: "ok" });
    const session = await opening.promise;
    await expect(session.runTurn({ prompt: "two" })).resolves.toMatchObject({ text: "ok" });
    await session.close();
  });

  it("launches in the environment it was given, though the host changes that while it waits", async () => {
    const first = await open({ ...answering, exitOnKill: false });
    const closing = first.session.close();
    const [kept, once] = [fakeCodex(answering), fakeCodex(answering)];
    const given: NodeJS.ProcessEnv = { ...env };
    const opening = createCodexAppServerSession({ cwd, env: given, resumeSessionId: SAVED, spawnFn: kept.spawnFn });
    const run = runCodex({ prompt: "x", cwd, env: given, resumeSessionId: SAVED, spawnFn: once.spawnFn });
    given.CODEX_HOME = join(home, "other");
    first.codex.exit();
    await closing;
    const session = await opening;
    await run;
    for (const codex of [kept, once]) expect(codex.spawnFn.mock.calls[0]?.[2].env).toMatchObject(env);
    await session.close();
  });

  it("waits for one that the runner is stopping", async () => {
    fakeClock();
    // Its input breaks while a turn runs, and it takes its time to go.
    const first = await openRunning({}, { exitOnKill: false });
    first.codex.child.stdin.emit("error", new Error("write EPIPE"));
    await advance(1_000);
    await expect(first.turn.promise).rejects.toMatchObject({ code: "process_exited" });
    expect(first.session.closed).toBe(true);
    const codex = fakeCodex(answering);
    const opening = watch(createCodexAppServerSession({ cwd, env, resumeSessionId: SAVED, spawnFn: codex.spawnFn }));
    await rest();
    expect(codex.methods).not.toContain("thread/resume");
    first.codex.exit();
    await (await playOut(opening.promise)).close();
  });

  it("stops waiting when it is aborted or out of time", async () => {
    fakeClock();
    const first = await open({ ...answering, exitOnKill: false });
    const closing = first.session.close();
    const controller = new AbortController();
    const [session, once] = [fakeCodex(answering), fakeCodex(answering)];
    const opening = watch(
      createCodexAppServerSession({
        cwd,
        env,
        resumeSessionId: SAVED,
        spawnFn: session.spawnFn,
        signal: controller.signal,
      }),
    );
    const run = watch(
      runCodex({ prompt: "x", cwd, env, resumeSessionId: SAVED, timeoutMs: 500, spawnFn: once.spawnFn }),
    );
    await rest();
    controller.abort();
    await expect(opening.promise).rejects.toMatchObject({ name: "AbortError" });
    await advance(500);
    await expect(run.promise).rejects.toMatchObject({ name: "TimeoutError" });
    for (const codex of [session, once]) expect(codex.methods).not.toContain("thread/resume");
    first.codex.exit();
    await closing;
  });
});
