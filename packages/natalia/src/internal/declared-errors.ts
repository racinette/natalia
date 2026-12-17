import type { StandardSchemaV1 } from "../types/standard-schema";
import { validateStandardSchemaSync } from "./standard-schema";

export type DeclaredErrorSpec = true | StandardSchemaV1;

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
}

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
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
      if (spec === true || isStandardSchema(spec)) {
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
            const validated = validateStandardSchemaSync(
              spec,
              details,
              `${contextLabel}.errors.${code}`,
            );
            return create(code, String(message ?? ""), validated, opts);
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

      if (declared) {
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
                  result: declared.details,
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
