/** Builders for what a check and an apply report. */
import { isTimeoutError, printedBefore } from "../exec-cli.js";
import { errorMessage } from "../internal.js";
import { isMissingExecutable } from "../process.js";
import { compareVersions, type ParsedSemver } from "../semver.js";
import type {
  ProviderUpdateApplyReason,
  ProviderUpdateApplyResult,
  ProviderUpdateProvider,
  ProviderUpdateReason,
  ProviderUpdateStatus,
} from "./types.js";

/** What a check says of a CLI whatever it found. */
export type Checked = Pick<ProviderUpdateStatus, "provider" | "checkedAt" | "canApply">;

/** A status, with what is not known left null. */
export function status(
  { provider, checkedAt, canApply }: Checked,
  fields: Pick<ProviderUpdateStatus, "state" | "reason"> &
    Partial<Pick<ProviderUpdateStatus, "installedVersion" | "latestVersion" | "channel">>,
): ProviderUpdateStatus {
  return {
    provider,
    state: fields.state,
    canApply,
    installedVersion: fields.installedVersion ?? null,
    latestVersion: fields.latestVersion ?? null,
    channel: fields.channel ?? null,
    checkedAt,
    reason: fields.reason,
  };
}

export function unknownStatus(
  checked: Checked,
  reason: Exclude<ProviderUpdateReason, "cli_not_found" | null>,
  installed: ParsedSemver,
): ProviderUpdateStatus {
  return status(checked, { state: "unknown", reason, installedVersion: installed.version });
}

/** The installed version against the latest, which is null when it couldn't be read. */
export function comparedStatus(
  checked: Checked,
  installed: ParsedSemver,
  latest: ParsedSemver | null,
  channel: "stable" | "latest" | null = null,
): ProviderUpdateStatus {
  if (!latest) return { ...unknownStatus(checked, "version_unavailable", installed), channel };
  return status(checked, {
    state: compareVersions(installed, latest) < 0 ? "update_available" : "current",
    installedVersion: installed.version,
    latestVersion: latest.version,
    channel,
    reason: null,
  });
}

/** An update that did not run to an exit of its own. */
export function refusal(
  provider: ProviderUpdateProvider,
  reason: ProviderUpdateApplyReason,
  error: string,
  output = "",
): ProviderUpdateApplyResult {
  return { provider, ok: false, exitCode: null, output, error, reason };
}

/** A success that ran no installer, since there was nothing to install. */
export function nothingToInstall(provider: ProviderUpdateProvider, output: string): ProviderUpdateApplyResult {
  return { provider, ok: true, exitCode: null, output, error: null, reason: null };
}

/** A command that was run, and how long it was given: the doctor probe and the
 * installer run on very different clocks. */
export interface CommandStep {
  executable: string;
  args: readonly string[];
  timeoutMs: number;
}

/** The result of a step that threw `error` instead of exiting. */
export function failureFromError(
  provider: ProviderUpdateProvider,
  { executable, args, timeoutMs }: CommandStep,
  error: unknown,
): ProviderUpdateApplyResult {
  // The last lines of an installer that hung say more than the deadline it
  // blew, and are nowhere but on the error.
  const output = printedBefore(error).join("\n");
  if (isMissingExecutable(error)) {
    return refusal(provider, "cli_not_found", `${executable} was not found.`, output);
  }
  if (isTimeoutError(error)) {
    return refusal(
      provider,
      "timed_out",
      `${executable} ${args.join(" ")} timed out after ${formatTimeout(timeoutMs)}.`,
      output,
    );
  }
  return refusal(provider, null, errorMessage(error), output);
}

function formatTimeout(timeoutMs: number): string {
  if (timeoutMs % 60_000 === 0) {
    const minutes = timeoutMs / 60_000;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  const seconds = timeoutMs / 1_000;
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}
