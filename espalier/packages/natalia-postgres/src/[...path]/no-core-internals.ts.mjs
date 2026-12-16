import path from "node:path";
import ts from "typescript";
import { createLinter } from "espalier";

const DRIVER_SRC_PREFIX = "packages/natalia-postgres/src/";
const ALLOWED_NATALIA_SPECIFIERS = new Set([
  "natalia",
  "natalia/driver",
  "natalia/search",
]);

export const description =
  "driver source imports core contracts only through public package entry points";

export const guidance = `Import core engine types and helpers from \`"natalia"\`, \`"natalia/driver"\`, or \`"natalia/search"\`. Never use relative imports that escape \`packages/natalia-postgres/src/\` or deep subpaths under \`"natalia/..."\`.`;

function collectModuleSpecifiers(sourceFile) {
  const found = [];

  function record(literal) {
    const pos = sourceFile.getLineAndCharacterOfPosition(
      literal.getStart(sourceFile),
    );
    found.push({
      specifier: literal.text,
      line: pos.line + 1,
      column: pos.character + 1,
    });
  }

  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier);
    } else if (
      ts.isExternalModuleReference(node) &&
      ts.isStringLiteralLike(node.expression)
    ) {
      record(node.expression);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      record(node.argument.literal);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    ) {
      record(node.arguments[0]);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return found;
}

export const lint = createLinter(async ({ path: filePath, read, emit }) => {
  const source = await read();
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const fileDir = path.posix.dirname(filePath);

  for (const { specifier, line, column } of collectModuleSpecifiers(
    sourceFile,
  )) {
    if (specifier.startsWith(".")) {
      const resolved = path.posix.normalize(
        path.posix.join(fileDir, specifier),
      );
      if (!resolved.startsWith(DRIVER_SRC_PREFIX)) {
        emit({
          code: "escaped_relative_import",
          line,
          column,
          message: `Relative import "${specifier}" escapes ${DRIVER_SRC_PREFIX} (resolves to "${resolved}"). Import core contracts from "natalia" or "natalia/driver".`,
        });
      }
      continue;
    }

    if (
      specifier.startsWith("natalia/") &&
      !ALLOWED_NATALIA_SPECIFIERS.has(specifier)
    ) {
      emit({
        code: "disallowed_core_subpath",
        line,
        column,
        message: `Import "${specifier}" is not an allowed public runtime entry point (${[...ALLOWED_NATALIA_SPECIFIERS].join(", ")}).`,
      });
    }
  }
});
