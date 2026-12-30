/** The slash commands an ACP agent offers, which it lists a moment after a session opens. */
import { isRecord } from "../internal.js";
import { createDeferred, sleep } from "../timing.js";

export interface AcpCommands {
  /** Take in the `availableCommands` of an update; anything else is ignored. */
  report(availableCommands: unknown): void;
  /** Whether the agent has listed its commands yet. Before that, a missing one means "not yet". */
  readonly listed: boolean;
  has(name: string): boolean;
  /** Whether the agent offers `name`, waiting a few seconds for its first list, or until `signal` fires. */
  offers(name: string, signal: AbortSignal): Promise<boolean>;
}

/** `prompt` with the host's instructions before it, for an agent that takes
 * them no other way. A slash command must come first, so it goes without. */
export function instructed(instructions: string | undefined, prompt: string, commands: AcpCommands): string {
  if (!instructions) return prompt;
  // A path such as /Users/me/app.ts is no command, however the agent's list looks.
  const name = /^\/([^\s/]+)(?:\s|$)/.exec(prompt)?.[1];
  if (name !== undefined && (!commands.listed || commands.has(name))) return prompt;
  return `${instructions}\n\n${prompt}`;
}

/** agy 1.5.23 takes about 0.2 s. */
const FIRST_LIST_MS = 5_000;

export function createAcpCommands(): AcpCommands {
  let names: ReadonlySet<string> = new Set();
  const first = createDeferred<void>();
  return {
    report(availableCommands) {
      if (!Array.isArray(availableCommands)) return;
      names = new Set(
        availableCommands.flatMap((command) =>
          isRecord(command) && typeof command.name === "string" ? [command.name] : [],
        ),
      );
      first.resolve();
    },
    get listed() {
      return first.settled;
    },
    has: (name) => names.has(name),
    async offers(name, signal) {
      if (!first.settled) await Promise.race([first.promise, sleep(FIRST_LIST_MS, signal, { unref: true })]);
      return names.has(name);
    },
  };
}
