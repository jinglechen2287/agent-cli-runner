/** An agent's word on its settings counts in the order it came, also when it
 * wrote an answer and a newer report in one go. */
import { expect, it } from "vitest";
import {
  createAgySession,
  createHermesSession,
  createOpencodeSession,
  type AgentSession,
  type AgentTurnOptions,
} from "../src/index.js";
import type { FakeAcp, FakeAcpScript } from "./helpers/fake-acp.js";
import * as agy from "./helpers/fake-agy.js";
import type { RpcMessage } from "./helpers/fake-child.js";
import * as hermes from "./helpers/fake-hermes.js";
import * as opencode from "./helpers/fake-opencode.js";
import { PROJECT as cwd } from "./helpers/providers.js";

interface Agent {
  name: string;
  session: string;
  fake: (script: FakeAcpScript<FakeAcp>) => FakeAcp;
  open: (peer: FakeAcp) => Promise<AgentSession>;
  /** What it says of its settings, in a mode of its own naming. */
  options: (mode: string) => Array<{ category?: string }>;
  /** The turn asks for `turn`, which is `asked` in the agent's words, and it goes to `drifted`. */
  turn: string;
  asked: string;
  drifted: string;
}

const agents: Agent[] = [
  {
    name: "agy",
    session: agy.SESSION,
    fake: agy.fakeAgy,
    options: (mode) => agy.configOptions({ mode }),
    turn: "plan",
    asked: "plan",
    drifted: "auto",
    open: ({ spawnFn }) => createAgySession({ cwd, spawnFn, stepReader: null, env: { HOME: "/no/such/home" } }),
  },
  {
    name: "OpenCode",
    session: opencode.SESSION,
    fake: opencode.fakeOpencode,
    options: (mode) => opencode.configOptions({ mode }),
    turn: "plan",
    asked: "plan",
    drifted: "build",
    open: ({ spawnFn }) => createOpencodeSession({ cwd, spawnFn, env: {} }),
  },
  {
    name: "Hermes",
    session: hermes.SESSION,
    fake: hermes.fakeHermes,
    options: (policy) => hermes.configOptions({ policy }),
    turn: "default",
    asked: "ask",
    drifted: "session",
    open: ({ spawnFn }) => createHermesSession({ cwd, spawnFn, env: {}, mode: "accept_edits" }),
  },
];

/** Write messages as one piece of output. */
const together = (peer: FakeAcp, ...messages: object[]): void => {
  peer.child.stdout.write(messages.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""));
};
const report = (sessionId: string, configOptions: unknown) => ({
  method: "session/update",
  params: { sessionId, update: { sessionUpdate: "config_option_update", configOptions } },
});

it.each(agents)(
  "$name that takes a turn's mode and leaves it at once gets no prompt",
  async ({ session: id, fake, open, options, turn, asked, drifted }) => {
    const peer = fake({
      onRequest(message: RpcMessage, self) {
        if (message.method !== "session/set_config_option" || message.params?.value !== asked) return false;
        together(self, { id: message.id, result: { configOptions: options(asked) } }, report(id, options(drifted)));
        return true;
      },
    });
    const session = await open(peer);
    const wanted: AgentTurnOptions = { prompt: "go", ...{ mode: turn } };
    await expect(session.runTurn(wanted)).rejects.toThrow(drifted);
    expect(peer.method("session/prompt")).toHaveLength(0);
    await session.close();
  },
);

it.each(agents)(
  "$name that keeps its mode, and then sends a report without one, gets no prompt",
  async ({ session: id, fake, open, options, turn, asked, drifted }) => {
    const peer = fake({
      onRequest(message: RpcMessage, self) {
        if (message.method !== "session/set_config_option" || message.params?.value !== asked) return false;
        together(
          self,
          { id: message.id, result: { configOptions: options(drifted) } },
          report(
            id,
            options(drifted).filter(({ category }) => category !== "mode"),
          ),
        );
        return true;
      },
    });
    const session = await open(peer);
    const wanted: AgentTurnOptions = { prompt: "go", ...{ mode: turn } };
    await expect(session.runTurn(wanted)).rejects.toThrow(drifted);
    expect(peer.method("session/prompt")).toHaveLength(0);
    await session.close();
  },
);

it.each(agents)(
  "$name that leaves its mode right after it opened is taken at its last word",
  async ({ session: id, fake, open, options, turn, asked, drifted }) => {
    let opened = false;
    const peer = fake({
      onRequest(message: RpcMessage, self) {
        if (message.method !== "session/new") return false;
        opened = true;
        together(
          self,
          { id: message.id, result: { sessionId: id, configOptions: options(asked) } },
          report(id, options(drifted)),
        );
        return true;
      },
      onPrompt: ({ id: prompt }, self) => self.respond(prompt, { stopReason: "end_turn" }),
    });
    const session = await open(peer);
    expect(opened).toBe(true);
    // It is not in that mode any more, so the turn has to ask for it.
    await session.runTurn({ prompt: "go", ...{ mode: turn } });
    const asks = peer.method("session/set_config_option").map(({ params }) => params?.value);
    expect(asks).toContain(asked);
    await session.close();
  },
);
