import type { NoDefinitionExtension } from "./definitions/type-augmentation";
import type { ErrorDefinitions } from "./definitions/errors";
import type { JsonSchemaConstraint } from "./json-input";
import type { StandardSchemaV1 } from "./standard-schema";
import type {
  TimeBoundary,
  WorkflowInvocationOptions,
} from "./definitions/policies";
import type {
  AnyWorkflowHeader,
  TopLevelWorkflowHeader,
} from "./definitions/workflow-headers";
import type {
  AnyWorkflowDefinition,
  TopLevelWorkflowDefinition,
} from "./definitions/workflow-definition";
import type {
  AnyScheduleDefinition,
  ScheduleDefinition,
  ScheduleDefinitions,
} from "./definitions/schedules";
import type {
  AttachedChildWorkflowId,
  CompensationBlockRow,
  CompensationBlockWhereTemplate,
  DeadLetterId,
  DeadLetterRow,
  DeadLetterWhereTemplate,
  RequestId,
  RequestRow,
  RequestWhereTemplate,
  RequestCompensationInstanceId,
  RequestCompensationRow,
  RequestCompensationWhereTemplate,
  ScheduleId,
  ScheduleRow,
  ScheduleWhereTemplate,
  TopicConsumerRow,
  TopicConsumerWhereTemplate,
  WorkflowWhereTemplate,
  WorkflowRow,
  WorkflowId,
} from "./schema";
import type {
  ChannelSendResult,
  CompensationBlockOperatorActions,
  CompensationId,
  ErrorValue,
  AttributeGetNowaitResult,
  AttributeGetResult,
  EventCheckResult,
  EventWaitResult,
  ExternalWaitOptions,
  HaltRecord,
  HaltWhereTemplate,
  RequestCompensationTerminalStatus,
  StreamReadNowaitResult,
  StreamReadResult,
  WorkflowOperatorActions,
  WorkflowResult,
  WorkflowWaitResult,
  QueueHandlerAttempt,
  QueueHandlerAttemptWhereTemplate,
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate,
  TopicConsumerAttempt,
  SkipOutcome,
  RequestManualEscalationInput,
} from "./results";
import type {
  InferSessionRaw,
  OperatorSession,
  SessionOrigin,
  StorageDriver,
} from "./session";
import type {
  QueueDefinition,
  QueueDefinitions,
  QueueHandlerRegistrationOptions,
  TopicDefinition,
  TopicDefinitions,
} from "./definitions/messaging";
import type {
  QueueHandlerContext,
  RequestHandlerContext,
  RequestHandlerRegistrationOptions,
  RequestTerminalStatus,
  TopicBatchConsumerContext,
  TopicBatchConsumerRegistrationOptions,
  TopicConsumerContext,
  TopicConsumerRegistrationOptions,
  Unsubscribe,
} from "./definitions/handlers";
import type {
  FetchableHandle,
  HaltHandle,
  OperatorAttemptsNamespaceExternal,
  QueryableNamespace,
} from "./introspection";
import type {
  HasDeriveIdentity,
  HasStepCompensationAttributes,
  HasStepCompensationChannels,
  HasStepCompensationChildren,
  HasStepCompensationEvents,
  HasStepCompensationStreams,
  HasWorkflowAttributes,
  InferQueueErrors,
  InferRequestCompensationDef,
  InferRequestCompensationErrors,
  InferRequestErrors,
  InferScheduleIdentityOutput,
  InferScheduleMetadata,
  InferScheduleParams,
  InferScheduleParamsSchema,
  InferStepCompensationAttributes,
  InferStepCompensationChannels,
  InferStepCompensationChildren,
  InferStepCompensationEvents,
  InferStepCompensationStreams,
  InferWorkflowArgs,
  InferWorkflowArgsSchema,
  InferWorkflowAttributes,
  InferWorkflowChannels,
  InferWorkflowChildren,
  InferWorkflowErrors,
  InferWorkflowEvents,
  InferWorkflowExternal,
  InferWorkflowIdentityInput,
  InferWorkflowIdentityOutput,
  InferWorkflowMetadata,
  InferWorkflowMetadataInput,
  InferWorkflowQueues,
  InferWorkflowRequests,
  InferWorkflowResult,
  InferWorkflowSchedules,
  InferWorkflowSteps,
  InferWorkflowStreams,
  InferWorkflowTopics,
} from "./helpers";
import type { StepDefinition } from "./definitions/steps";
import type {
  RequestCompensationConfig,
  RequestDefinition,
  RequestDefinitions,
} from "./definitions/requests";
import type { IsHeaderAuthoringKind } from "./definitions/authoring-kind";
import type { SchemaInvocationInput } from "./context/entries";
import type { ScheduleCreateOptions } from "./context/call-builders";

// =============================================================================
// CLIENT MODE — unbound (`client.*`) vs session-bound (`s.*`)
//
// Long-poll watch methods (`execute`, `wait`, `streams.X.read`,
// `events.X.wait`, `attributes.X.get`) and worker registrations
// (`registerHandler`, `registerConsumer`, `registerBatchConsumer`) exist only
// in `"unbound"` mode and are statically omitted on session-bound `s.*` handles.
// =============================================================================

export type ClientMode = "unbound" | "session";

// =============================================================================
// PRIMITIVE PLANE — channel/stream/event/attribute accessors at client level.
// =============================================================================

/**
 * Channel accessor at client / session level.
 * `T` is `StandardSchemaV1.InferInput<Schema>` (wire input).
 */
export interface ChannelAccessorExternal<T> {
  send(data: T): Promise<ChannelSendResult>;
}

/**
 * Event accessor at client / session level.
 */
export type EventAccessorExternal<TMode extends ClientMode = "unbound"> = {
  isSet(): Promise<EventCheckResult>;
} & (TMode extends "unbound"
  ? {
      wait(options?: ExternalWaitOptions): Promise<EventWaitResult>;
    }
  : NoDefinitionExtension);

/**
 * External stream reader on a workflow or compensation block handle.
 */
export type StreamReaderAccessorExternal<
  T,
  TMode extends ClientMode = "unbound",
