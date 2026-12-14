import type {
  StepAttempt,
  FieldsMask,
  HandlerAttemptFindOptions,
  HandlerAttemptsReadNamespace,
  Predicate,
  ProjectedKeys,
  QueryPredicate,
  SearchSort,
  WhereTemplateRecord,
} from "../types";
import { createWhereScopeProxy, resolveSortOption } from "../types/search-query";
import { splitFieldPath } from "./field-path";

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

function resolvePathValue(root: unknown, path: string): unknown {
  let cur: unknown = root;
  for (const seg of splitFieldPath(path)) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (a instanceof Date && typeof b === "string") {
    return a.getTime() === Date.parse(b);
  }
  if (typeof a === "string" && b instanceof Date) {
    return Date.parse(a) === b.getTime();
  }
  if (
    a !== null &&
    b !== null &&
    typeof a === "object" &&
    typeof b === "object"
  ) {
    return jsonValuesEqual(a, b);
  }
  return false;
}

/**
 * Structural equality of JSON values, as PostgreSQL compares `jsonb`: arrays
 * element by element in order, objects by their keys in any order.
 */
function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => jsonValuesEqual(item, b[i]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const keys = Object.keys(aRecord).filter((k) => aRecord[k] !== undefined);
  return (
    keys.length ===
      Object.keys(bRecord).filter((k) => bRecord[k] !== undefined).length &&
    keys.every((k) => Object.hasOwn(bRecord, k) && jsonValuesEqual(aRecord[k], bRecord[k]))
  );
}

function compareOrdered(a: unknown, b: unknown): number | null {
  if (a === null || a === undefined || b === null || b === undefined) {
    return null;
  }
  if (a instanceof Date || b instanceof Date) {
    const am =
      a instanceof Date
        ? a.getTime()
        : typeof a === "number"
          ? a
          : Date.parse(String(a));
    const bm =
      b instanceof Date
        ? b.getTime()
        : typeof b === "number"
          ? b
          : Date.parse(String(b));
    if (Number.isNaN(am) || Number.isNaN(bm)) return null;
    return am - bm;
  }
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return null;
}

function evalNode(row: unknown, node: InternalPredicateNode): boolean {
  switch (node.kind) {
    case "and":
      return node.nodes.every((n) => evalNode(row, n));
    case "or":
      return node.nodes.some((n) => evalNode(row, n));
    case "not":
      return !evalNode(row, node.node);
    case "some": {
      const target = resolvePathValue(row, node.path);
      return Array.isArray(target) && target.some((el) => evalNode(el, node.node));
    }
    case "every": {
      const target = resolvePathValue(row, node.path);
      return Array.isArray(target) && target.every((el) => evalNode(el, node.node));
    }
    case "eq":
      return valuesEqual(resolvePathValue(row, node.path), node.value);
    case "ne":
      return !valuesEqual(resolvePathValue(row, node.path), node.value);
    case "in": {
      const val = resolvePathValue(row, node.path);
      return Array.isArray(node.value) && node.value.some((v) => valuesEqual(val, v));
    }
    case "notIn": {
      const val = resolvePathValue(row, node.path);
      return !Array.isArray(node.value) || !node.value.some((v) => valuesEqual(val, v));
    }
    case "contains": {
      const val = resolvePathValue(row, node.path);
      return Array.isArray(val) && val.some((el) => valuesEqual(el, node.value));
    }
    case "gt": {
      const cmp = compareOrdered(resolvePathValue(row, node.path), node.value);
      return cmp !== null && cmp > 0;
    }
    case "gte": {
      const cmp = compareOrdered(resolvePathValue(row, node.path), node.value);
      return cmp !== null && cmp >= 0;
    }
    case "lt": {
      const cmp = compareOrdered(resolvePathValue(row, node.path), node.value);
      return cmp !== null && cmp < 0;
    }
    case "lte": {
      const cmp = compareOrdered(resolvePathValue(row, node.path), node.value);
      return cmp !== null && cmp <= 0;
    }
  }
}

export function evaluatePredicateInMemory(
  row: unknown,
  predicate: Predicate | true | undefined,
): boolean {
  if (predicate === undefined || predicate === true) return true;
  const node = (
    predicate as Predicate & { readonly __node?: InternalPredicateNode }
  ).__node;
  if (!node) return true;
  return evalNode(row, node);
}

