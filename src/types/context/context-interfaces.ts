import type { HasDefaultTtl } from "../helpers";
import type { JsonSchemaConstraint } from "../json-input";
import type { StandardSchemaV1 } from "../standard-schema";
import type { ErrorDefinitions } from "../definitions/errors";
import type {
  PatchAccessor,
  AttributeDefinitions,
  ChannelDefinitions,
  EventDefinitions,
  PatchDefinitions,
  StreamDefinitions,
} from "../definitions/primitives";
import type {
  QueueDefinition,
  QueueDefinitions,
  TopicDefinition,
  TopicDefinitions,
} from "../definitions/messaging";
import type { RequestDefinition, RequestDefinitions } from "../definitions/requests";
import type { RngAccessors, RngDefinitions } from "../definitions/rng";
import type { ScheduleDefinitions } from "../definitions/schedules";
import type {
  CompensationInfo,
  StepDefinition,
  StepDefinitions,
} from "../definitions/steps";
import type {
  TopLevelWorkflowDefinitions,
  WorkflowDefinitions,
} from "../definitions/workflow-headers";
import type { ExplicitError } from "../results";
import type {
  ChildWorkflowUnifiedAccessor,
  ExternalWorkflowAccessor,
  QueueAccessor,
  RequestAccessor,
  ScheduleInBodyAccessor,
  TopicAccessor,
} from "./call-builders";
import type {
  BlockingResult,
  CompensationResolver,
  ExecutionResolver,
} from "./deterministic-handles";
import type {
  AwaitableEntry,
  JoinOptions,
  JoinResult,
  JoinTimeoutResult,
  SchemaInvocationInput,
  StepAccessor,
} from "./entries";
import type {
  ChannelHandle,
  EventAccessor,
  StreamAccessor,
  AttributeAccessor,
} from "./io-accessors";
import type { SelectInputValidation, Selector } from "./selection";
import type { TicksHandle, TicksOptions, WorkflowLogger } from "./schedule-logger";
import type { AppendScopeName, ScopeNameArg, ScopePath } from "./scope-path";
import type {
  FirstResult,
  KeyedSuccess,
  NoEntryCompleted,
  QuorumNotMet,
  ScopeEntryValidation,
  ScopeHandles,
  ScopeSuccessResults,
  SomeEntriesFailed,
} from "./scope-results";

export type ErrorFactories<TErrors extends ErrorDefinitions> = {
  [K in keyof TErrors & string]: TErrors[K] extends true
    ? (message: string) => ExplicitError<K, undefined>
    : TErrors[K] extends StandardSchemaV1<unknown, unknown>
      ? (
          message: string,
          details: SchemaInvocationInput<TErrors[K]>,
        ) => ExplicitError<K, StandardSchemaV1.InferOutput<TErrors[K]>>
      : never;
};

// =============================================================================
// BASE CONTEXT (shared between WorkflowContext and CompensationContext)
// =============================================================================

export interface BaseContext<
  TChannels extends ChannelDefinitions,
  TStreams extends StreamDefinitions,
  TEvents extends EventDefinitions,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TAttributes extends AttributeDefinitions = Record<string, never>,
> {
  /** Unique internal workflow instance identifier (not the idempotency key). */
  readonly workflowId: string;

  /** Replay-aware logger */
  readonly logger: WorkflowLogger;

  readonly channels: {
    [K in keyof TChannels]: ChannelHandle<
      StandardSchemaV1.InferOutput<TChannels[K]>
    >;
  };

  readonly streams: {
    [K in keyof TStreams]: StreamAccessor<
      StandardSchemaV1.InferInput<TStreams[K]>
    >;
  };

  readonly events: {
    [K in keyof TEvents]: EventAccessor;
  };

  readonly attributes: {
    [K in keyof TAttributes]: AttributeAccessor<
      StandardSchemaV1.InferInput<TAttributes[K]>
    >;
  };

  /**
   * Synchronous boolean patch flags (buffered marker write on first read).
   */
  readonly patches: {
    [K in keyof TPatches]: PatchAccessor;
  };

  sleep(seconds: number): BlockingResult<void>;

  sleepUntil(target: Date | number): BlockingResult<void>;

  readonly rng: RngAccessors<TRng>;

  readonly timestamp: number;
  readonly date: Date;
}

