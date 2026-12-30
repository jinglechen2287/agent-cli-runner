/**
 * Long-lived agy sessions on one `agy acp` process. Settings are
 * config options found by category, a steer is a second prompt, and agy's files
 * say what it doesn't: which subagents have ended, and which prompts failed.
 */
import { acpMcpServers } from "../acp/config.js";
import { createAcpHandle, steerableRun } from "../acp/handle.js";
import { openOwnedSession } from "../acp/lifecycle.js";
import { sessionSource } from "../acp/open.js";
import { ownOptions } from "../own-options.js";
import { AbortError } from "../errors.js";
import { withoutUndefined } from "../internal.js";
import { refuseUnsupportedSessionOptions } from "../supported-options.js";
import type { AgentSteerOptions } from "../types.js";
import {
  agyAtLeast,
  agyRequestError,
  agyTurnError,
  closeOnAbort,
  openAgySession,
  startAgyAcp,
  type AgyAgentInfo,
} from "./client.js";
import { removeAgyConversationFiles, removeAgySessionFiles } from "./files.js";
import {
  checkAgyOptions,
  invalidAgyOptions,
  type AgySession,
  type AgyTurnOptions,
  type CreateAgySessionOptions,
} from "./options.js";
import { agyDataPlace } from "./paths.js";
import {
  agyProcessLaunch,
  leaseAgyProcess,
  refuseOtherLaunch,
  withoutLaunch,
  type AgyProcessLease,
} from "./process.js";
import { agySessionKey, agySessions } from "./registry.js";
import { newRun, type Run } from "./run.js";
import { createAgyRuntime, type AgyRuntime, type AgySessionContext } from "./runtime.js";

const OPEN_TIMEOUT_MS = 60_000;
/** The first agy whose model reads a file on an MCP tool before it calls it, unless told otherwise. */
const EAGER_SERVERS_FROM = "1.5.26";

export type * from "./options.js";
export { AGY_INTERRUPT_GRACE_MS, AGY_REPLY_QUIET_MS } from "./runtime.js";

export async function createAgySession(given: CreateAgySessionOptions): Promise<AgySession> {
  refuseUnsupportedSessionOptions("agy", given);
  const source = sessionSource(given, () => invalidAgyOptions("a forked agy session cannot also resume"));
  const { process: kept } = given;
  if (kept) refuseOtherLaunch(kept, given);
  const options = ownOptions(kept ? { ...withoutLaunch(given), ...agyProcessLaunch(kept) } : given);
  checkAgyOptions(options);
  const { signal } = options;
  const { data, root } = agyDataPlace(options);
  let lease: AgyProcessLease | undefined;
  /** A fork under way may finish before an abort closes the client, so its copy can be deleted. */
  let opening: ReturnType<typeof closeOnAbort> | undefined;
  return openOwnedSession<AgyAgentInfo, AgySession>({
    options,
    label: "agy",
    provider: "agy",
    source,
    registry: agySessions,
    key: (id) => agySessionKey(root, id),
    connect: async ({ cwd, executablePath }) => {
      // Only now, when a caller that gives up has it closed: before, the process would stay taken.
      if (kept) lease = leaseAgyProcess(kept, cwd);
      const { spawnFn, authMethod, dangerouslySkipPermissions: skipPermissions } = options;
      const started =
        lease?.started ??
        (await startAgyAcp({
          cwd,
          ...data,
          ...withoutUndefined({ executablePath, spawnFn, signal, authMethod, skipPermissions }),
        }));
      opening = closeOnAbort(started.client);
      return started;
    },
    onAbort: () => opening?.abort(),
    open: (started, place) =>
      openSession({ options, source, root, started, lease, place, holdFor: (fork) => opening!.holdFor(fork) }),
    removal: {
      while: "stopped",
      // A copy's records may name its source's subagents.
      remove: (sessionId, { diagnose }) =>
        source.kind === "fork"
          ? removeAgyConversationFiles(root, sessionId)
          : removeAgySessionFiles(root, sessionId, diagnose),
    },
  });
}

async function openSession(context: AgySessionContext): Promise<AgySession> {
  const runtime = await createAgyRuntime(context);
  await openConversation(context, runtime);
  return agySession(context, runtime);
}

/** Have agy open the session's conversation, with its settings. */
async function openConversation(context: AgySessionContext, runtime: AgyRuntime): Promise<void> {
  const {
    options,
    source,
    started: { agent },
    lease,
    place: { cwd },
  } = context;
  const { session, settings, isolated, servers, appendViaMeta } = runtime;
  /** Servers whose tools the model gets directly, rather than reading of them in files. */
  const eagerServers = agyAtLeast(agent, EAGER_SERVERS_FROM)
    ? servers.filter((name) => options.eagerMcpServers?.includes(name))
    : [];
  const antigravity = {
    ...(options.appendSystemPrompt && appendViaMeta ? { systemPrompt: { append: options.appendSystemPrompt } } : {}),
    ...(eagerServers.length > 0 ? { eagerMcpServers: eagerServers } : {}),
  };
  await session.open(
    (client) => {
      const opening = openAgySession(
        { client, agent },
        source,
        {
          cwd,
          mcpServers: acpMcpServers(options.mcpServers ?? []),
          ...(Object.keys(antigravity).length > 0 ? { _meta: { antigravity } } : {}),
        },
        OPEN_TIMEOUT_MS,
      );
      return source.kind === "fork" ? context.holdFor(opening) : opening;
    },
    {
      snapshot({ modes, configOptions }) {
        settings.reportModes(modes);
        settings.reportOptions(configOptions);
      },
      async ready() {
        await lease?.opened(servers.filter((name) => !eagerServers.includes(name)));
        if (options.signal?.aborted) throw new AbortError();
        try {
          await settings.open({
            model: options.model,
            effort: options.effort,
            mode: isolated ? "default" : options.mode,
          });
        } catch (error) {
          throw agyRequestError(error, "agy could not apply the session's settings");
        }
      },
    },
  );
}

/** The session as the host drives it. */
function agySession(
  { options, place: { cwd }, started: { agent } }: AgySessionContext,
  runtime: AgyRuntime,
): AgySession {
  const { session, settings, tools, commands, stepLog, conductor, isolated, formatPrompt } = runtime;
  const { handle, compaction } = createAcpHandle<Run, AgyTurnOptions>({
    provider: "agy",
    label: "agy",
    isolated,
    session,
    cwd,
    hostCwd: options.cwd,
    commands,
    newRun: (kind, turn) => newRun(kind, turn, tools.newRun()),
    settings: settings.startTurn,
    prompt: ({ prompt }) => ({
      text: formatPrompt(prompt),
      capabilities: agent.capabilities,
      fail: agyTurnError,
    }),
    send: conductor.begin,
  });

  return Object.assign(handle, {
    outcomeSource: stepLog.available ? ("steps-db" as const) : ("stop-reason" as const),
    compact: compaction((instructions, own) => {
      // Refused before the run, which would end a reply agy is sending.
      if (commands.listed && !commands.has("compact")) throw session.noCompactCommand();
      return { ...own, prompt: `/compact ${instructions}`.trimEnd() };
    }),
    async steer({ prompt }: AgentSteerOptions) {
      const run = steerableRun(session, "agy", ({ at }) => at.phase === "prompting" && !at.prompt.release);
      return conductor.steer(run, [{ type: "text", text: prompt }]);
    },
  });
}
