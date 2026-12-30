// Catches POSIX-only path expectations in tests that pass on macOS/Linux
// (where path.resolve("/tmp/project") === "/tmp/project") but fail on Windows
// CI (where it resolves to "D:\\tmp\\project"). The type checker follows
// constants, imports and scopes: a constant path keeps its text as its type,
// and one that went through resolve() is a plain string.
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const testsDir = join(rootDir, "tests");
/** Sessions that resolve the folder they are given. */
const RESOLVING_SESSION = /^(Claude|Agy|Opencode|Hermes|Grok|CodexAppServer|Agent)Session$/;

const files = readdirSync(testsDir, { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".ts"))
  .map((name) => join(testsDir, name));
const { config } = ts.readConfigFile(join(rootDir, "tsconfig.json"), ts.sys.readFile);
const { options } = ts.parseJsonConfigFileContent(config, ts.sys, rootDir);
const program = ts.createProgram(files, options);
const checker = program.getTypeChecker();
const violations = new Set();

/**
 * Whether `node` or anything in it passes `test`. `enter` can keep the search out of a node.
 * @param {ts.Node} node
 * @param {(node: any) => boolean} test
 * @param {(node: ts.Node) => boolean} [enter]
 * @returns {boolean}
 */
function some(node, test, enter = () => true) {
  return test(node) || (enter(node) && Boolean(ts.forEachChild(node, (child) => some(child, test, enter))));
}

/** What a constant was set to, also for one name taken out of a pattern. */
function initializerOf(identifier) {
  /** @type {ts.Node | undefined} */
  let declaration = checker.getSymbolAtLocation(identifier)?.valueDeclaration;
  while (declaration && (ts.isBindingElement(declaration) || ts.isBindingName(declaration)))
    declaration = declaration.parent;
  return declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
}

/** The text of a string known without running the test. */
function textOf(node) {
  if (!ts.isExpression(node) && !ts.isIdentifier(node)) return undefined;
  // In `{ cwd }` the name stands for the property, whose type is any string.
  const shorthand =
    ts.isShorthandPropertyAssignment(node.parent) && checker.getShorthandAssignmentValueSymbol(node.parent);
  const type = shorthand ? checker.getTypeOfSymbolAtLocation(shorthand, node) : checker.getTypeAtLocation(node);
  return type.isStringLiteral() ? type.value : undefined;
}

const isResolveCall = (node) => ts.isCallExpression(node) && /(^|\.)resolve$/.test(node.expression.getText());
const isCwdAccess = (node) => ts.isPropertyAccessExpression(node) && node.name.text === "cwd";

/** Whether an expression picks out an ACP session request, itself or through a
 * constant. Function blocks are left out: a fake CLI's script names the
 * methods it answers there. */
function namesSessionMethod(node, seen = new Set()) {
  return some(
    node,
    (part) => {
      if (ts.isStringLiteral(part)) return part.text.startsWith("session/");
      if (!ts.isIdentifier(part) || seen.has(part.text)) return false;
      seen.add(part.text);
      const initializer = initializerOf(part);
      return Boolean(initializer) && namesSessionMethod(initializer, seen);
    },
    (part) => !ts.isBlock(part),
  );
}

function isResolvingSession(node) {
  if (!ts.isExpression(node)) return false;
  const type = checker.getTypeAtLocation(node);
  return RESOLVING_SESSION.test((type.aliasSymbol ?? type.symbol)?.name ?? "");
}

/** The name of the property or parameter a value is given to. */
function givenTo(node) {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) return parent.name.text;
  if ((ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)) && parent.initializer === node)
    return parent.name.getText();
  if (!ts.isCallExpression(parent)) return undefined;
  return checker.getResolvedSignature(parent)?.parameters[parent.arguments.indexOf(node)]?.name;
}

/** The subject of `expect(subject).matcher(...)`, unless the matcher is negated. */
function subjectOf(call) {
  if (!ts.isPropertyAccessExpression(call.expression)) return undefined;
  let receiver = call.expression.expression;
  while (ts.isPropertyAccessExpression(receiver) && receiver.name.text !== "not") receiver = receiver.expression;
  return ts.isCallExpression(receiver) && receiver.expression.getText() === "expect"
    ? receiver.arguments[0]
    : undefined;
}

/** Every executablePath the test around `node` passes. */
function executablesAround(node) {
  let test = node;
  while (!ts.isSourceFile(test) && !(ts.isCallExpression(test) && /^(it|test)\b/.test(test.expression.getText())))
    test = test.parent;
  const found = [];
  some(test, (part) => {
    const text = textOf(part);
    // A bare name is looked up on PATH, not resolved.
    if (text?.includes("/") && givenTo(part) === "executablePath") found.push(text);
    return false;
  });
  return found;
}

/** Whether an absolute path is where one of the relative `executables` leads. */
function isResolvedExecutable(path, executables) {
  if (executables.includes(path)) return false;
  return executables.some(
    (passed) => !passed.startsWith("/") && path.endsWith(`/${passed.replace(/^(\.\.?\/)+/, "")}`),
  );
}

function checkExpectation(call, subject, report) {
  const alias = ts.isIdentifier(subject) ? (initializerOf(subject) ?? subject) : subject;
  const aboutCwd = some(alias, isCwdAccess);
  const resolvesCwd =
    some(alias, isResolvingSession) || [subject, ...call.arguments].some((part) => namesSessionMethod(part));
  for (const argument of call.arguments) {
    some(
      argument,
      (part) => {
        const text = textOf(part);
        if (!text?.startsWith("/")) return false;
        if (resolvesCwd && (aboutCwd || givenTo(part) === "cwd")) report(part, "cwd");
        if (isResolvedExecutable(text, executablesAround(call))) report(part, "the resolved executablePath");
        return false;
      },
      (part) => !isResolveCall(part),
    );
  }
}

for (const file of files) {
  const source = program.getSourceFile(file);
  if (!source) throw new Error(`${file} could not be read`);
  const report = (node, what) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart());
    violations.add(
      `${relative(rootDir, file).replaceAll("\\", "/")}:${line + 1}: wrap ${what} in resolve(...) for Windows CI`,
    );
  };
  some(source, (node) => {
    const subject = ts.isCallExpression(node) ? subjectOf(node) : undefined;
    if (subject) checkExpectation(node, subject, report);
    return false;
  });
}

if (violations.size > 0) {
  console.error(
    "Cross-platform test path check failed:\n" + [...violations].map((violation) => `  - ${violation}`).join("\n"),
  );
  process.exit(1);
}