> = {
  /**
   * Non-blocking snapshot read at `offset`.
   * Resolves `"not_set"` when the instance is active and `offset` has not been
   * written yet, `"never"` when terminal past `offset`, or `"not_found"` when
   * no instance row exists.
   */
  readNowait(offset: number): Promise<StreamReadNowaitResult<T>>;
} & (TMode extends "unbound"
  ? {
      /**
       * Long-poll watch read at `offset` until committed or terminal (`"never"`).
       * Omitted on session-bound handles.
       */
      read(
        offset: number,
        options?: ExternalWaitOptions,
      ): Promise<StreamReadResult<T>>;
    }
  : NoDefinitionExtension);

/**
 * External attribute reader on a workflow or compensation block handle.
 */
export type AttributeReaderAccessorExternal<
  T,
  TMode extends ClientMode = "unbound",
> = {
  /** Non-blocking snapshot read of the current value. */
  getNowait(): Promise<AttributeGetNowaitResult<T>>;
} & (TMode extends "unbound"
  ? {
      /**
       * Long-poll for a value newer than `afterVersion`, or the current value
       * when omitted. Omitted on session-bound handles.
       */
      get(
        options?: ExternalWaitOptions & { afterVersion?: number },
      ): Promise<AttributeGetResult<T>>;
    }
  : NoDefinitionExtension);

// =============================================================================
// HALTS NAMESPACE — read-only halt observation on workflow & compensation handles.
// =============================================================================

export type HaltsNamespaceExternal = QueryableNamespace<
  HaltHandle,
  HaltWhereTemplate,
  HaltRecord,
  number
>;

// =============================================================================
// COMPENSATION BLOCK INSTANCE HANDLE
// =============================================================================

/**
 * Per-instance primitive plane on a compensation block handle — keyed by the
 * compensable step's `compensation` declaration.
 */
export type CompensationBlockPrimitivePlane<
  TStep,
  TMode extends ClientMode = "unbound",
> = {
  readonly attributes: HasStepCompensationAttributes<TStep> extends true
    ? {
        [K in keyof InferStepCompensationAttributes<TStep>]: AttributeReaderAccessorExternal<
          StandardSchemaV1.InferOutput<
            InferStepCompensationAttributes<TStep>[K]
          >,
          TMode
        >;
      }
    : Record<never, never>;
  readonly events: HasStepCompensationEvents<TStep> extends true
    ? {
        [K in keyof InferStepCompensationEvents<TStep>]: EventAccessorExternal<TMode>;
      }
    : Record<never, never>;
  readonly channels: HasStepCompensationChannels<TStep> extends true
    ? {
        [K in keyof InferStepCompensationChannels<TStep>]: ChannelAccessorExternal<
          StandardSchemaV1.InferInput<
            InferStepCompensationChannels<TStep>[K]
          >
        >;
      }
    : Record<never, never>;
  readonly streams: HasStepCompensationStreams<TStep> extends true
    ? {
        [K in keyof InferStepCompensationStreams<TStep>]: StreamReaderAccessorExternal<
          StandardSchemaV1.InferOutput<
            InferStepCompensationStreams<TStep>[K]
          >,
          TMode
        >;
      }
    : Record<never, never>;
};

export type CompensationHandleChildWorkflows<
  TStep,
  TMode extends ClientMode = "unbound",
> = HasStepCompensationChildren<TStep> extends true
  ? {
      [K in keyof InferStepCompensationChildren<TStep> & string]: AttachedChildWorkflowNamespaceExternal<
        InferStepCompensationChildren<TStep>[K] extends AnyWorkflowHeader
          ? InferStepCompensationChildren<TStep>[K]
          : AnyWorkflowHeader,
        TMode
      >;
    }
  : Record<never, never>;

/**
 * Operator-facing handle for a step compensation block instance row.
 */
export interface CompensationBlockUniqueHandleExternal<
  TStep,
  TArgs = unknown,
  TResult = unknown,
  TMode extends ClientMode = "unbound",
> extends FetchableHandle<CompensationBlockRow<TStep, TArgs, TResult>>,
    CompensationBlockOperatorActions<TResult>,
    CompensationBlockPrimitivePlane<TStep, TMode> {
  readonly id: CompensationId<TStep>;
  readonly halts: HaltsNamespaceExternal;
  readonly childWorkflows: CompensationHandleChildWorkflows<TStep, TMode>;
}

/**
 * Per-parent or global compensation block instance namespace.
 */
export type CompensationBlockNamespaceExternal<
  TStep,
  TArgs = unknown,
  TResult = unknown,
  TMode extends ClientMode = "unbound",
> = QueryableNamespace<
  CompensationBlockUniqueHandleExternal<TStep, TArgs, TResult, TMode>,
  CompensationBlockWhereTemplate<TStep, TArgs, TResult>,
  CompensationBlockRow<TStep, TArgs, TResult>,
  CompensationId<TStep>
>;

// =============================================================================
// REQUEST COMPENSATION INSTANCE HANDLE
// =============================================================================

export type RequestCompensationEscalateToManualOutcome =
  | { readonly status: "manual" }
  | {
      readonly status: "already_terminal";
      readonly current: RequestCompensationTerminalStatus;
    }
  | { readonly status: "not_found" };

export interface RequestCompensationUniqueHandleExternal<
  TPayload = unknown,
  TCompResult = unknown,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
> extends FetchableHandle<RequestCompensationRow<TPayload, TCompResult>> {
  readonly id: RequestCompensationInstanceId;

  readonly attempts: OperatorAttemptsNamespaceExternal<
    RequestHandlerAttempt<TCompensationErrors>,
    RequestHandlerAttemptWhereTemplate
  >;

  skip(
    ...args: [TCompResult] extends [void] ? [] : [result: TCompResult]
  ): Promise<SkipOutcome<RequestCompensationTerminalStatus>>;

  escalateToManual(
    escalation: RequestManualEscalationInput<TCompensationErrors>,
  ): Promise<RequestCompensationEscalateToManualOutcome>;
}

