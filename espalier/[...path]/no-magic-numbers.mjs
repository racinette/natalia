import ts from "typescript";
import { createLinter } from "espalier";

const UPPER_SNAKE_CASE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

export const targets = ["packages/*/src/**/*.ts"];

export const description =
  "numeric literals other than 0, 1, and -1 are declared as top-of-file UPPER_SNAKE_CASE constants";

export const guidance = `Do not place numeric literals other than \`0\`, \`1\`, or \`-1\` inside function, method, constructor, accessor, or class bodies (including default parameters). Declare named \`UPPER_SNAKE_CASE\` \`const\` constants at the top of the file (before function and class declarations) instead.`;

function isAllowedNumericLiteral(node) {
  if (ts.isNumericLiteral(node)) {
    const val = Number(node.text.replaceAll("_", ""));
    return val === 0 || val === 1;
  }
  if (ts.isBigIntLiteral(node)) {
    const raw = node.text.slice(0, -1).replaceAll("_", "");
    try {
      const val = BigInt(raw);
      return val === 0n || val === 1n;
    } catch {
      return false;
    }
  }
  return false;
}

function isRuntimeBodyOwner(node) {
  return (
    ts.isFunctionLike(node) ||
    ts.isClassStaticBlockDeclaration(node) ||
    ts.isPropertyDeclaration(node)
  );
}

function formatLiteral(node) {
  if (
    ts.isPrefixUnaryExpression(node.parent) &&
    node.parent.operator === ts.SyntaxKind.MinusToken
  ) {
    return `-${node.text}`;
  }
  return node.text;
}

function positionOf(sourceFile, node) {
  const pos = sourceFile.getLineAndCharacterOfPosition(
    node.getStart(sourceFile),
  );
  return { line: pos.line + 1, column: pos.character + 1 };
}

/** Whether `node` contains a non-{0, 1, -1} numeric literal outside types and nested functions. */
function containsMagicNumber(root) {
  let found = false;
  function visit(node) {
    if (found) return;
    if (ts.isTypeNode(node)) return;
    if (ts.isFunctionLike(node)) return;
    if (
      (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) &&
      !isAllowedNumericLiteral(node)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(root);
  return found;
}

function checkFunctionBodies(sourceFile, root, emit) {
  function visit(node, inBody) {
    if (ts.isTypeNode(node)) return;
    const nextInBody = inBody || isRuntimeBodyOwner(node);

    if (
      inBody &&
      (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node)) &&
      !isAllowedNumericLiteral(node)
    ) {
      const { line, column } = positionOf(sourceFile, node);
      emit({
        code: "magic_number_in_function",
        line,
        column,
        message: `Numeric literal ${formatLiteral(node)} must be extracted into a top-of-file UPPER_SNAKE_CASE constant (only 0, 1, and -1 are allowed inline).`,
      });
      return;
    }

    ts.forEachChild(node, (child) => visit(child, nextInBody));
  }

  visit(root, false);
}

export const lint = createLinter(async ({ path: filePath, read, emit }) => {
  if (
    filePath.endsWith(".d.ts") ||
    filePath.includes("/types-regression-tests/")
  ) {
    return;
  }

  const source = await read();
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );

  let seenRuntimeDeclaration = false;

  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) ||
      ts.isExportDeclaration(stmt) ||
      ts.isInterfaceDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) ||
      ts.isEnumDeclaration(stmt) ||
      ts.isEmptyStatement(stmt)
    ) {
      continue;
    }

    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
      seenRuntimeDeclaration = true;
      checkFunctionBodies(sourceFile, stmt, emit);
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
      let hasFunctionInitializer = false;

      for (const decl of stmt.declarationList.declarations) {
        if (!decl.initializer) continue;

        if (ts.isFunctionLike(decl.initializer)) {
          hasFunctionInitializer = true;
          checkFunctionBodies(sourceFile, decl.initializer, emit);
          continue;
        }

        if (containsMagicNumber(decl.initializer)) {
          const { line, column } = positionOf(sourceFile, decl.name);
          if (
            !isConst ||
            !ts.isIdentifier(decl.name) ||
            !UPPER_SNAKE_CASE.test(decl.name.text)
          ) {
            const label = ts.isIdentifier(decl.name)
              ? `"${decl.name.text}"`
              : "binding";
            emit({
              code: "constant_naming",
              line,
              column,
              message: `Top-level numeric constant ${label} must be a \`const\` named in UPPER_SNAKE_CASE.`,
            });
          }
          if (seenRuntimeDeclaration) {
            const label = ts.isIdentifier(decl.name)
              ? `"${decl.name.text}"`
              : "constant";
            emit({
              code: "constant_not_at_top",
              line,
              column,
              message: `Numeric constant ${label} must be declared at the top of the file before function and class declarations.`,
            });
          }
        }

        // Still inspect any function/method/arrow nested inside object/array initializers.
        checkFunctionBodies(sourceFile, decl.initializer, emit);
      }

      if (!isConst || hasFunctionInitializer) {
        seenRuntimeDeclaration = true;
      }
      continue;
    }

    seenRuntimeDeclaration = true;
    checkFunctionBodies(sourceFile, stmt, emit);
  }
});
