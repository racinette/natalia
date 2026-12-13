// =============================================================================
// SEARCH QUERY — ROW-SCOPED PREDICATE DSL
//
// Public predicates are authored against one row-shaped template type:
// `WhereScope<TRowTemplate>`. There is no author-facing namespace split
// (`row` / `args` / `metadata`), and no builder object.
// =============================================================================

import { appendFieldPathSegment } from "../internal/field-path";

export type WhereTemplateRecord = object;

// -----------------------------------------------------------------------------
// Field references and scope projection
// -----------------------------------------------------------------------------

const __predicateBrand: unique symbol = Symbol.for(
  "natalia.predicateBrand",
) as never;
declare const __fieldRefBrand: unique symbol;
declare const __arrayRefBrand: unique symbol;
declare const __sortKeyBrand: unique symbol;

export interface Predicate {
  readonly [__predicateBrand]: true;
}

/**
 * Any position in a where scope: a field, or an object whose keys are fields.
 * The null checks (`isNull`, `isMissing`, `isNullish`) accept one.
 */
export interface ValueRef<TValue> {
  readonly [__fieldRefBrand]: TValue;
}

export interface FieldRef<TValue> extends ValueRef<TValue> {
  readonly __kind: "field";
  readonly path: string;
}

export interface ArrayRef<TElement> {
  readonly [__arrayRefBrand]: TElement;
  readonly __kind: "array";
  readonly path: string;
}

/** Values compared as a whole, including branded ids such as `WorkflowId`. */
type ScalarValue = string | number | bigint | boolean | symbol;

type ScopeObject<T> = T extends ScalarValue
  ? never
  : T extends object
  ? T extends readonly unknown[]
    ? never
    : T extends Date
      ? never
      : T
  : never;

type StripNullish<T> = Exclude<T, null | undefined>;

type ObjectScope<T> = [ScopeObject<StripNullish<T>>] extends [never]
  ? never
  : {
      readonly [K in keyof ScopeObject<StripNullish<T>>]-?: WhereScope<
        ScopeObject<StripNullish<T>>[K]
      >;
    } & ValueRef<T>;

export type WhereScope<TValue> = [StripNullish<TValue>] extends [
  readonly (infer TElement)[],
]
  ? ArrayRef<TElement>
  : [ObjectScope<TValue>] extends [never]
    ? FieldRef<TValue>
    : ObjectScope<TValue>;

export type WhereFn<TRowTemplate extends WhereTemplateRecord> = (
  scope: WhereScope<TRowTemplate>,
) => Predicate | true;

/** Unconditional match within namespace scope (`WHERE TRUE`). */
export const whereTrue = <
  TRowTemplate extends WhereTemplateRecord,
>(
  _scope: WhereScope<TRowTemplate>,
): true => true;

// -----------------------------------------------------------------------------
// Type-level operator capabilities
// -----------------------------------------------------------------------------

type ComparableScalar = string | number | bigint | Date;

type HomogeneousComparable<TValue> = Extract<
  TValue,
  ComparableScalar
> extends infer TComparable
  ? [TComparable] extends [never]
    ? never
    : [TComparable] extends [string]
      ? string
      : [TComparable] extends [number]
        ? number
        : [TComparable] extends [bigint]
          ? bigint
          : [TComparable] extends [Date]
            ? Date
            : never
  : never;

type FieldValue<TField extends ValueRef<unknown>> =
  TField extends ValueRef<infer TValue> ? TValue : never;

type ArrayElement<TArray extends ArrayRef<unknown>> =
  TArray extends ArrayRef<infer TElement> ? TElement : never;

// -----------------------------------------------------------------------------
// Internal AST carrier + helpers
// -----------------------------------------------------------------------------

type PredicateNode =
  | { readonly kind: "and"; readonly nodes: readonly PredicateNode[] }
  | { readonly kind: "or"; readonly nodes: readonly PredicateNode[] }
  | { readonly kind: "not"; readonly node: PredicateNode }
  | {
      readonly kind:
        | "eq"
        | "ne"
        | "in"
        | "notIn"
        | "gt"
        | "gte"
        | "lt"
        | "lte"
        | "contains";
      readonly path: string;
      readonly value: unknown;
    }
  | {
      readonly kind: "some" | "every";
      readonly path: string;
      readonly node: PredicateNode;
    };

