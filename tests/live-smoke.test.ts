import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { SpawnFn } from "../src/index.js";

interface LiveSmoke {
  createSanitiser(about: { home: string; user: string; env: NodeJS.ProcessEnv; folders?: string[] }): {
    message(value: unknown): unknown;
    transcript(
      lines: ReadonlyArray<{ cli: number; from: string; message: unknown }>,
    ): Array<{ cli: number; from: string; message: unknown }>;
  };
  createRecorder(options: { folder: string; provider: string; version: string; withhold?: string[] }): {
    spawnFn: SpawnFn;
    save(): string;
  };
}
// Plain JavaScript, which this project's own tsconfig leaves out.
const { createRecorder, createSanitiser } = (await import(
  new URL("../scripts/live-smoke.mjs", import.meta.url).href
)) as LiveSmoke;

const folder = mkdtempSync(join(tmpdir(), "live-smoke-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("what a recorded transcript keeps", () => {
  const { message: sanitise } = createSanitiser({
    home: "/Users/ada",
    user: "ada",
    env: { MY_API_KEY: "plain-looking-key", PATH: "/usr/bin:/bin:/usr/sbin" },
    folders: ["/private/tmp/smoke-1"],
  });

  it.each([
    ["a home folder", "Read /Users/ada/notes/a.txt", "Read <home>/notes/a.txt"],
    ["the run's own folder", "/private/tmp/smoke-1/a.txt", "<folder>/a.txt"],
    ["the user's name in a folder's name", "projects/-Users-ada-notes", "projects/-Users-<user>-notes"],
    ["an email address", "Signed in as ada.l+x@mail.example.com.", "Signed in as <email>."],
    ["a key by its prefix", "used sk-ant-oat01-AbCdEf123456789012 here", "used <token> here"],
    ["a bearer token", "Bearer abc.def-123456", "Bearer <token>"],
    ["a JSON Web Token", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "<token>"],
    ["a secret of the environment", "echo plain-looking-key", "echo <token>"],
    [
      "a token in a link",
      "at https://a.example/cb?access_token=short&page=2#id_token=x.y",
      "at https://a.example/cb?access_token=<token>&page=2#id_token=<token>",
    ],
    [
      "a sign-in code in a link",
      "http://localhost:1455/callback?code=ab1&state=cd2",
      "http://localhost:1455/callback?code=<token>&state=<token>",
    ],
    ["an API key in a link", "https://a.example/v1?alt=sse&key=ab1.", "https://a.example/v1?alt=sse&key=<token>"],
    [
      "the signature of a signed link",
      "https://b.example/f?X-Amz-Signature=ab1&X-Amz-Expires=60",
      "https://b.example/f?X-Amz-Signature=<token>&X-Amz-Expires=60",
    ],
    [
      "a token in a link inside another link",
      "https://a.example/?next=https%3A%2F%2Fb.example%3Ftoken%3Dab1%26page%3D2",
      "https://a.example/?next=https%3A%2F%2Fb.example%3Ftoken%3D<token>%26page%3D2",
    ],
    [
      "a user and password in a link",
      "clone https://ada:p%40ss@git.example.com/a.git",
      "clone https://<token>@git.example.com/a.git",
    ],
    [
      "a token as a link's user",
      "clone https://ab1@git.example.com/a.git",
      "clone https://<token>@git.example.com/a.git",
    ],
    ["a long opaque string", "x ".concat("Ab1".repeat(20)), "x <token>"],
  ])("hides %s", (_what, text, clean) => {
    expect(sanitise({ params: [{ text }] })).toEqual({ params: [{ text: clean }] });
  });

  it("empties what a secret's name holds, and keeps its shape", () => {
    expect(
      sanitise({
        accessToken: "short",
        env: [{ name: "A", value: "b" }],
        headers: { X: "y" },
        account: { plan: "pro" },
        accountId: "a-1",
      }),
    ).toEqual({ accessToken: "<withheld>", env: [], headers: {}, account: {}, accountId: "<withheld>" });
    expect(sanitise({ account_id: 12345678, index: 3 })).toEqual({ account_id: 0, index: 3 });
  });

  it("hides a path that is a field's name", () => {
    expect(sanitise({ changes: { "/Users/ada/a.txt": { kind: "add" } } })).toEqual({
      changes: { "<home>/a.txt": { kind: "add" } },
    });
  });

  it("keeps what a replay needs", () => {
    const message = {
      jsonrpc: "2.0",
      id: 3,
      method: "session/update",
      params: {
        sessionId: "11111111-2222-4333-8444-555555555555",
        usage: { inputTokens: 12, totalTokens: 15 },
        role: "user",
        text: "The answer is 42. See https://a.example/list?page=2&sort=name#top, ask a@b.",
      },
    };
    expect(sanitise(message)).toEqual(message);
  });
});

