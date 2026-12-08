import type { StandardSchemaV1 } from "../standard-schema";
import type {
  HasDeriveIdentity,
  HasScheduleDeriveIdentity,
  InferScheduleIdentityInput,
  InferScheduleIdentityOutput,
  InferScheduleMetadataInput,
  InferScheduleParamsSchema,
  InferWorkflowChannels,
  InferWorkflowErrors,
  InferWorkflowIdentityInput,
  InferWorkflowIdentityOutput,
  InferWorkflowMetadataInput,
  InferWorkflowResult,
} from "../helpers";
import type { ChannelDefinitions } from "../definitions/primitives";
import type {
  DeadlineOptions,
  RequiredInvocationField,
  TimeBoundary,
} from "../definitions/policies";
import type { AnyScheduleDefinition } from "../definitions/schedules";
import type { TopicDefinition } from "../definitions/messaging";
import type {
  AnyWorkflowReference,
  TopLevelWorkflowReference,
} from "../definitions/workflow-headers";
import type { ErrorValue } from "../results";
import type {
  RequestEntry,
  SchemaInvocationInput,
  TimeoutResult,
  WorkflowEntry,
} from "./entries";

declare const nataliaAttachedChildWorkflowEntryBrand: unique symbol;

// =============================================================================
// SHARED CHANNEL SEND SURFACE
// =============================================================================

export interface ChannelSendSurface<
  TChannels extends ChannelDefinitions = Record<string, never>,
> {
  readonly channels: {
    [K in keyof TChannels]: {
      send(data: StandardSchemaV1.InferInput<TChannels[K]>): void;
    };
  };
}

/**
 * A limited handle to an independent (root) workflow instance.
 *
 * Returned by `ctx.externalWorkflows.<name>.get(...)` and `.start(...)`.
 * Send-only: `channels.<name>.send(...)` plus the workflow's `idempotencyKey`.
 */
export interface ExternalWorkflowHandle<
  TChannels extends ChannelDefinitions = Record<string, never>,
> extends ChannelSendSurface<TChannels> {
  readonly idempotencyKey: string;
}

// =============================================================================
// CHILD WORKFLOW ACCESSORS
// =============================================================================

/**
 * Child start options without an execution deadline.
 */
export type AttachedChildWorkflowStartOptions<W extends AnyWorkflowReference> =
  RequiredInvocationField<"metadata", InferWorkflowMetadataInput<W>> & {
    readonly seed?: string;
    readonly delay?: TimeBoundary;
    readonly deadline?: undefined;
  };

/**
 * Child start options with an execution deadline (`deadline: TimeBoundary`).
 */
export type ChildStartOptionsWithDeadline<W extends AnyWorkflowReference> =
  RequiredInvocationField<"metadata", InferWorkflowMetadataInput<W>> & {
    readonly seed?: string;
    readonly delay?: TimeBoundary;
    readonly deadline: TimeBoundary;
  };

/**
 * Combined start options for attached child workflow calls (body and compensation).
 */
export type ChildStartOptions<W extends AnyWorkflowReference> =
  RequiredInvocationField<"metadata", InferWorkflowMetadataInput<W>> & {
    readonly seed?: string;
  } & DeadlineOptions;

/**
 * Result type for an attached child workflow entry awaited inside the parent
 * body or compensation `undo`.
 */
export type AttachedChildWorkflowResult<T, TError = unknown> =
  | { ok: true; result: T }
  | { ok: false; status: "failed"; error: TError };

/**
 * The unstarted child workflow entry returned by
 * `ctx.childWorkflows.<name>(args, opts)`.
 */
export interface AttachedChildWorkflowEntry<
  W extends AnyWorkflowReference,
  TAwaited,
> extends WorkflowEntry<TAwaited> {
  readonly [nataliaAttachedChildWorkflowEntryBrand]?: InferWorkflowChannels<W>;
}

/**
 * Handle for an attached child passed as a scope entry.
 */
export type AttachedChildWorkflowScopeHandle<
  W extends AnyWorkflowReference,
  TAwaited,
> = AttachedChildWorkflowEntry<W, TAwaited> &
  ChannelSendSurface<InferWorkflowChannels<W>>;

type AttachedChildWorkflowAwaited<W extends AnyWorkflowReference> =
  AttachedChildWorkflowResult<
    InferWorkflowResult<W>,
    ErrorValue<InferWorkflowErrors<W>>
  >;

type AttachedChildWorkflowTimedAwaited<W extends AnyWorkflowReference> =
  | AttachedChildWorkflowAwaited<W>
  | { ok: false; status: "timeout" };

interface ChildWorkflowUnifiedAccessorFn<
  W extends AnyWorkflowReference,
  TArgsSchema extends StandardSchemaV1<unknown, unknown>,
> {
  (
    args: SchemaInvocationInput<TArgsSchema>,
    opts: AttachedChildWorkflowStartOptions<W>,
  ): AttachedChildWorkflowEntry<W, AttachedChildWorkflowAwaited<W>>;

  (
    args: SchemaInvocationInput<TArgsSchema>,
    opts: ChildStartOptionsWithDeadline<W>,
  ): AttachedChildWorkflowEntry<W, AttachedChildWorkflowTimedAwaited<W>>;

  (
    args: SchemaInvocationInput<TArgsSchema>,
    opts: ChildStartOptions<W>,
  ): AttachedChildWorkflowEntry<W, AttachedChildWorkflowAwaited<W>>;
}

