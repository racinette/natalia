import type { Predicate } from "../../types";
import type { BackendSortSpec } from "../../internal/storage-backend";

// =============================================================================
// INTERNAL PREDICATE AST MIRROR (matches `src/types/search-query.ts`)
// =============================================================================

type InternalComparisonKind =
  | "eq"
  | "ne"
  | "in"
  | "notIn"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains";

type InternalPredicateNode =
  | { readonly kind: "and"; readonly nodes: readonly InternalPredicateNode[] }
  | { readonly kind: "or"; readonly nodes: readonly InternalPredicateNode[] }
  | { readonly kind: "not"; readonly node: InternalPredicateNode }
  | {
      readonly kind: InternalComparisonKind;
      readonly path: string;
      readonly value: unknown;
    }
  | {
      readonly kind: "some" | "every";
      readonly path: string;
      readonly node: InternalPredicateNode;
    };

function extractPredicateNode(
  predicate: Predicate | true | undefined,
): InternalPredicateNode | null {
  if (predicate === undefined || predicate === true) {
    return null;
  }
  const node = (
    predicate as Predicate & { readonly __node?: InternalPredicateNode }
  ).__node;
  if (!node) {
    throw new Error("Invalid Predicate object: missing internal AST node");
  }
  return node;
}

// =============================================================================
// COLUMN DESCRIPTORS FOR ROW-SCOPED SQL COMPILATION
// =============================================================================

export type ScalarColumnType =
  | "text"
  | "int"
  | "bigint"
  | "boolean"
  | "timestamptz";

export type ColumnDescriptor =
  | {
      readonly kind: "scalar";
      readonly sqlExpr: string;
      readonly scalarType: ScalarColumnType;
    }
  | {
      readonly kind: "jsonb";
      readonly sqlExpr: string;
    };

export type TableColumnMap = Readonly<Record<string, ColumnDescriptor>>;

export class SqlParamCollector {
  private readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }

  get params(): readonly unknown[] {
    return this.values;
  }
}

// =============================================================================
// STATUS BRANCH PRUNING (`_live` vs `_archive`)
// =============================================================================

export type TableBranchSelection = "live_only" | "archive_only" | "both";

function extractAllowedStatuses(
  node: InternalPredicateNode | null,
): ReadonlySet<string> | null {
  if (!node) return null;
  if (node.kind === "eq" && node.path === "status" && typeof node.value === "string") {
    return new Set([node.value]);
  }
  if (
    node.kind === "in" &&
    node.path === "status" &&
    Array.isArray(node.value) &&
    node.value.every((v) => typeof v === "string")
  ) {
    return new Set(node.value as string[]);
  }
  if (node.kind === "and") {
    let intersection: Set<string> | null = null;
    for (const child of node.nodes) {
      const childSet = extractAllowedStatuses(child);
      if (childSet) {
        if (!intersection) {
          intersection = new Set(childSet);
        } else {
          for (const item of [...intersection]) {
            if (!childSet.has(item)) {
              intersection.delete(item);
            }
          }
        }
      }
    }
    return intersection;
  }
  if (node.kind === "or") {
    const union = new Set<string>();
    for (const child of node.nodes) {
      const childSet = extractAllowedStatuses(child);
      if (!childSet) {
        return null;
      }
      for (const s of childSet) {
        union.add(s);
      }
    }
    return union;
  }
  return null;
}

/**
 * Determine whether a predicate over `status` allows pruning `_archive` or `_live`
 * from a `UNION ALL` operator query.
 */
export function selectLiveArchiveBranch(
  predicate: Predicate | true | undefined,
  liveStatuses: ReadonlySet<string>,
  archiveStatuses: ReadonlySet<string>,
): TableBranchSelection {
  const node = extractPredicateNode(predicate);
  const constrained = extractAllowedStatuses(node);
  if (!constrained) {
    return "both";
  }
  let touchesLive = false;
  let touchesArchive = false;
  for (const status of constrained) {
    if (liveStatuses.has(status)) touchesLive = true;
    if (archiveStatuses.has(status)) touchesArchive = true;
  }
  if (touchesLive && !touchesArchive) return "live_only";
  if (touchesArchive && !touchesLive) return "archive_only";
  return "both";
}

// =============================================================================
// PATH RESOLUTION (TOP-LEVEL ROW SCOPE OR RELATIVE JSONB ELEMENT SCOPE)
// =============================================================================

type ResolvedFieldTarget =
  | {
      readonly kind: "scalar";
      readonly sqlExpr: string;
      readonly scalarType: ScalarColumnType;
    }
  | {
      readonly kind: "jsonb";
      readonly jsonbExpr: string;
    };

