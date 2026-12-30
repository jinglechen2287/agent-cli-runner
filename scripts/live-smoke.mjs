// What the live smoke scripts share: picking and reporting steps, the CLI's
// version, and recording what the runner and the CLI write to each other.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { parseArgs } from "node:util";

/** @type {(condition: unknown, message: string) => asserts condition} */
export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * Starts a live run, or ends the process unless `<prefix>_LIVE=1` asks for it.
 * `<prefix>_ONLY=A1,A2` picks steps, and `needs` names the step another builds on.
 * @param {{ name: string, prefix: string, needs?: Record<string, string> }} about
 */
export function startSmoke({ name, prefix, needs = {} }) {
  if (process.env[`${prefix}_LIVE`] !== "1") {
    console.log(`Set ${prefix}_LIVE=1 to run the live ${name} smoke test.`);
    process.exit(0);
  }
  const only = new Set((process.env[`${prefix}_ONLY`] ?? "").split(",").filter(Boolean));
  for (const id of [...only]) if (needs[id]) only.add(needs[id]);
  const known = new Set();
  /** @type {Array<{ id: string, ok: boolean }>} */
  const results = [];

  return {
    /**
     * @param {string} id
     * @param {() => Promise<unknown>} run
     */
    async step(id, run) {
      known.add(id);
      if (only.size && !only.has(id)) return;
      const started = Date.now();
      try {
        const detail = await run();
        results.push({ id, ok: true });
        console.log(`PASS ${id} (${Date.now() - started} ms)`, JSON.stringify(detail ?? {}));
      } catch (error) {
        results.push({ id, ok: false });
        console.log(
          `FAIL ${id}`,
          error?.name,
          error?.message,
          error?.code ?? "",
          error?.text ? `text=${JSON.stringify(error.text).slice(0, 200)}` : "",
        );
      }
    },
    /** Says how it went, and ends the process: with 1 unless every step asked for ran and passed. */
    finish() {
      const failed = results.filter((result) => !result.ok).map((result) => result.id);
      const unknown = [...only].filter((id) => !known.has(id));
      if (unknown.length)
        console.log(`Unknown ${prefix}_ONLY steps: ${unknown.join(", ")} (steps are ${[...known].join(", ")})`);
      console.log(failed.length ? `FAILED: ${failed.join(", ")}` : `${results.length} live steps passed.`);
      process.exit(failed.length || unknown.length || results.length === 0 ? 1 : 0);
    },
  };
}

/**
 * What the CLI says its version is, which is printed too. Throws when it can't be run.
 * @param {string} name
 * @param {string} executable
 */
export function cliVersion(name, executable) {
  // A Windows shim is a script, which only a shell starts.
  const version = execFileSync(executable, ["--version"], {
    encoding: "utf8",
    timeout: 30_000,
    shell: process.platform === "win32",
  }).trim();
  console.log(`${name} at ${executable}: ${version}`);
  return version;
}

/** The folder after `--record`, if there is one. Any other argument throws. */
export function recordFolder() {
  return parseArgs({ options: { record: { type: "string" } } }).values.record;
}

/** Fields whose value is the user's own, whatever it looks like. */
const PRIVATE_FIELD =
  /(token|secret|password|passwd|api[-_]?key|authorization|cookie|credentials?|signature|email|env|headers)$|(account|organi[sz]ation|user)[-_]?(id|uuid)$|^(account|organi[sz]ation)$/i;

const TOKENS = [
  /\b(?:sk|pk|rk|xai|ghp|gho|ghs|github_pat|glpat|xox[abp]|AIza)[-_A-Za-z0-9]{12,}/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
  // Nothing a person writes is this long without a break.
  /[A-Za-z0-9+/_-]{60,}={0,2}/g,
];

/** A parameter of a link that lets its holder in, up to its value. The link may
 * itself be a parameter of another, with its signs escaped. */
