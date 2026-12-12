import type { JsonSchemaConstraint } from "../json-input";
import type { StandardSchemaV1 } from "../standard-schema";
import type { ErrorDefinitions } from "./errors";
import type { RetentionValue } from "./policies";

/**
 * Compensation payload schema and optional handler error codes for a
 * compensable request (`compensation` on `defineRequest`).
 */
export type RequestCompensationConfig<
  TResultSchema extends JsonSchemaConstraint,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
> = {
  readonly result: TResultSchema;
  readonly errors?: TCompensationErrors;
};

export type RequestCompensationDefinition<
  TResultSchema extends JsonSchemaConstraint,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
> = RequestCompensationConfig<TResultSchema, TCompensationErrors>;

/**
 * Request definition — created via `defineRequest()`.
 *
 * Data-only: handlers register on `client.requests.<definitionName>`.
 * Workflow code supplies the payload and per-call options (priority,
 * observation timeout) at the accessor.
 */
type IsAny<T> = 0 extends 1 & T ? true : false;

export type RequestDefinition<
  TName extends string = string,
  TPayloadSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TResponseSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TErrors extends ErrorDefinitions = Record<string, never>,
  TCompensation extends RequestCompensationConfig<any, any> | undefined = undefined,
> = {
  readonly name: TName;
  /** Payload schema for observable, serializable request input. */
  readonly payload: TPayloadSchema;
  /** Response schema for encoding/decoding resolved request data. */
  readonly response: TResponseSchema;
  /** Optional declared forward-handler error codes (`true` or schema per code). */
  readonly errors?: TErrors;
  /** Archive retention in seconds for terminal (`resolved` / `cancelled`) invocations, or `null` to keep forever. */
  readonly retention?: RetentionValue;
} & (IsAny<TCompensation> extends true
  ? {
      readonly compensation?: RequestCompensationConfig<any, any> | undefined;
    }
  : [TCompensation] extends [undefined]
    ? { readonly compensation?: undefined }
    : undefined extends TCompensation
      ? { readonly compensation?: TCompensation }
      : {
          readonly compensation: TCompensation;
        });

export type NonCompensableRequestDefinition = RequestDefinition<
  string,
  any,
  any,
  Record<string, never>,
  undefined
>;

export type RequestDefinitions = Record<
  string,
  RequestDefinition<
    string,
    JsonSchemaConstraint,
    JsonSchemaConstraint,
    ErrorDefinitions,
    RequestCompensationConfig<any, any> | undefined
  >
>;

export type NonCompensableRequestDefinitions = Record<
  string,
  NonCompensableRequestDefinition
>;

export type InferRequestCompensationResult<TComp> =
  TComp extends RequestCompensationConfig<infer TResultSchema, any>
    ? TResultSchema extends StandardSchemaV1<unknown, unknown>
      ? StandardSchemaV1.InferOutput<TResultSchema>
      : never
    : never;