export type RequestCompensationNamespaceExternal<
  TPayload = unknown,
  TCompResult = unknown,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
> = QueryableNamespace<
  RequestCompensationUniqueHandleExternal<
    TPayload,
    TCompResult,
    TCompensationErrors
  >,
  RequestCompensationWhereTemplate<TPayload, TCompResult>,
  RequestCompensationRow<TPayload, TCompResult>,
  RequestCompensationInstanceId
>;

// =============================================================================
// FORWARD REQUEST HANDLE
// =============================================================================

export type RequestCompensationResultFromBlock<
  TCompensation extends RequestCompensationConfig<any, any> | undefined,
> = TCompensation extends RequestCompensationConfig<infer TResultSchema>
  ? TResultSchema extends StandardSchemaV1<unknown, unknown>
    ? StandardSchemaV1.InferOutput<TResultSchema>
    : void
  : unknown;

type WithRequestCompensationHandle<
  TCompensation extends RequestCompensationConfig<any, any> | undefined,
  TPayload,
  TCompResult,
  TCompensationErrors extends ErrorDefinitions,
> = [TCompensation] extends [undefined]
  ? NoDefinitionExtension
  : {
      readonly compensation: RequestCompensationUniqueHandleExternal<
        TPayload,
        TCompResult,
        TCompensationErrors
      >;
    };

export type RequestResolveOutcome =
  | { readonly status: "resolved" }
  | { readonly status: "already_terminal"; readonly current: RequestTerminalStatus }
  | { readonly status: "not_found" };

export type RequestEscalateToManualOutcome =
  | { readonly status: "manual" }
  | { readonly status: "already_terminal"; readonly current: RequestTerminalStatus }
  | { readonly status: "not_found" };

interface RequestHandleExternalBase<
  TRequestName extends string = string,
  TPayload = unknown,
  TResponse = unknown,
  TResponseInput = TResponse,
  TErrors extends ErrorDefinitions = Record<string, never>,
> extends FetchableHandle<RequestRow<TRequestName, TPayload, TResponse>> {
  readonly id: RequestId<TRequestName>;

  readonly attempts: OperatorAttemptsNamespaceExternal<
    RequestHandlerAttempt<TErrors>,
    RequestHandlerAttemptWhereTemplate
  >;

  resolve(response: TResponseInput): Promise<RequestResolveOutcome>;

  escalateToManual(
    escalation: RequestManualEscalationInput<TErrors>,
  ): Promise<RequestEscalateToManualOutcome>;
}

export type RequestHandleExternal<
  TRequestName extends string = string,
  TPayload = unknown,
  TResponse = unknown,
  TResponseInput = TResponse,
  TErrors extends ErrorDefinitions = Record<string, never>,
  TCompensation extends RequestCompensationConfig<any, any> | undefined = undefined,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
  TCompResult = unknown,
> = RequestHandleExternalBase<
  TRequestName,
  TPayload,
  TResponse,
  TResponseInput,
  TErrors
> &
  WithRequestCompensationHandle<
    TCompensation,
    TPayload,
    TCompResult,
    TCompensationErrors
  >;

export type RequestNamespaceExternal<
  TRequestName extends string = string,
  TPayload = unknown,
  TResponse = unknown,
  TResponseInput = TResponse,
  TErrors extends ErrorDefinitions = Record<string, never>,
  TCompensation extends RequestCompensationConfig<any, any> | undefined = undefined,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
  TMode extends ClientMode = "unbound",
> = QueryableNamespace<
  RequestHandleExternal<
    TRequestName,
    TPayload,
    TResponse,
    TResponseInput,
    TErrors,
    TCompensation,
    TCompensationErrors,
    RequestCompensationResultFromBlock<TCompensation>
  >,
  RequestWhereTemplate<TRequestName, TPayload, TResponse>,
  RequestRow<TRequestName, TPayload, TResponse>,
  RequestId<TRequestName>
> &
  (TMode extends "unbound"
    ? {
        registerHandler(
          handler: (
            ctx: RequestHandlerContext<TErrors, TPayload>,
          ) => Promise<TResponseInput>,
          options?: RequestHandlerRegistrationOptions<
            TErrors,
            TPayload,
            TResponseInput,
            TCompensation,
            TCompensationErrors
          >,
        ): Unsubscribe;
      }
    : NoDefinitionExtension);

// =============================================================================
// QUEUE DEAD-LETTER HANDLE
// =============================================================================

export interface DeadLetterRetryOptions {
  readonly ttl?: TimeBoundary | null;
}

export type DeadLetterRetryOutcome =
  | { readonly status: "retried" }
  | { readonly status: "not_found" };

export type DeadLetterPurgeOutcome =
  | { readonly status: "purged" }
  | { readonly status: "not_found" };

/**
 * Operator-facing handle for a dead-lettered queue message.
 */
export interface DeadLetterHandleExternal<
  TQueueName extends string = string,
  TMessage = unknown,
  TErrors extends ErrorDefinitions = Record<string, never>,
> extends FetchableHandle<DeadLetterRow<TQueueName, TMessage>> {
  readonly id: DeadLetterId<TQueueName>;

  readonly attempts: OperatorAttemptsNamespaceExternal<
    QueueHandlerAttempt<TErrors>,
    QueueHandlerAttemptWhereTemplate
  >;

  retry(opts?: DeadLetterRetryOptions): Promise<DeadLetterRetryOutcome>;

  purge(): Promise<DeadLetterPurgeOutcome>;
}

export type DeadLetterNamespaceExternal<
  TQueueName extends string = string,
  TMessage = unknown,
  TErrors extends ErrorDefinitions = Record<string, never>,
> = QueryableNamespace<
  DeadLetterHandleExternal<TQueueName, TMessage, TErrors>,
  DeadLetterWhereTemplate<TQueueName, TMessage>,
  DeadLetterRow<TQueueName, TMessage>,
  DeadLetterId<TQueueName>
>;

/**
 * Client/session namespace for a globally registered queue definition.
 */
