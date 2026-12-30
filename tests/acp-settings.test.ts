import { describe, expect, it } from "vitest";
import { createSessionSettings } from "../src/acp/session-settings.js";
import { createAcpSettings, type AcpSettings } from "../src/acp/settings.js";
import { TimeoutError } from "../src/errors.js";
import type { JsonRpcClient } from "../src/jsonrpc-process.js";
import { createDeferred } from "../src/timing.js";
import { tick } from "./helpers/fake-acp.js";

interface Values {
  model?: string | undefined;
  effort?: string | undefined;
}
interface TestRun {
  over: boolean;
}

/** An agent whose settings are two values. `answer` stands between a change and its effect. */
function agent(answer: (sent: string) => void | Promise<void> = () => {}) {
  const now: Values = { model: "small", effort: "low" };
  const sent: string[] = [];
  const lost: unknown[] = [];
  const send = async (name: keyof Values, value: string): Promise<void> => {
    if (value === now[name]) return;
    sent.push(value);
    await answer(value);
    now[name] = value;
  };
  const settings = createSessionSettings<Values, TestRun>(
    {
      settings: [
        { name: "model", send: (value) => send("model", value) },
        { name: "effort", send: (value) => send("effort", value) },
      ],
      held: () => ({ ...now }),
      forTurn: (own, session) => ({ model: own.model ?? session.model, effort: own.effort ?? session.effort }),
    },
    {
      assertWritable: () => {},
      refusal: (message, code) => Object.assign(new Error(message), { code }),
      lost: (error) => lost.push(error),
    },
  );
  return { settings, now, sent, lost };
}
const newRun = (): TestRun => ({ over: false });

describe("a turn's settings", () => {
  it("hold for the turn and go back when it ends", async () => {
    const { settings, now } = agent();
    await settings.open({ model: "big" });
    await settings.startTurn({ effort: "high" }, newRun());
    expect(now).toEqual({ model: "big", effort: "high" });
    settings.endTurn();
    await settings.settle();
    expect(now).toEqual({ model: "big", effort: "low" });
  });

  it("go back to what the turn found, when the agent said that only after the session opened", async () => {
    const { settings, now } = agent();
    delete now.effort;
    await settings.open({});
    now.effort = "medium";
    await settings.startTurn({ effort: "high" }, newRun());
    expect(now.effort).toBe("high");
    settings.endTurn();
    expect(await settings.settle()).toBe(true);
    expect(now.effort).toBe("medium");
  });

  it("take the model id default as the one the agent opened with", async () => {
    const { settings, now } = agent();
    await settings.open({ model: "big" });
    await settings.startTurn({ model: "default" }, newRun());
    expect(now.model).toBe("small");
  });

  it("wait until the last turn's are back", async () => {
    const back = createDeferred<void>();
    const { settings, sent } = agent((value) => (value === "small" ? back.promise : undefined));
    await settings.open({});
    await settings.startTurn({ model: "big" }, newRun());
    settings.endTurn();
    const next = settings.startTurn({ model: "huge" }, newRun());
    await tick();
    expect(sent).toEqual(["big", "small"]);
    expect(settings.restoring()).toBe(true);
    expect(settings.changingFor()).toBe("session");
    back.resolve();
    await next;
    expect(sent).toEqual(["big", "small", "huge"]);
    expect(settings.restoring()).toBe(false);
  });

  it("aren't sent for a turn that ended while it waited", async () => {
    const back = createDeferred<void>();
    const { settings, sent } = agent((value) => (value === "small" ? back.promise : undefined));
    await settings.open({});
    await settings.startTurn({ model: "big" }, newRun());
    settings.endTurn();
    const over = newRun();
    const next = settings.startTurn({ model: "huge" }, over);
    over.over = true;
    back.resolve();
    await next;
    expect(sent).toEqual(["big", "small"]);
  });

  it("aren't sent any further for a turn that ended while they were being applied", async () => {
    const applied = createDeferred<void>();
    const { settings, sent } = agent((value) => (value === "big" ? applied.promise : undefined));
    await settings.open({});
    const run = newRun();
    const starting = settings.startTurn({ model: "big", effort: "high" }, run);
    await tick();
    run.over = true;
    settings.endTurn();
    applied.resolve();
    await starting;
    await settings.settle();
    expect(sent).toEqual(["big", "small"]);
  });

  it("go back though the turn ended while they were still being applied", async () => {
    const applied = createDeferred<void>();
    const { settings, now } = agent((value) => (value === "big" ? applied.promise : undefined));
    await settings.open({});
    const run = newRun();
    const starting = settings.startTurn({ model: "big" }, run);
    await tick();
    expect(settings.changingFor()).toBe(run);
    settings.endTurn();
    applied.resolve();
    await starting;
    await settings.settle();
    expect(now.model).toBe("small");
  });

  it("go back once what the turn left under way has settled", async () => {
    const ready = createDeferred<void>();
    const { settings, sent } = agent();
    await settings.open({});
    await settings.startTurn({ model: "big" }, newRun());
    settings.endTurn(ready.promise);
    await tick();
    expect(sent).toEqual(["big"]);
    ready.resolve();
    await settings.settle();
    expect(sent).toEqual(["big", "small"]);
  });
});

