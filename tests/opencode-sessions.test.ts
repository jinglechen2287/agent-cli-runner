import { describe, expect, it } from "vitest";
import type { JsonRpcClient } from "../src/jsonrpc-process.js";
import type { StartedOpencodeAcp } from "../src/opencode/client.js";
import { removeOpencodeSession } from "../src/opencode/account.js";
import { createDeferred } from "../src/timing.js";
import { tick } from "./helpers/fake-opencode.js";

describe("removeOpencodeSession", () => {
  it("waits for the process it started to exit, so its folder can go", async () => {
    const exited = createDeferred();
    const seen: string[] = [];
    const client: JsonRpcClient = {
      request: async (method) => {
        seen.push(method);
      },
      notify: () => {},
      onNotification: () => () => {},
      onServerRequest: () => () => {},
      onStderr: () => () => {},
      onStdoutNonJson: () => () => {},
      onClose: () => () => {},
      close: () => {
        seen.push("close");
      },
    };
    const started: StartedOpencodeAcp = {
      client,
      whenExited: exited.promise,
      stop: () => {
        client.close();
        return exited.promise;
      },
      agent: { capabilities: {}, steering: false },
    };
    const deleting = removeOpencodeSession({ sessionId: "ses_1", start: async () => started }).then(() => {
      seen.push("returned");
    });
    await tick();
    expect(seen).toEqual(["session/delete", "close"]);
    exited.resolve();
    await deleting;
    expect(seen).toEqual(["session/delete", "close", "returned"]);
  });
});
