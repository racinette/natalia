import type { StandardSchemaV1 } from "../types/standard-schema";
import { findNul } from "./storable";

/**
 * Thrown when input or stored data fails a definition's Standard Schema validation.
 */
export class SchemaValidationError extends Error {
  readonly issues: ReadonlyArray<StandardSchemaV1.Issue>;
  readonly context: string;

  constructor(
    context: string,
    issues: ReadonlyArray<StandardSchemaV1.Issue>,
  ) {
    const summary = issues
      .map((issue) => {
        const path = issue.path
          ?.map((seg) =>
            typeof seg === "object" && seg !== null && "key" in seg
              ? String(seg.key)
              : String(seg),
          )
          .join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("; ");
    super(`Schema validation failed for ${context}: ${summary}`);
    this.name = "SchemaValidationError";
    this.context = context;
    this.issues = issues;
  }
}

/** Storage cannot hold U+0000, so a value containing it fails validation. */
function rejectNul(value: unknown, context: string): void {
  const path = findNul(value);
  if (path !== null) {
    throw new SchemaValidationError(context, [
      { message: "contains U+0000 (NUL), which storage cannot hold", path },
    ]);
  }
}

/**
 * Validate a value against a Standard Schema v1 contract (supporting both
 * synchronous and asynchronous validators).
 */
export async function validateStandardSchema<TSchema extends StandardSchemaV1>(
  schema: TSchema,
  value: unknown,
  context: string,
): Promise<StandardSchemaV1.InferOutput<TSchema>> {
  rejectNul(value, context);
  const result = await schema["~standard"].validate(value);
  if (result.issues) {
    throw new SchemaValidationError(context, result.issues);
  }
  return result.value as StandardSchemaV1.InferOutput<TSchema>;
}

/**
 * Synchronous Standard Schema validation (for synchronous `.get(identity)` grounding).
 * Throws if the validator returns a Promise or reports validation issues.
 */
export function validateStandardSchemaSync<TSchema extends StandardSchemaV1>(
  schema: TSchema,
  value: unknown,
  context: string,
): StandardSchemaV1.InferOutput<TSchema> {
  rejectNul(value, context);
  const maybePromise = schema["~standard"].validate(value);
  if (maybePromise instanceof Promise) {
    throw new TypeError(
      `Asynchronous Standard Schema validators are not supported in synchronous ${context}`,
    );
  }
  if (maybePromise.issues) {
    throw new SchemaValidationError(context, maybePromise.issues);
  }
  return maybePromise.value as StandardSchemaV1.InferOutput<TSchema>;
}
