/**
 * `runCodex`: takes one copy of its options, checks which go together, and
 * picks the app-server or, for an isolated run, `codex exec`.
 */
import { resolve } from "node:path";
import { runCodexAppServer } from "./app-server.js";
import { runIsolatedCodex } from "./exec.js";
import { copyTurnOptions, type RunCodexOptions } from "./options.js";
import { invalidOptions } from "../errors.js";
import { copyPlain } from "../own-options.js";
import { checkLimits } from "../run-limits.js";
import { refuseUnsupportedCodexRunOptions } from "../supported-options.js";
import type { RunResult } from "../types.js";

/** Run a Codex turn. Regular work uses app-server; only isolated metadata
 * requests retain the legacy non-interactive `codex exec` path. */
export async function runCodex(options: RunCodexOptions): Promise<RunResult> {
  // In the order that admission.ts checks a turn in.
  checkLimits("codex", options);
  refuseUnsupportedCodexRunOptions(options);
  // What is checked here is what is sent, however long app-server takes to
  // start: the caller's own object may change meanwhile.
  const cwd = resolve(options.cwd);
  const opts = { ...copyTurnOptions(options, cwd), cwd };
  if (opts.forkConfig) opts.forkConfig = copyPlain("codex", "forkConfig", opts.forkConfig);
  const { appServerSession, ...sessionTurn } = opts;
  const { forkSessionId, forkConfig, isolated } = opts;
  if (forkConfig && (!forkSessionId || isolated)) refuse("only a guarded fork can take fork config");
  const { model, appendSystemPrompt: developerInstructions } = opts;
  const thread = { cwd, model, developerInstructions };
  if (forkSessionId) {
    validateForkedRun(opts);
    return runCodexAppServer(
      opts,
      isolated
        ? { ...thread, kind: "isolated-fork", forkSessionId }
        : { ...thread, kind: "guarded-fork", forkSessionId, config: forkConfig },
    );
  }
  if (isolated) {
    validateIsolatedRun(opts);
    return runIsolatedCodex(opts);
  }
  validateAppServerRun(opts);
  if (appServerSession) return appServerSession.runTurn(sessionTurn);
  const { resumeSessionId, dangerouslyBypassApprovalsAndSandbox } = opts;
  return runCodexAppServer(opts, {
    ...thread,
    kind: "ordinary",
    resumeSessionId,
    dangerouslyBypassApprovalsAndSandbox,
  });
}

function refuse(message: string): never {
  throw invalidOptions("codex", message);
}

function validateAppServerRun(opts: RunCodexOptions): void {
  if (opts.appServerClient && opts.appServerSession) {
    refuse("Codex runs cannot use both appServerClient and appServerSession");
  }
  const launched = opts.env !== undefined || opts.executablePath !== undefined || opts.spawnFn !== undefined;
  if (opts.appServerClient && launched) refuse("Codex runs on an appServerClient cannot override client options");
  if (!opts.appServerSession) return;
  if (opts.resumeSessionId) refuse("Session-backed Codex runs cannot resume another session");
  if (opts.appendSystemPrompt !== undefined || opts.dangerouslyBypassApprovalsAndSandbox || launched) {
    refuse("Session-backed Codex runs cannot override thread or client options");
  }
  if (opts.cwd !== opts.appServerSession.cwd) refuse("Codex run cwd must match the app-server session cwd");
}

function validateIsolatedRun(opts: RunCodexOptions): void {
  if (opts.appServerSession || opts.appServerClient) refuse("isolated Codex runs cannot reuse app-server state");
  if (opts.resumeSessionId) refuse("isolated Codex runs cannot resume a session");
  if (opts.dangerouslyBypassApprovalsAndSandbox) refuse("isolated Codex runs cannot bypass approvals and sandboxing");
  if (opts.sandboxPolicy) refuse("isolated Codex runs cannot override the sandbox policy");
  if (opts.turnCwd !== undefined) refuse("isolated Codex runs cannot set a turn cwd");
  if (opts.serviceTier !== undefined) {
    refuse("isolated Codex runs cannot set a service tier — codex exec has no equivalent");
  }
  const split = opts.imagePaths?.find((path) => path.includes(","));
  if (split !== undefined)
    refuse(`isolated Codex runs cannot send an image whose path has a comma, where codex exec splits it: ${split}`);
}

function validateForkedRun(opts: RunCodexOptions): void {
  if (opts.appServerSession || opts.appServerClient) refuse("forked Codex runs cannot reuse app-server state");
  if (opts.resumeSessionId) refuse("forkSessionId and resumeSessionId are mutually exclusive");
  if (opts.dangerouslyBypassApprovalsAndSandbox) refuse("forked Codex runs cannot bypass approvals and sandboxing");
  // A guarded fork may tune its read-only sandbox (network, say) but never
  // widen it. An isolated one keeps the read-only thread it forked into.
  if (opts.isolated && opts.sandboxPolicy) refuse("forked Codex runs cannot override the sandbox policy");
  if (opts.sandboxPolicy && opts.sandboxPolicy.type !== "readOnly")
    refuse("forked Codex runs keep a read-only sandbox");
  if (opts.turnCwd !== undefined) refuse("forked Codex runs cannot set a turn cwd");
}
