import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it, vi } from "vitest";
import { createClaudeConnection } from "../src/claude/connection.js";
import { assistant, makeFakeQuery } from "./helpers/fake-claude.js";

describe("a Claude connection", () => {
  it("hands on nothing that arrives after it was stopped", async () => {
    const query = makeFakeQuery();
    const connection = createClaudeConnection({
      queryFn: query.queryFn,
      cwd: "/tmp",
      spawnFn: undefined,
      queryOptions: (): Options => ({}),
      onStderr: () => {},
    });
    connection.start();
    const message = vi.fn();
    const end = vi.fn();
    connection.listen({ message, end });
    query.emit(assistant("in time"));
    await vi.waitFor(() => expect(message).toHaveBeenCalledOnce());
    // Read by the SDK already, and on its way as the session closes.
    query.emit(assistant("too late"));
    await connection.stop();
    await new Promise((resolve) => setImmediate(resolve));
    expect(message).toHaveBeenCalledOnce();
    expect(end).not.toHaveBeenCalled();
  });
});
