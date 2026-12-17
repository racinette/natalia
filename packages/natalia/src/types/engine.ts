import type { NoDefinitionExtension } from "./definitions/type-augmentation";
import type { SchemaOutput } from "./json-input";
import type { WorkflowInvocationOptions } from "./definitions/policies";
import type {
  AnyWorkflowHeader,
  TopLevelWorkflowHeader,
} from "./definitions/workflow-headers";
import type {
  AnyWorkflowDefinition,
  TopLevelWorkflowDefinition,
} from "./definitions/workflow-definition";
import type { ScheduleDefinitions } from "./definitions/schedules";
import type {
  WorkflowWhereTemplate,
  WorkflowRow,
  WorkflowId,
} from "./schema";
import type {
  ErrorValue,
  ExternalWaitOptions,
  WorkflowOperatorActions,
  WorkflowResult,
  WorkflowWaitResult,
} from "./results";
import type {
  InferSessionRaw,
  OperatorSession,
  SessionOrigin,
  StorageDriver,
} from "./session";
import type { TopicDefinitions } from "./definitions/messaging";
import type {
  FetchableHandle,
  QueryableNamespace,
} from "./introspection";
import type {
  HasDeriveIdentity,
  HasWorkflowAttributes,
  InferRequestCompensationDef,
  InferRequestCompensationErrors,
  InferWorkflowArgs,
  InferWorkflowArgsInput,
  InferWorkflowAttributes,
  InferWorkflowChannels,
  InferWorkflowChildren,
  InferWorkflowErrors,
  InferWorkflowEvents,
  InferWorkflowExternal,
  InferWorkflowIdentityOutput,
  InferWorkflowMetadata,
  InferWorkflowMetadataInput,
  InferWorkflowRequests,
  InferWorkflowResult,
  InferWorkflowResultInput,
  InferWorkflowSteps,
  InferWorkflowStreams,
} from "./helpers";
import type { IsHeaderAuthoringKind } from "./definitions/authoring-kind";
import type {
  AttachedChildWorkflowNamespaceExternal,
  AttributeReaderAccessorExternal,
  ChannelAccessorExternal,
  ClientMode,
  CompensationBlockNamespaceExternal,
  EventAccessorExternal,
  ExtendPublicContract,
  HaltsNamespaceExternal,
  RequestCompensationNamespaceExternal,
  StreamReaderAccessorExternal,
} from "./external-handles";
import type {
  IsAny,
  RequestCompensationResultForNamespace,
  RequestCompensationResultInputForNamespace,
  RequestPayloadForCompensationNamespace,
  RequestPayloadInputForCompensationNamespace,
  StepArgsForCompensationNamespace,
  StepArgsInputForCompensationNamespace,
  StepCompensationResultForNamespace,
  StepCompensationResultInputForNamespace,
  WorkflowClientCompensationsTree,
  WorkflowClientQueueNamespaces,
  WorkflowClientRequestNamespaces,
  WorkflowClientScheduleNamespaces,
  WorkflowClientTopicNamespaces,
} from "./client-namespaces";

export type {
  AttachedChildWorkflowExternalHandle,
  AttachedChildWorkflowNamespaceExternal,
  AttributeReaderAccessorExternal,
  ChannelAccessorExternal,
  ClientMode,
  CompensationBlockNamespaceExternal,
  CompensationBlockPrimitivePlane,
  CompensationBlockUniqueHandleExternal,
  CompensationHandleChildWorkflows,
  DeadLetterHandleExternal,
  DeadLetterNamespaceExternal,
  DeadLetterPurgeOutcome,
  DeadLetterRetryOptions,
  DeadLetterRetryOutcome,
  EventAccessorExternal,
  GroundedScheduleHandleExternal,
  HaltsNamespaceExternal,
  QueueNamespaceExternal,
  RequestCompensationEscalateToManualOutcome,
  RequestCompensationNamespaceExternal,
  RequestCompensationResultFromBlock,
  RequestCompensationUniqueHandleExternal,
  RequestEscalateToManualOutcome,
  RequestHandleExternal,
  RequestNamespaceExternal,
  RequestResolveOutcome,
  ScheduleClientAccessor,
  ScheduleCreateResult,
  ScheduleDeleteOutcome,
  ScheduleHandleExternal,
  SchedulePauseOutcome,
  ScheduleResumeOutcome,
  StreamReaderAccessorExternal,
  TopicConsumerDeleteOutcome,
  TopicConsumerHandleExternal,
  TopicConsumerSkipOutcome,
  TopicConsumersNamespaceExternal,
  TopicNamespaceExternal,
} from "./external-handles";
export type { WorkflowClientCompensationsTree } from "./client-namespaces";