const LINK_SECRET =
  /((?:[?&#]|&amp;|%3F|%26|%23)[\w.-]*(?:token|key|secret|password|passwd|signature|sig|credential|code|state|auth|jwt|assertion|session)(?:=|%3D))(?:(?!%26|%23)[^\s&#"'<>\\])+/gi;

/** Who a link signs in as, with the password if it has one. */
const LINK_USER = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'<>\\]+@/gi;

/** @param {string} text */
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What tells the messages of one stream from another's, when they carry it. */
const STREAM_FIELDS = ["method", "type", "sessionUpdate", "messageId", "itemId", "index"];

/**
 * Takes the user out of what is recorded: tokens, folders, names, email
 * addresses. What a replay goes by stays: ids, numbers, text and the shape of
 * it all. It goes by what such things look like, so a secret that looks like
 * nothing in particular gets through, unless the environment names it as one.
 * @param {{ home: string, user: string, env: NodeJS.ProcessEnv, folders?: string[] }} about
 */
export function createSanitiser({ home, user, env, folders = [] }) {
  const secrets = Object.entries(env).flatMap(([name, value]) =>
    value && value.length >= 8 && /KEY|TOKEN|SECRET|PASS/i.test(name) ? [value] : [],
  );
  /** What is known word for word, so that it is found in pieces too.
   * @type {Array<[RegExp, string]>} */
  const known = [
    ...secrets.map((secret) => /** @type {[RegExp, string]} */ ([new RegExp(literal(secret), "g"), "<token>"])),
    ...folders.map((folder) => /** @type {[RegExp, string]} */ ([new RegExp(literal(folder), "gi"), "<folder>"])),
    [new RegExp(literal(home), "gi"), "<home>"],
  ];
  /** @type {Array<[RegExp, string]>} */
  const replacements = [
    ...known,
    [LINK_USER, "$1<token>@"],
    [LINK_SECRET, "$1<token>"],
    [/\b(Bearer|Basic) [\w.~+/=-]+/gi, "$1 <token>"],
    [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>"],
    ...TOKENS.map((token) => /** @type {[RegExp, string]} */ ([token, "<token>"])),
    [new RegExp(`(?<![A-Za-z0-9])${literal(user)}(?![A-Za-z0-9])`, "gi"), "<user>"],
  ];
  // A value that is nothing but the user's name may be a word of the protocol's, such as "user".
  /** @param {string} text */
  const cleanText = (text) =>
    text === user ? text : replacements.reduce((clean, [found, instead]) => clean.replace(found, instead), text);

  /**
   * @param {unknown} value
   * @returns {unknown}
   */
  const clean = (value) => {
    if (typeof value === "string") return cleanText(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, held]) => [
        cleanText(name),
        PRIVATE_FIELD.test(name) ? emptied(held) : clean(held),
      ]),
    );
  };

  return {
    /** Cleans one message. */
    message: clean,
    /**
     * Cleans the messages of a whole recording, also of what is known and was
     * streamed in pieces, no one of which gives it away.
     * @template {{ cli: number, from: string, message: unknown }} Line
     * @param {readonly Line[]} lines
     * @returns {Line[]}
     */
    transcript(lines) {
      const own = structuredClone([...lines]);
      for (const pieces of streams(own)) for (const [found, instead] of known) hideSplit(pieces, found, instead);
      return own.map((line) => ({ ...line, message: clean(line.message) }));
    },
  };
}

/** A text in a message, and the way to change it.
 * @typedef {{ text: string, write: (text: string) => void }} Piece */

/**
 * The texts at each place in the messages of each stream, in the order they came.
 * @param {ReadonlyArray<{ cli: number, from: string, message: unknown }>} lines
 */
function streams(lines) {
  /** @type {Map<string, Piece[]>} */
  const found = new Map();
  /**
   * @param {Record<string, unknown>} holder
   * @param {string} place
   */
  const visit = (holder, place) => {
    const stream = STREAM_FIELDS.map((name) => {
      const value = holder[name];
      return typeof value === "string" || typeof value === "number" ? value : "";
    }).join();
    for (const [name, value] of Object.entries(holder)) {
      const here = `${place} ${stream} ${Array.isArray(holder) ? "" : name}`;
      if (typeof value === "string") {
        const pieces = found.get(here) ?? [];
        found.set(here, pieces);
        pieces.push({
          text: value,
          write: (text) => {
            holder[name] = text;
          },
        });
      } else if (value !== null && typeof value === "object")
        visit(/** @type {Record<string, unknown>} */ (value), here);
    }
  };
  for (const line of lines)
    visit(/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (line)), `${line.cli} ${line.from}`);
  return found.values();
}

/**
 * Puts `instead` in the piece where each match across several begins, and
 * takes the rest of it out of the others.
 * @param {Piece[]} pieces
 * @param {RegExp} found
 * @param {string} instead
 */
