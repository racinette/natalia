import type {
  $ZodType,
  input as ZodInput,
  output as ZodOutput,
} from "zod/v4/core";

/**
 * JSON-like wire value allowed for persisted schemas.
 *
 * Includes `undefined` so optional/absent keys and `z.undefined()` schemas can
 * be modeled at the wire-input level where needed.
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
 * Top-level JSON object wire shape.
 */
export type JsonInputObject = {
  readonly [key: string]: JsonInput;
};

/**
 * Any Zod v4 schema (`zod` or `zod/mini`).
 */
export type ZodSchema<
  TOutput = unknown,
  TInput = unknown,
> = $ZodType<TOutput, TInput>;

/** Wire / encoded JSON type of a Zod v4 schema (`z.input<S>`). */
export type SchemaInput<TSchema extends $ZodType> = ZodInput<TSchema>;

/** Decoded application type of a Zod v4 schema (`z.output<S>`). */
export type SchemaOutput<TSchema extends $ZodType> = ZodOutput<TSchema>;

/**
 * Generic persisted-schema constraint.
 *
 * The wire/encoded side (`Input`) must be JSON-serializable (`JsonInput | void`),
 * while the decoded `Output` may be any TypeScript type (e.g., `Date`, `bigint`,
 * `Map`, `Set`, or domain classes via `z.codec(...)`).
 */
export type JsonSchemaConstraint = $ZodType<unknown, JsonInput | void>;

/**
 * Object-only persisted-schema constraint: wire/encoded input must be a
 * JSON-like object (or `void` / `undefined`). Used for metadata and identity
 * shapes.
 */
export type JsonObjectSchemaConstraint = $ZodType<
  unknown,
  JsonInputObject | void | undefined
>;