export type QueueNamespaceExternal<
  TQueueName extends string = string,
  TMessage = unknown,
  TErrors extends ErrorDefinitions = Record<string, never>,
  TMode extends ClientMode = "unbound",
> = {
  readonly deadLetters: DeadLetterNamespaceExternal<
    TQueueName,
    TMessage,
    TErrors
  >;
} & (TMode extends "unbound"
  ? {
      registerHandler(
        handler: (
          ctx: QueueHandlerContext<TErrors, TMessage>,
        ) => Promise<void>,
        options?: QueueHandlerRegistrationOptions,
      ): Unsubscribe;
    }
  : NoDefinitionExtension);

// =============================================================================
// TOPIC CONSUMER HANDLE & TOPIC NAMESPACE
// =============================================================================

export type TopicConsumerSkipOutcome =
  | { readonly status: "skipped" }
  | { readonly status: "not_found" };

export type TopicConsumerDeleteOutcome =
  | { readonly status: "deleted" }
  | { readonly status: "not_found" };

export interface TopicConsumerHandleExternal<TTopicName extends string = string>
  extends FetchableHandle<TopicConsumerRow<TTopicName>> {
  readonly name: string;
  readonly attempts: OperatorAttemptsNamespaceExternal<TopicConsumerAttempt>;
  skip(): Promise<TopicConsumerSkipOutcome>;
  delete(): Promise<TopicConsumerDeleteOutcome>;
}

export type TopicConsumersNamespaceExternal<TTopicName extends string = string> =
  QueryableNamespace<
    TopicConsumerHandleExternal<TTopicName>,
    TopicConsumerWhereTemplate<TTopicName>,
    TopicConsumerRow<TTopicName>,
    string
  >;

export type TopicNamespaceExternal<
  TTopicName extends string = string,
  TRecord = unknown,
  TMetadata = undefined,
  TMode extends ClientMode = "unbound",
> = {
  readonly consumers: TopicConsumersNamespaceExternal<TTopicName>;
} & (TMode extends "unbound"
  ? {
      registerConsumer<TErrors extends ErrorDefinitions = Record<string, never>>(
        name: string,
        handler: (
          ctx: TopicConsumerContext<NoInfer<TErrors>, TRecord, TMetadata>,
        ) => Promise<void>,
        options?: TopicConsumerRegistrationOptions<TRecord, TMetadata, TErrors>,
      ): Unsubscribe;

      registerBatchConsumer<
        TErrors extends ErrorDefinitions = Record<string, never>,
      >(
        name: string,
        handler: (
          ctx: TopicBatchConsumerContext<NoInfer<TErrors>, TRecord, TMetadata>,
        ) => Promise<void>,
        options: TopicBatchConsumerRegistrationOptions<
          TRecord,
          TMetadata,
          TErrors
        >,
      ): Unsubscribe;
    }
  : NoDefinitionExtension);

// =============================================================================
// SCHEDULE HANDLE & SCHEDULE NAMESPACE
// =============================================================================

export type SchedulePauseOutcome =
  | { readonly status: "paused" }
  | { readonly status: "already_terminal"; readonly current: "deleted" }
  | { readonly status: "not_found" };

export type ScheduleResumeOutcome =
  | { readonly status: "active" }
  | { readonly status: "already_terminal"; readonly current: "deleted" }
  | { readonly status: "not_found" };

export type ScheduleDeleteOutcome =
  | { readonly status: "deleted" }
  | { readonly status: "already_terminal"; readonly current: "deleted" }
  | { readonly status: "not_found" };

/**
 * A schedule handle built from an identity by `get`: it addresses the
 * schedule by idempotency key without reading it, so it carries no `id`
 * (`fetchRow` returns it).
 */
export interface GroundedScheduleHandleExternal<
  S extends AnyScheduleDefinition = AnyScheduleDefinition,
> extends FetchableHandle<
    ScheduleRow<S["name"], InferScheduleParams<S>, InferScheduleMetadata<S>>
  > {
  readonly idempotencyKey: string;
  pause(): Promise<SchedulePauseOutcome>;
  resume(): Promise<ScheduleResumeOutcome>;
  delete(): Promise<ScheduleDeleteOutcome>;
}

/** A schedule handle from `create` or `find`, which know the schedule's id. */
export interface ScheduleHandleExternal<
  S extends AnyScheduleDefinition = AnyScheduleDefinition,
> extends GroundedScheduleHandleExternal<S> {
  readonly id: ScheduleId<S["name"]>;
}

export interface ScheduleCreateResult<S extends AnyScheduleDefinition> {
  readonly handle: ScheduleHandleExternal<S>;
  readonly created: boolean;
}

export interface ScheduleClientAccessor<
  S extends AnyScheduleDefinition = AnyScheduleDefinition,
> extends Omit<
    QueryableNamespace<
      ScheduleHandleExternal<S>,
      ScheduleWhereTemplate<
        S["name"],
        InferScheduleParams<S>,
        InferScheduleMetadata<S>
      >,
      ScheduleRow<S["name"], InferScheduleParams<S>, InferScheduleMetadata<S>>,
      never
    >,
    "get"
  > {
  /**
   * Construct a handle to a schedule by its decoded identity. Synchronous; no
   * I/O, so the handle has no `id`.
   */
  get(identity: InferScheduleIdentityOutput<S>): GroundedScheduleHandleExternal<S>;

  create(
    params: SchemaInvocationInput<InferScheduleParamsSchema<S>>,
    options: ScheduleCreateOptions<S>,
  ): Promise<ScheduleCreateResult<S>>;
}

// =============================================================================
// CHILD WORKFLOW OPERATOR NAMESPACE
// =============================================================================

