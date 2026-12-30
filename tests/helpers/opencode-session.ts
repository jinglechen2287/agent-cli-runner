import { createOpencodeSession, type CreateOpencodeSessionOptions } from "../../src/opencode/session.js";
import type { SpawnFn } from "../../src/types.js";
import { CHILD, fakeOpencode, type FakeOpencode, type FakeOpencodeOptions } from "./fake-opencode.js";

export function open(opencode: FakeOpencode, options: Partial<CreateOpencodeSessionOptions> = {}) {
  return createOpencodeSession({ cwd: "/tmp/project", spawnFn: opencode.spawnFn, env: { PATH: "/bin" }, ...options });
}

/** A spawnFn that starts a new fake for every process, recording each. */
export function fleet(options: FakeOpencodeOptions = {}) {
  const spawned: FakeOpencode[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const spawnFn: SpawnFn = (command, args, spawnOptions) => {
    const opencode = fakeOpencode(options);
    spawned.push(opencode);
    envs.push(spawnOptions.env ?? {});
    return opencode.spawnFn(command, args, spawnOptions);
  };
  return { spawned, envs, spawnFn };
}

/** A subagent launched in the background as `call_sub`, now at work as {@link CHILD}. */
export function subagentCall(fake: FakeOpencode): void {
  fake.update({
    sessionUpdate: "tool_call",
    toolCallId: "call_sub",
    name: "subagent",
    title: "subagent",
    kind: "think",
    status: "pending",
    rawInput: {},
  });
  fake.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_sub",
    status: "in_progress",
    rawInput: { agent: "general", description: "Read a.txt and report", prompt: "Read a.txt" },
  });
  fake.childUpdate({ type: "status", status: "created" });
  fake.update({
    sessionUpdate: "tool_call_update",
    toolCallId: "call_sub",
    status: "completed",
    content: [
      {
        type: "content",
        content: { type: "text", text: `The subagent is working in the background (sessionID: ${CHILD}).` },
      },
    ],
  });
  fake.childUpdate({ type: "status", status: "running" });
}
