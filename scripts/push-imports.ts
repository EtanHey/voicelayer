// Resolve the failed files' local dependency graph with the same runtime as the suite.
// Walk syntax as well as static imports so a computed import can't silently disappear.
import { isBuiltin } from "node:module";
import { dirname, relative } from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import ts from "typescript";

const changed = new Set<string>(JSON.parse(readFileSync(0, "utf8")));
const seen = new Set<string>();

function check(file: string) {
  const path = relative(process.cwd(), realpathSync(file));
  if (path.startsWith("../") || changed.has(path)) throw Error(`Cannot retry dependency ${path}`);
  if (seen.has(path) || path.startsWith("node_modules/") || path.endsWith(".json")) return;
  seen.add(path);
  if (!/\.[cm]?[jt]sx?$/.test(path)) throw Error("Unknown module format");
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  function visit(node: ts.Node) {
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
        check(Bun.resolveSync(spec.text, dirname(realpathSync(file))));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

for (const path of changed) {
  if (/(^|\/)(bunfig.toml|tsconfig.json|package.json|bun.lockb?)$/.test(path) ||
      path.startsWith("src/__tests__/setup/")) throw Error("Test environment changed");
}
for (const file of process.argv.slice(2)) check(file);
if (Bun.file("bunfig.toml").size) {
  for (const preload of Bun.TOML.parse(readFileSync("bunfig.toml", "utf8")).test.preload) check(preload);
}