export function projectRowFields<TRow extends Record<string, unknown>>(
  row: TRow,
  fields?: Readonly<Record<string, true | undefined>>,
): Partial<TRow> {
  if (!fields) return { ...row };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === true && k in row) {
      out[k] = row[k];
    }
  }
  return out as Partial<TRow>;
}

export function sortRowsInMemory<TRow>(
  rows: TRow[],
  sort: readonly SearchSort<WhereTemplateRecord>[] | undefined,
): TRow[] {
  if (!sort || sort.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const s of sort) {
      const av = resolvePathValue(a, s.path);
      const bv = resolvePathValue(b, s.path);
      const aMissing = av === null || av === undefined;
      const bMissing = bv === null || bv === undefined;
      if (aMissing && bMissing) continue;
      if (aMissing) return 1; // NULLS LAST
      if (bMissing) return -1;
      const cmp = compareOrdered(av, bv) ?? 0;
      if (cmp !== 0) {
        return s.direction === "desc" ? -cmp : cmp;
      }
    }
    return 0;
  });
}

/**
 * In-memory `HandlerAttemptsReadNamespace<StepAttempt>` backed by an immutable
 * snapshot of persisted forward step attempts (`ctx.info.attempts` inside
 * step compensation `undo`).
 */
export function createStepAttemptsReadNamespace(
  attempts: readonly StepAttempt[],
): HandlerAttemptsReadNamespace<StepAttempt> {
  const ordered = [...attempts].sort(
    (a, b) => a.attemptNumber - b.attemptNumber,
  );

  const getFn = async <F extends FieldsMask<StepAttempt>>(
    attemptNumber: number,
    fields?: F,
  ): Promise<StepAttempt | Pick<StepAttempt, ProjectedKeys<StepAttempt, F>> | undefined> => {
    const found = ordered.find((a) => a.attemptNumber === attemptNumber);
    if (!found) return undefined;
    return projectRowFields(
      found as unknown as Record<string, unknown>,
      fields as Readonly<Record<string, true | undefined>> | undefined,
    ) as unknown as StepAttempt;
  };

  const findFn = async (
    arg0?:
      | QueryPredicate<StepAttempt>
      | (HandlerAttemptFindOptions<StepAttempt> & {
          readonly fields?: Readonly<Record<string, true | undefined>>;
        }),
    arg1?: HandlerAttemptFindOptions<StepAttempt> & {
      readonly fields?: Readonly<Record<string, true | undefined>>;
    },
  ): Promise<readonly unknown[]> => {
    let pred: Predicate | true | undefined;
    let opts:
      | (HandlerAttemptFindOptions<StepAttempt> & {
          readonly fields?: Readonly<Record<string, true | undefined>>;
        })
      | undefined;
    if (typeof arg0 === "function") {
      pred = (arg0 as (s: unknown) => Predicate | true)(
        createWhereScopeProxy(""),
      );
      opts = arg1;
    } else {
      opts = arg0;
    }

    let matched = ordered.filter((row) => evaluatePredicateInMemory(row, pred));
    matched = sortRowsInMemory(
      matched,
      resolveSortOption(opts?.sort) as readonly SearchSort<WhereTemplateRecord>[] | undefined,
    );
    if (typeof opts?.limit === "number") {
      matched = matched.slice(0, Math.max(0, opts.limit));
    }
    return matched.map((row) =>
      projectRowFields(
        row as unknown as Record<string, unknown>,
        opts?.fields,
      ),
    );
  };

  const countFn = async (
    arg0?: QueryPredicate<StepAttempt> | HandlerAttemptFindOptions<StepAttempt>,
  ): Promise<number> => {
    const pred =
      typeof arg0 === "function"
        ? (arg0 as (s: unknown) => Predicate | true)(createWhereScopeProxy(""))
        : undefined;
    return ordered.filter((row) => evaluatePredicateInMemory(row, pred)).length;
  };

  return {
    get: getFn as HandlerAttemptsReadNamespace<StepAttempt>["get"],
    find: findFn as HandlerAttemptsReadNamespace<StepAttempt>["find"],
    count: countFn as HandlerAttemptsReadNamespace<StepAttempt>["count"],
  };
}