function buildJsonbPathExtract(
  baseJsonbExpr: string,
  segments: readonly string[],
  params: SqlParamCollector,
): string {
  if (segments.length === 0) {
    return baseJsonbExpr;
  }
  const arrayPlaceholder = params.add(segments);
  return `(${baseJsonbExpr} #> ${arrayPlaceholder}::text[])`;
}

function resolvePathTarget(
  path: string,
  columns: TableColumnMap | null,
  elementJsonbExpr: string | null,
  params: SqlParamCollector,
): ResolvedFieldTarget {
  if (elementJsonbExpr !== null) {
    const segments = path.length === 0 ? [] : path.split(".");
    return {
      kind: "jsonb",
      jsonbExpr: buildJsonbPathExtract(elementJsonbExpr, segments, params),
    };
  }

  if (!columns) {
    throw new Error(`Cannot resolve path "${path}" without a column map`);
  }

  const segments = path.split(".");
  const rootKey = segments[0]!;
  const descriptor = columns[rootKey];
  if (!descriptor) {
    throw new Error(`Unknown query field "${rootKey}" in path "${path}"`);
  }

  if (descriptor.kind === "scalar") {
    if (segments.length > 1) {
      throw new Error(
        `Scalar column "${rootKey}" cannot be navigated into "${path}"`,
      );
    }
    return {
      kind: "scalar",
      sqlExpr: descriptor.sqlExpr,
      scalarType: descriptor.scalarType,
    };
  }

  return {
    kind: "jsonb",
    jsonbExpr: buildJsonbPathExtract(
      descriptor.sqlExpr,
      segments.slice(1),
      params,
    ),
  };
}

// =============================================================================
// SCALAR & JSONB ATOMIC COMPARISONS (GUARANTEED NON-NULL BOOLEAN RESULTS)
// =============================================================================

function normalizeScalarParam(value: unknown, scalarType: ScalarColumnType): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (scalarType === "timestamptz" && typeof value === "number") {
    return new Date(value).toISOString();
  }
  return value;
}

function scalarTypeCast(scalarType: ScalarColumnType): string {
  switch (scalarType) {
    case "text":
      return "::text";
    case "int":
      return "::int";
    case "bigint":
      return "::bigint";
    case "boolean":
      return "::boolean";
    case "timestamptz":
      return "::timestamptz";
  }
}

function compileScalarComparison(
  sqlExpr: string,
  scalarType: ScalarColumnType,
  kind: InternalComparisonKind,
  value: unknown,
  params: SqlParamCollector,
): string {
  const cast = scalarTypeCast(scalarType);

  if (kind === "eq") {
    if (value === null || value === undefined) {
      return `(${sqlExpr} IS NULL)`;
    }
    const p = params.add(normalizeScalarParam(value, scalarType));
    return `(${sqlExpr} IS NOT NULL AND ${sqlExpr} = ${p}${cast})`;
  }

  if (kind === "ne") {
    if (value === null || value === undefined) {
      return `(${sqlExpr} IS NOT NULL)`;
    }
    const p = params.add(normalizeScalarParam(value, scalarType));
    return `(${sqlExpr} IS NULL OR ${sqlExpr} <> ${p}${cast})`;
  }

  if (kind === "in" || kind === "notIn") {
    const list = Array.isArray(value) ? value : [];
    const hasNullish = list.some((v) => v === null || v === undefined);
    const nonNull = list
      .filter((v) => v !== null && v !== undefined)
      .map((v) => normalizeScalarParam(v, scalarType));

    if (kind === "in") {
      if (nonNull.length === 0) {
        return hasNullish ? `(${sqlExpr} IS NULL)` : "FALSE";
      }
      const p = params.add(nonNull);
      const anyMatch = `(${sqlExpr} IS NOT NULL AND ${sqlExpr} = ANY(${p}${cast}[]))`;
      return hasNullish ? `(${sqlExpr} IS NULL OR ${anyMatch})` : anyMatch;
    }

    // notIn
    if (nonNull.length === 0) {
      return hasNullish ? `(${sqlExpr} IS NOT NULL)` : "TRUE";
    }
    const p = params.add(nonNull);
    const notAny = `(${sqlExpr} <> ALL(${p}${cast}[]))`;
    return hasNullish
      ? `(${sqlExpr} IS NOT NULL AND ${notAny})`
      : `(${sqlExpr} IS NULL OR ${notAny})`;
  }

  if (kind === "gt" || kind === "gte" || kind === "lt" || kind === "lte") {
    if (value === null || value === undefined) {
      return "FALSE";
    }
    const op =
      kind === "gt" ? ">" : kind === "gte" ? ">=" : kind === "lt" ? "<" : "<=";
    const p = params.add(normalizeScalarParam(value, scalarType));
    return `(${sqlExpr} IS NOT NULL AND ${sqlExpr} ${op} ${p}${cast})`;
  }

  throw new Error(`Unsupported operator "${kind}" on scalar column ${sqlExpr}`);
}

