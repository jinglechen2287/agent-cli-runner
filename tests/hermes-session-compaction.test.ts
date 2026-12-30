import { describe, expect, it, vi } from "vitest";
import { answer, fakeHermes, promptText, slashReply } from "./helpers/fake-hermes.js";
import { open } from "./helpers/hermes-session.js";

describe("Hermes compaction", () => {
  it("compacts with focus text and reports the context before and after", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        if (promptText(message).startsWith("/compress")) {
          fake.update({ sessionUpdate: "usage_update", used: 2_000, size: 272_000 });
          slashReply("Compressed 40 messages into a summary.\n")(message, fake);
          return;
        }
        answer("ok")(message, fake);
      },
    });
    const session = await open(hermes);
    await session.runTurn({ prompt: "go" });
    const events: unknown[] = [];
    const result = await session.compact({
      instructions: "the API decisions",
      onCompactionStart: (info) => events.push(["start", info]),
      onCompaction: (info) => events.push(["done", info]),
    });
    expect(promptText(hermes.method("session/prompt").at(-1)!)).toBe("/compress the API decisions");
    expect(result.text).toBe("");
    expect(events).toEqual([
      ["start", { trigger: "manual" }],
      ["done", { trigger: "manual", preTokens: 9_240, postTokens: 2_000 }],
    ]);
    await session.close();
  });

  it("fails a compaction that compressed nothing, and refuses focus text Hermes reads as options", async () => {
    const hermes = fakeHermes({ onPrompt: slashReply("No changes from compression: 4 messages (~900 tokens).\n") });
    const session = await open(hermes);
    const failed = vi.fn();
    await expect(session.compact({ onCompactionFailed: failed })).rejects.toMatchObject({ code: "compaction_failed" });
    expect(failed).toHaveBeenCalledWith({
      trigger: "manual",
      error: "No changes from compression: 4 messages (~900 tokens).",
    });
    await expect(session.compact({ instructions: "--preview" })).rejects.toMatchObject({ code: "invalid_options" });
    await expect(session.compact({ instructions: "keep decisions --dry-run" })).rejects.toMatchObject({
      code: "invalid_options",
    });
    await session.close();
  });

  it("doesn't report a compaction Hermes cancelled as done", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) => {
        fake.update(
          { content: { text: "Compressing…", type: "text" }, sessionUpdate: "agent_message_chunk" },
          message.params?.sessionId as string,
        );
        fake.respond(message.id, { stopReason: "cancelled" });
      },
    });
    const session = await open(hermes);
    const done = vi.fn();
    await expect(session.compact({ onCompaction: done })).rejects.toMatchObject({ stopReason: "cancelled" });
    expect(done).not.toHaveBeenCalled();
    await session.close();
  });

  it("reports a compaction that Hermes stopped short as failed", async () => {
    const hermes = fakeHermes({ onPrompt: (message, fake) => fake.respond(message.id, { stopReason: "refusal" }) });
    const session = await open(hermes);
    const failures: string[] = [];
    await expect(
      session.compact({ onCompactionFailed: ({ error }) => failures.push(error ?? "") }),
    ).rejects.toMatchObject({ code: "compaction_failed", stopReason: "refusal" });
    expect(failures).toHaveLength(1);
    await session.close();
  });

  it("fails a compaction Hermes refuses with an error", async () => {
    const hermes = fakeHermes({
      onPrompt: (message, fake) =>
        fake.fail(message.id, { code: -32603, message: "Internal error", data: { details: "nothing_to_compress" } }),
    });
    const session = await open(hermes);
    const failed = vi.fn();
    await expect(session.compact({ onCompactionFailed: failed })).rejects.toMatchObject({ code: "compaction_failed" });
    expect(failed).toHaveBeenCalledWith({ trigger: "manual", error: "nothing_to_compress" });
    await session.close();
  });
});
