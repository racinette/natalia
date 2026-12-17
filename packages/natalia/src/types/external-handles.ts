import type { NoDefinitionExtension } from "./definitions/type-augmentation";
import type { ErrorDefinitions } from "./definitions/errors";
import type { SchemaOutput, ZodSchema } from "./json-input";
import type { TimeBoundary } from "./definitions/policies";
import type { AnyWorkflowHeader } from "./definitions/workflow-headers";
import type { AnyScheduleDefinition } from "./definitions/schedules";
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
} from "./schema";
import type {
  ChannelSendResult,
  CompensationBlockOperatorActions,
  CompensationId,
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
  QueueHandlerAttempt,
  QueueHandlerAttemptWhereTemplate,
  RequestHandlerAttempt,
  RequestHandlerAttemptWhereTemplate,
  TopicConsumerAttempt,
  SkipOutcome,
  RequestManualEscalationInput,
} from "./results";
import type { QueueHandlerRegistrationOptions } from "./definitions/messaging";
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
  HasStepCompensationAttributes,
  HasStepCompensationChannels,
  HasStepCompensationChildren,
  HasStepCompensationEvents,
  HasStepCompensationStreams,
  HasWorkflowAttributes,
  InferScheduleIdentityOutput,
  InferScheduleMetadata,
  InferScheduleMetadataInput,
  InferScheduleParams,
  InferScheduleParamsInput,
  InferStepCompensationAttributes,
  InferStepCompensationChannels,
  InferStepCompensationChildren,
  InferStepCompensationEvents,
  InferStepCompensationStreams,
  InferWorkflowArgs,
  InferWorkflowArgsInput,
  InferWorkflowAttributes,
  InferWorkflowChannels,
  InferWorkflowEvents,
  InferWorkflowMetadata,
  InferWorkflowMetadataInput,
  InferWorkflowResult,
  InferWorkflowResultInput,
  InferWorkflowStreams,
} from "./helpers";
import type { RequestCompensationConfig } from "./definitions/requests";
import type { IsHeaderAuthoringKind } from "./definitions/authoring-kind";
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
// PUBLIC CONTRACT COMPATIBILITY FOR `.extend()` ON WORKFLOW/CHILD HANDLES
// =============================================================================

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

export type ExtendPublicContract<
  W extends AnyWorkflowHeader,
  TW extends AnyWorkflowHeader,
> = VerifyExtendPublicContract<W, TW> extends true ? unknown : never;

// =============================================================================
// PRIMITIVE PLANE — channel/stream/event/attribute accessors at client level.
// =============================================================================

