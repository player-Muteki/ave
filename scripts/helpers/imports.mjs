import ts from "typescript";
import { readFileSync } from "node:fs";

// Use the compiler's parser for type imports, multiline re-exports and dynamic
// imports. The Python boundary checker controls the exact files being parsed.
const result = {};
for (const name of JSON.parse(readFileSync(0, "utf8"))) {
  const source = ts.createSourceFile(name, readFileSync(name, "utf8"), ts.ScriptTarget.Latest, true);
  const dependencies = [];
  const add = node => dependencies.push(node && ts.isStringLiteralLike(node) ? node.text : "<dynamic>");
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
      add(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    if (ts.isExternalModuleReference(node)) add(node.expression);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(node.expression) && node.expression.text === "require")) add(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
  result[name] = [...new Set(dependencies)];
}
process.stdout.write(JSON.stringify(result));
