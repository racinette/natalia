import path from "node:path";
import ts from "typescript";
import { createAggregateLinter } from "espalier";

const INDEX_PATH = "packages/natalia/test/conformance/index.ts";
const ENTRY_FUNCTION = "runDriverConformance";

export const aggregate = true;

export const description =
  "every conformance module and exported *Scenarios function is wired into runDriverConformance";

export const guidance = `Wire every module under \`packages/natalia/test/conformance/\` into the import graph rooted at \`index.ts\`, and invoke every exported \`*Scenarios\` function from \`runDriverConformance\` (directly or via a parent scenario group called by it).`;

function resolveRelativeTarget(fromFile, specifier, governed) {
  if (!specifier.startsWith(".")) return null;
  const base = path.posix.normalize(
    path.posix.join(path.posix.dirname(fromFile), specifier),
  );
  const candidates = [base, `${base}.ts`, `${base}/index.ts`];
  for (const candidate of candidates) {
    if (governed.has(candidate)) return candidate;
  }
  return null;
}

function hasExportModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
  );
}

function analyzeFile(filePath, source, governed) {
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const relativeDeps = new Set();
  const importedSymbols = new Map();
  const namespaceImports = new Map();
  const reexports = new Map();
  const localFunctions = new Map();
  const exportedScenarios = [];

  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteralLike(stmt.moduleSpecifier)
    ) {
      const target = resolveRelativeTarget(
        filePath,
        stmt.moduleSpecifier.text,
        governed,
      );
      if (!target) continue;
      relativeDeps.add(target);

      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) continue;
      if (clause.name) {
        importedSymbols.set(clause.name.text, {
          sourcePath: target,
          exportedName: "default",
        });
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          namespaceImports.set(clause.namedBindings.name.text, target);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const spec of clause.namedBindings.elements) {
            if (spec.isTypeOnly) continue;
            importedSymbols.set(spec.name.text, {
              sourcePath: target,
              exportedName: (spec.propertyName ?? spec.name).text,
            });
          }
        }
      }
      continue;
    }

    if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteralLike(stmt.moduleSpecifier)
    ) {
      const target = resolveRelativeTarget(
        filePath,
        stmt.moduleSpecifier.text,
        governed,
      );
      if (!target) continue;
      relativeDeps.add(target);

      if (
        !stmt.isTypeOnly &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.isTypeOnly) continue;
          reexports.set(spec.name.text, {
            sourcePath: target,
            exportedName: (spec.propertyName ?? spec.name).text,
          });
        }
      }
      continue;
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      localFunctions.set(name, stmt);
      if (hasExportModifier(stmt) && name.endsWith("Scenarios")) {
        const pos = sourceFile.getLineAndCharacterOfPosition(
          stmt.name.getStart(sourceFile),
        );
        exportedScenarios.push({
          name,
          line: pos.line + 1,
          column: pos.character + 1,
        });
      }
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      const exported = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        if (
          ts.isArrowFunction(decl.initializer) ||
          ts.isFunctionExpression(decl.initializer)
        ) {
          const name = decl.name.text;
          localFunctions.set(name, decl.initializer);
          if (exported && name.endsWith("Scenarios")) {
            const pos = sourceFile.getLineAndCharacterOfPosition(
              decl.name.getStart(sourceFile),
            );
            exportedScenarios.push({
              name,
              line: pos.line + 1,
              column: pos.character + 1,
            });
          }
        }
      }
    }
  }

  return {
    relativeDeps,
    importedSymbols,
    namespaceImports,
    reexports,
    localFunctions,
    exportedScenarios,
  };
}