describe("what is known and arrives in pieces", () => {
  const { transcript } = createSanitiser({ home: "/Users/ada", user: "ada", env: { MY_API_KEY: "plain-looking-key" } });
  const chunk = (text: string, messageId = "m1") => ({
    method: "session/update",
    params: { update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } },
  });
  const lines = (...messages: unknown[]) => messages.map((message) => ({ cli: 1, from: "cli", message }));

  it.each([
    [
      "a secret of the environment",
      ["The key is plain-", "looking", "-key, I think."],
      ["The key is <token>", "", ", I think."],
    ],
    ["a home folder", ["Read /Users/a", "da/a.txt"], ["Read <home>", "/a.txt"]],
    ["two of them", ["plain-looking-", "key and plain", "-looking-key"], ["<token>", " and <token>", ""]],
  ])("hides %s", (_what, pieces, clean) => {
    expect(transcript(lines(...pieces.map((piece) => chunk(piece))))).toEqual(
      lines(...clean.map((piece) => chunk(piece))),
    );
  });

  it("is found when another message's pieces come in between", () => {
    expect(transcript(lines(chunk("plain-looking"), chunk("Meanwhile", "m2"), chunk("-key")))).toEqual(
      lines(chunk("<token>"), chunk("Meanwhile", "m2"), chunk("")),
    );
  });
});

describe("recording a CLI", () => {
  /** Answers each line with what it got, a home path, and a letter split over two writes. */
  const CLI = `
    const home = require("node:os").homedir();
    let last = Promise.resolve();
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      const answer = Buffer.from(JSON.stringify({ id, result: { method, home, word: "né" } }) + "\\n");
      const split = answer.indexOf(0xc3) + 1;
      last = last.then(async () => {
        process.stdout.write(answer.subarray(0, split));
        await new Promise((resolve) => setTimeout(resolve, 20));
        process.stdout.write(answer.subarray(split));
      });
    });`;

  it("writes both sides in order, clean, and changes nothing for who runs it", async () => {
    const recorder = createRecorder({ folder, provider: "codex", version: "1.2.3", withhold: ["config/read"] });
    const child = recorder.spawnFn(process.execPath, ["-e", CLI], { stdio: ["pipe", "pipe", "pipe"] });
    let heard = "";
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      heard += chunk;
    });
    const closed = new Promise((resolve) => child.on("close", resolve));
    child.stdin!.write('{"id":1,"method":"initialize"}\n{"id":2,"method":');
    child.stdin!.end('"config/read"}\n');
    await closed;

    expect(heard).toContain(JSON.stringify(homedir()));
    const [about, ...lines] = readFileSync(recorder.save(), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(about).toMatchObject({ provider: "codex", version: "1.2.3" });
    expect(lines.filter(({ from }) => from === "runner").map(({ message }) => message)).toEqual([
      { id: 1, method: "initialize" },
      { id: 2, method: "config/read" },
    ]);
    expect(lines.filter(({ from }) => from === "cli").map(({ message }) => message)).toEqual([
      { id: 1, result: { method: "initialize", home: "<home>", word: "né" } },
      { id: 2, result: {} },
    ]);
  });
});
