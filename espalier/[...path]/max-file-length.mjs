import ts from "typescript";
import { createLinter } from "espalier";

const MAX_NON_IMPORT_LINES = 1000;

export const targets = ["**/*.ts"];

export const description =
  "TypeScript files stay at or below 1,000 lines excluding top-level imports";

export const guidance = `Keep TypeScript files at or below ${MAX_NON_IMPORT_LINES} lines (excluding top-level \`import\` declarations). When a file grows past the limit, split it along cohesive domain or lifecycle boundaries rather than mechanical part files or generic helper dumps.`;

function countNonImportLines(filePath, source) {
  if (source.length === 0) return 0;
  const trimmed = source.replace(/\r?\n$/, "");
  const totalLines = trimmed.split(/\r?\n/).length;

  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const importLineNumbers = new Set();

  for (const stmt of sourceFile.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const startLine = sourceFile.getLineAndCharacterOfPosition(
      stmt.getStart(sourceFile),
    ).line;
    const endLine = sourceFile.getLineAndCharacterOfPosition(stmt.getEnd()).line;
    for (let line = startLine; line <= endLine; line += 1) {
      importLineNumbers.add(line);
    }
  }

  return totalLines - importLineNumbers.size;
}

export const lint = createLinter(async ({ path: filePath, read, emit }) => {
  const source = await read();
  const nonImportLines = countNonImportLines(filePath, source);

  if (nonImportLines > MAX_NON_IMPORT_LINES) {
    emit({
      code: "file_too_long",
      message: `File has ${nonImportLines} lines excluding imports (maximum is ${MAX_NON_IMPORT_LINES}). Split along cohesive domain or lifecycle boundaries.`,
      metadata: {
        nonImportLines,
        maxNonImportLines: MAX_NON_IMPORT_LINES,
      },
    });
  }
});
