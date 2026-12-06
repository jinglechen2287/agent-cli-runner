// Catches POSIX-only path expectations in tests that pass on macOS/Linux
// (where path.resolve("/tmp/project") === "/tmp/project") but fail on Windows
// CI (where it resolves to "D:\\tmp\\project").
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const srcDir = join(rootDir, "src");
const testsDir = join(rootDir, "tests");
const ACP_SESSION_METHODS = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
const MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual", "toMatchObject", "toContain", "toContainEqual"]);
const violations = [];

function listFiles(dir, ext) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, ext));
    else if (entry.isFile() && entry.name.endsWith(ext)) files.push(full);
  }
  return files;
}

/** `src/` module basenames (excluding the barrel `index`) matching `pattern`, plus local importers. */
function modulesMatching(sources, pattern) {
  const matched = new Set(
    [...sources.entries()]
      .filter(([name, text]) => name !== "index" && pattern.test(text))
      .map(([name]) => name),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, text] of sources) {
      if (name === "index" || matched.has(name)) continue;
      for (const match of text.matchAll(/from\s+["']\.\/([^."']+)(?:\.js|\.ts)?["']/g)) {
        if (matched.has(match[1])) {
          matched.add(name);
          changed = true;
          break;
        }
      }
    }
  }
  return matched;
}

function relativeTail(value) {
  if (!/[\\/]/.test(value) || value.startsWith("/") || /^[A-Za-z]:/.test(value)) return undefined;
  const tail = value.replace(/^(?:\.\.?[\\/])+/, "").replaceAll("\\", "/");
  return tail || undefined;
}

function stringValueOf(node, consts) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isIdentifier(node)) return consts.get(node.text);
  return undefined;
}

