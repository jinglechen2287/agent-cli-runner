import { describe, expect, it } from "vitest";
import * as library from "../src/index.js";
import {
  PROVIDER_CAPABILITIES,
  type AgentProvider,
  type AgyCompactOptions,
  type AgySession,
  type AgyTurnOptions,
  type ClaudeSession,
  type ClaudeSessionCompactOptions,
  type ClaudeSessionTurnOptions,
  type CodexAppServerCompactOptions,
  type CodexAppServerSession,
  type CodexAppServerTurnOptions,
  type GrokSession,
  type GrokTurnOptions,
  type HermesCompactOptions,
  type HermesSession,
  type HermesTurnOptions,
  type OpencodeCompactOptions,
  type OpencodeSession,
  type OpencodeTurnOptions,
  type ProviderCapabilities,
  type RunAgyOptions,
  type RunClaudeOptions,
  type RunCodexOptions,
  type RunGrokOptions,
  type RunHermesOptions,
  type RunOpencodeOptions,
} from "../src/index.js";

/** What a caller can give each provider's run, turn and `compact()`, and do with its session. */
interface Surface {
  claude: {
    run: RunClaudeOptions;
    turn: ClaudeSessionTurnOptions;
    compact: ClaudeSessionCompactOptions;
    session: ClaudeSession;
  };
  codex: {
    run: RunCodexOptions;
    turn: CodexAppServerTurnOptions;
    compact: CodexAppServerCompactOptions;
    session: CodexAppServerSession;
  };
  grok: { run: RunGrokOptions; turn: GrokTurnOptions; compact: object; session: GrokSession };
  agy: { run: RunAgyOptions; turn: AgyTurnOptions; compact: AgyCompactOptions; session: AgySession };
  opencode: {
    run: RunOpencodeOptions;
    turn: OpencodeTurnOptions;
    compact: OpencodeCompactOptions;
    session: OpencodeSession;
  };
  hermes: { run: RunHermesOptions; turn: HermesTurnOptions; compact: HermesCompactOptions; session: HermesSession };
}
/** Whether each provider's options or session have `Key`. The type check, not
 * the test run, holds the tables below to them. */
type Offers<Part extends "run" | "turn" | "compact" | "session", Key extends string> = {
  [Provider in AgentProvider]: Key extends keyof Surface[Provider][Part] ? true : false;
};

const none = { claude: false, codex: false, grok: false, agy: false, opencode: false, hermes: false } as const;
const serviceTier: Offers<"run", "serviceTier"> = { ...none, codex: true, hermes: true };
const forkSessionId: Offers<"run", "forkSessionId"> = {
  claude: true,
  codex: true,
  grok: false,
  agy: true,
  opencode: true,
  hermes: true,
};
const turnSettings: Offers<"turn", "model"> & Offers<"turn", "effort"> = {
  ...none,
  codex: true,
  agy: true,
  opencode: true,
  hermes: true,
};
const imagePaths: Offers<"run", "imagePaths"> & Offers<"turn", "imagePaths"> = {
  ...none,
  codex: true,
  agy: true,
  opencode: true,
  hermes: true,
};
const hooks: Offers<"run", "hooks"> = { ...none, claude: true };
const onPermissionRequest: Offers<"run", "onPermissionRequest"> & Offers<"turn", "onPermissionRequest"> = {
  ...none,
  grok: true,
  agy: true,
  opencode: true,
  hermes: true,
};
const compact: Offers<"session", "compact"> = {
  claude: true,
  codex: true,
  grok: false,
  agy: true,
  opencode: true,
  hermes: true,
};
const steer: Offers<"session", "steer"> = {
  claude: true,
  codex: true,
  grok: false,
  agy: true,
  opencode: true,
  hermes: true,
};
const instructions: Offers<"compact", "instructions"> = { ...none, claude: true, agy: true, hermes: true };

const providers = Object.keys(PROVIDER_CAPABILITIES) as AgentProvider[];
const claimed = (capability: keyof ProviderCapabilities) =>
  Object.fromEntries(providers.map((provider) => [provider, PROVIDER_CAPABILITIES[provider][capability]]));
/** The providers with a function such as `forkClaudeSession` or `forkCodexThread`. */
const exporting = (verb: "fork" | "delete") =>
  Object.fromEntries(
    providers.map((provider) => {
      const name = `${verb}${provider[0]!.toUpperCase()}${provider.slice(1)}`;
      return [provider, `${name}Session` in library || `${name}Thread` in library];
    }),
  );

// `multiTurn` and `mcpElicitation` are held to what sessions do in session-contract.test.ts.
describe("PROVIDER_CAPABILITIES", () => {
  it.each([
    ["serviceTiers", "serviceTier", serviceTier],
    ["sideFork", "forkSessionId", forkSessionId],
    ["images", "imagePaths", imagePaths],
    ["turnSettings", "model and effort", turnSettings],
    ["toolHooks", "hooks", hooks],
    ["permissionCallback", "onPermissionRequest", onPermissionRequest],
    ["compaction", "compact", compact],
    ["steering", "steer", steer],
    ["compactionFocus", "instructions", instructions],
  ] as const)("claims %s for the providers that offer %s", (capability, _name, offered) => {
    expect(claimed(capability)).toEqual(offered);
  });

  it.each([
    ["lastingFork", "fork"],
    ["deleteSession", "delete"],
  ] as const)("claims %s for the providers with a function to %s a session", (capability, verb) => {
    expect(claimed(capability)).toEqual(exporting(verb));
  });

  it("cannot be changed at runtime", () => {
    expect(Object.isFrozen(PROVIDER_CAPABILITIES)).toBe(true);
    for (const capabilities of Object.values(PROVIDER_CAPABILITIES)) {
      expect(Object.isFrozen(capabilities)).toBe(true);
    }
  });
});