// =============================================================================
// PER-WORKFLOW INTROSPECTION NAMESPACES
// =============================================================================

type WorkflowHandleLooseChildWorkflows<TMode extends ClientMode> = Record<
  string,
  AttachedChildWorkflowNamespaceExternal<AnyWorkflowHeader, TMode>
>;

type WorkflowHandleLooseCompensations<TMode extends ClientMode> = Record<
  string,
  CompensationBlockNamespaceExternal<unknown, unknown, unknown, TMode>
>;

type WorkflowHandleLooseRequestCompensations = Record<
  string,
  RequestCompensationNamespaceExternal
>;

type CompensableStepKeys<TSteps extends Record<string, unknown>> = {
  [K in keyof TSteps & string]: TSteps[K] extends { compensation: unknown }
    ? K
    : never;
}[keyof TSteps & string];

type WorkflowHandleCompensationNamespaces<
  TSteps extends Record<string, unknown>,
  TMode extends ClientMode,
> = {
  [K in CompensableStepKeys<TSteps>]: CompensationBlockNamespaceExternal<
    TSteps[K],
    StepArgsForCompensationNamespace<TSteps[K]>,
    StepCompensationResultForNamespace<TSteps[K]>,
    TMode,
    StepArgsInputForCompensationNamespace<TSteps[K]>,
    StepCompensationResultInputForNamespace<TSteps[K]>
  >;
};

type CompensableRequestKeys<TRequests extends Record<string, unknown>> = {
  [K in keyof TRequests & string]: InferRequestCompensationDef<
    TRequests[K]
  > extends undefined
    ? never
    : K;
}[keyof TRequests & string];

type WorkflowHandleRequestCompensationNamespaces<
  TRequests extends Record<string, unknown>,
> = {
  [K in CompensableRequestKeys<TRequests>]: RequestCompensationNamespaceExternal<
    RequestPayloadForCompensationNamespace<TRequests[K]>,
    RequestCompensationResultForNamespace<TRequests[K]>,
    InferRequestCompensationErrors<TRequests[K]>,
    RequestPayloadInputForCompensationNamespace<TRequests[K]>,
    RequestCompensationResultInputForNamespace<TRequests[K]>
  >;
};

type WorkflowHandleChildWorkflowNamespaces<
  TChildren extends Record<string, unknown>,
  TMode extends ClientMode,
> = {
  [K in keyof TChildren & string]: AttachedChildWorkflowNamespaceExternal<
    TChildren[K] extends AnyWorkflowHeader ? TChildren[K] : AnyWorkflowHeader,
    TMode
  >;
};

type WorkflowHandleCompensations<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode,
> = InferWorkflowSteps<W> extends infer TSteps
  ? [TSteps] extends [never]
    ? WorkflowHandleLooseCompensations<TMode>
    : IsAny<TSteps> extends true
      ? WorkflowHandleLooseCompensations<TMode>
      : TSteps extends Record<string, unknown>
        ? WorkflowHandleCompensationNamespaces<TSteps, TMode>
        : WorkflowHandleLooseCompensations<TMode>
  : WorkflowHandleLooseCompensations<TMode>;

type WorkflowHandleRequestCompensations<W extends AnyWorkflowHeader> =
  InferWorkflowRequests<W> extends infer TRequests
    ? [TRequests] extends [never]
      ? WorkflowHandleLooseRequestCompensations
      : IsAny<TRequests> extends true
        ? WorkflowHandleLooseRequestCompensations
        : TRequests extends Record<string, unknown>
          ? WorkflowHandleRequestCompensationNamespaces<TRequests>
          : WorkflowHandleLooseRequestCompensations
    : WorkflowHandleLooseRequestCompensations;

