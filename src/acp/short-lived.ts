/** Doing one thing to a saved session on an agent started only for that. */
import type { AgentProvider } from "../providers.js";
import { openWithin, type RunLimits } from "../run-limits.js";
import type { AcpConnection } from "./client.js";
import { openOnConnection, sessionFolder } from "./lifecycle.js";

export interface ShortLivedAgentOptions<Agent, T> {
  provider: AgentProvider;
  /** Bounds all of it but stopping the agent. */
  limits: RunLimits;
  /** The folder the agent runs in. */
  cwd: string;
  /** Hold the session against new turns, until the function it answers with runs. */
  reserve?: (stop: AbortSignal) => Promise<() => void>;
  connect: (cwd: string, stop: AbortSignal) => Promise<AcpConnection<Agent>>;
  /** Hears an abort instead of having the client closed at once. */
  onAbort?: (connection: AcpConnection<Agent>) => void;
  /** What is done. Once it has answered, neither the limits nor the signal lose the answer. */
  use: (connection: AcpConnection<Agent>, cwd: string, stop: AbortSignal) => Promise<T>;
  /** Undoes a `use` that failed, which must stop the agent. Only stops it, unless given. */
  abandon?: (connection: AcpConnection<Agent>) => Promise<void>;
}

/** Start an agent, `use` it, and stop it however that went. */
export async function onShortLivedAgent<Agent, T>(options: ShortLivedAgentOptions<Agent, T>): Promise<T> {
  const { provider, limits, reserve, connect, onAbort, use, abandon } = options;
  let release: (() => void) | undefined;
  try {
    const {
      opened: { connection, answer },
    } = await openWithin(provider, limits, async (stop) => {
      release = await reserve?.(stop);
      const folder = await sessionFolder(options.cwd, undefined);
      return openOnConnection({
        signal: stop,
        folder,
        outlivesAbort: true,
        connect: (cwd) => connect(cwd, stop),
        open: async (connection) => ({ connection, answer: await use(connection, folder.cwd, stop) }),
        ...(onAbort ? { onAbort } : {}),
        ...(abandon ? { abandon } : {}),
      });
    });
    await connection.stop();
    return answer;
  } finally {
    release?.();
  }
}
