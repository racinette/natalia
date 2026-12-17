import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";

interface Mutant {
  readonly id: number;
  readonly line: number;
  readonly col: number;
  readonly kind: string;
  readonly start: number;
  readonly end: number;
  readonly original: string;
  readonly replacement: string;
}

interface MutantResult {
  readonly mutant: Mutant;
  readonly status: "killed" | "timeout" | "survived";
  readonly durationMs: number;
}

function isInTypeContext(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node;
  while (cur) {
    if (
      ts.isTypeNode(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeParameterDeclaration(cur) ||
      ts.isImportDeclaration(cur) ||
      ts.isExportDeclaration(cur)
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isInsideLoggerCall(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node;
  while (cur) {
    if (
      ts.isCallExpression(cur) &&
      ts.isPropertyAccessExpression(cur.expression)
    ) {
      const exprText = cur.expression.getText();
      if (
        exprText.includes("logger.") ||
        exprText.includes("logger?.") ||
        exprText.startsWith("console.")
      ) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function isStringLike(node: ts.Expression): boolean {
  return (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node)
  );
}

function collectMutants(filePath: string, sourceText: string): Mutant[] {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const mutants: Mutant[] = [];
  let nextId = 1;

  const add = (
    node: ts.Node,
    kind: string,
    replacement: string,
    start = node.getStart(sf),
    end = node.getEnd(),
  ) => {
    const original = sourceText.slice(start, end);
    if (original === replacement) return;
    const pos = sf.getLineAndCharacterOfPosition(start);
    mutants.push({
      id: nextId++,
      line: pos.line + 1,
      col: pos.character + 1,
      kind,
      start,
      end,
      original,
      replacement,
    });
  };

  const visit = (node: ts.Node): void => {
    if (isInTypeContext(node) || isInsideLoggerCall(node)) return;

    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken;
      const opKind = op.kind;
      if (opKind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
        add(op, "equality", "!==");
      } else if (opKind === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        add(op, "equality", "===");
      } else if (opKind === ts.SyntaxKind.GreaterThanToken) {
        add(op, "relational", ">=");
        add(op, "relational", "<=");
      } else if (opKind === ts.SyntaxKind.GreaterThanEqualsToken) {
        add(op, "relational", ">");
        add(op, "relational", "<");
      } else if (opKind === ts.SyntaxKind.LessThanToken) {
        add(op, "relational", "<=");
        add(op, "relational", ">=");
      } else if (opKind === ts.SyntaxKind.LessThanEqualsToken) {
        add(op, "relational", "<");
        add(op, "relational", ">");
      } else if (opKind === ts.SyntaxKind.AmpersandAmpersandToken) {
        add(op, "logical", "||");
      } else if (opKind === ts.SyntaxKind.BarBarToken) {
        add(op, "logical", "&&");
      } else if (
        opKind === ts.SyntaxKind.PlusToken &&
        !isStringLike(node.left) &&
        !isStringLike(node.right)
      ) {
        add(op, "arithmetic", "-");
      } else if (opKind === ts.SyntaxKind.MinusToken) {
        add(op, "arithmetic", "+");
      }
    } else if (ts.isIfStatement(node)) {
      const expr = node.expression;
      const text = expr.getText(sf);
      if (text !== "true" && text !== "false") {
        add(expr, "if-false", "false");
        add(expr, "if-true", "true");
      }
    } else if (
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword
    ) {
      // Skip `as const` / property-shorthand / unref: true / once: true noise.
      const parent = node.parent;
      const isOptionProp =
        ts.isPropertyAssignment(parent) &&
        (parent.name.getText(sf) === "once" ||
          parent.name.getText(sf) === "unref");
      if (!isOptionProp) {
        add(
          node,
          "boolean",
          node.kind === ts.SyntaxKind.TrueKeyword ? "false" : "true",
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return mutants;
}

const LOADER_JS = `
import fs from "node:fs";
import path from "node:path";
const target = process.env.NATALIA_MUTANT_TARGET;
const patchFile = process.env.NATALIA_MUTANT_PATCH;
if (target && patchFile) {
  const normTarget = path.resolve(target);
  const patchedText = fs.readFileSync(patchFile, "utf8");
  const patchedBuf = Buffer.from(patchedText, "utf8");
  const matches = (p) => {
    if (typeof p !== "string") return false;
    return path.resolve(p) === normTarget;
  };
  const origSync = fs.readFileSync;
  fs.readFileSync = function (p, options) {
    if (matches(p)) {
      if (typeof options === "string" || (options && typeof options === "object" && options.encoding)) {
        return patchedText;
      }
      return patchedBuf;
    }
    return origSync.apply(this, arguments);
  };
}
`;

const LOADER_DATA_URL = `data:text/javascript;base64,${Buffer.from(LOADER_JS, "utf8").toString("base64")}`;

function runNodeTest(params: {
  readonly cwd: string;
  readonly testFiles: readonly string[];
  readonly timeoutMs: number;
  readonly envExtra?: Record<string, string>;
}): Promise<{ readonly ok: boolean; readonly timedOut: boolean; readonly durationMs: number }> {
  const start = Date.now();
  return new Promise((resolve) => {
    const args = [
      "--import",
      LOADER_DATA_URL,
      "--import",
      "tsx",
      "--test",
      "--test-isolation=none",
      ...params.testFiles,
    ];
    const child = spawn(process.execPath, args, {
      cwd: params.cwd,
      env: { ...process.env, ...params.envExtra },
      stdio: "ignore",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, params.timeoutMs);

    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve({
        ok: !timedOut && code === 0,
        timedOut,
        durationMs: Date.now() - start,
      });
    });
  });
}

function parseArgs(argv: readonly string[]) {
  let targetFile: string | null = null;
  const testFiles: string[] = [];
  let cwd = process.cwd();
  let concurrency = Math.max(2, Math.min(6, os.cpus().length - 1));
  let timeoutMs: number | null = null;
  let limit: number | null = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--test" && argv[i + 1]) {
      testFiles.push(argv[++i]!);
    } else if (arg === "--cwd" && argv[i + 1]) {
      cwd = path.resolve(argv[++i]!);
    } else if (arg === "--concurrency" && argv[i + 1]) {
      concurrency = Math.max(1, Number(argv[++i]!));
    } else if (arg === "--timeout" && argv[i + 1]) {
      timeoutMs = Math.max(1000, Number(argv[++i]!));
    } else if (arg === "--limit" && argv[i + 1]) {
      limit = Math.max(1, Number(argv[++i]!));
    } else if (!arg.startsWith("--") && !targetFile) {
      targetFile = path.resolve(arg);
    }
  }

  if (!targetFile || testFiles.length === 0) {
    console.error(
      "Usage: pnpm mutate <source-file.ts> --test <test-file.ts> [--test ...] [--cwd dir] [--concurrency N] [--timeout ms] [--limit N]",
    );
    process.exit(2);
  }
  return { targetFile, testFiles, cwd, concurrency, timeoutMs, limit };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sourceText = fs.readFileSync(opts.targetFile, "utf8");
  const allMutants = collectMutants(opts.targetFile, sourceText);
  const mutants = opts.limit ? allMutants.slice(0, opts.limit) : allMutants;

  const relTarget = path.relative(process.cwd(), opts.targetFile);
  console.log(
    `[mutate] Target: ${relTarget} (${mutants.length} mutants, concurrency=${opts.concurrency})`,
  );

  // Run unmutated baseline first.
  const baseline = await runNodeTest({
    cwd: opts.cwd,
    testFiles: opts.testFiles,
    timeoutMs: opts.timeoutMs ?? 60_000,
  });
  if (!baseline.ok) {
    console.error(
      `[mutate] Baseline test failed (timedOut=${baseline.timedOut}) in ${baseline.durationMs}ms. Fix tests before mutating.`,
    );
    process.exit(1);
  }
  const effectiveTimeoutMs =
    opts.timeoutMs ?? Math.max(5_000, Math.min(30_000, baseline.durationMs * 4));
  console.log(
    `[mutate] Baseline passed in ${baseline.durationMs}ms (per-mutant timeout=${effectiveTimeoutMs}ms)`,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "natalia-mutate-"));
  const results: MutantResult[] = [];
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= mutants.length) return;
      const m = mutants[idx]!;
      const mutated =
        sourceText.slice(0, m.start) + m.replacement + sourceText.slice(m.end);
      const patchFile = path.join(tmpDir, `m-${m.id}.ts`);
      fs.writeFileSync(patchFile, mutated, "utf8");
      const res = await runNodeTest({
        cwd: opts.cwd,
        testFiles: opts.testFiles,
        timeoutMs: effectiveTimeoutMs,
        envExtra: {
          NATALIA_MUTANT_TARGET: opts.targetFile,
          NATALIA_MUTANT_PATCH: patchFile,
        },
      });
      fs.rmSync(patchFile, { force: true });
      const status: MutantResult["status"] = res.timedOut
        ? "timeout"
        : res.ok
          ? "survived"
          : "killed";
      results.push({ mutant: m, status, durationMs: res.durationMs });
    }
  };

  try {
    await Promise.all(Array.from({ length: opts.concurrency }, () => worker()));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const killed = results.filter((r) => r.status === "killed").length;
  const timedOut = results.filter((r) => r.status === "timeout").length;
  const survived = results
    .filter((r) => r.status === "survived")
    .sort((a, b) => a.mutant.line - b.mutant.line || a.mutant.col - b.mutant.col);
  const score =
    results.length === 0
      ? 100
      : (((killed + timedOut) / results.length) * 100).toFixed(1);

  console.log(
    `[mutate] Done: ${killed} killed, ${timedOut} timeout, ${survived.length} survived / ${results.length} total (score: ${score}%)`,
  );

  if (survived.length > 0) {
    console.log("\nSurviving mutants:");
    const lines = sourceText.split("\n");
    for (const r of survived) {
      const m = r.mutant;
      const srcLine = (lines[m.line - 1] ?? "").trim();
      console.log(
        `  ${relTarget}:${m.line}:${m.col} [${m.kind}] ${JSON.stringify(m.original)} -> ${JSON.stringify(m.replacement)} | ${srcLine}`,
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