type WorkflowHandleCompensationsTree<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode,
> = {
  readonly steps: WorkflowHandleCompensations<W, TMode>;
  readonly requests: WorkflowHandleRequestCompensations<W>;
};

type WorkflowHandleChildWorkflows<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode,
> = InferWorkflowChildren<W> extends infer TChildren
  ? [TChildren] extends [never]
    ? WorkflowHandleLooseChildWorkflows<TMode>
    : IsAny<TChildren> extends true
      ? WorkflowHandleLooseChildWorkflows<TMode>
      : TChildren extends Record<string, unknown>
        ? WorkflowHandleChildWorkflowNamespaces<TChildren, TMode>
        : WorkflowHandleLooseChildWorkflows<TMode>
  : WorkflowHandleLooseChildWorkflows<TMode>;

/**
 * Per-caller lineage query namespace for independent external workflows started
 * via `ctx.externalWorkflows.<slot>.start(...)`.
 */
export type ExternalWorkflowLineageNamespaceExternal<
  W extends TopLevelWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = Omit<
  QueryableNamespace<
    WorkflowHandleExternal<W, TMode>,
    WorkflowWhereTemplate<
      InferWorkflowArgsInput<W>,
      InferWorkflowResultInput<W>,
      InferWorkflowMetadataInput<W>
    >,
    WorkflowRow<
      InferWorkflowArgs<W>,
      InferWorkflowResult<W>,
      InferWorkflowMetadata<W>
    >,
    never
  >,
  "get"
> & {
  /** A handle by the target's decoded identity. No I/O, so it has no `id`. */
  get(identity: InferWorkflowIdentityOutput<W>): GroundedWorkflowHandleExternal<W, TMode>;
};

type WorkflowHandleExternalNamespaces<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode,
> = InferWorkflowExternal<W> extends infer TExternalWorkflows
  ? [TExternalWorkflows] extends [never]
    ? Record<
        string,
        ExternalWorkflowLineageNamespaceExternal<TopLevelWorkflowHeader, TMode>
      >
    : IsAny<TExternalWorkflows> extends true
      ? Record<
          string,
          ExternalWorkflowLineageNamespaceExternal<TopLevelWorkflowHeader, TMode>
        >
      : TExternalWorkflows extends Record<string, unknown>
        ? {
            [K in keyof TExternalWorkflows & string]: ExternalWorkflowLineageNamespaceExternal<
              TExternalWorkflows[K] extends TopLevelWorkflowHeader
                ? TExternalWorkflows[K]
                : TopLevelWorkflowHeader,
              TMode
            >;
          }
        : Record<
            string,
            ExternalWorkflowLineageNamespaceExternal<TopLevelWorkflowHeader, TMode>
          >
  : Record<
      string,
      ExternalWorkflowLineageNamespaceExternal<TopLevelWorkflowHeader, TMode>
    >;

// =============================================================================
// WORKFLOW HANDLE — globally addressable workflows.
// =============================================================================

interface WorkflowHandleExternalCore<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> extends FetchableHandle<
      WorkflowRow<
        InferWorkflowArgs<W>,
        InferWorkflowResult<W>,
        InferWorkflowMetadata<W>
      >
    >,
    WorkflowOperatorActions {
  readonly idempotencyKey: string;

  // Primitive plane.
  readonly attributes: HasWorkflowAttributes<W> extends true
    ? {
        [K in keyof InferWorkflowAttributes<W>]: AttributeReaderAccessorExternal<
          SchemaOutput<InferWorkflowAttributes<W>[K]>,
          TMode
        >;
      }
    : Record<never, never>;
  readonly streams: {
    [K in keyof InferWorkflowStreams<W>]: StreamReaderAccessorExternal<
      SchemaOutput<InferWorkflowStreams<W>[K]>,
      TMode
    >;
  };
  readonly events: {
    [K in keyof InferWorkflowEvents<W>]: EventAccessorExternal<TMode>;
  };
  readonly channels: {
    [K in keyof InferWorkflowChannels<W>]: ChannelAccessorExternal<
      SchemaOutput<InferWorkflowChannels<W>[K]>
    >;
  };

  // Halts.
  readonly halts: HaltsNamespaceExternal;

  // Per-parent introspection namespaces.
  readonly childWorkflows: WorkflowHandleChildWorkflows<W, TMode>;
  readonly externalWorkflows: WorkflowHandleExternalNamespaces<W, TMode>;
  readonly compensations: WorkflowHandleCompensationsTree<W, TMode>;
}

