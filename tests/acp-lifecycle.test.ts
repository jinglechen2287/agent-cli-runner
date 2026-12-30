import { expect, it } from "vitest";
import type { AcpConnection } from "../src/acp/client.js";
import { openOwnedSession, type SessionPlace } from "../src/acp/lifecycle.js";
import type { JsonRpcClient } from "../src/jsonrpc-process.js";
import { createSessionRegistry, sessionKey } from "../src/session-registry.js";

it("leaves no listener on a process that outlives its session", async () => {
  const listeners = new Set<() => void>();
  const off = () => () => {};
  const client: JsonRpcClient = {
    request: async () => ({}),
    notify: () => {},
    onNotification: off,
    onServerRequest: off,
    onStderr: off,
    onStdoutNonJson: off,
    onClose(handler) {
      const listener = () => handler(new Error("closed"));
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close: () => {},
  };
  const connection: AcpConnection<object> = { client, agent: {}, stop: async () => {}, whenExited: Promise.resolve() };
  for (let session = 0; session < 3; session += 1) {
    const place = await openOwnedSession<object, SessionPlace<object>>({
      options: { cwd: "." },
      label: "Test",
      provider: "agy",
      source: { kind: "new" },
      registry: createSessionRegistry((id) => new Error(id)),
      key: (id) => sessionKey(id),
      connect: async () => connection,
      open: async (_connection, opened) => opened,
      removal: { while: "stopped", remove: async () => {} },
    });
    await place.putAway(connection);
  }
  expect(listeners.size).toBe(0);
});
