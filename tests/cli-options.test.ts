import { expect, it } from "vitest";
import { createModelCatalogService, createProviderUpdateService } from "../src/index.js";

it.each([
  ["codexPath", "/bin/codex", "clis.codex.path"],
  ["claudeEnv", { CLAUDE_CONFIG_DIR: "/work" }, "clis.claude.env"],
  ["hermesProfile", "work", "clis.hermes.profile"],
  ["agyGeminiDir", "/gemini", "clis.agy.geminiDir"],
])("refuses the flat option %s, which would be left out, and names what took its place", (name, value, now) => {
  const refusal = expect.objectContaining({ code: "option_renamed", message: expect.stringContaining(now) });
  expect(() => createModelCatalogService({ [name]: value })).toThrow(refusal);
  expect(() => createProviderUpdateService({ [name]: value })).toThrow(refusal);
});