type WorkflowHandleExternalWait<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode,
> = TMode extends "unbound"
  ? {
      /**
       * Wait for the workflow to reach a terminal state. Resolves to
       * `WorkflowWaitResult` (including `{ ok: false, status: "not_found" }`
       * when no row exists for a grounded handle). Omitted on session-bound handles.
       */
      wait(
        options?: ExternalWaitOptions,
      ): Promise<
        WorkflowWaitResult<
          InferWorkflowResult<W>,
          ErrorValue<InferWorkflowErrors<W>>
        >
      >;
    }
  : NoDefinitionExtension;

type WorkflowHandleExternalBase<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = WorkflowHandleExternalCore<W, TMode> & WorkflowHandleExternalWait<W, TMode>;

type HeaderOnlyExtendForWorkflowHandle<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = IsHeaderAuthoringKind<W> extends true
  ? {
      extend<const TW extends AnyWorkflowHeader>(
        contract: TW & ExtendPublicContract<W, TW>,
      ): WorkflowHandleExternal<TW, TMode>;
    }
  : NoDefinitionExtension;

/**
 * A workflow handle built from an identity by `get`: it addresses the
 * workflow by idempotency key without reading it, so it carries no `id`
 * (`fetchRow` returns it).
 */
export type GroundedWorkflowHandleExternal<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = WorkflowHandleExternalBase<W, TMode> &
  HeaderOnlyExtendForWorkflowHandle<W, TMode>;

/** A workflow handle from `start` or `find`, which know the workflow's id. */
export type WorkflowHandleExternal<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = GroundedWorkflowHandleExternal<W, TMode> & { readonly id: WorkflowId };

// =============================================================================
// START WORKFLOW OPTIONS & RESULT
// =============================================================================

export type IdentityStartField<W extends AnyWorkflowHeader> =
  HasDeriveIdentity<W> extends true
    ? { readonly identity?: never }
    : { readonly identity: InferWorkflowIdentityOutput<W> };

/**
 * Options bag for `client.workflows.<def>.start(args, opts)` (and `s.workflows.<def>.start`).
 */
export type WorkflowStartOptions<W extends AnyWorkflowHeader> =
  WorkflowInvocationOptions<InferWorkflowMetadata<W>> &
    IdentityStartField<W>;

/**
 * Options bag for `client.workflows.<def>.execute(args, opts)`.
 */
export type WorkflowExecuteOptions<W extends AnyWorkflowHeader> =
  WorkflowStartOptions<W> & ExternalWaitOptions;

/**
 * Result of `client.workflows.<def>.start(args, opts)` — `{ handle, created }`.
 * `created` is `true` when a new instance row was inserted, `false` when the
 * call idempotently attached to an existing live or retained instance.
 */
export interface WorkflowStartResult<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> {
  readonly handle: WorkflowHandleExternal<W, TMode>;
  readonly created: boolean;
}

export type WorkflowGetArgs<W extends AnyWorkflowHeader> = [
  identity: InferWorkflowIdentityOutput<W>,
];

// =============================================================================
// CLIENT-LEVEL WORKFLOW ACCESSOR
// =============================================================================

export interface WorkflowClientAccessorBase<
  W extends TopLevelWorkflowHeader,
  TMode extends ClientMode = "unbound",
