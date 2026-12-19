import { sql, type RawBuilder, type SqlBool } from "kysely";
import type { Predicate } from "natalia";
import { splitFieldPath, type BackendSortSpec } from "natalia/driver";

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
      /** Column reference, e.g. `r.status`. */
      readonly column: string;
      readonly scalarType: ScalarColumnType;
    }
  | {
      readonly kind: "jsonb";
      readonly column: string;
      /**
       * What the row reports when the column is SQL NULL: `undefined` by
       * default, `null` with `"null"`, and for a settled result `null` unless
       * `definedColumn` records that one was set (then SQL NULL is a result
       * of `undefined`). Predicates see the value the row reports.
       */
      readonly unset?: "null" | { readonly definedColumn: string };
    };

export type TableColumnMap = Readonly<Record<string, ColumnDescriptor>>;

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

type SqlExpr = RawBuilder<unknown>;

type ResolvedFieldTarget =
  | {
      readonly kind: "scalar";
      readonly expr: SqlExpr;
      readonly scalarType: ScalarColumnType;
    }
  | {
      readonly kind: "jsonb";
      readonly expr: SqlExpr;
    };

function jsonbPath(base: SqlExpr, segments: readonly string[]): SqlExpr {
  if (segments.length === 0) {
    return base;
  }
  return sql`(${base} #> ${segments}::text[])`;
}

function resolvePathTarget(
  path: string,
  columns: TableColumnMap | null,
  element: SqlExpr | null,
): ResolvedFieldTarget {
  if (element !== null) {
    const segments = splitFieldPath(path);
    return { kind: "jsonb", expr: jsonbPath(element, segments) };
  }

  if (!columns) {
    throw new Error(`Cannot resolve path "${path}" without a column map`);
  }

  const segments = splitFieldPath(path);
  const rootKey = segments[0]!;
  const descriptor = Object.hasOwn(columns, rootKey)
    ? columns[rootKey]
    : undefined;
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
      expr: sql.ref(descriptor.column),
      scalarType: descriptor.scalarType,
    };
  }

  return {
    kind: "jsonb",
    expr: jsonbPath(jsonbRowValue(descriptor), segments.slice(1)),
  };
}

/** A JSONB column as the value its row reports; SQL NULL means `undefined`. */
function jsonbRowValue(
  descriptor: Extract<ColumnDescriptor, { kind: "jsonb" }>,
): SqlExpr {
  const column = sql.ref(descriptor.column);
  if (descriptor.unset === undefined) return column;
  if (descriptor.unset === "null") {
    return sql`coalesce(${column}, 'null'::jsonb)`;
  }
  return sql`(case when ${sql.ref(descriptor.unset.definedColumn)} then ${column} else 'null'::jsonb end)`;
}

// =============================================================================
// SCALAR & JSONB ATOMIC COMPARISONS (GUARANTEED NON-NULL BOOLEAN RESULTS)
// =============================================================================

const TRUE = sql<SqlBool>`true`;
const FALSE = sql<SqlBool>`false`;

const RANGE_OPERATORS = {
  gt: sql.raw(">"),
  gte: sql.raw(">="),
  lt: sql.raw("<"),
  lte: sql.raw("<="),
} as const;

const SCALAR_CASTS: Readonly<Record<ScalarColumnType, RawBuilder<unknown>>> = {
  text: sql.raw("text"),
  int: sql.raw("int"),
  bigint: sql.raw("bigint"),
  boolean: sql.raw("boolean"),
  timestamptz: sql.raw("timestamptz"),
};

function isRangeKind(
  kind: InternalComparisonKind,
): kind is keyof typeof RANGE_OPERATORS {
  return Object.hasOwn(RANGE_OPERATORS, kind);
}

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

/**
 * A timestamp comparison as rows see it. Columns keep microseconds but a row
 * reads them back as a millisecond `Date`, so a value stands for the whole
 * millisecond `[value, value + 1ms)`; the bounds keep the column indexable.
 */
