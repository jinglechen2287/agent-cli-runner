/**
 * Runs in every test file before anything else: gives the file a home folder of
 * its own. The code under test finds each CLI's data from the home folder and a
 * few variables, and deletes in it, so a test that names neither would otherwise
 * reach what the developer has there.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const home = mkdtempSync(join(tmpdir(), "agent-cli-runner-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
for (const name of [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_HOME",
  "XDG_DATA_HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_CONFIG_PROJECT_DISABLE",
  "HERMES_HOME",
  "GROK_HOME",
  "BUN_INSTALL",
  "BUN_INSTALL_GLOBAL_DIR",
  "BUN_INSTALL_BIN",
  "XDG_CACHE_HOME",
]) {
  delete process.env[name];
}

afterAll(() => rmSync(home, { recursive: true, force: true }));