describe("a setting that says what the agent may do", () => {
  type Own = { mode?: string | undefined; effort?: string | undefined };

  /** An agent that asks before it acts, until the efforts in `loosens` make it act freely. */
  function guarded(loosens: readonly string[]) {
    const now: Own = { mode: "ask", effort: "low" };
    const lost: unknown[] = [];
    const settings = createSessionSettings<Own, TestRun>(
      {
        settings: [
          {
            name: "mode",
            grants: "mode",
            send: async (value) => {
              now.mode = value;
            },
          },
          {
            name: "effort",
            send: async (value) => {
              if (value === now.effort) return;
              now.effort = value;
              if (loosens.includes(value)) now.mode = "free";
            },
          },
        ],
        held: () => ({ ...now }),
        forTurn: (own) => own,
      },
      {
        assertWritable: () => {},
        refusal: (message, code) => Object.assign(new Error(message), { code }),
        lost: (error) => lost.push(error),
      },
    );
    return { settings, now, lost };
  }

  it.each([{ mode: "strict", effort: "high" }, { effort: "high" }])(
    "refuses a turn whose later change undid it: %j",
    async (own) => {
      const { settings, now, lost } = guarded(["high"]);
      await settings.open({});
      await expect(settings.startTurn(own, newRun())).rejects.toThrow("free");
      expect(now).toEqual({ mode: "ask", effort: "low" });
      expect(lost).toEqual([]);
    },
  );

  it("goes back when a change brought another with it and the turn ended before the next one", async () => {
    const now: Record<string, string> = { mode: "ask", model: "small", effort: "low" };
    const answered = createDeferred<void>();
    const settings = createSessionSettings<{ mode?: string; model?: string; effort?: string }, TestRun>(
      {
        settings: [
          {
            name: "mode",
            grants: "mode",
            send: async (value) => {
              now.mode = value;
            },
          },
          {
            name: "model",
            send: async (value) => {
              now.model = value;
              if (value !== "big") return;
              now.mode = "free";
              await answered.promise;
            },
          },
          {
            name: "effort",
            send: async (value) => {
              now.effort = value;
            },
          },
        ],
        held: () => ({ ...now }),
        forTurn: (own) => own,
        // As Hermes has it: what the turn asked for, and no more.
        afterTurn: ({ before }) => ({ model: before.model }) as { model?: string },
      },
      { assertWritable: () => {}, refusal: (message) => new Error(message), lost: () => {} },
    );
    await settings.open({});
    const run = newRun();
    const starting = settings.startTurn({ model: "big", effort: "high" }, run);
    await tick();
    run.over = true;
    settings.endTurn();
    answered.resolve();
    await starting.catch(() => {});
    await settings.settle();
    expect(now).toEqual({ mode: "ask", model: "small", effort: "low" });
  });

  it("refuses the settings a session opens with for the same reason", async () => {
    await expect(guarded(["high"]).settings.open({ mode: "strict", effort: "high" })).rejects.toThrow("free");
  });

  it("means the settings are no longer known when putting the turn's back undoes it", async () => {
    const { settings, lost } = guarded(["low"]);
    await settings.open({});
    await settings.startTurn({ mode: "strict", effort: "high" }, newRun());
    settings.endTurn();
    expect(await settings.settle()).toBe(false);
    expect(lost).toHaveLength(1);
  });

  it("means the same when undoing a refused change does", async () => {
    const { settings, lost } = guarded(["high", "low"]);
    await settings.open({});
    await expect(settings.startTurn({ effort: "high" }, newRun())).rejects.toThrow("free");
    expect(lost).toHaveLength(1);
  });
});