function collectCalledTargets(fnNode, fileInfo) {
  const targets = [];

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        const imported = fileInfo.importedSymbols.get(expr.text);
        if (imported) {
          targets.push({
            path: imported.sourcePath,
            name: imported.exportedName,
          });
        } else if (fileInfo.localFunctions.has(expr.text)) {
          targets.push({ path: null, name: expr.text });
        }
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression)
      ) {
        const nsTarget = fileInfo.namespaceImports.get(expr.expression.text);
        if (nsTarget) {
          targets.push({ path: nsTarget, name: expr.name.text });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(fnNode);
  return targets;
}

export const lint = createAggregateLinter(async ({ matches, read, emit }) => {
  const governed = new Set(matches.map((m) => m.path));
  if (!governed.has(INDEX_PATH)) {
    emit({
      code: "missing_conformance_index",
      path: INDEX_PATH,
      message: `${INDEX_PATH} is missing from governed conformance files.`,
    });
    return;
  }

  const parsed = new Map();
  await Promise.all(
    matches.map(async ({ path: filePath }) => {
      const source = await read(filePath);
      parsed.set(filePath, analyzeFile(filePath, source, governed));
    }),
  );

  // 1. Verify every conformance module is reachable via relative imports from index.ts.
  const reachableFiles = new Set([INDEX_PATH]);
  const fileQueue = [INDEX_PATH];
  while (fileQueue.length > 0) {
    const current = fileQueue.shift();
    const info = parsed.get(current);
    if (!info) continue;
    for (const dep of info.relativeDeps) {
      if (!reachableFiles.has(dep)) {
        reachableFiles.add(dep);
        fileQueue.push(dep);
      }
    }
  }

  for (const { path: filePath } of matches) {
    if (!reachableFiles.has(filePath)) {
      emit({
        code: "unreachable_conformance_module",
        path: filePath,
        message: `Conformance module "${filePath}" is not imported (directly or transitively) from ${INDEX_PATH}.`,
      });
    }
  }

  // 2. Verify every exported *Scenarios function is called from runDriverConformance.
  const indexInfo = parsed.get(INDEX_PATH);
  if (!indexInfo?.localFunctions.has(ENTRY_FUNCTION)) {
    emit({
      code: "missing_conformance_entry",
      path: INDEX_PATH,
      message: `${INDEX_PATH} must define and export ${ENTRY_FUNCTION}.`,
    });
    return;
  }

  const reachableFunctions = new Set([`${INDEX_PATH}#${ENTRY_FUNCTION}`]);
  const fnQueue = [{ path: INDEX_PATH, name: ENTRY_FUNCTION }];

  while (fnQueue.length > 0) {
    const current = fnQueue.shift();
    const info = parsed.get(current.path);
    if (!info) continue;

    // Follow re-exports if a function was forwarded through a barrel module.
    const forwarded = info.reexports.get(current.name);
    if (forwarded) {
      const key = `${forwarded.sourcePath}#${forwarded.exportedName}`;
      if (!reachableFunctions.has(key)) {
        reachableFunctions.add(key);
        fnQueue.push({
          path: forwarded.sourcePath,
          name: forwarded.exportedName,
        });
      }
      continue;
    }

    const fnNode = info.localFunctions.get(current.name);
    if (!fnNode) continue;

    for (const target of collectCalledTargets(fnNode, info)) {
      const targetPath = target.path ?? current.path;
      const key = `${targetPath}#${target.name}`;
      if (!reachableFunctions.has(key)) {
        reachableFunctions.add(key);
        fnQueue.push({ path: targetPath, name: target.name });
      }
    }
  }

  for (const { path: filePath } of matches) {
    const info = parsed.get(filePath);
    if (!info) continue;
    for (const scenario of info.exportedScenarios) {
      const key = `${filePath}#${scenario.name}`;
      if (!reachableFunctions.has(key)) {
        emit({
          code: "unregistered_conformance_scenario",
          path: filePath,
          line: scenario.line,
          column: scenario.column,
          message: `Exported conformance function "${scenario.name}" is never invoked from ${ENTRY_FUNCTION} in ${INDEX_PATH}.`,
        });
      }
    }
  }
});
