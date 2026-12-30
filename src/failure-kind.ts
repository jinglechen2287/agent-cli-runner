/** What a provider's failure is about, and whether the same turn may succeed
 * later, read the same way for every provider. */
import type { ProviderTurnErrorKind } from "./errors.js";

/** What a CLI says of a failure besides its message. */
export interface FailureDetails {
  /** What the failure is about, where the provider has said so itself. */
  kind?: ProviderTurnErrorKind | undefined;
  /** The HTTP status upstream answered with. A code that can't be one is passed over. */
  status?: number | undefined;
  /** The CLI's own name for the error. */
  name?: string | undefined;
}

export interface Failure {
  /** Undefined when nothing tells it apart from any other provider error. */
  kind: ProviderTurnErrorKind | undefined;
  retryable: boolean;
}

/** Reads a failure. Only for a message the CLI gave as an error: words of the
 * model's own can be about anything. */
export function readFailure(message: string, { kind: known, status, name }: FailureDetails = {}): Failure {
  const kind = known ?? failureKind(message, status);
  if (kind !== undefined && kind !== "provider_error") return { kind, retryable: kind === "usage_limit" };
  return { kind, retryable: isTransient(message, status, name) };
}

/** What a failure is about, as far as its HTTP status, or failing that its
 * message, tells. */
export function failureKind(message: string, status?: number): "usage_limit" | "auth_required" | undefined {
  if (status === 429) return "usage_limit";
  if (status === 401 || status === 403) return "auth_required";
  const said = message.replace(PATHS, " ");
  if (USAGE_LIMIT.test(said)) return "usage_limit";
  return AUTH_REQUIRED.test(said) ? "auth_required" : undefined;
}

/** Whether upstream was overloaded, down or out of reach, which passes by itself. */
function isTransient(message: string, status: number | undefined, name: string | undefined): boolean {
  if (status !== undefined && status >= 400 && status < 600) return status === 408 || status >= 500;
  return (name !== undefined && TRANSIENT_NAMES.has(name)) || TRANSIENT.test(message.replace(PATHS, " "));
}

const TRANSIENT_NAMES: ReadonlySet<string> = new Set([
  // Claude Code's, as of 2.1.327.
  "overloaded",
  "server_error",
  // Codex's, as of 0.180.
  "serverOverloaded",
  "internalServerError",
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
]);

/** Paths, URLs and file names with the place in them, whose words and numbers
 * say nothing of the failure. */
const PATHS = /(?<![^\s"'`()<>{},=])[^\s"'`()<>{},=/\\]*[/\\][^\s"'`()<>{},]*|(?<![\w-])[\w-]+\.[a-z]{1,4}\b(?::\d+)*/g;

/** An HTTP status, by what comes before it: any other number can be a line or
 * a count. After less than a word for a status, one of some things, as in
 * "returned 403 rows", is a count too. */
const statusCode = (codes: string): string =>
  String.raw`(?:\b(?:status|code|https?)\s+(?:${codes})\b|(?:^\s*|[:=(\[]\s*"?|\b(?:error|got|returned|received|with)\s+)(?:${codes})\b(?!\s+[a-z]{2,}[^\Wsu]s\b))(?!\s*m?s\b)`;

const anyOf = (...patterns: string[]): RegExp => new RegExp(patterns.join("|"), "i");

const USAGE_LIMIT = anyOf(
  statusCode("429"),
  String.raw`too many requests|usage limit`,
  String.raw`rate limit|rate[-_]?limit(?:ed|[-_]?(?:error|exceeded|reached))`,
  String.raw`quota[ _](?:limit )?(?:(?:is|was|has been) )?(?:exceeded|reached|exhausted|used up)|quota (?:will )?resets?`,
  String.raw`(?:exceed(?:ed|s)?|reached|exhausted|hit|out of) (?:\w+ ){0,3}quota\b|insufficient[ _]quota|check quota`,
  String.raw`billing[ _](?:error|issue|(?:hard[ _])?limit)|billing details|plans & billing|with your billing`,
  String.raw`credits? (?:are )?exhausted|credit balance is too low|insufficient (?:credits|balance|funds)`,
);
const AUTH_REQUIRED = anyOf(
  statusCode("401|403"),
  String.raw`unauthori[sz]ed|unauthenticated|not logged in|auth login`,
  String.raw`sign(?:ing)? in again|log ?in again|refresh token`,
  String.raw`(?:invalid|incorrect|missing|expired|no|valid) (?:x-)?api[ _-]?key`,
  String.raw`api[ _-]?key (?:is |was |has )?(?:not |invalid|incorrect|missing|expired|required|revoked)`,
  String.raw`auth(?:entication|enticate)? (?:failed|required)|credentials? (?:are )?(?:missing|invalid|expired)`,
);
/** Any other number from 500 up is as likely a count. */
const TRANSIENT = anyOf(
  statusCode(String.raw`408|50[0234]|52\d`),
  String.raw`overloaded|(?:temporarily|service|server) unavailable|internal server error|bad gateway`,
  String.raw`connection (?:reset|refused|error|closed)|timed out|network error|fetch failed|socket hang up`,
  // What Node calls a host it can't reach.
  String.raw`\b(?:ECONN(?:RESET|REFUSED|ABORTED)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH)\b`,
);