interface AttachedChildWorkflowExternalHandleBase<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> extends FetchableHandle<
    WorkflowRow<
      InferWorkflowArgs<W>,
      InferWorkflowResult<W>,
      InferWorkflowMetadata<W>
    >
  > {
  readonly id: AttachedChildWorkflowId<W>;

  readonly attributes: HasWorkflowAttributes<W> extends true
    ? {
        [K in keyof InferWorkflowAttributes<W>]: AttributeReaderAccessorExternal<
          StandardSchemaV1.InferOutput<InferWorkflowAttributes<W>[K]>,
          TMode
        >;
      }
    : Record<never, never>;
  readonly streams: {
    [K in keyof InferWorkflowStreams<W>]: StreamReaderAccessorExternal<
      StandardSchemaV1.InferOutput<InferWorkflowStreams<W>[K]>,
      TMode
    >;
  };
  readonly events: {
    [K in keyof InferWorkflowEvents<W>]: EventAccessorExternal<TMode>;
  };
  readonly channels: {
    [K in keyof InferWorkflowChannels<W>]: ChannelAccessorExternal<
      StandardSchemaV1.InferInput<InferWorkflowChannels<W>[K]>
    >;
  };
}

type HeaderOnlyExtendForAttachedChildHandle<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = IsHeaderAuthoringKind<W> extends true
  ? {
      extend<const TW extends AnyWorkflowHeader>(
        contract: TW & ExtendPublicContract<W, TW>,
      ): AttachedChildWorkflowExternalHandle<TW, TMode>;
    }
  : NoDefinitionExtension;

export type AttachedChildWorkflowExternalHandle<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = AttachedChildWorkflowExternalHandleBase<W, TMode> &
  HeaderOnlyExtendForAttachedChildHandle<W, TMode>;

export type AttachedChildWorkflowNamespaceExternal<
  W extends AnyWorkflowHeader,
  TMode extends ClientMode = "unbound",
> = QueryableNamespace<
  AttachedChildWorkflowExternalHandle<W, TMode>,
  WorkflowWhereTemplate<
    InferWorkflowArgs<W>,
    InferWorkflowResult<W>,
    InferWorkflowMetadata<W>
  >,
  WorkflowRow<
    InferWorkflowArgs<W>,
    InferWorkflowResult<W>,
    InferWorkflowMetadata<W>
  >,
  AttachedChildWorkflowId<W>
>;

// =============================================================================
// CLIENT NAMESPACE EXTRACTION HELPERS
// =============================================================================

type IsAny<T> = 0 extends (1 & T) ? true : false;

type WorkflowClientLooseRequests<TMode extends ClientMode> = Record<
  string,
  RequestNamespaceExternal<
    string,
    unknown,
    unknown,
    unknown,
    Record<string, never>,
    undefined,
    Record<string, never>,
    TMode
  >
>;

type WorkflowClientLooseQueues<TMode extends ClientMode> = Record<
  string,
  QueueNamespaceExternal<string, unknown, Record<string, never>, TMode>
>;

type WorkflowClientLooseTopics<TMode extends ClientMode> = Record<
  string,
  TopicNamespaceExternal<string, unknown, unknown, TMode>
>;

type WorkflowClientLooseSchedules = Record<
  string,
  ScheduleClientAccessor<AnyScheduleDefinition>
>;

type StepDefinitionUnionFromWorkflow<W> =
  InferWorkflowSteps<W> extends infer TSteps
    ? [TSteps] extends [never]
      ? never
      : IsAny<TSteps> extends true
        ? StepDefinition<string, any, any, any>
        : TSteps extends Record<string, unknown>
          ? TSteps[keyof TSteps & string]
          : never
    : never;

type StepDefinitionUnionFromWorkflows<
  TWfs extends Record<string, AnyWorkflowHeader>,
> = {
  [K in keyof TWfs & string]: StepDefinitionUnionFromWorkflow<TWfs[K]>;
}[keyof TWfs & string];

type StepCompensationRequestsFromStep<TStep> = TStep extends {
  readonly compensation?: { readonly requests?: infer R };
}
  ? R extends RequestDefinitions
    ? R[keyof R & string]
    : never
  : never;

type StepCompensationQueuesFromStep<TStep> = TStep extends {
  readonly compensation?: { readonly queues?: infer Q };
}
  ? Q extends QueueDefinitions
    ? Q[keyof Q & string]
    : never
  : never;

type StepCompensationTopicsFromStep<TStep> = TStep extends {
  readonly compensation?: { readonly topics?: infer T };
}
  ? T extends TopicDefinitions
    ? T[keyof T & string]
    : never
  : never;

type StepCompensationSchedulesFromStep<TStep> = TStep extends {
  readonly compensation?: { readonly schedules?: infer S };
}
  ? S extends ScheduleDefinitions
    ? S[keyof S & string]
    : never
  : never;

type RequestPayloadForNamespace<TRequest> =
  TRequest extends RequestDefinition<string, infer TPayloadSchema, any, any, any>
    ? StandardSchemaV1.InferOutput<TPayloadSchema>
    : unknown;

type RequestResponseForNamespace<TRequest> =
  TRequest extends RequestDefinition<string, any, infer TResponseSchema, any, any>
    ? StandardSchemaV1.InferOutput<TResponseSchema>
    : unknown;

type RequestResponseInputForNamespace<TRequest> =
  TRequest extends RequestDefinition<string, any, infer TResponseSchema, any, any>
    ? StandardSchemaV1.InferInput<TResponseSchema>
    : unknown;

type RequestErrorsForNamespace<TRequest> = InferRequestErrors<TRequest>;

type RequestCompensationDefForNamespace<TRequest> =
  InferRequestCompensationDef<TRequest>;

type RequestCompensationErrorsForNamespace<TRequest> =
  InferRequestCompensationErrors<TRequest>;

type RequestDefinitionUnionFromWorkflow<W> =
  | (InferWorkflowRequests<W> extends infer TRequests
      ? [TRequests] extends [never]
        ? never
        : IsAny<TRequests> extends true
          ? RequestDefinition<string, any, any, any, any>
          : TRequests extends RequestDefinitions
            ? TRequests[keyof TRequests & string]
            : never
      : never)
  | StepCompensationRequestsFromStep<StepDefinitionUnionFromWorkflow<W>>;

type RequestDefinitionUnionFromWorkflows<
  TWfs extends Record<string, AnyWorkflowHeader>,
> = {
  [K in keyof TWfs & string]: RequestDefinitionUnionFromWorkflow<TWfs[K]>;
}[keyof TWfs & string];