function containsAcpSessionLiteral(node) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isStringLiteral(n) && ACP_SESSION_METHODS.has(n.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function referencesAnyIdentifier(node, names) {
  if (names.size === 0) return false;
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isIdentifier(n) && names.has(n.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function collectBindingNames(binding, out) {
  if (ts.isIdentifier(binding)) out.add(binding.text);
  else if (ts.isArrayBindingPattern(binding) || ts.isObjectBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function expectSubjectOf(call) {
  if (!ts.isPropertyAccessExpression(call.expression)) return undefined;
  const matcher = call.expression.name.text;
  if (!MATCHERS.has(matcher)) return undefined;
  let recv = call.expression.expression;
  while (ts.isPropertyAccessExpression(recv) && (recv.name.text === "not" || recv.name.text === "resolves" || recv.name.text === "rejects")) {
    recv = recv.expression;
  }
  if (!ts.isCallExpression(recv) || !ts.isIdentifier(recv.expression) || recv.expression.text !== "expect") return undefined;
  return recv.arguments[0];
}

function isNegated(call) {
  let recv = call.expression.expression;
  while (ts.isPropertyAccessExpression(recv)) {
    if (recv.name.text === "not") return true;
    recv = recv.expression;
  }
  return false;
}

function isCwdAccess(subject) {
  if (ts.isPropertyAccessExpression(subject) && subject.name.text === "cwd") return true;
  if (ts.isElementAccessExpression(subject) && ts.isStringLiteral(subject.argumentExpression) && subject.argumentExpression.text === "cwd") return true;
  return false;
}

function isCallToResolve(node) {
  return ts.isCallExpression(node) && (
    (ts.isIdentifier(node.expression) && node.expression.text === "resolve")
    || (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "resolve")
  );
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function checkBlock(sourceFile, relPath, block, scope, parentConsts) {
  const stringConsts = new Map(parentConsts);
  const acpVars = new Set();
  const relativeExecTails = new Set();
  const absoluteExecInputs = new Set();

  const recordExecutable = (value) => {
    if (!value) return;
    if (value.startsWith("/")) {
      absoluteExecInputs.add(value);
      return;
    }
    const tail = relativeTail(value);
    if (tail) relativeExecTails.add(tail);
  };

  const walk = (node) => {
    // Isolate per-test state while inheriting outer string constants.
    if (node !== block && ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
          ? node.expression.expression.text
          : undefined;
      if (callee === "it" || callee === "test") {
        const fn = node.arguments.find((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
        if (fn) checkBlock(sourceFile, relPath, fn, scope, stringConsts);
        return;
      }
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        const val = stringValueOf(node.initializer, stringConsts);
        if (val !== undefined) stringConsts.set(node.name.text, val);
        if (node.name.text === "executablePath") recordExecutable(val);
      }
      if (containsAcpSessionLiteral(node.initializer)) {
        collectBindingNames(node.name, acpVars);
      }
    }

    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "executablePath") {
      recordExecutable(stringValueOf(node.initializer, stringConsts));
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === "executablePath") {
      recordExecutable(stringConsts.get("executablePath"));
    }

    if (ts.isCallExpression(node)) {
      const subject = expectSubjectOf(node);
      if (subject && !isNegated(node)) {
        // 1. Check ACP session cwd expectations in files testing cwd-resolving modules.
        if (scope.resolvesCwd && (containsAcpSessionLiteral(subject) || referencesAnyIdentifier(subject, acpVars))) {
          const subjectIsCwd = isCwdAccess(subject);
          for (const arg of node.arguments) {
            const directVal = subjectIsCwd ? stringValueOf(arg, stringConsts) : undefined;
            if (directVal?.startsWith("/")) {
              violations.push(`${relPath}:${lineOf(sourceFile, arg)}: wrap cwd in resolve(...) for Windows CI`);
              continue;
            }
            const findCwdProps = (n) => {
              if (isCallToResolve(n)) return;
              if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === "cwd") {
                const val = stringValueOf(n.initializer, stringConsts);
                if (val?.startsWith("/")) {
                  violations.push(`${relPath}:${lineOf(sourceFile, n.initializer)}: wrap cwd in resolve(...) for Windows CI`);
                }
                return;
              }
              if (ts.isShorthandPropertyAssignment(n) && n.name.text === "cwd") {
                const val = stringConsts.get("cwd");
                if (val?.startsWith("/")) {
                  violations.push(`${relPath}:${lineOf(sourceFile, n)}: wrap cwd in resolve(...) for Windows CI`);
                }
                return;
              }
              ts.forEachChild(n, findCwdProps);
            };
            findCwdProps(arg);
          }
        }

        // 2. Check resolved relative executablePath expectations in files testing executablePath-resolving modules.
        if (scope.resolvesExec && relativeExecTails.size > 0) {
          for (const arg of node.arguments) {
            const findExecLiterals = (n) => {
              if (isCallToResolve(n)) return;
              const val = stringValueOf(n, stringConsts);
              if (val?.startsWith("/") && !absoluteExecInputs.has(val)) {
                for (const tail of relativeExecTails) {
                  if (val.endsWith(`/${tail}`)) {
                    violations.push(`${relPath}:${lineOf(sourceFile, n)}: wrap resolved executablePath expectation in resolve(...) for Windows CI`);
                    return;
                  }
                }
              }
              ts.forEachChild(n, findExecLiterals);
            };
            findExecLiterals(arg);
          }
        }
      }
    }

    ts.forEachChild(node, walk);
  };

  walk(block);
}

const srcSources = new Map(
  listFiles(srcDir, ".ts").map((file) => [basename(file, ".ts"), readFileSync(file, "utf8")]),
);
const cwdModules = modulesMatching(srcSources, /\bresolve\([^)]*\bcwd\b/);
const execModules = modulesMatching(srcSources, /\bresolve\([^)]*\bexecutablePath\b/);

for (const filePath of listFiles(testsDir, ".test.ts")) {
  const relPath = relative(rootDir, filePath).replaceAll("\\", "/");
  const content = readFileSync(filePath, "utf8");
  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const scope = { resolvesCwd: false, resolvesExec: false };
  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const match = /^(?:\.\.\/)+src\/([^."']+)(?:\.js|\.ts)?$/.exec(stmt.moduleSpecifier.text);
      if (!match) continue;
      if (cwdModules.has(match[1])) scope.resolvesCwd = true;
      if (execModules.has(match[1])) scope.resolvesExec = true;
    }
  }
  checkBlock(sourceFile, relPath, sourceFile, scope, new Map());
}

if (violations.length > 0) {
  console.error("Cross-platform test path check failed:\n" + violations.map((v) => `  - ${v}`).join("\n"));
  process.exit(1);
}
