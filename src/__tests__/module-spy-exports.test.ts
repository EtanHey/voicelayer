import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import ts from "typescript";
import { testSourceFiles } from "./setup/spawn-env-guard";

test("spies on local module namespaces name real exports", () => {
  const root = process.cwd();
  const files = testSourceFiles(root).filter(file => readFileSync(file, "utf8").includes("spyOn"));
  // Read declarations without executing the modules or inheriting another test's mocks.
  const program = ts.createProgram(files, {
    types: [], noLib: true, target: ts.ScriptTarget.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  });
  const checker = program.getTypeChecker();
  const missing: string[] = [];
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(source) === "spyOn") {
        const [target, key] = node.arguments;
        if (!target || !key || !ts.isIdentifier(target) || !ts.isStringLiteralLike(key)) return;
        const binding = checker.getSymbolAtLocation(target)?.declarations?.find(ts.isNamespaceImport);
        if (!binding) return;
        const specifier = binding.parent.parent.moduleSpecifier;
        if (!ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) return;
        if (!checker.getTypeAtLocation(target).getProperty(key.text)) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          missing.push(`${relative(root, file)}:${line + 1} ${specifier.text} does not export ${key.text}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(missing).toEqual([]);
});
