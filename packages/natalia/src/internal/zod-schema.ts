import {
  safeDecode,
  safeEncode,
  type $ZodIssue,
  type $ZodType,
  type input as ZodInput,
  type output as ZodOutput,
} from "zod/v4/core";

/**
 * Thrown when encoding a decoded value or decoding a stored value fails its
 * Zod v4 schema validation.
 */
export class SchemaValidationError extends Error {
  readonly issues: ReadonlyArray<$ZodIssue>;
  readonly context: string;

  constructor(context: string, issues: ReadonlyArray<$ZodIssue>) {
    const summary = issues
      .map((issue) => {
        const path = issue.path.map((seg) => String(seg)).join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("; ");
    super(`Schema validation failed for ${context}: ${summary}`);
    this.name = "SchemaValidationError";
    this.context = context;
    this.issues = issues;
  }
}

/** Narrow an unknown value to a Zod v4 schema (`zod` or `zod/mini`). */
export function isZodSchema(value: unknown): value is $ZodType {
  return Boolean(
    value &&
      typeof value === "object" &&
      "_zod" in value &&
      typeof (value as { readonly _zod?: unknown })._zod === "object" &&
      (value as { readonly _zod: unknown })._zod !== null &&
      "def" in (value as { readonly _zod: Record<string, unknown> })._zod,
  );
}

const ALWAYS_FORBIDDEN_SCHEMA_TYPES: Readonly<Record<string, string>> = {
  transform:
    "contains a unidirectional .transform(); use z.codec(wireSchema, decodedSchema, { decode, encode }) for bidirectional persistence",
  nan: "contains z.nan(), which is not JSON-serializable",
  promise: "contains z.promise(), which is not serializable",
  function: "contains z.function(), which is not serializable",
  symbol: "contains z.symbol(), which is not JSON-serializable",
};

const WIRE_FORBIDDEN_SCHEMA_TYPES = new Set<string>([
  "date",
  "bigint",
  "map",
  "set",
  "file",
  "any",
  "unknown",
  "custom",
]);

function walkEncodableSchema(
  schema: $ZodType,
  mode: "wire" | "decoded",
  context: string,
  visitedWire: Set<unknown>,
  visitedDecoded: Set<unknown>,
): void {
  const visited = mode === "wire" ? visitedWire : visitedDecoded;
  if (visited.has(schema)) return;
  visited.add(schema);

  const def = schema._zod.def as Record<string, unknown> & {
    readonly type: string;
  };
  const alwaysForbiddenReason = ALWAYS_FORBIDDEN_SCHEMA_TYPES[def.type];
  if (alwaysForbiddenReason !== undefined) {
    throw new TypeError(`Schema for ${context} ${alwaysForbiddenReason}`);
  }

  if (mode === "wire") {
    if (WIRE_FORBIDDEN_SCHEMA_TYPES.has(def.type)) {
      throw new TypeError(
        `Schema for ${context} uses non-JSON wire type "${def.type}"; wrap it in z.codec(jsonSchema, decodedSchema, { decode, encode })`,
      );
    }
    if (def.coerce === true) {
      throw new TypeError(
        `Schema for ${context} uses z.coerce.${def.type}(), which is not bidirectionally JSON-typed; use z.codec(...) instead`,
      );
    }
    if (def.type === "literal" && Array.isArray(def.values)) {
      for (const lit of def.values) {
        if (typeof lit === "bigint" || typeof lit === "symbol") {
          throw new TypeError(
            `Schema for ${context} uses a non-JSON literal (${typeof lit})`,
          );
        }
      }
    }
  }

  switch (def.type) {
    case "object": {
      const shape = def.shape as Record<string, unknown> | undefined;
      if (shape) {
        for (const [key, field] of Object.entries(shape)) {
          if (isZodSchema(field)) {
            walkEncodableSchema(
              field,
              mode,
              `${context}.${key}`,
              visitedWire,
              visitedDecoded,
            );
          }
        }
      }
      if (isZodSchema(def.catchall)) {
        walkEncodableSchema(
          def.catchall,
          mode,
          `${context}[catchall]`,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    }
    case "array":
      if (isZodSchema(def.element)) {
        walkEncodableSchema(
          def.element,
          mode,
          `${context}[]`,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    case "tuple": {
      const items = def.items as readonly unknown[] | undefined;
      if (items) {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (isZodSchema(item)) {
            walkEncodableSchema(
              item,
              mode,
              `${context}[${i}]`,
              visitedWire,
              visitedDecoded,
            );
          }
        }
      }
      if (isZodSchema(def.rest)) {
        walkEncodableSchema(
          def.rest,
          mode,
          `${context}[...rest]`,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    }
    case "record":
      if (isZodSchema(def.keyType)) {
        walkEncodableSchema(
          def.keyType,
          mode,
          `${context}[key]`,
          visitedWire,
          visitedDecoded,
        );
      }
      if (isZodSchema(def.valueType)) {
        walkEncodableSchema(
          def.valueType,
          mode,
          `${context}[value]`,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    case "map":
      if (isZodSchema(def.keyType)) {
        walkEncodableSchema(
          def.keyType,
          "decoded",
          `${context}[mapKey]`,
          visitedWire,
          visitedDecoded,
        );
      }
      if (isZodSchema(def.valueType)) {
        walkEncodableSchema(
          def.valueType,
          "decoded",
          `${context}[mapValue]`,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    case "set":
      if (isZodSchema(def.valueType)) {
        walkEncodableSchema(
          def.valueType,
          "decoded",
          `${context}[setValue]`,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    case "union": {
      const options = def.options as readonly unknown[] | undefined;
      if (options) {
        for (const opt of options) {
          if (isZodSchema(opt)) {
            walkEncodableSchema(opt, mode, context, visitedWire, visitedDecoded);
          }
        }
      }
      break;
    }
    case "intersection":
      if (isZodSchema(def.left)) {
        walkEncodableSchema(def.left, mode, context, visitedWire, visitedDecoded);
      }
      if (isZodSchema(def.right)) {
        walkEncodableSchema(
          def.right,
          mode,
          context,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    case "optional":
    case "nullable":
    case "nonoptional":
    case "readonly":
    case "default":
    case "prefault":
    case "catch":
      if (isZodSchema(def.innerType)) {
        walkEncodableSchema(
          def.innerType,
          mode,
          context,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    case "lazy": {
      const getter = def.getter;
      if (typeof getter === "function") {
        const inner = (getter as () => unknown)();
        if (isZodSchema(inner)) {
          walkEncodableSchema(
            inner,
            mode,
            context,
            visitedWire,
            visitedDecoded,
          );
        }
      }
      break;
    }
    case "pipe": {
      if (isZodSchema(def.in)) {
        walkEncodableSchema(def.in, mode, context, visitedWire, visitedDecoded);
      }
      if (isZodSchema(def.out)) {
        // Only a bidirectional `z.codec` (`reverseTransform` present) converts
        // between a JSON wire representation and a rich decoded type; a plain
        // `pipe` passes encoded values straight through both sides.
        const outMode =
          typeof def.reverseTransform === "function" ? "decoded" : mode;
        walkEncodableSchema(
          def.out,
          outMode,
          context,
          visitedWire,
          visitedDecoded,
        );
      }
      break;
    }
    default:
      break;
  }
}

/**
 * Eagerly validate at definition time that `schema` is a bidirectional Zod v4
 * schema whose wire/encoded representation is JSON-serializable and free of
 * unidirectional `.transform()` nodes.
 */
export function assertEncodableSchema(
  schema: unknown,
  context: string,
): asserts schema is $ZodType {
  if (!isZodSchema(schema)) {
    throw new TypeError(`${context} must be a Zod v4 schema`);
  }
  walkEncodableSchema(schema, "wire", context, new Set(), new Set());
}

/**
 * Encode a decoded application value (`z.output<S>`) into its validated
 * JSON wire form (`z.input<S>`). Synchronous only.
 */
export function encodeSchema<TSchema extends $ZodType>(
  schema: TSchema,
  value: unknown,
  context: string,
): ZodInput<TSchema> {
  const result = safeEncode(schema, value as ZodOutput<TSchema>);
  if (!result.success) {
    throw new SchemaValidationError(context, result.error.issues);
  }
  return result.data;
}

/**
 * Decode a stored JSON wire value (`z.input<S>`) into its validated
 * application form (`z.output<S>`). Synchronous only.
 */
export function decodeSchema<TSchema extends $ZodType>(
  schema: TSchema,
  value: unknown,
  context: string,
): ZodOutput<TSchema> {
  const result = safeDecode(schema, value as ZodInput<TSchema>);
  if (!result.success) {
    throw new SchemaValidationError(context, result.error.issues);
  }
  return result.data;
}

/**
 * Validate a decoded application value by encoding it to JSON wire form and
 * decoding it back so both the persisted wire representation and normalized
 * decoded value agree across live execution and replay.
 */
export function encodeAndDecodeSchema<TSchema extends $ZodType>(
  schema: TSchema,
  value: unknown,
  context: string,
): {
  readonly encoded: ZodInput<TSchema>;
  readonly decoded: ZodOutput<TSchema>;
} {
  const encoded = encodeSchema(schema, value, context);
  const decoded = decodeSchema(schema, encoded, context);
  return { encoded, decoded };
}