// =============================================================================
// COMPENSATION CONTEXT
// =============================================================================

export interface CompensationContext<
  TChannels extends ChannelDefinitions,
  TStreams extends StreamDefinitions,
  TEvents extends EventDefinitions,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepDefinitions = Record<string, never>,
  TRequests extends RequestDefinitions = Record<string, never>,
  TQueues extends QueueDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TScopePath extends ScopePath = [],
  TArgsSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TForwardResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
>
  extends
    BaseContext<TChannels, TStreams, TEvents, TPatches, TRng, TAttributes>,
    CompensationResolver {
  /** Original forward step args (decoded). */
  readonly args: StandardSchemaV1.InferOutput<TArgsSchema>;
  /** Forward step settlement snapshot. */
  readonly info: CompensationInfo<
    StandardSchemaV1.InferOutput<TForwardResultSchema>
  >;

  readonly steps: {
    [K in keyof TSteps]: TSteps[K] extends StepDefinition<
      any,
      infer TArgs,
      infer TResultSchema,
      any
    >
      ? StepAccessor<TArgs, StandardSchemaV1.InferOutput<TResultSchema>>
      : never;
  };

  readonly requests: {
    [K in keyof TRequests]: TRequests[K] extends RequestDefinition<
      any,
      infer TPayload,
      infer TResponseSchema,
      any,
      any
    >
      ? RequestAccessor<TPayload, StandardSchemaV1.InferOutput<TResponseSchema>>
      : never;
  };

  readonly queues: {
    [K in keyof TQueues]: TQueues[K] extends QueueDefinition<
      any,
      infer TMessageSchema,
      any,
      any
    >
      ? HasDefaultTtl<TQueues[K]> extends true
        ? QueueAccessor<TMessageSchema, true>
        : QueueAccessor<TMessageSchema, false>
      : never;
  };

  readonly topics: {
    [K in keyof TTopics]: TTopics[K] extends TopicDefinition<
      any,
      infer TRecordSchema,
      infer TMetadataSchema
    >
      ? TopicAccessor<TRecordSchema, TMetadataSchema>
      : never;
  };

  readonly schedules: {
    [K in keyof TSchedules]: [TSchedules[K]] extends [never]
      ? never
      : ScheduleInBodyAccessor<TSchedules[K]>;
  };

  readonly childWorkflows: {
    [K in keyof TChildren]: ChildWorkflowUnifiedAccessor<TChildren[K]>;
  };

  readonly externalWorkflows: {
    [K in keyof TExternalWorkflows]: ExternalWorkflowAccessor<
      TExternalWorkflows[K]
    >;
  };

  join<H extends AwaitableEntry<any>>(handle: H): Promise<JoinResult<H>>;
  join<H extends AwaitableEntry<any>>(
    handle: H,
    opts: JoinOptions,
  ): Promise<JoinResult<H> | JoinTimeoutResult>;

  scope<Name extends string, E, R>(
    name: ScopeNameArg<TScopePath, Name>,
    entries: E,
    callback: (
      ctx: CompensationConcurrencyContext<
        TChannels,
        TStreams,
        TEvents,
        TAttributes,
        TSteps,
        TRequests,
        TQueues,
        TTopics,
        TChildren,
        TExternalWorkflows,
        TPatches,
        TRng,
        AppendScopeName<TScopePath, Name>,
        TArgsSchema,
        TForwardResultSchema,
        TSchedules
      >,
      handles: ScopeHandles<E>,
    ) => Promise<R>,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<R>;

  all<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<
    | { ok: true; result: ScopeSuccessResults<E> }
    | { ok: false; error: SomeEntriesFailed<E> }
  >;

  first<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<
    | { ok: true; result: FirstResult<E> }
    | { ok: false; error: NoEntryCompleted<E> }
  >;

  atLeast<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    count: number,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<
    | { ok: true; result: KeyedSuccess<E>[] }
    | { ok: false; error: QuorumNotMet<E> }
  >;

  atMost<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    count: number,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<KeyedSuccess<E>[]>;

  some<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<KeyedSuccess<E>[]>;

  /**
   * Multiplex over channel receives, streaming channels, and dispatched entries.
   */
  select<E>(
    handles: E,
    ..._check: SelectInputValidation<E>
  ): Selector<E>;
}

// =============================================================================
// WORKFLOW CONTEXT
// =============================================================================

export interface WorkflowContext<
  TChannels extends ChannelDefinitions,
  TStreams extends StreamDefinitions,
  TEvents extends EventDefinitions,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepDefinitions = Record<string, never>,
  TRequests extends RequestDefinitions = Record<string, never>,
  TQueues extends QueueDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TScopePath extends ScopePath = [],
  TErrors extends ErrorDefinitions = Record<string, never>,
  TArgsSchema extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
>
  extends
    BaseContext<TChannels, TStreams, TEvents, TPatches, TRng, TAttributes>,
    ExecutionResolver {
  /** Decoded workflow args (from the workflow's declared `args` schema). */
  readonly args: StandardSchemaV1.InferOutput<TArgsSchema>;

  readonly steps: {
    [K in keyof TSteps]: TSteps[K] extends StepDefinition<
      any,
      infer TArgs,
      infer TResultSchema,
      any
    >
      ? StepAccessor<TArgs, StandardSchemaV1.InferOutput<TResultSchema>>
      : never;
  };

  readonly requests: {
    [K in keyof TRequests]: TRequests[K] extends RequestDefinition<
      any,
      infer TPayload,
      infer TResponseSchema,
      any,
      any
    >
      ? RequestAccessor<TPayload, StandardSchemaV1.InferOutput<TResponseSchema>>
      : never;
  };

  readonly queues: {
    [K in keyof TQueues]: TQueues[K] extends QueueDefinition<
      any,
      infer TMessageSchema,
      any,
      any
    >
      ? HasDefaultTtl<TQueues[K]> extends true
        ? QueueAccessor<TMessageSchema, true>
        : QueueAccessor<TMessageSchema, false>
      : never;
  };

  readonly topics: {
    [K in keyof TTopics]: TTopics[K] extends TopicDefinition<
      any,
      infer TRecordSchema,
      infer TMetadataSchema
    >
      ? TopicAccessor<TRecordSchema, TMetadataSchema>
      : never;
  };

  readonly schedules: {
    [K in keyof TSchedules]: [TSchedules[K]] extends [never]
      ? never
      : ScheduleInBodyAccessor<TSchedules[K]>;
  };

  readonly childWorkflows: {
    [K in keyof TChildren]: ChildWorkflowUnifiedAccessor<TChildren[K]>;
  };

  readonly externalWorkflows: {
    [K in keyof TExternalWorkflows]: ExternalWorkflowAccessor<
      TExternalWorkflows[K]
    >;
  };

  readonly errors: ErrorFactories<TErrors>;

  join<H extends AwaitableEntry<any>>(handle: H): Promise<JoinResult<H>>;
  join<H extends AwaitableEntry<any>>(
    handle: H,
    opts: JoinOptions,
  ): Promise<JoinResult<H> | JoinTimeoutResult>;

  /**
   * Create a bounded cron-like tick iterator inside the workflow body.
   * Each awaited tick appends to replay history; use `ctx.schedules` for
   * detached recurring workflow schedules.
   */
  ticks(expression: string, options?: TicksOptions): TicksHandle;

  scope<Name extends string, E, R>(
    name: ScopeNameArg<TScopePath, Name>,
    entries: E,
    callback: (
      ctx: WorkflowConcurrencyContext<
        TChannels,
        TStreams,
        TEvents,
        TAttributes,
        TSteps,
        TRequests,
        TQueues,
        TTopics,
        TChildren,
        TExternalWorkflows,
        TPatches,
        TRng,
        AppendScopeName<TScopePath, Name>,
        TErrors,
        TArgsSchema,
        TSchedules
      >,
      handles: ScopeHandles<E>,
    ) => Promise<R>,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<R>;

  all<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<
    | { ok: true; result: ScopeSuccessResults<E> }
    | { ok: false; error: SomeEntriesFailed<E> }
  >;

  first<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<
    | { ok: true; result: FirstResult<E> }
    | { ok: false; error: NoEntryCompleted<E> }
  >;

  atLeast<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    count: number,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<
    | { ok: true; result: KeyedSuccess<E>[] }
    | { ok: false; error: QuorumNotMet<E> }
  >;

  atMost<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    count: number,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<KeyedSuccess<E>[]>;

  some<Name extends string, E>(
    name: ScopeNameArg<TScopePath, Name>,
    entries: E,
    ..._check: ScopeEntryValidation<E>
  ): AwaitableEntry<KeyedSuccess<E>[]>;

  /**
   * Multiplex over channel receives, streaming channels, and dispatched entries.
   */
  select<E>(
    handles: E,
    ..._check: SelectInputValidation<E>
  ): Selector<E>;
}

/**
 * Scope-local context — {@link WorkflowContext} minus `ticks`.
 */
export type WorkflowConcurrencyContext<
  TChannels extends ChannelDefinitions,
  TStreams extends StreamDefinitions,
  TEvents extends EventDefinitions,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepDefinitions = Record<string, never>,
  TRequests extends RequestDefinitions = Record<string, never>,
  TQueues extends QueueDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TScopePath extends ScopePath = [],
  TErrors extends ErrorDefinitions = Record<string, never>,
  TArgsSchema extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
> = Omit<
  WorkflowContext<
    TChannels,
    TStreams,
    TEvents,
    TAttributes,
    TSteps,
    TRequests,
    TQueues,
    TTopics,
    TChildren,
    TExternalWorkflows,
    TPatches,
    TRng,
    TScopePath,
    TErrors,
    TArgsSchema,
    TSchedules
  >,
  "ticks"
>;

/**
 * Workflow context for the `execute` callback — root scope path (`[]`), includes `ticks`.
 */
export type WorkflowExecuteContext<
  TChannels extends ChannelDefinitions,
  TStreams extends StreamDefinitions,
  TEvents extends EventDefinitions,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepDefinitions = Record<string, never>,
  TRequests extends RequestDefinitions = Record<string, never>,
  TQueues extends QueueDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TErrors extends ErrorDefinitions = Record<string, never>,
  TArgsSchema extends JsonSchemaConstraint = StandardSchemaV1<void, void>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
> = WorkflowContext<
  TChannels,
  TStreams,
  TEvents,
  TAttributes,
  TSteps,
  TRequests,
  TQueues,
  TTopics,
  TChildren,
  TExternalWorkflows,
  TPatches,
  TRng,
  [],
  TErrors,
  TArgsSchema,
  TSchedules
>;

// =============================================================================
// COMPENSATION CONCURRENCY CONTEXT
// =============================================================================

export type CompensationConcurrencyContext<
  TChannels extends ChannelDefinitions,
  TStreams extends StreamDefinitions,
  TEvents extends EventDefinitions,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepDefinitions = Record<string, never>,
  TRequests extends RequestDefinitions = Record<string, never>,
  TQueues extends QueueDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TScopePath extends ScopePath = [],
  TArgsSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TForwardResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
> = CompensationContext<
  TChannels,
  TStreams,
  TEvents,
  TAttributes,
  TSteps,
  TRequests,
  TQueues,
  TTopics,
  TChildren,
  TExternalWorkflows,
  TPatches,
  TRng,
  TScopePath,
  TArgsSchema,
  TForwardResultSchema,
  TSchedules
>;

export type StepCompensationUndoContext<
  TChannels extends ChannelDefinitions,
  TStreams extends StreamDefinitions,
  TEvents extends EventDefinitions,
  TAttributes extends AttributeDefinitions = Record<string, never>,
  TSteps extends StepDefinitions = Record<string, never>,
  TRequests extends RequestDefinitions = Record<string, never>,
  TQueues extends QueueDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TChildren extends WorkflowDefinitions = Record<string, never>,
  TExternalWorkflows extends TopLevelWorkflowDefinitions = Record<string, never>,
  TPatches extends PatchDefinitions = Record<string, never>,
  TRng extends RngDefinitions = Record<string, never>,
  TArgsSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TForwardResultSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
> = CompensationContext<
  TChannels,
  TStreams,
  TEvents,
  TAttributes,
  TSteps,
  TRequests,
  TQueues,
  TTopics,
  TChildren,
  TExternalWorkflows,
  TPatches,
  TRng,
  [],
  TArgsSchema,
  TForwardResultSchema,
  TSchedules
>;