/**
 * Channel accessor at client / session level.
 * `T` is `SchemaOutput<Schema>` (decoded value; Natalia encodes to JSON on send).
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
          SchemaOutput<InferStepCompensationAttributes<TStep>[K]>,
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
          SchemaOutput<InferStepCompensationChannels<TStep>[K]>
        >;
      }
    : Record<never, never>;
  readonly streams: HasStepCompensationStreams<TStep> extends true
    ? {
        [K in keyof InferStepCompensationStreams<TStep>]: StreamReaderAccessorExternal<
          SchemaOutput<InferStepCompensationStreams<TStep>[K]>,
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
  TArgsWhere = TArgs,
  TResultWhere = TResult,
> = QueryableNamespace<
  CompensationBlockUniqueHandleExternal<TStep, TArgs, TResult, TMode>,
  CompensationBlockWhereTemplate<TStep, TArgsWhere, TResultWhere>,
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
  TPayloadWhere = TPayload,
  TCompResultWhere = TCompResult,
> = QueryableNamespace<
  RequestCompensationUniqueHandleExternal<
    TPayload,
    TCompResult,
    TCompensationErrors
  >,
  RequestCompensationWhereTemplate<TPayloadWhere, TCompResultWhere>,
  RequestCompensationRow<TPayload, TCompResult>,
  RequestCompensationInstanceId
>;

// =============================================================================
// FORWARD REQUEST HANDLE
// =============================================================================

export type RequestCompensationResultFromBlock<
  TCompensation extends RequestCompensationConfig<any, any> | undefined,
> = TCompensation extends RequestCompensationConfig<infer TResultSchema>
  ? TResultSchema extends ZodSchema<unknown, unknown>
    ? SchemaOutput<TResultSchema>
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
  TErrors extends ErrorDefinitions = Record<string, never>,
> extends FetchableHandle<RequestRow<TRequestName, TPayload, TResponse>> {
  readonly id: RequestId<TRequestName>;

  readonly attempts: OperatorAttemptsNamespaceExternal<
    RequestHandlerAttempt<TErrors>,
    RequestHandlerAttemptWhereTemplate
  >;

  resolve(response: TResponse): Promise<RequestResolveOutcome>;

  escalateToManual(
    escalation: RequestManualEscalationInput<TErrors>,
  ): Promise<RequestEscalateToManualOutcome>;
}

export type RequestHandleExternal<
  TRequestName extends string = string,
  TPayload = unknown,
  TResponse = unknown,
  TErrors extends ErrorDefinitions = Record<string, never>,
  TCompensation extends RequestCompensationConfig<any, any> | undefined = undefined,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
  TCompResult = unknown,
> = RequestHandleExternalBase<
  TRequestName,
  TPayload,
  TResponse,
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
  TErrors extends ErrorDefinitions = Record<string, never>,
  TCompensation extends RequestCompensationConfig<any, any> | undefined = undefined,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
  TMode extends ClientMode = "unbound",
  TPayloadWhere = TPayload,
  TResponseWhere = TResponse,
> = QueryableNamespace<
  RequestHandleExternal<
    TRequestName,
    TPayload,
    TResponse,
    TErrors,
    TCompensation,
    TCompensationErrors,
    RequestCompensationResultFromBlock<TCompensation>
  >,
  RequestWhereTemplate<TRequestName, TPayloadWhere, TResponseWhere>,
  RequestRow<TRequestName, TPayload, TResponse>,
  RequestId<TRequestName>
> &
  (TMode extends "unbound"
    ? {
        registerHandler(
          handler: (
            ctx: RequestHandlerContext<TErrors, TPayload>,
          ) => Promise<TResponse>,
          options?: RequestHandlerRegistrationOptions<
            TErrors,
            TPayload,
            TResponse,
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
  TMessageWhere = TMessage,
> = QueryableNamespace<
  DeadLetterHandleExternal<TQueueName, TMessage, TErrors>,
  DeadLetterWhereTemplate<TQueueName, TMessageWhere>,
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
  TMessageWhere = TMessage,
> = {
  readonly deadLetters: DeadLetterNamespaceExternal<
    TQueueName,
    TMessage,
    TErrors,
    TMessageWhere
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
  TRecordWhere = TRecord,
  TMetadataWhere = TMetadata,
> = {
  readonly consumers: TopicConsumersNamespaceExternal<TTopicName>;
} & (TMode extends "unbound"
  ? {
      registerConsumer<TErrors extends ErrorDefinitions = Record<string, never>>(
        name: string,
        handler: (
          ctx: TopicConsumerContext<NoInfer<TErrors>, TRecord, TMetadata>,
        ) => Promise<void>,
        options?: TopicConsumerRegistrationOptions<
          TRecordWhere,
          TMetadataWhere,
          TErrors
        >,
      ): Unsubscribe;

      registerBatchConsumer<
        TErrors extends ErrorDefinitions = Record<string, never>,
      >(
        name: string,
        handler: (
          ctx: TopicBatchConsumerContext<NoInfer<TErrors>, TRecord, TMetadata>,
        ) => Promise<void>,
        options: TopicBatchConsumerRegistrationOptions<
          TRecordWhere,
          TMetadataWhere,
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
        InferScheduleParamsInput<S>,
        InferScheduleMetadataInput<S>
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
    params: InferScheduleParams<S>,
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
    InferWorkflowArgsInput<W>,
    InferWorkflowResultInput<W>,
    InferWorkflowMetadataInput<W>
  >,
  WorkflowRow<
    InferWorkflowArgs<W>,
    InferWorkflowResult<W>,
    InferWorkflowMetadata<W>
  >,
  AttachedChildWorkflowId<W>
>;