function compileJsonbSingleEquality(
  jExpr: string,
  value: unknown,
  params: SqlParamCollector,
): string {
  if (value === undefined) {
    return `(${jExpr} IS NULL)`;
  }
  if (value === null) {
    return `(${jExpr} IS NOT NULL AND jsonb_typeof(${jExpr}) = 'null')`;
  }
  if (value instanceof Date) {
    const p = params.add(value.toISOString());
    return `(${jExpr} IS NOT NULL AND jsonb_typeof(${jExpr}) = 'string' AND (${jExpr} #>> '{}')::timestamptz = ${p}::timestamptz)`;
  }
  if (typeof value === "number") {
    const p = params.add(value);
    return `(${jExpr} IS NOT NULL AND jsonb_typeof(${jExpr}) = 'number' AND (${jExpr} #>> '{}')::numeric = ${p}::numeric)`;
  }
  if (typeof value === "bigint") {
    const p = params.add(value.toString());
    return `(${jExpr} IS NOT NULL AND jsonb_typeof(${jExpr}) IN ('number', 'string') AND (${jExpr} #>> '{}')::numeric = ${p}::numeric)`;
  }
  const p = params.add(JSON.stringify(value));
  return `(${jExpr} IS NOT NULL AND ${jExpr} = ${p}::jsonb)`;
}

function compileJsonbComparison(
  jExpr: string,
  kind: InternalComparisonKind,
  value: unknown,
  params: SqlParamCollector,
): string {
  if (kind === "eq") {
    return compileJsonbSingleEquality(jExpr, value, params);
  }

  if (kind === "ne") {
    return `(NOT ${compileJsonbSingleEquality(jExpr, value, params)})`;
  }

  if (kind === "in") {
    const list = Array.isArray(value) ? value : [];
    if (list.length === 0) {
      return "FALSE";
    }
    const disjuncts = list.map((item) =>
      compileJsonbSingleEquality(jExpr, item, params),
    );
    return `(${disjuncts.join(" OR ")})`;
  }

  if (kind === "notIn") {
    const list = Array.isArray(value) ? value : [];
    if (list.length === 0) {
      return "TRUE";
    }
    const disjuncts = list.map((item) =>
      compileJsonbSingleEquality(jExpr, item, params),
    );
    return `(NOT (${disjuncts.join(" OR ")}))`;
  }

  if (kind === "contains") {
    const serialized = JSON.stringify([
      value instanceof Date ? value.toISOString() : value,
    ]);
    const p = params.add(serialized);
    return `(${jExpr} IS NOT NULL AND jsonb_typeof(${jExpr}) = 'array' AND ${jExpr} @> ${p}::jsonb)`;
  }

  if (kind === "gt" || kind === "gte" || kind === "lt" || kind === "lte") {
    if (value === null || value === undefined) {
      return "FALSE";
    }
    const op =
      kind === "gt" ? ">" : kind === "gte" ? ">=" : kind === "lt" ? "<" : "<=";
    if (value instanceof Date) {
      const p = params.add(value.toISOString());
      return `(${jExpr} IS NOT NULL AND jsonb_typeof(${jExpr}) = 'string' AND (${jExpr} #>> '{}')::timestamptz ${op} ${p}::timestamptz)`;
    }
    if (typeof value === "number" || typeof value === "bigint") {
      const p = params.add(
        typeof value === "bigint" ? value.toString() : value,
      );
      return `(${jExpr} IS NOT NULL AND jsonb_typeof(${jExpr}) = 'number' AND (${jExpr} #>> '{}')::numeric ${op} ${p}::numeric)`;
    }
    if (typeof value === "string") {
      const p = params.add(value);
      return `(${jExpr} IS NOT NULL AND jsonb_typeof(${jExpr}) = 'string' AND (${jExpr} #>> '{}') ${op} ${p}::text)`;
    }
    throw new Error(`Unsupported range value type "${typeof value}"`);
  }

  throw new Error(`Unsupported JSONB comparison kind "${kind}"`);
}

// =============================================================================
// RECURSIVE PREDICATE COMPILER
// =============================================================================

interface CompileContext {
  readonly columns: TableColumnMap | null;
  readonly elementJsonbExpr: string | null;
  readonly params: SqlParamCollector;
  aliasCounter: { value: number };
}

