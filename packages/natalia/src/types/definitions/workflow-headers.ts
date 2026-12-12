import type { StandardSchemaV1 } from "../standard-schema";
import type { JsonObjectSchemaConstraint, JsonSchemaConstraint } from "../json-input";
import type { AttributeDefinitions, ChannelDefinitions, EventDefinitions, StreamDefinitions } from "./primitives";
import type { WorkflowErrorDefinitions } from "./errors";

/**
 * Upper bound for identity blocks on erased workflow references / headers.
 */
export type AnyWorkflowIdentity = {
  readonly schema: JsonObjectSchemaConstraint;
  readonly deriveIdentity?: (...args: any[]) => any;
  readonly deriveIdempotencyKey: (...args: any[]) => string;
};

/**
 * Optional or mandatory workflow identity configuration declared on a workflow
 * header or definition.
 *
 * - When `identity` is present, `deriveIdempotencyKey` maps the decoded identity
 *   to the persisted idempotency key; `deriveIdentity` is optional (when absent,
 *   callers supply `identity` at start).
 * - When `identity` is omitted (`undefined`), the workflow is **child-only**:
 *   it can run as an attached `childWorkflows` dependency, and is rejected at
 *   compile time by `client.workflows`, `externalWorkflows`, and `defineSchedule`.
 */
export type WorkflowIdentityBlock<
  TIdentitySchema extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TArgs extends JsonSchemaConstraint = JsonSchemaConstraint,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
> = {
  readonly schema: TIdentitySchema;
  readonly deriveIdentity?: (input: {
    readonly args: NoInfer<StandardSchemaV1.InferOutput<TArgs>>;
    readonly metadata: NoInfer<StandardSchemaV1.InferOutput<TMetadata>>;
  }) => NoInfer<StandardSchemaV1.InferInput<TIdentitySchema>>;
  readonly deriveIdempotencyKey: (
    identity: NoInfer<StandardSchemaV1.InferOutput<TIdentitySchema>>,
  ) => string;
};

type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * Conditional identity slot: non-optional when `TIdentity` is concretely defined,
 * optional when `TIdentity` includes `undefined`, and optional `undefined` when
 * child-only so `TopLevelWorkflowReference` / `TopLevelWorkflowHeader` reject
 * child-only workflows structurally while `AnyWorkflowReference` / `WorkflowDefinitions`
 * accept both.
 */
export type WorkflowIdentityField<
  TIdentity extends AnyWorkflowIdentity | undefined,
> = IsAny<TIdentity> extends true
  ? { readonly identity?: AnyWorkflowIdentity | undefined }
  : [TIdentity] extends [undefined]
    ? { readonly identity?: undefined }
    : undefined extends TIdentity
      ? { readonly identity?: TIdentity }
      : { readonly identity: TIdentity };

/**
 * Locked workflow contract slice shared by graph references and full headers.
 */
export type WorkflowContractCore<
  TName extends string = string,
  TArgs extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TResult extends JsonSchemaConstraint = JsonSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  TIdentity extends AnyWorkflowIdentity | undefined = AnyWorkflowIdentity | undefined,
> = {
  readonly name: TName;
  readonly args: TArgs;
  readonly metadata: TMetadata;
  readonly result: TResult;
  readonly errors?: TErrors;
} & WorkflowIdentityField<TIdentity>;

/**
 * Graph-safe workflow reference for `childWorkflows` / `externalWorkflows` maps
 * before `.extend()` adds streams and other interface fields.
 *
 * Created by `defineWorkflowHeader()`.
 */
export type WorkflowReference<
  TName extends string = string,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TArgs extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TResult extends JsonSchemaConstraint = JsonSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  TIdentity extends AnyWorkflowIdentity | undefined = AnyWorkflowIdentity | undefined,
> = WorkflowContractCore<
  TName,
  TArgs,
  TMetadata,
  TResult,
  TErrors,
  TIdentity
> & {
  readonly channels?: TChannels;
};

/**
 * Full public workflow contract for clients and operator surfaces.
 *
 * Satisfied by `WorkflowInterface` and `WorkflowDefinition`. Excludes
 * implementation details (`execute`, runnable step bodies, …).
 */
export type WorkflowHeader<
  TName extends string = string,
  TChannels extends ChannelDefinitions = Record<string, never>,
  TStreams extends StreamDefinitions = Record<string, never>,
  TEvents extends EventDefinitions = Record<string, never>,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TArgs extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TMetadata extends JsonObjectSchemaConstraint = JsonObjectSchemaConstraint,
  TResult extends JsonSchemaConstraint = JsonSchemaConstraint,
  TErrors extends WorkflowErrorDefinitions = Record<string, never>,
  TIdentity extends AnyWorkflowIdentity | undefined = AnyWorkflowIdentity | undefined,
> = WorkflowContractCore<
  TName,
  TArgs,
  TMetadata,
  TResult,
  TErrors,
  TIdentity
> & {
  readonly channels?: TChannels;
  readonly streams?: TStreams;
  readonly events?: TEvents;
  readonly attributes?: TAttributes;
};

/**
 * Any graph-safe workflow reference shape (includes child-only workflows).
 */
export type AnyWorkflowReference = WorkflowReference<
  string,
  ChannelDefinitions,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  JsonSchemaConstraint,
  WorkflowErrorDefinitions,
  AnyWorkflowIdentity | undefined
>;

/**
 * Graph-safe workflow reference that declares an `identity` block (required for
 * `externalWorkflows` and `defineSchedule`).
 */
export type TopLevelWorkflowReference = WorkflowReference<
  string,
  ChannelDefinitions,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  JsonSchemaConstraint,
  WorkflowErrorDefinitions,
  AnyWorkflowIdentity
>;

/**
 * Map of workflow references for attached `childWorkflows` (accepts child-only
 * and top-level workflows).
 */
export type WorkflowDefinitions = Record<string, AnyWorkflowReference>;

/**
 * Map of top-level workflow references for `externalWorkflows` (rejects
 * identity-less child-only workflows).
 */
export type TopLevelWorkflowDefinitions = Record<string, TopLevelWorkflowReference>;

/**
 * Any full public workflow contract shape (includes child-only workflows).
 */
export type AnyWorkflowHeader = WorkflowHeader<
  string,
  ChannelDefinitions,
  StreamDefinitions,
  EventDefinitions,
  AttributeDefinitions,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  JsonSchemaConstraint,
  WorkflowErrorDefinitions,
  AnyWorkflowIdentity | undefined
>;

/**
 * Top-level public workflow contract requiring an `identity` block (required
 * for `client.workflows` and `WorkflowEngine`).
 */
export type TopLevelWorkflowHeader = WorkflowHeader<
  string,
  ChannelDefinitions,
  StreamDefinitions,
  EventDefinitions,
  AttributeDefinitions,
  JsonSchemaConstraint,
  JsonObjectSchemaConstraint,
  JsonSchemaConstraint,
  WorkflowErrorDefinitions,
  AnyWorkflowIdentity
>;