function hideSplit(pieces, found, instead) {
  const matches = [
    ...pieces
      .map(({ text }) => text)
      .join("")
      .matchAll(found),
  ].map(({ index, 0: { length } }) => ({ from: index, to: index + length }));
  if (matches.length === 0) return;
  let start = 0;
  for (const piece of pieces) {
    const { text } = piece;
    const end = start + text.length;
    let clean = "";
    let at = start;
    for (const { from, to } of matches) {
      if (to <= at || from >= end) continue;
      clean += text.slice(at - start, Math.max(from, at) - start) + (from >= at ? instead : "");
      at = Math.min(to, end);
    }
    clean += text.slice(at - start);
    if (clean !== text) {
      piece.text = clean;
      piece.write(clean);
    }
    start = end;
  }
}

/**
 * Nothing of a value but its type.
 * @param {unknown} value
 */
function emptied(value) {
  if (typeof value === "string") return "<withheld>";
  if (typeof value === "number") return 0;
  if (Array.isArray(value)) return [];
  return value !== null && typeof value === "object" ? {} : value;
}

/**
 * Hands each whole line of what is written in pieces to `take`.
 * @param {(line: string) => void} take
 */
function lineReader(take) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  /** @param {unknown} chunk */
  return (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(Buffer.from(/** @type {Uint8Array} */ (chunk)));
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) take(line);
  };
}

/**
 * Records what the runner and a CLI write to each other, given to it as its
 * `spawnFn`. Only stdin and stdout: arguments, environment and stderr are left
 * out. `withhold` names requests whose answer is the user's own, such as their
 * config. What is private is taken out as well as it can be told: read the file
 * before you share or commit it.
 * @param {{ folder: string, provider: string, version: string, withhold?: string[], folders?: string[] }} options
 */
export function createRecorder({ folder, provider, version, withhold = [], folders = [] }) {
  const sanitise = createSanitiser({
    home: homedir(),
    user: userInfo().username,
    env: process.env,
    folders: [...folders, ...folders.map((path) => realpathSync(path))].sort((a, b) => b.length - a.length),
  });
  /** @type {Array<{ cli: number, from: "runner" | "cli", message: unknown }>} */
  const lines = [];
  let started = 0;

  /** @type {import("../dist/index.js").SpawnFn} */
  const spawnFn = (command, args, options) => {
    const child = spawn(command, args, options);
    const cli = (started += 1);
    /** @type {Map<unknown, string>} */
    const asked = new Map();
    /** @param {"runner" | "cli"} from */
    const take = (from) =>
      lineReader((line) => {
        /** @type {unknown} */
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          // Not a message: a warning, say.
          message = line;
        }
        const { id, method, result } = /** @type {{ id?: unknown, method?: string, result?: unknown }} */ (
          Object(message)
        );
        if (from === "runner" && method !== undefined) asked.set(id, method);
        const held = from === "cli" && method === undefined && withhold.includes(asked.get(id) ?? "");
        lines.push({
          cli,
          from,
          message: held ? { .../** @type {object} */ (message), result: emptied(result) } : message,
        });
      });
    const { stdin, stdout } = child;
    if (stdin) {
      const read = take("runner");
      const write = stdin.write;
      // `end` writes its last piece past this one.
      const end = stdin.end;
      stdin.write = /** @type {typeof stdin.write} */ (
        (...given) => {
          read(given[0]);
          return Reflect.apply(write, stdin, given);
        }
      );
      stdin.end = /** @type {typeof stdin.end} */ (
        (...given) => {
          if (typeof given[0] === "string" || given[0] instanceof Uint8Array) read(given[0]);
          return Reflect.apply(end, stdin, given);
        }
      );
    }
    if (stdout) {
      // Listening for data would start the stream before the runner does.
      const read = take("cli");
      const push = stdout.push;
      stdout.push = (chunk, encoding) => {
        if (chunk !== null) read(chunk);
        return Reflect.apply(push, stdout, [chunk, encoding]);
      };
    }
    return child;
  };

  return {
    spawnFn,
    /** Writes the transcript, and answers where. */
    save() {
      mkdirSync(folder, { recursive: true });
      const path = join(folder, `${provider}-${version.match(/\d+\.\d+\.\d+/)?.[0] ?? "unknown"}.jsonl`);
      const about = {
        provider,
        version: sanitise.message(version),
        platform: process.platform,
        recordedAt: new Date().toISOString(),
      };
      writeFileSync(path, `${[about, ...sanitise.transcript(lines)].map((line) => JSON.stringify(line)).join("\n")}\n`);
      console.log(`Recorded ${lines.length} messages in ${path}. Read it before you share or commit it.`);
      return path;
    },
  };
}