> extends Omit<
    QueryableNamespace<
      WorkflowHandleExternal<W, TMode>,
      WorkflowWhereTemplate<
        InferWorkflowArgsInput<W>,
        InferWorkflowResultInput<W>,
        InferWorkflowMetadataInput<W>
      >,
      WorkflowRow<
        InferWorkflowArgs<W>,
        InferWorkflowResult<W>,
        InferWorkflowMetadata<W>
      >,
      never
    >,
    "get"
  > {
  /**
   * Start a new instance of this workflow (or idempotently attach to an
   * existing live/archived row sharing the derived idempotency key).
   */
  start(
    args: InferWorkflowArgs<W>,
    options: WorkflowStartOptions<W>,
  ): Promise<WorkflowStartResult<W, TMode>>;

  /**
   * Construct a handle to an existing workflow instance by its decoded identity
   * (schema output). Synchronous; no I/O, so the handle has no `id`.
   */
  get(...lookup: WorkflowGetArgs<W>): GroundedWorkflowHandleExternal<W, TMode>;
}

export type WorkflowClientAccessor<
  W extends TopLevelWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = WorkflowClientAccessorBase<W, TMode> &
  (TMode extends "unbound"
    ? {
        /**
         * Start (or attach) and wait for the workflow's terminal outcome.
         * Watch IO — omitted on session-bound clients.
         */
        execute(
          args: InferWorkflowArgs<W>,
          options: WorkflowExecuteOptions<W>,
        ): Promise<
          WorkflowResult<
            InferWorkflowResult<W>,
            ErrorValue<InferWorkflowErrors<W>>
          >
        >;
      }
    : NoDefinitionExtension);

// =============================================================================
// WORKFLOW CLIENT & SESSION-BOUND CLIENT SURFACE
// =============================================================================

export interface WorkflowClientOptions<
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> {
  readonly schedules?: TSchedules;
  readonly topics?: TTopics;
}

export interface WorkflowClientSurface<
  TWfs extends Record<string, TopLevelWorkflowHeader> = Record<string, never>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TMode extends ClientMode = "unbound",
> {
  readonly workflows: {
    [K in keyof TWfs]: WorkflowClientAccessor<TWfs[K], TMode>;
  };
  readonly requests: WorkflowClientRequestNamespaces<TWfs, TMode>;
  readonly queues: WorkflowClientQueueNamespaces<TWfs, TMode>;
  readonly topics: WorkflowClientTopicNamespaces<TWfs, TTopics, TMode>;
  readonly schedules: WorkflowClientScheduleNamespaces<TWfs, TSchedules>;
  readonly compensations: WorkflowClientCompensationsTree<TWfs, TMode>;
}

export type SessionBoundClient<
  TWfs extends Record<string, TopLevelWorkflowHeader> = Record<string, never>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> = WorkflowClientSurface<TWfs, TSchedules, TTopics, "session">;

export type BoundOperatorSession<
  TRaw,
  TOrigin extends SessionOrigin = SessionOrigin,
  TWfs extends Record<string, TopLevelWorkflowHeader> = Record<string, never>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> = OperatorSession<TRaw, TOrigin> &
  SessionBoundClient<TWfs, TSchedules, TTopics>;

/**
 * Client-facing workflow API surface shared by dedicated clients and the engine.
 */
export interface WorkflowClient<
  TWfs extends Record<string, TopLevelWorkflowHeader> = Record<string, never>,
  TDriver extends StorageDriver<any> = StorageDriver<any>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
  TTopics extends TopicDefinitions = Record<string, never>,
> extends WorkflowClientSurface<TWfs, TSchedules, TTopics, "unbound"> {
  readonly driver: TDriver;

  session<R>(
    fn: (
      session: BoundOperatorSession<
        InferSessionRaw<TDriver>,
        "engine",
        TWfs,
        TSchedules,
        TTopics
      >,
    ) => Promise<R>,
  ): Promise<R>;

  adoptSession(
    raw: InferSessionRaw<TDriver>,
  ): BoundOperatorSession<
    InferSessionRaw<TDriver>,
    "adopted",
    TWfs,
    TSchedules,
    TTopics
  >;
}

/**
 * Workflow accessor specialization used by the executable engine.
 * Restricts registrations to full top-level workflow definitions.
 */
export type EngineWorkflowAccessor<
  W extends TopLevelWorkflowDefinition,
  TMode extends ClientMode = "unbound",
> = WorkflowClientAccessor<W, TMode>;

/** @deprecated Internal alias preserved for type compatibility where AnyWorkflowDefinition is referenced. */
export type AnyEngineWorkflowDefinition = AnyWorkflowDefinition;
