import type { StandardSchemaV1 } from "../types/standard-schema";

export type MaybePromise<T> = T | Promise<T>;

/** Slot map of a definition, or an empty map when the definition declares none. */
export type SlotMap<T> = [T] extends [never] ? Record<never, never> : T;

export type InferIn<S> = S extends StandardSchemaV1
  ? StandardSchemaV1.InferInput<S>
  : unknown;

export type InferOut<S> = S extends StandardSchemaV1
  ? StandardSchemaV1.InferOutput<S>
  : unknown;

/** Standard Schema that accepts any value unchanged (for synthetic definitions). */
export const PASSTHROUGH_SCHEMA: StandardSchemaV1 = {
  "~standard": {
    version: 1,
    vendor: "natalia-testing",
    validate: (value) => ({ value }),
  },
};
