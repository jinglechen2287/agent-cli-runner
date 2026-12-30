/** A failure of the runner's own on the way to a turn's end. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClock, playOut } from "./helpers/clock.js";
import { CHILD, fakeOpencode, tick, type FakeOpencode } from "./helpers/fake-opencode.js";
import { open } from "./helpers/opencode-session.js";

afterEach(() => {
  vi.useRealTimers();
});

const DEPTH = 100_000;
const OTHER = "ses_dc2268622ffeOtherChild000001";

/** Two subagents whose calls wait until the end of the turn, since either could
 * be of either launch. The first one's input nests too deep to be copied for the host. */
function tellOfTooDeep(fake: FakeOpencode): void {
  for (const id of ["call_a", "call_b"]) {
    fake.update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      name: "subagent",
      status: "in_progress",
      rawInput: { agent: "general" },
    });
  }
  for (const child of [CHILD, OTHER]) {
    fake.childUpdate({ childSessionId: child, type: "status", status: "running" });
    // JSON.stringify can't write such an input either.
    const write = fake.child.stdout.write.bind(fake.child.stdout);
    fake.child.stdout.write = ((text: string) =>
      write(text.replace('"deep"', "[".repeat(DEPTH) + "]".repeat(DEPTH)))) as typeof write;
    fake.childUpdate({
      childSessionId: child,
      type: "update",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: `${child}:r`,
        name: "read",
        status: "in_progress",
        rawInput: { path: "deep" },
      },
    });
    fake.child.stdout.write = write as typeof fake.child.stdout.write;
    fake.childUpdate({ childSessionId: child, type: "status", status: "completed" });
  }
}

describe("a turn whose end the runner fails at", () => {
  it("rejects with the runner's failure, puts its settings back and closes the session", async () => {
    fakeClock();
    const opencode = fakeOpencode({
      onPrompt(message, fake) {
        tellOfTooDeep(fake);
        fake.say("done", "m1");
        fake.respond(message.id, { stopReason: "end_turn" });
      },
    });
    const session = await open(opencode, { replyQuietMs: 10 });
    const turn = session.runTurn({ prompt: "two at once", mode: "plan", onToolUse: () => {} });
    await expect(playOut(turn)).rejects.toMatchObject({ name: "OpencodeTurnError", code: "internal_error" });
    await playOut(session.close());
    expect(session.closed).toBe(true);
    const modes = opencode.method("session/set_config_option").map(({ params }) => params?.value);
    expect(modes).toEqual(["plan", "build"]);
    expect(opencode.method("session/close")).toHaveLength(1);
  });

  it("still ends with the close that cut it short, which puts everything away", async () => {
    fakeClock();
    const opencode = fakeOpencode({ onPrompt: (_message, fake) => tellOfTooDeep(fake) });
    const session = await open(opencode);
    const turn = session.runTurn({ prompt: "two at once", mode: "plan", onToolUse: () => {} });
    const outcome = expect(turn).rejects.toMatchObject({ code: "session_closed" });
    await tick();
    await tick();
    expect(opencode.method("session/prompt")).toHaveLength(1);
    await playOut(session.close());
    await outcome;
    expect(opencode.method("session/close")).toHaveLength(1);
  });
});