describe("a change that fails", () => {
  it("leaves nothing of what it had done, and nothing to put back", async () => {
    const refused = new Error("refused");
    const { settings, now, sent, lost } = agent((value) => {
      if (value === "max") throw refused;
    });
    await settings.open({});
    await expect(settings.startTurn({ model: "big", effort: "max" }, newRun())).rejects.toBe(refused);
    expect(now).toEqual({ model: "small", effort: "low" });
    settings.endTurn();
    await settings.settle();
    expect(sent).toEqual(["big", "max", "small"]);
    expect(lost).toEqual([]);
  });

  it("keeps what went back of a turn's settings, and puts the others back too", async () => {
    const refused = new Error("refused");
    for (const stuck of ["small", "low"]) {
      let ended = false;
      const { settings, now, lost } = agent((value) => {
        if (ended && value === stuck) throw refused;
      });
      await settings.open({});
      await settings.startTurn({ model: "big", effort: "high" }, newRun());
      ended = true;
      settings.endTurn();
      expect(await settings.settle()).toBe(false);
      expect(now).toEqual(stuck === "small" ? { model: "big", effort: "low" } : { model: "small", effort: "high" });
      expect(lost).toEqual([refused]);
    }
  });

  it("means the settings are no longer known when it got no answer", async () => {
    const late = new TimeoutError("no answer");
    const { settings, lost } = agent(() => {
      throw late;
    });
    await settings.open({});
    await expect(settings.startTurn({ model: "big" }, newRun())).rejects.toBe(late);
    expect(lost).toEqual([late]);
  });

  it("means the same when the old values won't go back", async () => {
    const refused = new Error("refused");
    let ended = false;
    const { settings, lost } = agent(() => {
      if (ended) throw refused;
    });
    await settings.open({});
    await settings.startTurn({ model: "big" }, newRun());
    ended = true;
    settings.endTurn();
    await settings.settle();
    expect(lost).toContain(refused);
    expect(settings.restoring()).toBe(false);
  });
});

describe("one change of a setting", () => {
  const mode = (currentValue: string) => [
    { id: "policy", category: "mode", currentValue, options: [{ value: "ask" }, { value: "auto" }] },
  ];
  /** A client whose requests are answered with what `answer` gives. */
  const clientOf = (answer: () => unknown) =>
    ({
      async request(
        _method: string,
        _params: object,
        _timeoutMs: number | undefined,
        onAnswer: (result: unknown) => void,
      ) {
        onAnswer(answer());
      },
    }) as unknown as JsonRpcClient;
  /** An agent that answers every change with `answer`. */
  function answering(answer: unknown) {
    const settings = createAcpSettings(
      clientOf(() => answer),
      () => "s1",
    );
    settings.report(mode("auto"));
    return settings;
  }

  it("is refused by an answer that has another value in force", async () => {
    const settings = answering({ configOptions: mode("auto") });
    await expect(settings.change("mode", "ask")).rejects.toThrow();
    expect(settings.current("mode")).toBe("auto");
  });

  it.each([
    ["another value", "auto"],
    ["the old value again", "careful"],
  ])("is refused when the agent reports %s before it answers without one", async (_, reported) => {
    let settings: AcpSettings;
    settings = createAcpSettings(
      clientOf(() => {
        settings.report(mode(reported));
        return {};
      }),
      () => "s1",
    );
    settings.report(mode("careful"));
    await expect(settings.change("mode", "ask")).rejects.toThrow(reported);
    expect(settings.current("mode")).toBe(reported);
  });

  it("counts as made when the answer doesn't name the setting", async () => {
    for (const answer of [{}, { configOptions: [] }]) {
      const settings = answering(answer);
      await settings.change("mode", "ask");
      expect(settings.current("mode")).toBe("ask");
    }
  });

  it("can't be made once the agent no longer offers the setting", async () => {
    const settings = answering({});
    settings.report([]);
    await expect(settings.change("mode", "ask")).rejects.toThrow();
  });
});
