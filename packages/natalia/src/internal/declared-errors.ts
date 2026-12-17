import type { ZodSchema } from "../types";
import { decodeSchema, encodeSchema, isZodSchema } from "./zod-schema";

export type DeclaredErrorSpec = true | ZodSchema;

export interface DeclaredErrorLike {
  readonly code: string;
  readonly message: string;
  readonly details: unknown;
}

export type SerializedAttemptErrorDetails =
  | undefined
  | {
      readonly ok: true;
      readonly status: "serialized";
      readonly result: unknown;
    }
  | { readonly status: "unspecified" };

export interface ClassifiedAttemptFailure<TErr extends DeclaredErrorLike> {
  readonly declared: TErr | null;
  readonly code: string | null;
  readonly message: string;
  readonly errorType: string | null;
  readonly details: SerializedAttemptErrorDetails;
}

export interface DeclaredErrorRegistry {
  has(code: string): boolean;
  get(code: string): DeclaredErrorSpec | undefined;
  buildFactories<TErr>(
    create: (
      code: string,
      message: string,
      details: unknown,
      opts: unknown,
    ) => TErr,
  ): Record<string, (...args: unknown[]) => TErr>;
  classifyAttemptFailure<TErr extends DeclaredErrorLike>(
    err: unknown,
    isMatch: (value: unknown) => value is TErr,
  ): ClassifiedAttemptFailure<TErr>;
  encodeDetails(code: string, details: unknown): unknown;
}

/** Encode a declared error's decoded details payload into JSON wire form. */
export function encodeDeclaredErrorDetails(
  errorDefs: Readonly<Record<string, unknown>> | undefined,
  code: string,
  details: unknown,
  contextLabel: string,
): unknown {
  const spec = errorDefs?.[code];
  if (!isZodSchema(spec)) return details;
  return encodeSchema(spec, details, `${contextLabel}.errors.${code}`);
}

/** Decode a persisted declared error's JSON wire details back to its decoded type. */
export function decodeDeclaredErrorDetails(
  errorDefs: Readonly<Record<string, unknown>> | undefined,
  code: string,
  rawDetails: unknown,
  contextLabel: string,
): unknown {
  const spec = errorDefs?.[code];
  if (!isZodSchema(spec)) return rawDetails;
  return decodeSchema(spec, rawDetails, `${contextLabel}.errors.${code}`);
}

/**
 * Decode the `result` payload inside a serialized declared error object
 * (`{ code, details: { ok: true, status: "serialized", result } }`) when
 * `code` declares a schema. Returns the original object if unmodified.
 */
export function decodeSerializedErrorRecord<T>(
  record: T,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
  contextLabel: string,
): T {
  if (!errorDefs || !record || typeof record !== "object") return record;
  const err = record as {
    readonly code?: unknown;
    readonly details?: unknown;
  };
  if (typeof err.code !== "string") return record;
  const spec = errorDefs[err.code];
  if (!isZodSchema(spec)) return record;
  const details = err.details as
    | { readonly ok?: unknown; readonly status?: unknown; readonly result?: unknown }
    | undefined;
  if (!details || details.ok !== true || details.status !== "serialized") {
    return record;
  }
  const decoded = decodeSchema(
    spec,
    details.result,
    `${contextLabel}.errors.${err.code}`,
  );
  return {
    ...err,
    details: {
      ...details,
      result: decoded,
    },
  } as T;
}

/**
 * Decode the `result` payload inside a serialized handler attempt error
 * (`{ ok: true, status: "serialized", result }`) when `error.code` declares a
 * schema. Returns a shallow copy if modified.
 */
export function decodeAttemptErrorRow<TRow extends { readonly error?: unknown }>(
  row: TRow,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
  contextLabel: string,
): TRow {
  if (!errorDefs || !row.error || typeof row.error !== "object") return row;
  const decodedError = decodeSerializedErrorRecord(
    row.error,
    errorDefs,
    contextLabel,
  );
  if (decodedError === row.error) return row;
  return {
    ...row,
    error: decodedError,
  };
}

/**
 * Compile a definition's `errors` map into a `Map`-backed registry for building
 * `ctx.errors.<Code>` factories and classifying thrown handler errors.
 */
export function compileDeclaredErrors(
  contextLabel: string,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
): DeclaredErrorRegistry {
  const specs = new Map<string, DeclaredErrorSpec>();
  if (errorDefs) {
    for (const [code, spec] of Object.entries(errorDefs)) {
      if (spec === true || isZodSchema(spec)) {
        specs.set(code, spec);
      }
    }
  }

  return {
    has(code: string): boolean {
      return specs.has(code);
    },

    get(code: string): DeclaredErrorSpec | undefined {
      return specs.get(code);
    },

    encodeDetails(code: string, details: unknown): unknown {
      const spec = specs.get(code);
      if (!spec || spec === true) return undefined;
      return encodeSchema(spec, details, `${contextLabel}.errors.${code}`);
    },

    buildFactories<TErr>(
      create: (
        code: string,
        message: string,
        details: unknown,
        opts: unknown,
      ) => TErr,
    ): Record<string, (...args: unknown[]) => TErr> {
      const factories: Record<string, (...args: unknown[]) => TErr> = {};
      for (const [code, spec] of specs) {
        if (spec === true) {
          factories[code] = (message: unknown, opts: unknown) =>
            create(code, String(message ?? ""), undefined, opts);
        } else {
          factories[code] = (
            message: unknown,
            details: unknown,
            opts: unknown,
          ) => {
            const label = `${contextLabel}.errors.${code}`;
            const encoded = encodeSchema(spec, details, label);
            const decoded = decodeSchema(spec, encoded, label);
            return create(code, String(message ?? ""), decoded, opts);
          };
        }
      }
      return factories;
    },

    classifyAttemptFailure<TErr extends DeclaredErrorLike>(
      err: unknown,
      isMatch: (value: unknown) => value is TErr,
    ): ClassifiedAttemptFailure<TErr> {
      const spec = isMatch(err) ? specs.get(err.code) : undefined;
      const declared = spec !== undefined ? (err as TErr) : null;
      const message = err instanceof Error ? err.message : String(err);

      if (declared && spec !== undefined) {
        return {
          declared,
          code: declared.code,
          message,
          errorType: null,
          details:
            spec === true
              ? undefined
              : {
                  ok: true as const,
                  status: "serialized" as const,
                  result: encodeSchema(
                    spec,
                    declared.details,
                    `${contextLabel}.errors.${declared.code}`,
                  ),
                },
        };
      }

      return {
        declared: null,
        code: null,
        message,
        errorType: err instanceof Error ? err.name : "Error",
        details: { status: "unspecified" as const },
      };
    },
  };
}
