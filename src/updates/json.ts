/** The JSON that release feeds, manifests and CLIs answer with. */
import { isRecord } from "../internal.js";
import { parseVersion, type ParsedSemver } from "../semver.js";

/** A JSON object, or null for anything else. */
export function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The `version` field of a JSON document, as the npm registry and Homebrew's cask API both answer. */
export function jsonVersion(text: string): ParsedSemver | null {
  const version = parseJsonRecord(text)?.version;
  return typeof version === "string" ? parseVersion(version) : null;
}