type WorkflowClientRequestNamespacesFromUnion<
  TRequestUnion,
  TMode extends ClientMode,
> = {
  [TRequest in TRequestUnion as TRequest extends RequestDefinition<
    infer TName,
    any,
    any,
    any,
    any
  >
    ? TName
    : never]: TRequest extends RequestDefinition<infer TName, any, any, any, any>
    ? RequestNamespaceExternal<
        TName,
        RequestPayloadForNamespace<TRequest>,
        RequestResponseForNamespace<TRequest>,
        RequestResponseInputForNamespace<TRequest>,
        RequestErrorsForNamespace<TRequest>,
        RequestCompensationDefForNamespace<TRequest>,
        RequestCompensationErrorsForNamespace<TRequest>,
        TMode
      >
    : never;
};

type WorkflowClientRequestNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TMode extends ClientMode = "unbound",
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseRequests<TMode>
  : RequestDefinitionUnionFromWorkflows<TWfs> extends infer TRequestUnion
    ? [TRequestUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientRequestNamespacesFromUnion<TRequestUnion, TMode>
    : Record<string, never>;

type QueueMessageForNamespace<TQueue> =
  TQueue extends QueueDefinition<string, infer TMessageSchema, any, any>
    ? StandardSchemaV1.InferOutput<TMessageSchema>
    : unknown;

type QueueErrorsForNamespace<TQueue> = InferQueueErrors<TQueue>;

type QueueDefinitionUnionFromWorkflow<W> =
  | (InferWorkflowQueues<W> extends infer TQueues
      ? [TQueues] extends [never]
        ? never
        : IsAny<TQueues> extends true
          ? QueueDefinition<
              string,
              JsonSchemaConstraint,
              ErrorDefinitions,
              undefined
            >
          : TQueues extends QueueDefinitions
            ? TQueues[keyof TQueues & string]
            : never
      : never)
  | StepCompensationQueuesFromStep<StepDefinitionUnionFromWorkflow<W>>;

type QueueDefinitionUnionFromWorkflows<
  TWfs extends Record<string, AnyWorkflowHeader>,
> = {
  [K in keyof TWfs & string]: QueueDefinitionUnionFromWorkflow<TWfs[K]>;
}[keyof TWfs & string];

type WorkflowClientQueueNamespacesFromUnion<
  TQueueUnion,
  TMode extends ClientMode,
> = {
  [TQueue in TQueueUnion as TQueue extends QueueDefinition<
    infer TName,
    any,
    any,
    any
  >
    ? TName
    : never]: TQueue extends QueueDefinition<infer TName, any, any, any>
    ? QueueNamespaceExternal<
        TName,
        QueueMessageForNamespace<TQueue>,
        QueueErrorsForNamespace<TQueue>,
        TMode
      >
    : never;
};

type WorkflowClientQueueNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TMode extends ClientMode = "unbound",
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseQueues<TMode>
  : QueueDefinitionUnionFromWorkflows<TWfs> extends infer TQueueUnion
    ? [TQueueUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientQueueNamespacesFromUnion<TQueueUnion, TMode>
    : Record<string, never>;

type TopicRecordForNamespace<TTopic> =
  TTopic extends TopicDefinition<string, infer TRecordSchema, any>
    ? StandardSchemaV1.InferOutput<TRecordSchema>
    : unknown;

type TopicMetadataForNamespace<TTopic> =
  TTopic extends TopicDefinition<string, any, infer TMetaSchema>
    ? [TMetaSchema] extends [undefined]
      ? undefined
      : TMetaSchema extends StandardSchemaV1<unknown, unknown>
        ? StandardSchemaV1.InferOutput<TMetaSchema>
        : undefined
    : undefined;

type TopicDefinitionUnionFromWorkflow<W> =
  | (InferWorkflowTopics<W> extends infer TTopics
      ? [TTopics] extends [never]
        ? never
        : IsAny<TTopics> extends true
          ? TopicDefinition<string, JsonSchemaConstraint, undefined>
          : TTopics extends TopicDefinitions
            ? TTopics[keyof TTopics & string]
            : never
      : never)
  | StepCompensationTopicsFromStep<StepDefinitionUnionFromWorkflow<W>>;

type TopicDefinitionUnionFromExtra<TTopics extends TopicDefinitions> =
  [keyof TTopics & string] extends [never]
    ? never
    : TTopics[keyof TTopics & string];

type TopicDefinitionUnionFromClient<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TTopics extends TopicDefinitions,
> =
  | {
      [K in keyof TWfs & string]: TopicDefinitionUnionFromWorkflow<TWfs[K]>;
    }[keyof TWfs & string]
  | TopicDefinitionUnionFromExtra<TTopics>;

type WorkflowClientTopicNamespacesFromUnion<
  TTopicUnion,
  TMode extends ClientMode,
> = {
  [TTopic in TTopicUnion as TTopic extends TopicDefinition<
    infer TName,
    any,
    any
  >
    ? TName
    : never]: TTopic extends TopicDefinition<infer TName, any, any>
    ? TopicNamespaceExternal<
        TName,
        TopicRecordForNamespace<TTopic>,
        TopicMetadataForNamespace<TTopic>,
        TMode
      >
    : never;
};

type WorkflowClientTopicNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TTopics extends TopicDefinitions = Record<string, never>,
  TMode extends ClientMode = "unbound",
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseTopics<TMode>
  : TopicDefinitionUnionFromClient<TWfs, TTopics> extends infer TTopicUnion
    ? [TTopicUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientTopicNamespacesFromUnion<TTopicUnion, TMode>
    : Record<string, never>;

type ScheduleDefinitionUnionFromWorkflow<W> =
  | (InferWorkflowSchedules<W> extends infer TSchedules
      ? [TSchedules] extends [never]
        ? never
        : IsAny<TSchedules> extends true
          ? AnyScheduleDefinition
          : TSchedules extends ScheduleDefinitions
            ? TSchedules[keyof TSchedules & string]
            : never
      : never)
  | StepCompensationSchedulesFromStep<StepDefinitionUnionFromWorkflow<W>>;

type ScheduleDefinitionUnionFromExtra<TSchedules extends ScheduleDefinitions> =
  [keyof TSchedules & string] extends [never]
    ? never
    : TSchedules[keyof TSchedules & string];

type ScheduleDefinitionUnionFromClient<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TSchedules extends ScheduleDefinitions,
> =
  | {
      [K in keyof TWfs & string]: ScheduleDefinitionUnionFromWorkflow<TWfs[K]>;
    }[keyof TWfs & string]
  | ScheduleDefinitionUnionFromExtra<TSchedules>;

type WorkflowClientScheduleNamespacesFromUnion<TScheduleUnion> = {
  [TSched in TScheduleUnion as TSched extends ScheduleDefinition<
    infer TName,
    any,
    any,
    any,
    any
  >
    ? TName
    : never]: TSched extends AnyScheduleDefinition
    ? ScheduleClientAccessor<TSched>
    : never;
};

type WorkflowClientScheduleNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TSchedules extends ScheduleDefinitions = Record<string, never>,
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseSchedules
  : ScheduleDefinitionUnionFromClient<TWfs, TSchedules> extends infer TScheduleUnion
    ? [TScheduleUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientScheduleNamespacesFromUnion<TScheduleUnion>
    : Record<string, never>;

type WorkflowClientLooseCompensationSteps<TMode extends ClientMode> = Record<
  string,
  CompensationBlockNamespaceExternal<unknown, unknown, unknown, TMode>
>;

type WorkflowClientLooseCompensationRequests = Record<
  string,
  RequestCompensationNamespaceExternal
>;

type WorkflowClientCompensationStepNamespacesFromUnion<
  TStepUnion,
  TMode extends ClientMode,
> = {
  [TStep in TStepUnion as TStep extends StepDefinition<
    infer TName,
    any,
    any,
    any
  >
    ? TStep extends { compensation: unknown }
      ? TName
      : never
    : never]: TStep extends StepDefinition<any, any, any, any>
    ? CompensationBlockNamespaceExternal<
        TStep,
        StepArgsForCompensationNamespace<TStep>,
        StepCompensationResultForNamespace<TStep>,
        TMode
      >
    : never;
};

type WorkflowClientCompensationRequestNamespacesFromUnion<TRequestUnion> = {
  [TRequest in TRequestUnion as TRequest extends RequestDefinition<
    infer TName,
    any,
    any,
    any,
    any
  >
    ? InferRequestCompensationDef<TRequest> extends undefined
      ? never
      : TName
    : never]: TRequest extends RequestDefinition<any, any, any, any, any>
    ? RequestCompensationNamespaceExternal<
        RequestPayloadForCompensationNamespace<TRequest>,
        RequestCompensationResultForNamespace<TRequest>,
        InferRequestCompensationErrors<TRequest>
      >
    : never;
};

type WorkflowClientCompensationStepNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TMode extends ClientMode = "unbound",
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseCompensationSteps<TMode>
  : StepDefinitionUnionFromWorkflows<TWfs> extends infer TStepUnion
    ? [TStepUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientCompensationStepNamespacesFromUnion<TStepUnion, TMode>
    : Record<string, never>;

type WorkflowClientCompensationRequestNamespaces<
  TWfs extends Record<string, AnyWorkflowHeader>,
> = IsAny<TWfs> extends true
  ? WorkflowClientLooseCompensationRequests
  : RequestDefinitionUnionFromWorkflows<TWfs> extends infer TRequestUnion
    ? [TRequestUnion] extends [never]
      ? Record<string, never>
      : WorkflowClientCompensationRequestNamespacesFromUnion<TRequestUnion>
    : Record<string, never>;

export type WorkflowClientCompensationsTree<
  TWfs extends Record<string, AnyWorkflowHeader>,
  TMode extends ClientMode = "unbound",
> = {
  readonly requests: WorkflowClientCompensationRequestNamespaces<TWfs>;
  readonly steps: WorkflowClientCompensationStepNamespaces<TWfs, TMode>;
};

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

type StepArgsForCompensationNamespace<TStep> =
  TStep extends StepDefinition<string, infer TArgsSchema, any, any>
    ? StandardSchemaV1.InferOutput<TArgsSchema>
    : unknown;

type StepCompensationResultForNamespace<TStep> = TStep extends {
  readonly compensation: { readonly result: infer TResultSchema };
}
  ? TResultSchema extends StandardSchemaV1<unknown, unknown>
    ? StandardSchemaV1.InferOutput<TResultSchema>
    : void
  : unknown;

type WorkflowHandleCompensationNamespaces<
  TSteps extends Record<string, unknown>,
  TMode extends ClientMode,
> = {
  [K in CompensableStepKeys<TSteps>]: CompensationBlockNamespaceExternal<
    TSteps[K],
    StepArgsForCompensationNamespace<TSteps[K]>,
    StepCompensationResultForNamespace<TSteps[K]>,
    TMode
  >;
};

type CompensableRequestKeys<TRequests extends Record<string, unknown>> = {
  [K in keyof TRequests & string]: InferRequestCompensationDef<
    TRequests[K]
  > extends undefined
    ? never
    : K;
}[keyof TRequests & string];

type RequestPayloadForCompensationNamespace<TRequest> =
  TRequest extends RequestDefinition<string, infer TPayloadSchema, any, any, any>
    ? StandardSchemaV1.InferOutput<TPayloadSchema>
    : unknown;

type RequestCompensationResultForNamespace<TRequest> = TRequest extends {
  readonly compensation: { readonly result: infer TResultSchema };
}
  ? TResultSchema extends StandardSchemaV1<unknown, unknown>
    ? StandardSchemaV1.InferOutput<TResultSchema>
    : void
  : unknown;

type WorkflowHandleRequestCompensationNamespaces<
  TRequests extends Record<string, unknown>,
> = {
  [K in CompensableRequestKeys<TRequests>]: RequestCompensationNamespaceExternal<
    RequestPayloadForCompensationNamespace<TRequests[K]>,
    RequestCompensationResultForNamespace<TRequests[K]>,
    InferRequestCompensationErrors<TRequests[K]>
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
      InferWorkflowArgs<W>,
      InferWorkflowResult<W>,
      InferWorkflowMetadata<W>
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
          StandardSchemaV1.InferOutput<InferWorkflowAttributes<W>[K]>,
          TMode
        >;
      }
    : Record<never, never>;
  readonly streams: {
    [K in keyof InferWorkflowStreams<W>]: StreamReaderAccessorExternal<
      StandardSchemaV1.InferOutput<InferWorkflowStreams<W>[K]>,
      TMode
    >;
  };
  readonly events: {
    [K in keyof InferWorkflowEvents<W>]: EventAccessorExternal<TMode>;
  };
  readonly channels: {
    [K in keyof InferWorkflowChannels<W>]: ChannelAccessorExternal<
      StandardSchemaV1.InferInput<InferWorkflowChannels<W>[K]>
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

type WorkflowPrimitiveSchemaMap = Record<string, unknown>;

type MutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

type SameWorkflowIdentityName<
  W extends AnyWorkflowHeader,
  TW extends AnyWorkflowHeader,
> = W extends { readonly name: infer NW }
  ? TW extends { readonly name: infer NTW }
    ? [NW] extends [NTW]
      ? [NTW] extends [NW]
        ? true
        : false
      : false
    : false
  : false;

type HasConcreteStringKeys<M extends WorkflowPrimitiveSchemaMap> =
  string extends keyof M ? false : [keyof M] extends [never] ? false : true;

type KeysAreSubsetOf<
  Narrower extends WorkflowPrimitiveSchemaMap,
  Wider extends WorkflowPrimitiveSchemaMap,
> = HasConcreteStringKeys<Narrower> extends false
  ? true
  : Exclude<keyof Narrower, keyof Wider> extends never
    ? true
    : false;

type SchemaSlotsMutuallyCompatible<
  Narrower extends WorkflowPrimitiveSchemaMap,
  Wider extends WorkflowPrimitiveSchemaMap,
> = HasConcreteStringKeys<Narrower> extends false
  ? true
  : {
      [K in keyof Narrower]: Narrower[K] extends Wider[K & keyof Wider]
        ? Wider[K & keyof Wider] extends Narrower[K]
          ? true
          : false
        : false;
    }[keyof Narrower] extends true
    ? true
    : false;

type ChannelsCompatibleForExtend<
  W extends AnyWorkflowHeader,
  TW extends AnyWorkflowHeader,
> = KeysAreSubsetOf<
  InferWorkflowChannels<W>,
  InferWorkflowChannels<TW>
> extends true
  ? SchemaSlotsMutuallyCompatible<
      InferWorkflowChannels<W>,
      InferWorkflowChannels<TW>
    > extends true
    ? true
    : false
  : false;

type StreamsCompatibleForExtend<
  W extends AnyWorkflowHeader,
  TW extends AnyWorkflowHeader,
> = KeysAreSubsetOf<
  InferWorkflowStreams<W>,
  InferWorkflowStreams<TW>
> extends true
  ? SchemaSlotsMutuallyCompatible<
      InferWorkflowStreams<W>,
      InferWorkflowStreams<TW>
    > extends true
    ? true
    : false
  : false;

type AttributesCompatibleForExtend<
  W extends AnyWorkflowHeader,
  TW extends AnyWorkflowHeader,
> = KeysAreSubsetOf<
  InferWorkflowAttributes<W>,
  InferWorkflowAttributes<TW>
> extends true
  ? SchemaSlotsMutuallyCompatible<
      InferWorkflowAttributes<W>,
      InferWorkflowAttributes<TW>
    > extends true
    ? true
    : false
  : false;

type EventsKeysSubsetForExtend<
  W extends AnyWorkflowHeader,
  TW extends AnyWorkflowHeader,
> = HasConcreteStringKeys<InferWorkflowEvents<W>> extends false
  ? true
  : Exclude<keyof InferWorkflowEvents<W>, keyof InferWorkflowEvents<TW>> extends never
    ? true
    : false;

type MetadataCompatibleForExtend<
  W extends AnyWorkflowHeader,
  TW extends AnyWorkflowHeader,
> = MutuallyAssignable<InferWorkflowMetadata<W>, InferWorkflowMetadata<TW>>;

type VerifyExtendPublicContract<
  W extends AnyWorkflowHeader,
  TW extends AnyWorkflowHeader,
> = SameWorkflowIdentityName<W, TW> extends true
  ? MutuallyAssignable<InferWorkflowArgs<W>, InferWorkflowArgs<TW>> extends true
    ? MutuallyAssignable<InferWorkflowResult<W>, InferWorkflowResult<TW>> extends true
      ? MetadataCompatibleForExtend<W, TW> extends true
        ? ChannelsCompatibleForExtend<W, TW> extends true
          ? StreamsCompatibleForExtend<W, TW> extends true
            ? AttributesCompatibleForExtend<W, TW> extends true
              ? EventsKeysSubsetForExtend<W, TW> extends true
                ? true
                : false
              : false
            : false
          : false
        : false
      : false
    : false
  : false;

type ExtendPublicContract<W extends AnyWorkflowHeader, TW extends AnyWorkflowHeader> =
  VerifyExtendPublicContract<W, TW> extends true ? unknown : never;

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
    : { readonly identity: InferWorkflowIdentityInput<W> };

/**
 * Options bag for `client.workflows.<def>.start(args, opts)` (and `s.workflows.<def>.start`).
 */
export type WorkflowStartOptions<W extends AnyWorkflowHeader> =
  WorkflowInvocationOptions<InferWorkflowMetadataInput<W>> &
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
        InferWorkflowArgs<W>,
        InferWorkflowResult<W>,
        InferWorkflowMetadata<W>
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
    args: SchemaInvocationInput<InferWorkflowArgsSchema<W>>,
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
          args: SchemaInvocationInput<InferWorkflowArgsSchema<W>>,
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
