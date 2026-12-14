/**
 * Lists where one type is built from another, for review: a type that
 * inherits members describing an outcome or a state (`failedAt`, `error`,
 * `status`, ...) claims to be something it may not be.
 *
 *   explicit: interface X extends Y, type X = Y & {...}, type X = Y,
 *             class X extends Y (other than Error)
 *   implicit: two separately declared object types where one is assignable
 *             to the other without saying so (with --implicit)
 *
 * Lines starting with `!!` inherit or share such members. They need a human
 * decision, so this is a review aid rather than a check.
 *
 * Usage: tsx scripts/type-lineage.ts <tsconfig.json>... [--implicit]
 */
import path from "node:path";
import ts from "typescript";

const OUTCOME = /fail|error|result|complet|cancel|succe|status|finish|resolv|settl|outcome|reason|manual|dead|skip|halt|termin/i;

const args = process.argv.slice(2);
const showImplicit = args.includes("--implicit");
const configs = args.filter((a) => !a.startsWith("--"));

interface Edge {
  readonly kind: string;
  readonly child: string;
  readonly parent: string;
  readonly at: string;
  readonly inherited: string[];
  readonly added: string[];
}

const edges: Edge[] = [];
const implicit: { sub: string; sup: string; extra: string[]; flagged: string[] }[] = [];

for (const configPath of configs) {
  const parsed = ts.getParsedCommandLineOfConfigFile(path.resolve(configPath), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    },
  });
  if (!parsed) throw new Error(`cannot read ${configPath}`);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const checker = program.getTypeChecker();
  const root = path.dirname(path.resolve(configPath));

  const ours = program
    .getSourceFiles()
    .filter(
      (f) =>
        !f.isDeclarationFile &&
        f.fileName.startsWith(root) &&
        !f.fileName.includes("types-regression-tests") &&
        !f.fileName.includes("/test/"),
    );

  const where = (node: ts.Node) => {
    const sf = node.getSourceFile();
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
    return `${path.relative(process.cwd(), sf.fileName)}:${line + 1}`;
  };
  // Data members only: methods describe what a thing does, not what it is.
  const propNames = (type: ts.Type) =>
    checker
      .getPropertiesOfType(type)
      .filter((p) => {
        const decl = p.valueDeclaration ?? p.declarations?.[0];
        if (!decl) return true;
        if (ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl)) return false;
        return checker.getTypeOfSymbolAtLocation(p, decl).getCallSignatures().length === 0;
      })
      .map((p) => p.getName());
  const ownMembers = (members: ts.NodeArray<ts.TypeElement | ts.ClassElement>) =>
    members.flatMap((m) => (m.name ? [m.name.getText()] : []));

  const namedObjectTypes: { name: string; type: ts.Type; node: ts.Node }[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isInterfaceDeclaration(node)) {
      const type = checker.getTypeAtLocation(node);
      if (!node.typeParameters) {
        namedObjectTypes.push({ name: node.name.text, type, node });
      }
      for (const clause of node.heritageClauses ?? []) {
        for (const base of clause.types) {
          const baseType = checker.getTypeAtLocation(base);
          edges.push({
            kind: "interface extends",
            child: node.name.text,
            parent: base.getText(),
            at: where(node),
            inherited: propNames(baseType),
            added: ownMembers(node.members),
          });
        }
      }
    } else if (ts.isClassDeclaration(node) && node.name) {
      for (const clause of node.heritageClauses ?? []) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const base of clause.types) {
          if (/^(Error|TypeError|RangeError)$/.test(base.expression.getText())) continue;
          edges.push({
            kind: "class extends",
            child: node.name.text,
            parent: base.getText(),
            at: where(node),
            inherited: propNames(checker.getTypeAtLocation(base)),
            added: ownMembers(node.members),
          });
        }
      }
    } else if (ts.isTypeAliasDeclaration(node)) {
      const body = node.type;
      const type = checker.getTypeAtLocation(node);
      if (!node.typeParameters && type.flags & ts.TypeFlags.Object) {
        namedObjectTypes.push({ name: node.name.text, type, node });
      }
      if (ts.isIntersectionTypeNode(body)) {
        const literal = body.types.filter(ts.isTypeLiteralNode);
        for (const part of body.types) {
          if (!ts.isTypeReferenceNode(part)) continue;
          const partType = checker.getTypeAtLocation(part);
          if (!(partType.flags & ts.TypeFlags.Object)) continue;
          edges.push({
            kind: "type = A & {...}",
            child: node.name.text,
            parent: part.getText(),
            at: where(node),
            inherited: propNames(partType),
            added: literal.flatMap((l) => ownMembers(l.members)),
          });
        }
      } else if (ts.isTypeReferenceNode(body)) {
        const target = checker.getTypeAtLocation(body);
        const symbol = target.aliasSymbol ?? target.getSymbol();
        const decl = symbol?.declarations?.[0];
        if (decl && decl.getSourceFile().fileName.startsWith(path.dirname(root))) {
          edges.push({
            kind: "type = A (reuse)",
            child: node.name.text,
            parent: body.getText(),
            at: where(node),
            inherited: propNames(target),
            added: [],
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const sf of ours) visit(sf);

  if (showImplicit) {
    const assignable = (checker as unknown as {
      isTypeAssignableTo(a: ts.Type, b: ts.Type): boolean;
    }).isTypeAssignableTo.bind(checker);
    const seen = new Set<string>();
    for (const a of namedObjectTypes) {
      const aProps = new Set(propNames(a.type));
      if (aProps.size === 0) continue;
      for (const b of namedObjectTypes) {
        if (a === b || a.name === b.name) continue;
        const bProps = propNames(b.type);
        if (bProps.length < 2 || aProps.size <= bProps.length) continue;
        if (!bProps.every((p) => aProps.has(p))) continue;
        if (!assignable(a.type, b.type)) continue;
        const key = `${a.name}<:${b.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const extra = [...aProps].filter((p) => !bProps.includes(p));
        implicit.push({
          sub: `${a.name} (${where(a.node)})`,
          sup: `${b.name} (${where(b.node)})`,
          extra,
          flagged: bProps.filter((p) => OUTCOME.test(p)),
        });
      }
    }
  }
}

const flaggedOf = (e: Edge) => e.inherited.filter((m) => OUTCOME.test(m));
const sorted = [...edges].sort(
  (x, y) => flaggedOf(y).length - flaggedOf(x).length || x.at.localeCompare(y.at),
);

console.log(`# Explicit (${edges.length})\n`);
for (const e of sorted) {
  const flagged = flaggedOf(e);
  console.log(`${flagged.length ? "!!" : "  "} ${e.child}  <-  ${e.parent}   [${e.kind}]  ${e.at}`);
  if (flagged.length) console.log(`     inherits outcome/state: ${flagged.join(", ")}`);
  console.log(`     inherits: ${e.inherited.join(", ") || "-"}`);
  if (e.added.length) console.log(`     adds: ${e.added.join(", ")}`);
}

if (showImplicit) {
  implicit.sort((x, y) => y.flagged.length - x.flagged.length);
  console.log(`\n# Implicit (${implicit.length})\n`);
  for (const i of implicit) {
    console.log(`${i.flagged.length ? "!!" : "  "} ${i.sub}  fits  ${i.sup}`);
    if (i.flagged.length) console.log(`     shares outcome/state: ${i.flagged.join(", ")}`);
    console.log(`     sub adds: ${i.extra.join(", ")}`);
  }
}