function compileTimestampComparison(
  col: SqlExpr,
  kind: InternalComparisonKind,
  value: unknown,
): RawBuilder<SqlBool> {
  const bounds = (v: unknown) => {
    const ms =
      v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(String(v));
    return {
      from: sql`${new Date(ms).toISOString()}::timestamptz`,
      to: sql`${new Date(ms + 1).toISOString()}::timestamptz`,
    };
  };
  const within = (v: unknown) => {
    const { from, to } = bounds(v);
    return sql<SqlBool>`(${col} is not null and ${col} >= ${from} and ${col} < ${to})`;
  };
  const nullish = (v: unknown) => v === null || v === undefined;
  const range = (op: RawBuilder<unknown>, bound: RawBuilder<unknown>) =>
    nullish(value) ? FALSE : sql<SqlBool>`(${col} is not null and ${col} ${op} ${bound})`;

  switch (kind) {
    case "eq":
      return nullish(value) ? sql`(${col} is null)` : within(value);
    case "ne":
      return nullish(value)
        ? sql`(${col} is not null)`
        : sql`(not ${within(value)})`;
    case "in":
    case "notIn": {
      const list = Array.isArray(value) ? value : [];
      const alternatives = [
        ...(list.some(nullish) ? [sql<SqlBool>`(${col} is null)`] : []),
        ...list.filter((v) => !nullish(v)).map(within),
      ];
      if (alternatives.length === 0) return kind === "in" ? FALSE : TRUE;
      const any = sql<SqlBool>`(${sql.join(alternatives, sql` or `)})`;
      return kind === "in" ? any : sql`(not ${any})`;
    }
    case "gt":
      return range(RANGE_OPERATORS.gte, bounds(value).to);
    case "gte":
      return range(RANGE_OPERATORS.gte, bounds(value).from);
    case "lt":
      return range(RANGE_OPERATORS.lt, bounds(value).from);
    case "lte":
      return range(RANGE_OPERATORS.lt, bounds(value).to);
    default:
      throw new Error(`Unsupported operator "${kind}" on a timestamp column`);
  }
}

function compileScalarComparison(
  col: SqlExpr,
  scalarType: ScalarColumnType,
  kind: InternalComparisonKind,
  value: unknown,
): RawBuilder<SqlBool> {
  if (scalarType === "timestamptz") {
    return compileTimestampComparison(col, kind, value);
  }
  const type = SCALAR_CASTS[scalarType];

  if (kind === "eq") {
    if (value === null || value === undefined) {
      return sql`(${col} is null)`;
    }
    const p = normalizeScalarParam(value, scalarType);
    return sql`(${col} is not null and ${col} = ${p}::${type})`;
  }

  if (kind === "ne") {
    if (value === null || value === undefined) {
      return sql`(${col} is not null)`;
    }
    const p = normalizeScalarParam(value, scalarType);
    return sql`(${col} is null or ${col} <> ${p}::${type})`;
  }

  if (kind === "in" || kind === "notIn") {
    const list = Array.isArray(value) ? value : [];
    const hasNullish = list.some((v) => v === null || v === undefined);
    const nonNull = list
      .filter((v) => v !== null && v !== undefined)
      .map((v) => normalizeScalarParam(v, scalarType));

    if (kind === "in") {
      if (nonNull.length === 0) {
        return hasNullish ? sql`(${col} is null)` : FALSE;
      }
      const anyMatch = sql<SqlBool>`(${col} is not null and ${col} = any(${nonNull}::${type}[]))`;
      return hasNullish ? sql`(${col} is null or ${anyMatch})` : anyMatch;
    }

    if (nonNull.length === 0) {
      return hasNullish ? sql`(${col} is not null)` : TRUE;
    }
    const notAny = sql<SqlBool>`(${col} <> all(${nonNull}::${type}[]))`;
    return hasNullish
      ? sql`(${col} is not null and ${notAny})`
      : sql`(${col} is null or ${notAny})`;
  }

  if (isRangeKind(kind)) {
    if (value === null || value === undefined) {
      return FALSE;
    }
    const p = normalizeScalarParam(value, scalarType);
    if (scalarType === "text") {
      return sql`(${col} is not null and ${col} collate "C" ${RANGE_OPERATORS[kind]} ${p}::text collate "C")`;
    }
    return sql`(${col} is not null and ${col} ${RANGE_OPERATORS[kind]} ${p}::${type})`;
  }

  throw new Error(`Unsupported operator "${kind}" on a scalar column`);
}

