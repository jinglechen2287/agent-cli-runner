import { describe, expect, it } from "vitest";
import { holdConversation, type SessionConversationOptions } from "../src/acp/conversation.js";
import { createSessionRegistry, sessionKey } from "../src/session-registry.js";
import { createDeferred } from "../src/timing.js";
import { tick } from "./helpers/fake-acp.js";

const newRegistry = () => createSessionRegistry((id) => new Error(`${id} is busy`));

function hold(registry: ReturnType<typeof newRegistry>, options: Partial<SessionConversationOptions> = {}) {
  const notes: string[] = [];
  const conversation = holdConversation({
    label: "Agent",
    source: { kind: "new" },
    registry,
    key: (id) => sessionKey(id),
    diagnose: (note) => notes.push(note),
    ...options,
  });
  const removed: string[] = [];
  return {
    conversation,
    notes,
    removed,
    discard: () =>
      conversation.discard(async (id) => {
        removed.push(id);
      }),
  };
}

describe("what a session may delete", () => {
  it.each([
    ["a new one", { source: { kind: "new" } }, []],
    ["a new one of an ephemeral session", { source: { kind: "new" }, ephemeral: true }, ["own"]],
    ["a new one of an isolated session", { source: { kind: "new" }, isolated: true }, ["own"]],
    ["a copy", { source: { kind: "fork", sessionId: "source" } }, ["own"]],
    ["one it resumed, whatever its options say", { source: { kind: "resume", sessionId: "own" }, ephemeral: true }, []],
  ] satisfies Array<[string, Partial<SessionConversationOptions>, string[]]>)(
    "%s",
    async (_name, options, expected) => {
      const { conversation, removed, discard } = hold(newRegistry(), options);
      conversation.opened("own");
      await discard();
      await discard();
      expect(removed).toEqual(expected);
    },
  );

  it("says so when the delete fails", async () => {
    const { conversation, notes } = hold(newRegistry(), { ephemeral: true });
    conversation.opened("own");
    await conversation.discard(() => Promise.reject(new Error("disk full")));
    expect(notes.join()).toContain("disk full");
  });
});

describe("a conversation that two sessions want", () => {
  const resume = { source: { kind: "resume", sessionId: "own" } } as const;

  it("is kept once another session has begun to open it", async () => {
    const registry = newRegistry();
    const first = hold(registry, { ephemeral: true });
    first.conversation.opened("own");
    hold(registry, resume);
    await first.discard();
    expect(first.removed).toEqual([]);
    expect(first.notes.join()).toContain("own");
  });

  it("can't be opened while it is being deleted, and can be once that is over", async () => {
    const registry = newRegistry();
    const { conversation } = hold(registry, { ephemeral: true });
    conversation.opened("own");
    const removing = createDeferred<void>();
    const discarded = conversation.discard(() => removing.promise);
    expect(() => hold(registry, resume)).toThrow("own is busy");
    removing.resolve();
    await discarded;
    expect(() => hold(registry, resume)).not.toThrow();
  });

  it("can't be deleted by the host while a session opens it, nor opened while the host deletes it", async () => {
    const registry = newRegistry();
    const { conversation } = hold(registry, resume);
    await expect(registry.reserve(sessionKey("own"), "delete")).rejects.toThrow("own is busy");
    conversation.serve({ busy: () => false });
    const release = await registry.reserve(sessionKey("own"), "delete");
    expect(() => hold(registry, resume)).toThrow("own is busy");
    release();
  });

  it("waits for a session that is closing to be gone, and only for that", async () => {
    const registry = newRegistry();
    const { conversation: old } = hold(registry, resume);
    let leaving: Promise<void> | undefined;
    old.serve({ busy: () => false, leaving: () => leaving });
    const { conversation: next } = hold(registry, resume);
    await next.vacant();
    const gone = createDeferred<void>();
    leaving = gone.promise;
    let vacant = false;
    const waited = next.vacant().then(() => {
      vacant = true;
    });
    await tick();
    expect(vacant).toBe(false);
    old.letGo();
    gone.resolve();
    await waited;
    expect(() => next.assertFree()).not.toThrow();
  });

  it("can be opened while it is being copied, though no turn starts on it", async () => {
    const registry = newRegistry();
    const release = await registry.reserve(sessionKey("own"), "copy");
    const { conversation } = hold(registry, resume);
    expect(() => conversation.assertFree()).toThrow("own is busy");
    release();
    expect(() => conversation.assertFree()).not.toThrow();
  });

  it("is nobody's again once every session has let go", async () => {
    const registry = newRegistry();
    const { conversation } = hold(registry, resume);
    conversation.letGo();
    expect(registry.claimUnopened(sessionKey("own"))).toBeDefined();
  });
});