function compileNode(node: InternalPredicateNode, ctx: CompileContext): string {
  switch (node.kind) {
    case "and": {
      if (node.nodes.length === 0) return "TRUE";
      const parts = node.nodes.map((child) => compileNode(child, ctx));
      return `(${parts.join(" AND ")})`;
    }
    case "or": {
      if (node.nodes.length === 0) return "FALSE";
      const parts = node.nodes.map((child) => compileNode(child, ctx));
      return `(${parts.join(" OR ")})`;
    }
    case "not": {
      return `(NOT ${compileNode(node.node, ctx)})`;
    }
    case "some":
    case "every": {
      const target = resolvePathTarget(
        node.path,
        ctx.columns,
        ctx.elementJsonbExpr,
        ctx.params,
      );
      if (target.kind !== "jsonb") {
        throw new Error(
          `Array quantifier "${node.kind}" requires a JSONB array path ("${node.path}")`,
        );
      }
      const aliasIdx = ++ctx.aliasCounter.value;
      const alias = `j_elem_${aliasIdx}`;
      const safeArray = `CASE WHEN ${target.jsonbExpr} IS NOT NULL AND jsonb_typeof(${target.jsonbExpr}) = 'array' THEN ${target.jsonbExpr} ELSE '[]'::jsonb END`;
      const innerSql = compileNode(node.node, {
        columns: null,
        elementJsonbExpr: `${alias}.val`,
        params: ctx.params,
        aliasCounter: ctx.aliasCounter,
      });

      if (node.kind === "some") {
        return `(EXISTS (SELECT 1 FROM jsonb_array_elements(${safeArray}) AS ${alias}(val) WHERE ${innerSql}))`;
      }
      // `every` requires an actual array (non-array / null evaluates to FALSE) and no violating element.
      return `(${target.jsonbExpr} IS NOT NULL AND jsonb_typeof(${target.jsonbExpr}) = 'array' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${safeArray}) AS ${alias}(val) WHERE NOT ${innerSql}))`;
    }
    default: {
      const target = resolvePathTarget(
        node.path,
        ctx.columns,
        ctx.elementJsonbExpr,
        ctx.params,
      );
      if (target.kind === "scalar") {
        return compileScalarComparison(
          target.sqlExpr,
          target.scalarType,
          node.kind,
          node.value,
          ctx.params,
        );
      }
      return compileJsonbComparison(
        target.jsonbExpr,
        node.kind,
        node.value,
        ctx.params,
      );
    }
  }
}

/**
 * Compile a `natalia/search` `Predicate | true | undefined` into a SQL boolean
 * expression (guaranteed `TRUE` or `FALSE`, never SQL `NULL`).
 */
export function compilePredicateToSql(
  predicate: Predicate | true | undefined,
  columns: TableColumnMap,
  params: SqlParamCollector,
): string {
  const node = extractPredicateNode(predicate);
  if (!node) {
    return "TRUE";
  }
  return compileNode(node, {
    columns,
    elementJsonbExpr: null,
    params,
    aliasCounter: { value: 0 },
  });
}

/**
 * Compile a `sort` array into an `ORDER BY ...` clause over `columns`.
 */
export function compileSortToSql(
  sort: readonly BackendSortSpec[] | undefined,
  columns: TableColumnMap,
  params: SqlParamCollector,
  defaultOrderBy?: string,
): string {
  if (!sort || sort.length === 0) {
    return defaultOrderBy ? `ORDER BY ${defaultOrderBy}` : "";
  }

  const clauses = sort.map((entry) => {
    const dir = entry.direction === "desc" ? "DESC" : "ASC";
    const target = resolvePathTarget(entry.path, columns, null, params);
    if (target.kind === "scalar") {
      return `${target.sqlExpr} ${dir} NULLS LAST`;
    }
    // JSONB leaf sort: order numbers numerically and strings/timestamps lexicographically,
    // keeping JSON null and missing keys last.
    const j = target.jsonbExpr;
    const isPresent = `(${j} IS NOT NULL AND jsonb_typeof(${j}) <> 'null')`;
    const numKey = `CASE WHEN ${isPresent} AND jsonb_typeof(${j}) = 'number' THEN (${j} #>> '{}')::numeric ELSE NULL END`;
    const textKey = `CASE WHEN ${isPresent} AND jsonb_typeof(${j}) <> 'number' THEN (${j} #>> '{}') ELSE NULL END`;
    return `${numKey} ${dir} NULLS LAST, ${textKey} ${dir} NULLS LAST`;
  });

  return `ORDER BY ${clauses.join(", ")}`;
}