const asNode = (predicate: Predicate): PredicateNode =>
  (predicate as Predicate & { readonly __node: PredicateNode }).__node;

const wrapNode = (node: PredicateNode): Predicate =>
  ({ [__predicateBrand]: true, __node: node } as const) as Predicate;

// -----------------------------------------------------------------------------
// Public combinators and operators
// -----------------------------------------------------------------------------

export const and = (...predicates: readonly Predicate[]): Predicate =>
  wrapNode({ kind: "and", nodes: predicates.map(asNode) });

export const or = (...predicates: readonly Predicate[]): Predicate =>
  wrapNode({ kind: "or", nodes: predicates.map(asNode) });

export const not = (predicate: Predicate): Predicate =>
  wrapNode({ kind: "not", node: asNode(predicate) });

const __rawPathSymbol: unique symbol = Symbol.for(
  "natalia.whereScopePath",
) as never;

const readRefPath = (ref: object): string => {
  const viaSymbol = (ref as { readonly [__rawPathSymbol]?: string })[
    __rawPathSymbol
  ];
  return typeof viaSymbol === "string"
    ? viaSymbol
    : (ref as { readonly path: string }).path;
};

export const eq = <TField extends FieldRef<unknown>>(
  field: TField,
  value: FieldValue<TField>,
): Predicate =>
  wrapNode({ kind: "eq", path: readRefPath(field), value });

export const ne = <TField extends FieldRef<unknown>>(
  field: TField,
  value: FieldValue<TField>,
): Predicate =>
  wrapNode({ kind: "ne", path: readRefPath(field), value });

export const in_ = <TField extends FieldRef<unknown>>(
  field: TField,
  values: readonly FieldValue<TField>[],
): Predicate =>
  wrapNode({ kind: "in", path: readRefPath(field), value: values });

export const notIn = <TField extends FieldRef<unknown>>(
  field: TField,
  values: readonly FieldValue<TField>[],
): Predicate =>
  wrapNode({ kind: "notIn", path: readRefPath(field), value: values });

export const gt = <TField extends FieldRef<unknown>>(
  field: TField,
  value: HomogeneousComparable<FieldValue<TField>>,
): Predicate =>
  wrapNode({ kind: "gt", path: readRefPath(field), value });

export const gte = <TField extends FieldRef<unknown>>(
  field: TField,
  value: HomogeneousComparable<FieldValue<TField>>,
): Predicate =>
  wrapNode({ kind: "gte", path: readRefPath(field), value });

export const lt = <TField extends FieldRef<unknown>>(
  field: TField,
  value: HomogeneousComparable<FieldValue<TField>>,
): Predicate =>
  wrapNode({ kind: "lt", path: readRefPath(field), value });

export const lte = <TField extends FieldRef<unknown>>(
  field: TField,
  value: HomogeneousComparable<FieldValue<TField>>,
): Predicate =>
  wrapNode({ kind: "lte", path: readRefPath(field), value });

export const isNull = <TField extends ValueRef<unknown>>(
  field: TField & (null extends FieldValue<TField> ? unknown : never),
): Predicate => wrapNode({ kind: "eq", path: readRefPath(field), value: null });

export const isMissing = <TField extends ValueRef<unknown>>(
  field: TField & (undefined extends FieldValue<TField> ? unknown : never),
): Predicate =>
  wrapNode({ kind: "eq", path: readRefPath(field), value: undefined });

export const isNullish = <TField extends ValueRef<unknown>>(
  field: TField &
    (null extends FieldValue<TField> ? unknown : never) &
    (undefined extends FieldValue<TField> ? unknown : never),
): Predicate => {
  const path = readRefPath(field);
  return or(
    wrapNode({ kind: "eq", path, value: null }),
    wrapNode({ kind: "eq", path, value: undefined }),
  );
};

export const contains = <TArray extends ArrayRef<unknown>>(
  arrayField: TArray,
  value: ArrayElement<TArray>,
): Predicate =>
  wrapNode({ kind: "contains", path: readRefPath(arrayField), value });

export const some = <TArray extends ArrayRef<unknown>>(
  arrayField: TArray,
  predicate: (item: WhereScope<ArrayElement<TArray>>) => Predicate,
): Predicate => {
  const itemScope = createWhereScopeProxy("") as WhereScope<ArrayElement<TArray>>;
  return wrapNode({
    kind: "some",
    path: readRefPath(arrayField),
    node: asNode(predicate(itemScope)),
  });
};