/**
 * Unified child workflow accessor on `ctx.childWorkflows.<name>` in both
 * `WorkflowContext` and `CompensationContext`.
 */
export type ChildWorkflowUnifiedAccessor<W extends AnyWorkflowReference> =
  ChildWorkflowUnifiedAccessorFn<W, W["args"]>;

// =============================================================================
// REQUEST ACCESSOR
// =============================================================================

/**
 * Request call options without an observation timeout (`priority` only; higher = more urgent, default `0`).
 */
export interface RequestPriorityCallOptions {
  readonly priority?: number;
  readonly timeout?: undefined;
}

/**
 * Request call options with an observation timeout (`TimeBoundary`).
 */
export interface RequestTimeoutCallOptions {
  readonly priority?: number;
  readonly timeout: TimeBoundary;
}

/**
 * Combined call options for `ctx.requests.<name>`.
 */
export type RequestCallOptions =
  | RequestPriorityCallOptions
  | RequestTimeoutCallOptions;

export interface RequestAccessor<
  TPayloadSchema extends StandardSchemaV1,
  TResponse,
> {
  (payload: SchemaInvocationInput<TPayloadSchema>): RequestEntry<TResponse>;
  (
    payload: SchemaInvocationInput<TPayloadSchema>,
    opts: RequestPriorityCallOptions,
  ): RequestEntry<TResponse>;
  (
    payload: SchemaInvocationInput<TPayloadSchema>,
    opts: RequestTimeoutCallOptions,
  ): RequestEntry<TimeoutResult<TResponse>>;
}

// =============================================================================
// QUEUE ACCESSOR
// =============================================================================

import type {
  QueueEnqueueOptions,
  QueueEnqueueOptionsWithRequiredTtl,
} from "../definitions/messaging";

export interface QueueAccessor<
  TMessageSchema extends StandardSchemaV1,
  THasDefaultTtl extends boolean = false,
> {
  enqueue(
    message: SchemaInvocationInput<TMessageSchema>,
    ...args: THasDefaultTtl extends true
      ? [opts?: QueueEnqueueOptions]
      : [opts: QueueEnqueueOptionsWithRequiredTtl]
  ): void;
}

// =============================================================================
// TOPIC ACCESSOR
// =============================================================================

export interface TopicAccessor<
  TRecordSchema extends StandardSchemaV1,
  TMetadataSchema extends StandardSchemaV1 | undefined = undefined,
> {
  publish(
    record: SchemaInvocationInput<TRecordSchema>,
    ...args: TMetadataSchema extends StandardSchemaV1
      ? [opts: { metadata: SchemaInvocationInput<TMetadataSchema> }]
      : []
  ): void;
}

export type InferTopicPublishAccessor<T> = T extends TopicDefinition<
  string,
  infer TRecord,
  infer TMeta
>
  ? TopicAccessor<TRecord, TMeta>
  : never;

// =============================================================================
// EXTERNAL WORKFLOW ACCESSOR
// =============================================================================

export type ExternalWorkflowStartOptions<W extends TopLevelWorkflowReference> =
  RequiredInvocationField<"metadata", InferWorkflowMetadataInput<W>> & {
    readonly seed?: string;
  } & DeadlineOptions &
    (HasDeriveIdentity<W> extends true
      ? { readonly identity?: never }
      : { readonly identity: InferWorkflowIdentityInput<W> });

interface ExternalWorkflowAccessorFn<
  W extends TopLevelWorkflowReference,
  TArgsSchema extends StandardSchemaV1<unknown, unknown>,
> {
  get(
    identity: InferWorkflowIdentityOutput<W>,
  ): ExternalWorkflowHandle<InferWorkflowChannels<W>>;

  start(
    args: SchemaInvocationInput<TArgsSchema>,
    opts: ExternalWorkflowStartOptions<W>,
  ): ExternalWorkflowHandle<InferWorkflowChannels<W>>;
}

export type ExternalWorkflowAccessor<W extends TopLevelWorkflowReference> =
  ExternalWorkflowAccessorFn<W, W["args"]>;

// =============================================================================
// IN-BODY SCHEDULE ACCESSOR (`ctx.schedules.<slot>`)
// =============================================================================

/**
 * Synchronous buffered handle to a detached schedule instance from inside a
 * workflow or compensation body.
 */
export interface InBodyScheduleHandle {
  readonly idempotencyKey: string;
  pause(): void;
  resume(): void;
  delete(): void;
}

export type ScheduleCreateOptions<S extends AnyScheduleDefinition> =
  RequiredInvocationField<"metadata", InferScheduleMetadataInput<S>> &
    (HasScheduleDeriveIdentity<S> extends true
      ? { readonly identity?: never }
      : { readonly identity: InferScheduleIdentityInput<S> });

export interface ScheduleInBodyAccessor<S extends AnyScheduleDefinition> {
  create(
    params: SchemaInvocationInput<InferScheduleParamsSchema<S>>,
    opts: ScheduleCreateOptions<S>,
  ): InBodyScheduleHandle;

  get(identity: InferScheduleIdentityOutput<S>): InBodyScheduleHandle;
}
