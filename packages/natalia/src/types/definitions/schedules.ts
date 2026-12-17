import type {
  JsonObjectSchemaConstraint,
  JsonSchemaConstraint,
  SchemaOutput,
  ZodSchema,
} from "../json-input";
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
    readonly params: NoInfer<SchemaOutput<TParams>>;
    readonly metadata: NoInfer<SchemaOutput<TMetadata>>;
  }) => NoInfer<SchemaOutput<TIdentitySchema>>;
  readonly deriveIdempotencyKey: (
    identity: NoInfer<SchemaOutput<TIdentitySchema>>,
  ) => string;
};

type TargetHasDeriveIdentity<W> = W extends {
  readonly identity: { readonly deriveIdentity: (...args: any[]) => any };
}
  ? true
  : false;

type TargetArgsOutput<W> = W extends {
  readonly args: infer A extends ZodSchema<unknown, unknown>;
}
  ? SchemaOutput<A>
  : never;

type TargetMetadataOutput<W> = W extends {
  readonly metadata: infer M extends ZodSchema<unknown, unknown>;
}
  ? SchemaOutput<M>
  : never;

type TargetIdentityOutput<W> = W extends {
  readonly identity: { readonly schema: infer S extends JsonObjectSchemaConstraint };
}
  ? SchemaOutput<S>
  : never;

/**
 * Per-tick workflow start payload returned by `defineSchedule.start(...)`.
 *
 * Mirrors `client.workflows.X.start(args, opts)`: decoded `args`, `metadata`,
 * optional `delay`/`deadline`/`seed`, and explicit decoded `identity` iff the
 * target workflow omits `deriveIdentity`.
 */
export type ScheduleTickStartPayload<W extends TopLevelWorkflowReference> =
  RequiredInvocationField<"args", TargetArgsOutput<W>> &
    WorkflowInvocationOptions<TargetMetadataOutput<W>> &
    (TargetHasDeriveIdentity<W> extends true
      ? { readonly identity?: never }
      : { readonly identity: TargetIdentityOutput<W> });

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
        readonly params: SchemaOutput<TParams>;
        readonly metadata: SchemaOutput<TMetadata>;
      }) => string);
  readonly timezone?:
    | string
    | ((input: {
        readonly params: SchemaOutput<TParams>;
        readonly metadata: SchemaOutput<TMetadata>;
      }) => string);
  readonly retention?: RetentionValue;
  readonly start: (input: {
    readonly tick: ScheduleTick;
    readonly params: SchemaOutput<TParams>;
    readonly metadata: SchemaOutput<TMetadata>;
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
