// Uses the built package by its own name, the way a consumer does, so that a
// broken `exports` map, a bundle that can't load or a declaration that doesn't
// compile elsewhere fails here.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_CAPABILITIES } from "agent-cli-runner";
import * as runner from "agent-cli-runner";

/** @type {Map<string, unknown>} */
const exported = new Map(Object.entries(runner));
const missing = [
  "runClaude",
  "runCodex",
  "runAgy",
  "runOpencode",
  "runHermes",
  "runGrok",
  "createModelCatalogService",
  "createProviderUpdateService",
].filter((name) => typeof exported.get(name) !== "function");
if (missing.length > 0 || Object.keys(PROVIDER_CAPABILITIES).length === 0) {
  console.error(`agent-cli-runner does not export ${missing.join(", ") || "its capabilities"}.`);
  process.exit(1);
}

const repository = fileURLToPath(new URL("..", import.meta.url));
const project = mkdtempSync(join(tmpdir(), "agent-cli-runner-consumer-"));
try {
  // The package as installed: a link, which on Windows takes no rights when it is a junction.
  mkdirSync(join(project, "node_modules"));
  symlinkSync(repository, join(project, "node_modules", "agent-cli-runner"), "junction");
  copyFileSync(join(repository, "scripts", "consumer", "index.mts"), join(project, "index.mts"));
  writeFileSync(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        // With the libraries TypeScript adds by itself: the MCP SDK's own declarations need the DOM's.
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        types: ["node"],
        typeRoots: [join(repository, "node_modules", "@types")],
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: false,
        noEmit: true,
      },
      files: ["index.mts"],
    }),
  );
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const { status, error } = spawnSync(process.execPath, [tsc, "-p", project], { stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) {
    console.error("A TypeScript consumer does not compile against dist/index.d.ts.");
    process.exitCode = 1;
  }
} finally {
  rmSync(project, { recursive: true, force: true });
}