function compileJsonbSingleEquality(
  j: SqlExpr,
  value: unknown,
): RawBuilder<SqlBool> {
  if (value === undefined) {
    return sql`(${j} is null)`;
  }
  if (value === null) {
    return sql`(${j} is not null and jsonb_typeof(${j}) = 'null')`;
  }
  if (value instanceof Date) {
    return sql`(${j} is not null and jsonb_typeof(${j}) = 'string' and (${j} #>> '{}')::timestamptz = ${value.toISOString()}::timestamptz)`;
  }
  if (typeof value === "number") {
    return sql`(${j} is not null and jsonb_typeof(${j}) = 'number' and (${j} #>> '{}')::numeric = ${value}::numeric)`;
  }
  if (typeof value === "bigint") {
    return sql`(${j} is not null and jsonb_typeof(${j}) in ('number', 'string') and (${j} #>> '{}')::numeric = ${value.toString()}::numeric)`;
  }
  return sql`(${j} is not null and ${j} = ${JSON.stringify(value)}::jsonb)`;
}

function compileJsonbComparison(
  j: SqlExpr,
  kind: InternalComparisonKind,
  value: unknown,
): RawBuilder<SqlBool> {
  if (kind === "eq") {
    return compileJsonbSingleEquality(j, value);
  }

  if (kind === "ne") {
    return sql`(not ${compileJsonbSingleEquality(j, value)})`;
  }

  if (kind === "in" || kind === "notIn") {
    const list = Array.isArray(value) ? value : [];
    if (list.length === 0) {
      return kind === "in" ? FALSE : TRUE;
    }
    const anyEqual = sql<SqlBool>`(${sql.join(
      list.map((item) => compileJsonbSingleEquality(j, item)),
      sql` or `,
    )})`;
    return kind === "in" ? anyEqual : sql`(not ${anyEqual})`;
  }

  if (kind === "contains") {
    const element = value instanceof Date ? value.toISOString() : value;
    const serialized = JSON.stringify([element]);
    const containment = sql<SqlBool>`(${j} is not null and jsonb_typeof(${j}) = 'array' and ${j} @> ${serialized}::jsonb)`;
    if (element === null || typeof element !== "object") return containment;
    // `@>` also matches an element that merely contains the value (an object
    // with extra keys); an element must equal it. `@>` stays as an indexable
    // prefilter.
    return sql`(${containment} and exists (select 1 from jsonb_array_elements(${j}) as element where element = ${JSON.stringify(element)}::jsonb))`;
  }

  if (isRangeKind(kind)) {
    if (value === null || value === undefined) {
      return FALSE;
    }
    const op = RANGE_OPERATORS[kind];
    if (value instanceof Date) {
      return sql`(${j} is not null and jsonb_typeof(${j}) = 'string' and (${j} #>> '{}')::timestamptz ${op} ${value.toISOString()}::timestamptz)`;
    }
    if (typeof value === "number" || typeof value === "bigint") {
      const p = typeof value === "bigint" ? value.toString() : value;
      return sql`(${j} is not null and jsonb_typeof(${j}) = 'number' and (${j} #>> '{}')::numeric ${op} ${p}::numeric)`;
    }
    if (typeof value === "string") {
      return sql`(${j} is not null and jsonb_typeof(${j}) = 'string' and (${j} #>> '{}') collate "C" ${op} ${value}::text collate "C")`;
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
  readonly element: SqlExpr | null;
  readonly aliasCounter: { value: number };
}

function compileNode(
  node: InternalPredicateNode,
  ctx: CompileContext,
): RawBuilder<SqlBool> {
  switch (node.kind) {
    case "and": {
      if (node.nodes.length === 0) return TRUE;
      const parts = node.nodes.map((child) => compileNode(child, ctx));
      return sql`(${sql.join(parts, sql` and `)})`;
    }
    case "or": {
      if (node.nodes.length === 0) return FALSE;
      const parts = node.nodes.map((child) => compileNode(child, ctx));
      return sql`(${sql.join(parts, sql` or `)})`;
    }
    case "not": {
      return sql`(not ${compileNode(node.node, ctx)})`;
    }
    case "some":
    case "every": {
      const target = resolvePathTarget(node.path, ctx.columns, ctx.element);
      if (target.kind !== "jsonb") {
        throw new Error(
          `Array quantifier "${node.kind}" requires a JSONB array path ("${node.path}")`,
        );
      }
      const j = target.expr;
      const alias = `j_elem_${++ctx.aliasCounter.value}`;
      const isArray = sql<SqlBool>`${j} is not null and jsonb_typeof(${j}) = 'array'`;
      const elements = sql`jsonb_array_elements(case when ${isArray} then ${j} else '[]'::jsonb end) as ${sql.id(alias)}(val)`;
      const inner = compileNode(node.node, {
        columns: null,
        element: sql.ref(`${alias}.val`),
        aliasCounter: ctx.aliasCounter,
      });

      if (node.kind === "some") {
        return sql`(exists (select 1 from ${elements} where ${inner}))`;
      }
      // `every` holds only for an actual array with no violating element.
      return sql`(${isArray} and not exists (select 1 from ${elements} where not ${inner}))`;
    }
    default: {
      const target = resolvePathTarget(node.path, ctx.columns, ctx.element);
      return target.kind === "scalar"
        ? compileScalarComparison(
            target.expr,
            target.scalarType,
            node.kind,
            node.value,
          )
        : compileJsonbComparison(target.expr, node.kind, node.value);
    }
  }
}

/**
 * Compile a `natalia/search` predicate into a boolean SQL expression over
 * `columns`. The expression is always true or false, never NULL.
 */
export function compilePredicate(
  predicate: Predicate | true | undefined,
  columns: TableColumnMap,
): RawBuilder<SqlBool> {
  const node = extractPredicateNode(predicate);
  if (!node) {
    return TRUE;
  }
  return compileNode(node, {
    columns,
    element: null,
    aliasCounter: { value: 0 },
  });
}

/**
 * Compile a `sort` array into ORDER BY items over `columns`, in order.
 * Returns an empty list when there is nothing to sort by.
 */
export function compileSort(
  sort: readonly BackendSortSpec[] | undefined,
  columns: TableColumnMap,
): RawBuilder<unknown>[] {
  return (sort ?? []).flatMap((entry) => {
    const dir = entry.direction === "desc" ? sql.raw("desc") : sql.raw("asc");
    const target = resolvePathTarget(entry.path, columns, null);
    if (target.kind === "scalar") {
      if (target.scalarType === "text") {
        return [sql`${target.expr} collate "C" ${dir} nulls last`];
      }
      return [sql`${target.expr} ${dir} nulls last`];
    }
    // JSONB leaf: numbers sort numerically, other values by their text; JSON
    // null and missing keys go last.
    const j = target.expr;
    const present = sql<SqlBool>`(${j} is not null and jsonb_typeof(${j}) <> 'null')`;
    return [
      sql`case when ${present} and jsonb_typeof(${j}) = 'number' then (${j} #>> '{}')::numeric else null end ${dir} nulls last`,
      sql`(case when ${present} and jsonb_typeof(${j}) <> 'number' then (${j} #>> '{}') else null end) collate "C" ${dir} nulls last`,
    ];
  });
}
