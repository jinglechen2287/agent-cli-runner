# agent-cli-runner

Streaming runners and session wrappers for Claude Code, Codex app-server, Antigravity (`agy`), OpenCode, and Hermes Agent.

## Dev

- `npm run typecheck` checks TypeScript types (`tsc --noEmit`).
- `npm test` runs `scripts/check-test-paths.mjs` and the Vitest suite.
- `npm run build` bundles `dist/` with `tsup` and runs `scripts/check-dist.mjs`. Always rebuild `dist/` whenever `src/` changes, because downstream GitHub-pinned consumers import `dist/` directly.

## Cross-platform CI

GitHub Actions (`.github/workflows/ci.yml`) runs typecheck, test, and build on `ubuntu-latest`, `macos-latest`, and `windows-latest` across Node 20 and Node 22. Follow these rules so tests written on macOS do not break on Windows:

- Wrap expected paths in `path.resolve(...)` whenever the code under test resolves `cwd` or a relative `executablePath`. On Windows, `resolve("/tmp/project")` evaluates to `"D:\\tmp\\project"`, not `"/tmp/project"`. `scripts/check-test-paths.mjs` enforces this for ACP `session/*` and relative `executablePath` assertions.
- Skip POSIX-only symlink or `PATH` resolution tests on Windows with `process.platform !== "win32"` (or `it.skipIf(process.platform === "win32")`), and add explicit Windows shim coverage separately.
- Pass an explicit `platform` parameter when testing OS-specific branches instead of assuming `process.platform === "darwin"`.
- Never use `new URL(...).pathname` with `path.join(...)` in Node scripts; use `fileURLToPath(new URL(...))` so Windows drive letters work.
- Check CI after pushing (`gh run list --limit 3`) to confirm all 6 OS/Node jobs pass.