export const every = <TArray extends ArrayRef<unknown>>(
  arrayField: TArray,
  predicate: (item: WhereScope<ArrayElement<TArray>>) => Predicate,
): Predicate => {
  const itemScope = createWhereScopeProxy("") as WhereScope<ArrayElement<TArray>>;
  return wrapNode({
    kind: "every",
    path: readRefPath(arrayField),
    node: asNode(predicate(itemScope)),
  });
};

// -----------------------------------------------------------------------------
// Sort
// -----------------------------------------------------------------------------

export type SearchSortDirection = "asc" | "desc";

type SortComparablePath<TTemplate, TPath extends string> = PathValue<
  TTemplate,
  TPath
> extends infer TValue
  ? [HomogeneousComparable<TValue>] extends [never]
    ? never
    : TPath
  : never;

type JoinPath<L extends string, R extends string> = `${L}.${R}`;

type ObjectKeys<T> = T extends ScalarValue
  ? never
  : T extends object
  ? T extends readonly unknown[]
    ? never
    : T extends Date
      ? never
      : Extract<keyof T, string>
  : never;

type Descend<T, K extends string> = T extends ScalarValue
  ? never
  : T extends object
  ? K extends keyof T
    ? T[K]
    : never
  : never;

type AnyPath<T> = {
  [K in ObjectKeys<T>]:
    | K
    | (AnyPath<Descend<T, K>> extends infer R
        ? R extends string
          ? JoinPath<K, R>
          : never
        : never);
}[ObjectKeys<T>];

type PathValue<T, P extends string> = P extends `${infer K}.${infer R}`
  ? PathValue<Descend<T, K>, R>
  : Descend<T, P>;

type ComparablePath<TTemplate> = AnyPath<TTemplate> extends infer TPath
  ? TPath extends string
    ? SortComparablePath<TTemplate, TPath>
    : never
  : never;

export type SearchSort<TTemplate extends WhereTemplateRecord> = {
  readonly path: ComparablePath<TTemplate>;
  readonly direction: SearchSortDirection;
};

/** A sort entry built by {@link asc} or {@link desc} from a comparable field. */
export interface SortKey<TDirection extends SearchSortDirection = SearchSortDirection> {
  readonly [__sortKeyBrand]: true;
  readonly path: string;
  readonly direction: TDirection;
}

/**
 * The `sort` option: entries by path, or a function of the row's where scope
 * that returns `asc(field)` / `desc(field)` entries.
 */
export type SearchSortOption<TTemplate extends WhereTemplateRecord> =
  | readonly SearchSort<TTemplate>[]
  | ((scope: WhereScope<TTemplate>) => readonly SortKey[]);

export interface SearchQuery<TTemplate extends WhereTemplateRecord> {
  readonly where?: Predicate;
  readonly sort?: SearchSortOption<TTemplate>;
  readonly limit?: number;
}

type ComparableFieldRef<TField extends FieldRef<unknown>> = TField &
  ([HomogeneousComparable<FieldValue<TField>>] extends [never] ? never : unknown);

export const asc = <TField extends FieldRef<unknown>>(
  field: ComparableFieldRef<TField>,
): SortKey<"asc"> =>
  ({ path: readRefPath(field), direction: "asc" }) as SortKey<"asc">;

export const desc = <TField extends FieldRef<unknown>>(
  field: ComparableFieldRef<TField>,
): SortKey<"desc"> =>
  ({ path: readRefPath(field), direction: "desc" }) as SortKey<"desc">;

/** The sort entries a `sort` option describes. */
export const resolveSortOption = (
  sort: unknown,
): readonly { readonly path: string; readonly direction: SearchSortDirection }[] | undefined =>
  typeof sort === "function"
    ? (sort as (scope: unknown) => readonly SortKey[])(createWhereScopeProxy(""))
    : (sort as readonly { readonly path: string; readonly direction: SearchSortDirection }[] | undefined);

// -----------------------------------------------------------------------------
// Scope proxy helper for runtime builders (internal).
// -----------------------------------------------------------------------------

export const createWhereScopeProxy = (basePath = ""): unknown =>
  new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === __rawPathSymbol) {
          return basePath;
        }
        if (typeof prop !== "string") {
          return undefined;
        }
        return createWhereScopeProxy(appendFieldPathSegment(basePath, prop));
      },
    },
  );


