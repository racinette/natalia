import type { StandardSchemaV1 } from "./standard-schema";

/**
 * JSON-like input value allowed for persisted schemas.
 *
 * Includes `undefined` so optional/absent keys can be modeled at schema-input
 * level where needed.
 */
export type JsonInput =
  | undefined
  | string
  | number
  | boolean
  | null
  | readonly JsonInput[]
  | { readonly [key: string]: JsonInput };

/**
 * Top-level JSON object input shape.
 */
export type JsonInputObject = {
  readonly [key: string]: JsonInput;
};

/**
 * Decoded output values permitted on persisted JSONB-backed schemas.
 *
 * Permits `Date` (which `JSON.stringify` encodes as an ISO string and coerced
 * schemas such as `z.coerce.date()` decode back to `Date`) and `void` /
 * `undefined` alongside JSON primitives, arrays, and plain objects. Rejects
 * non-JSON types such as `bigint`, `Map`, `Set`, `symbol`, and functions.
 */
export type JsonOutput =
  | void
  | undefined
  | string
  | number
  | boolean
  | null
  | Date
  | readonly JsonOutput[]
  | { readonly [key: string]: JsonOutput };

/**
 * Generic persisted-schema constraint.
 *
 * `Input` remains `unknown` so coercion schemas (`z.coerce.date()`) satisfy the
 * constraint; `Output` must be JSON-serializable (`JsonOutput`), and call sites
 * narrow wire inputs to `JsonInput` via `SchemaInvocationInput`.
 */
export type JsonSchemaConstraint = StandardSchemaV1<
  unknown,
  JsonOutput
>;

/**
 * Object-only persisted-schema constraint: input must be a JSON-like object
 * (or void/undefined). Useful for metadata and identity shapes.
 */
export type JsonObjectSchemaConstraint = StandardSchemaV1<
  JsonInputObject | void | undefined,
  unknown
>;
