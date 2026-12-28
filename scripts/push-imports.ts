// Resolve the failed files' local dependency graph with the same runtime as the suite.
// Walk syntax as well as static imports so a computed import can't silently disappear.
import { isBuiltin } from "node:module";
import { basename, dirname, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import ts from "typescript";

const changed = new Set<string>(JSON.parse(readFileSync(0, "utf8")));
const seen = new Set<string>();
const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const names = new Map<string, string[]>();
for (const path of files) names.set(basename(path), [...names.get(basename(path)) ?? [], path]);
const cache = new Map<string, Set<string>>();

function check(file: string) {
  const path = relative(process.cwd(), realpathSync(file));
  if (path.startsWith("../") || changed.has(path)) throw Error(`Cannot retry dependency ${path}`);
  if (seen.has(path) || path.startsWith("node_modules/")) return;
  seen.add(path);
  for (const dep of dependencies(path)) check(dep);
}

function dependencies(path: string) {
  if (cache.has(path)) return cache.get(path)!;
  const deps = new Set<string>();
  const text = readFileSync(path, "utf8");
  // These two calls sweep only .test-tmp, never the repository.
  let scan = path === "src/__tests__/setup/preload.ts"
    ? text.replace(/readdirSync\((TEST_ROOT,|index\))/g, "") : text;
  // The spawn guard enumerates PATH for Python executables, not repository fixtures.
  if (path === "src/__tests__/setup/stt-spawn-guard.ts" &&
      ![...changed].some(p => /^python[\d.]*$/i.test(basename(p)))) {
    scan = scan.replace("readdirSync(dir)", "");
  }
  // Model cache scan only looks for these weights.
  if (path === "src/__tests__/setup/stt-parakeet-policy.ts" &&
      ![...changed].some(p => p.endsWith(".safetensors"))) {
    scan = scan.replace("readdirSync(dir, { withFileTypes: true })", "");
  }
  if (path === "tests/hook_fixture_registry.py")
    scan = scan.replace(/\.glob\('(fixture-\*\.json|\*\/hook-fixtures|\*\.json)'\)/g, "");
  if (/\b(readdir(Sync)?\s*\(|Glob\b|globSync\b|glob\s*\(|rglob\b|ls-files|find\s+[.\/-]|["']find["']|rg\b)/.test(scan))
    throw Error("File discovery in " + path);
  for (const name of changed) if (text.includes(basename(name))) throw Error("Changed file named in source");
  const literals: string[] = [];
  function collect(value: string) {
    for (const word of [basename(value), ...value.match(/[\w-]+(?:\.[\w-]+)+/g) ?? []]) {
      const matches = names.get(word);
      if (!matches) continue;
      const exact = matches.filter(file => value.includes(file));
      if (!exact.length && matches.length > 1) throw Error("Ambiguous path " + word + " in " + path);
      for (const file of exact.length ? exact : matches) deps.add(file);
    }
  }
  if (/\.[cm]?[jt]sx?$/.test(path)) {
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
    visit(source);
    function visit(node: ts.Node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) literals.push(node.text);
      if (ts.isCallExpression(node) && /\b(readFileSync|readFile|Bun\.file)$/.test(node.expression.getText(source))
          && !path.startsWith("src/__tests__/setup/")) {
        const input = node.arguments[0];
        if (!input || !(ts.isStringLiteralLike(input) ||
            (ts.isCallExpression(input) && /\b(join|resolve)$/.test(input.expression.getText(source))
              && input.arguments.length && ts.isStringLiteralLike(input.arguments[input.arguments.length - 1]))))
          throw Error("Computed file read");
      }
      let spec: ts.Node | undefined;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) spec = node.moduleSpecifier;
      if (ts.isExternalModuleReference(node)) spec = node.expression;
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          ["require", "require.resolve", "import.meta.require", "import.meta.resolve"].includes(node.expression.getText(source)))) {
        spec = node.arguments[0];
        if (!spec) throw Error("Missing module name");
      }
      if (spec) {
        if (!ts.isStringLiteralLike(spec)) throw Error("Computed import");
        if (!isBuiltin(spec.text) && !spec.text.startsWith("bun:") && spec.text !== "bun") {
          deps.add(Bun.resolveSync(spec.text, dirname(realpathSync(path))));
        }
      }
      ts.forEachChild(node, visit);
    }
    for (const literal of literals) collect(literal);
  } else {
    if (path.endsWith(".py")) {
      const modules = execFileSync("python3", ["-B", "-c", `
import ast, sys
for node in ast.walk(ast.parse(sys.stdin.read())):
    if isinstance(node, ast.ImportFrom) and node.module:
        print(node.module)
    if isinstance(node, (ast.Import, ast.ImportFrom)):
        for alias in node.names:
            print(alias.name)
`], { input: text, encoding: "utf8" });
      for (const module of modules.trim().split("\n").filter(Boolean)) {
        for (const part of module.split(".")) {
          for (const file of names.get(part + ".py") ?? []) deps.add(file);
        }
      }
    }
    // Only an argv identity comparison in the isolated fixture sweeper.
    collect(path === "scripts/supervise-test-daemon.py" ? text.replace(
      'return any(arg == "src/mcp-server-daemon.ts" or arg.endswith("/src/mcp-server-daemon.ts") for arg in argv)', "") : text);
  }
  cache.set(path, deps);
  return deps;
}

for (const path of changed) {
  if (lstatSync(path).isSymbolicLink()) throw Error("Changed symlink " + path);
  if (/(^|\/)(bunfig.toml|tsconfig.json|package.json|bun.lockb?)$/.test(path) ||
      /^(\.githooks\/|scripts\/(run_tests\.sh|queue-heavy-suite\.py|pre_push_.*\.py|bun-seconds\.json|push-imports\.ts|release_only_diff\.py)$)/.test(path) ||
      /(^|\/)(setup|helpers?|preload)(\/|\.)/.test(path) || /(^|\/)(package-lock.json|yarn.lock|pnpm-lock.yaml)$/.test(path) ||
      /^(src\/__tests__|tests)\/(?!fixtures\/)(?!.*[._](test|spec)\.)/.test(path))
    throw Error("Test environment changed");
}
const count = process.argv[2] === "--count";
const scopes: Record<string, string[]> = {};
const tests = count ? files.filter(p => /^(src|tests|site|formal)\/.*[._](test|spec)\.[jt]sx?$/.test(p)) : process.argv.slice(2);
for (const file of tests) {
  seen.clear();
  try {
    check(file);
    if (Bun.file("bunfig.toml").size) {
      for (const preload of Bun.TOML.parse(readFileSync("bunfig.toml", "utf8")).test.preload) check(preload);
    }
    scopes[file] = [...seen];
  } catch (error) {
    if (!count) throw error;
  }
}
console.log(JSON.stringify(count ? [Object.keys(scopes).length, tests.length] : scopes));
