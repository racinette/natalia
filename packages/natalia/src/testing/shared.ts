import { z } from "zod";
import type { SchemaInput, SchemaOutput, ZodSchema } from "../types/json-input";

export type MaybePromise<T> = T | Promise<T>;

/** Slot map of a definition, or an empty map when the definition declares none. */
export type SlotMap<T> = [T] extends [never] ? Record<never, never> : T;

export type InferIn<S> = S extends ZodSchema<unknown, unknown>
  ? SchemaInput<S>
  : unknown;

export type InferOut<S> = S extends ZodSchema<unknown, unknown>
  ? SchemaOutput<S>
  : unknown;

/** Permissive Zod schema that accepts any value unchanged (for synthetic definitions). */
export const PASSTHROUGH_SCHEMA: ZodSchema = z.any();
