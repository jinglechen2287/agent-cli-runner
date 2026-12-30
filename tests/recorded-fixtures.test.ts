import { readFileSync, readdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FIXTURES } from "./helpers/replay.js";

const files = readdirSync(FIXTURES, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".jsonl"));

it.each(files)("%s carries no local paths, user names, emails or credentials", (file) => {
  const user = userInfo().username;
  const text = readFileSync(join(FIXTURES, file), "utf8");
  // The user name only as a path segment: as a word it can be ordinary text.
  const userSegment = new RegExp(`[\\\\/]${user.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([\\\\/]|$)`);
  for (const pattern of [
    /\/Users\//,
    /\/home\//,
    /\/var\/folders\//,
    /[\w.+-]+@[\w-]+\.[\w.]+/,
    /"(access|refresh)_?token"/i,
    /ya29\./,
    /\b(?:sk|sess|org|user)-[\w-]{8}/,
    userSegment,
  ]) {
    expect(pattern.test(text), `${file} matches ${pattern}`).toBe(false);
  }
});
