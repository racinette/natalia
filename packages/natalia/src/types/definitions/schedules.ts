import type { StandardSchemaV1 } from "../standard-schema";
import type { JsonObjectSchemaConstraint, JsonSchemaConstraint } from "../json-input";
import type { SchemaInvocationInput } from "../context/entries";
import type { ScheduleTick } from "../context/schedule-logger";
import type { RequiredInvocationField, RetentionValue, WorkflowInvocationOptions } from "./policies";
import type { AnyWorkflowIdentity, TopLevelWorkflowReference } from "./workflow-headers";

/**
 * Upper bound for schedule identity blocks.
 */
export type AnyScheduleIdentity = AnyWorkflowIdentity;

/**
 * Identity block on `defineSchedule` — identical structure to `WorkflowIdentityBlock`.
 */
export type ScheduleIdentityBlock<
  TIdentitySchema extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TParams extends JsonSchemaConstraint = JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
> = {
  readonly schema: TIdentitySchema;
  readonly deriveIdentity?: (input: {
    readonly params: NoInfer<StandardSchemaV1.InferOutput<TParams>>;
    readonly metadata: NoInfer<StandardSchemaV1.InferOutput<TMetadata>>;
  }) => NoInfer<StandardSchemaV1.InferInput<TIdentitySchema>>;
  readonly deriveIdempotencyKey: (
    identity: NoInfer<StandardSchemaV1.InferOutput<TIdentitySchema>>,
  ) => string;
};

type TargetHasDeriveIdentity<W> = W extends {
  readonly identity: { readonly deriveIdentity: (...args: any[]) => any };
}
  ? true
  : false;

type TargetArgsSchema<W> = W extends {
  readonly args: infer A extends StandardSchemaV1<unknown, unknown>;
}
  ? A
  : never;

type TargetMetadataInput<W> = W extends {
  readonly metadata: infer M extends StandardSchemaV1<unknown, unknown>;
}
  ? StandardSchemaV1.InferInput<M>
  : never;

type TargetIdentityInput<W> = W extends {
  readonly identity: { readonly schema: infer S extends JsonObjectSchemaConstraint };
}
  ? StandardSchemaV1.InferInput<S>
  : never;

/**
 * Per-tick workflow start payload returned by `defineSchedule.start(...)`.
 *
 * Mirrors `client.workflows.X.start(args, opts)`: `args`, `metadata`, optional
 * `delay`/`deadline`/`seed`, and explicit `identity` iff the target workflow
 * omits `deriveIdentity`.
 */
export type ScheduleTickStartPayload<W extends TopLevelWorkflowReference> =
  RequiredInvocationField<"args", SchemaInvocationInput<TargetArgsSchema<W>>> &
    WorkflowInvocationOptions<TargetMetadataInput<W>> &
    (TargetHasDeriveIdentity<W> extends true
      ? { readonly identity?: never }
      : { readonly identity: TargetIdentityInput<W> });

/**
 * Schedule definition — created via `defineSchedule()`.
 *
 * Splits schedule behavior (deterministic code functions) from parameterized
 * runtime schedule instances stored in PostgreSQL.
 */
export interface ScheduleDefinition<
  TName extends string = string,
  TWorkflow extends TopLevelWorkflowReference = TopLevelWorkflowReference,
  TParams extends JsonSchemaConstraint = JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TIdentity extends AnyScheduleIdentity = AnyScheduleIdentity,
> {
  readonly name: TName;
  readonly workflow: TWorkflow;
  readonly params: TParams;
  readonly metadata: TMetadata;
  readonly identity: TIdentity;
  readonly expression:
    | string
    | ((input: {
        readonly params: StandardSchemaV1.InferOutput<TParams>;
        readonly metadata: StandardSchemaV1.InferOutput<TMetadata>;
      }) => string);
  readonly timezone?:
    | string
    | ((input: {
        readonly params: StandardSchemaV1.InferOutput<TParams>;
        readonly metadata: StandardSchemaV1.InferOutput<TMetadata>;
      }) => string);
  readonly retention?: RetentionValue;
  readonly start: (input: {
    readonly tick: ScheduleTick;
    readonly params: StandardSchemaV1.InferOutput<TParams>;
    readonly metadata: StandardSchemaV1.InferOutput<TMetadata>;
  }) => ScheduleTickStartPayload<TWorkflow>;
}

export type AnyScheduleDefinition = ScheduleDefinition<
  string,
  any,
  any,
  any,
  AnyScheduleIdentity
>;

export type ScheduleDefinitions = Record<string, AnyScheduleDefinition>;
