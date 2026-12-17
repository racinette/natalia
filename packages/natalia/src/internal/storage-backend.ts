import type {
  AttributeGetNowaitResult,
  ChannelSendResult,
  CompensationBlockRow,
  DeadLetterPurgeOutcome,
  DeadLetterRetryOutcome,
  DeadLetterRow,
  EventCheckResult,
  HaltRecord,
  OperatorSession,
  Predicate,
  QueueHandlerAttempt,
  RequestCancellationReason,
  RequestCompensationEscalateToManualOutcome,
  RequestCompensationRow,
  RequestCompensationTerminalStatus,
  RequestEscalateToManualOutcome,
  RequestHandlerAttempt,
  RequestResolveOutcome,
  RequestRow,
  ScheduleRow,
  SkipOutcome,
  StepCompensationTerminalStatus,
  StorageDriver,
  StreamReadNowaitResult,
  TopicConsumerAttempt,
  TopicConsumerDeleteOutcome,
  TopicConsumerRow,
  TopicConsumerSkipOutcome,
  TopicConsumerStatus,
  TopicFailureDisposition,
  WorkflowId,
  WorkflowRow,
} from "../types";
import type { RuntimeClock } from "./clock";
import type {
  BackendQuerySpec,
  ChildWorkflowBatchCommitInput,
  ChildWorkflowFinalizeInput,
  ChildWorkflowHaltInput,
  ChildWorkflowTerminateInput,
  ChildWorkflowUpsertInput,
  ClaimedChildWorkflowSnapshot,
  ClaimedStepCompensationSnapshot,
  ClaimedWorkflowSnapshot,
  DueTarget,
  NextDueResult,
  PrimitivePlaneTarget,
  ScheduleCreateRecordInput,
  ScheduleCreateRecordResult,
  SignalledOutcome,
  StepCompensationBatchCommitInput,
  StepCompensationFinalizeInput,
  StepCompensationHaltInput,
  StepCompensationUpsertInput,
  StorageSchemaCatalog,
  TryPopChannelAndCommitInput,
  TryPopChannelAndCommitResult,
  WorkerRegistration,
  WorkflowBatchCommitInput,
  WorkflowFinalizeInput,
  WorkflowHaltInput,
  WorkflowInboxSignal,
  WorkflowSignalOutcome,
  WorkflowStartRecordInput,
  WorkflowStartRecordResult,
  WorkflowWaitSnapshot,
} from "./storage-workflow-types";
import type {
  AttemptLimits,
  ClaimedQueueTask,
  ClaimedRequestCompTask,
  ClaimedRequestTask,
  ClaimedScheduleTask,
  CompleteScheduleTickInput,
  DeadLetterRetrySpec,
  FetchTopicRecordsInput,
  FetchTopicRecordsResult,
  OpaqueTopicCursor,
  QueueAttemptEndInput,
  RequestAttemptEndInput,
  RequestCancelOutcome,
  RequestCompAttemptEndInput,
  RequestCompStateSnapshot,
  RequestCompUpsertInput,
  RequestManualEscalationRecord,
  RequestStateSnapshot,
  RequestUpsertInput,
  TopicAttemptEndInput,
  TopicAttemptStart,
  TopicAttemptStartInput,
  TopicConsumerState,
} from "./storage-worker-types";

export * from "./storage-workflow-types";
export * from "./storage-worker-types";

// =============================================================================
// STORAGE BACKEND INTERFACE — implemented by Postgres, PGlite, or custom drivers
// =============================================================================

export const STORAGE_BACKEND_SYMBOL: unique symbol = Symbol.for(
  "natalia.storageBackend",
);

/**
 * Backend operations required by `WorkflowClient` and `WorkflowEngine`.
 *
 * Custom storage drivers implement `BackendStorageDriver<TRaw>`, keeping the
 * engine and client completely independent of any specific database client.
 *
 * A method that takes `raw` runs inside that open transaction; given
 * `undefined`, it is a transaction of its own.
 */
export interface StorageBackend<TRaw, TCursor = OpaqueTopicCursor> {
  /** Storage-aligned clock owned by this backend. */
  readonly clock: RuntimeClock;

  /**
   * Record the definitions of a client or engine using this backend, so that
   * terminating a workflow can reach the requests it owns. Synchronous; does
   * no I/O.
   */
  registerDefinitions(catalog: StorageSchemaCatalog): void;

  /** Idempotently provision tables, indexes, and optional retention policies for `catalog`. */
  ensureSchema(catalog: StorageSchemaCatalog, raw?: TRaw): Promise<void>;

  /** Sweep expired archive / topic / dead-letter rows according to `catalog` retentions. */
  runGarbageCollection(
    catalog: StorageSchemaCatalog,
    batchSize?: number,
  ): Promise<number>;

  // --- Workflows (root) ---
  startWorkflow(
    raw: TRaw | undefined,
    input: WorkflowStartRecordInput,
  ): Promise<WorkflowStartRecordResult>;

  fetchWorkflowRowByKey(
    raw: TRaw | undefined,
    definitionName: string,
    idempotencyKey: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined>;

  fetchWorkflowRowById(
    raw: TRaw | undefined,
    definitionName: string,
    workflowId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined>;

  findWorkflows(
    raw: TRaw | undefined,
    definitionName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: WorkflowId; readonly idempotencyKey: string; readonly row: Partial<WorkflowRow> }[]>;

  countWorkflows(
    raw: TRaw | undefined,
    definitionName: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- Attached child workflows ---
  fetchChildWorkflowRow(
    raw: TRaw | undefined,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    childId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined>;

  findChildWorkflows(
    raw: TRaw | undefined,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: string; readonly row: Partial<WorkflowRow> }[]>;

  countChildWorkflows(
    raw: TRaw | undefined,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- External workflow lineage (`callerHandle.externalWorkflows.<slot>`) ---
  findExternalLineageWorkflows(
    raw: TRaw | undefined,
    callerDefinitionName: string,
    callerWorkflowKey: { readonly id?: string; readonly idempotencyKey?: string },
    slot: string,
    targetDefinitionName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: WorkflowId; readonly idempotencyKey: string; readonly row: Partial<WorkflowRow> }[]>;

  countExternalLineageWorkflows(
    raw: TRaw | undefined,
    callerDefinitionName: string,
    callerWorkflowKey: { readonly id?: string; readonly idempotencyKey?: string },
    slot: string,
    targetDefinitionName: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- Halts (`wfHandle.halts` / `compHandle.halts`) ---
  fetchHaltRow(
    raw: TRaw | undefined,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    haltId: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<HaltRecord> | undefined>;

  findHalts(
    raw: TRaw | undefined,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: number; readonly row: Partial<HaltRecord> }[]>;

  countHalts(
    raw: TRaw | undefined,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    where?: Predicate | true,
  ): Promise<number>;

  // --- Step compensation blocks (`client.compensations.steps.<step>` & `wfHandle.compensations.steps.<slot>`) ---
  fetchStepCompensationRow(
    raw: TRaw | undefined,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    compId: string,
    parentFilter?: { readonly workflowId?: string; readonly idempotencyKey?: string },
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<{ readonly workflowDefinitionName: string; readonly row: Partial<CompensationBlockRow<unknown>> } | undefined>;

  findStepCompensations(
    raw: TRaw | undefined,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    query: BackendQuerySpec,
    parentFilter?: { readonly workflowId?: string; readonly idempotencyKey?: string },
  ): Promise<readonly { readonly id: string; readonly workflowDefinitionName: string; readonly row: Partial<CompensationBlockRow<unknown>> }[]>;

  countStepCompensations(
    raw: TRaw | undefined,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    where?: Predicate | true,
    parentFilter?: { readonly workflowId?: string; readonly idempotencyKey?: string },
  ): Promise<number>;

  // --- Requests (`client.requests.<req>`) ---
  fetchRequestRow(
    raw: TRaw | undefined,
    requestName: string,
    requestId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<RequestRow> | undefined>;

  findRequests(
    raw: TRaw | undefined,
    requestName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: string; readonly row: Partial<RequestRow> }[]>;

  countRequests(
    raw: TRaw | undefined,
    requestName: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- Request compensations (`client.compensations.requests.<req>`, `wfHandle.compensations.requests.<slot>`, `reqHandle.compensation`) ---
  fetchRequestCompensationRow(
    raw: TRaw | undefined,
    requestName: string,
    lookup: { readonly compId?: string; readonly requestId?: string },
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<{ readonly id: string; readonly row: Partial<RequestCompensationRow> } | undefined>;

  findRequestCompensations(
    raw: TRaw | undefined,
    requestName: string,
    query: BackendQuerySpec,
    parentFilter?: {
      readonly workflowDefinitionName: string;
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<readonly { readonly id: string; readonly row: Partial<RequestCompensationRow> }[]>;

  countRequestCompensations(
    raw: TRaw | undefined,
    requestName: string,
    where?: Predicate | true,
    parentFilter?: {
      readonly workflowDefinitionName: string;
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<number>;

  // --- Request & Request-Compensation Attempts ---
  fetchRequestAttemptRow(
    raw: TRaw | undefined,
    requestName: string,
    owner: { readonly requestId?: string; readonly compId?: string; readonly compByRequestId?: string },
    attemptNumber: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<RequestHandlerAttempt> | undefined>;

  findRequestAttempts(
    raw: TRaw | undefined,
    requestName: string,
    owner: { readonly requestId?: string; readonly compId?: string; readonly compByRequestId?: string },
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: number; readonly row: Partial<RequestHandlerAttempt> }[]>;

  countRequestAttempts(
    raw: TRaw | undefined,
    requestName: string,
    owner: { readonly requestId?: string; readonly compId?: string; readonly compByRequestId?: string },
    where?: Predicate | true,
  ): Promise<number>;

  // --- Queue Dead Letters & Queue Attempts ---
  fetchDeadLetterRow(
    raw: TRaw | undefined,
    queueName: string,
    deadLetterId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<DeadLetterRow> | undefined>;

  findDeadLetters(
    raw: TRaw | undefined,
    queueName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: string; readonly row: Partial<DeadLetterRow> }[]>;

  countDeadLetters(
    raw: TRaw | undefined,
    queueName: string,
    where?: Predicate | true,
  ): Promise<number>;

  fetchQueueAttemptRow(
    raw: TRaw | undefined,
    queueName: string,
    messageId: string,
    attemptNumber: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<QueueHandlerAttempt> | undefined>;

  findQueueAttempts(
    raw: TRaw | undefined,
    queueName: string,
    messageId: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: number; readonly row: Partial<QueueHandlerAttempt> }[]>;

  countQueueAttempts(
    raw: TRaw | undefined,
    queueName: string,
    messageId: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- Topic Consumers & Topic Consumer Attempts ---
  fetchTopicConsumerRow(
    raw: TRaw | undefined,
    topicName: string,
    consumerName: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<TopicConsumerRow> | undefined>;

  findTopicConsumers(
    raw: TRaw | undefined,
    topicName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly name: string; readonly row: Partial<TopicConsumerRow> }[]>;

  countTopicConsumers(
    raw: TRaw | undefined,
    topicName: string,
    where?: Predicate | true,
  ): Promise<number>;

  /** One recorded attempt of a consumer, by the id `findTopicAttempts` returns. */
  fetchTopicAttemptRow(
    raw: TRaw | undefined,
    topicName: string,
    consumerName: string,
    attemptId: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<TopicConsumerAttempt> | undefined>;

  findTopicAttempts(
    raw: TRaw | undefined,
    topicName: string,
    consumerName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: number; readonly row: Partial<TopicConsumerAttempt> }[]>;

  countTopicAttempts(
    raw: TRaw | undefined,
    topicName: string,
    consumerName: string,
    where?: Predicate | true,
  ): Promise<number>;

  // --- Schedules ---
  createSchedule(
    raw: TRaw | undefined,
    input: ScheduleCreateRecordInput,
  ): Promise<ScheduleCreateRecordResult>;

  fetchScheduleRowByKey(
    raw: TRaw | undefined,
    scheduleName: string,
    idempotencyKey: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<ScheduleRow> | undefined>;

  findSchedules(
    raw: TRaw | undefined,
    scheduleName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: string; readonly idempotencyKey: string; readonly row: Partial<ScheduleRow> }[]>;

  countSchedules(
    raw: TRaw | undefined,
    scheduleName: string,
    where?: Predicate | true,
  ): Promise<number>;

  pauseSchedule(
    raw: TRaw | undefined,
    scheduleName: string,
    idempotencyKey: string,
  ): Promise<{ readonly status: "paused" } | { readonly status: "already_terminal"; readonly current: "deleted" } | { readonly status: "not_found" }>;

  resumeSchedule(
    raw: TRaw | undefined,
    scheduleName: string,
    idempotencyKey: string,
    nextTickAt?: Date | null,
  ): Promise<{ readonly status: "active" } | { readonly status: "already_terminal"; readonly current: "deleted" } | { readonly status: "not_found" }>;

  deleteSchedule(
    raw: TRaw | undefined,
    scheduleName: string,
    idempotencyKey: string,
  ): Promise<{ readonly status: "deleted" } | { readonly status: "already_terminal"; readonly current: "deleted" } | { readonly status: "not_found" }>;

  // --- Workflow runtime execution, signals & watch notifications ---
  /**
   * Every `subscribe…` callback may also receive an empty payload: storage
   * lost notifications (a dropped connection) and the subscriber should look
   * again at whatever it waits on.
   */
  subscribeEngineWakeup(
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;

  subscribeWorkflowSettlement(
    definitionName: string,
    callback: (idempotencyKey: string) => void,
  ): Promise<() => Promise<void>>;

  requeueHaltedWorkflows(definitionName: string): Promise<number>;

  expireOverdueWorkflows(definitionName: string): Promise<readonly string[]>;

  /**
   * The earliest time after now at which work of `target` becomes due with no
   * write to announce it: a workflow's wake time or deadline, a message's
   * eligibility or TTL, a request's retry or a schedule's next tick. Returned
   * alongside the storage clock reading from the same evaluation so workers
   * compute exact relative sleep delays independent of host clock skew.
   */
  nextDueAt(target: DueTarget): Promise<NextDueResult>;

  /** Register a worker; see `WorkerRegistration`. */
  registerWorker(): Promise<WorkerRegistration>;

  /**
   * Remove the registrations of workers that are gone, freeing what they
   * held, and tell every subscriber of every driver on the store to look
   * again. Resolves how many were removed.
   */
  reapLostWorkers(): Promise<number>;

    claimEligibleWorkflows(
    definitionName: string,
    executorId: string,
    limit: number,
  ): Promise<readonly ClaimedWorkflowSnapshot[]>;

  commitWorkflowBatch(input: WorkflowBatchCommitInput): Promise<boolean>;

  /**
   * Give up the lease of a root workflow its executor stopped running, so any
   * engine can claim it at once. Does nothing unless the lease is still the
   * one taken at `expectedLeaseEpoch`.
   */
  releaseWorkflowLease(
    definitionName: string,
    workflowId: string,
    expectedLeaseEpoch: number,
  ): Promise<void>;

  haltWorkflow(input: WorkflowHaltInput): Promise<boolean>;

  finalizeWorkflow(input: WorkflowFinalizeInput): Promise<boolean>;

  /**
   * Apply, as the owner of a root workflow, the signals left in its inbox
   * while it was held, in arrival order, and empty the inbox. Resolves the
   * signals that took effect, so the engine can interrupt what each one
   * affects; nothing when the lease taken at `expectedLeaseEpoch` is no
   * longer held.
   *
   * A signal for a workflow nobody holds is applied by its sender, and a
   * claim applies what is waiting before it returns the workflow, so only a
   * workflow's owner sees its inbox. Each signal is announced on the engine
   * wakeup channel as `inbox:<definition>:<workflowId>`.
   */
  applyWorkflowInbox(
    definitionName: string,
    workflowId: string,
    expectedLeaseEpoch: number,
  ): Promise<readonly WorkflowInboxSignal[]>;

  /**
   * Terminate a root workflow. One nobody holds is handled at once
   * (`terminated`); otherwise the signal goes to its inbox for its owner to
   * apply (see `applyWorkflowInbox`) and the outcome is `signalled`.
   */
  signalWorkflowTerminate(
    raw: TRaw | undefined,
    definitionName: string,
    target: { readonly id?: string; readonly idempotencyKey?: string },
    signalKind: "sigkill" | "sigterm",
  ): Promise<WorkflowSignalOutcome>;

  fetchWorkflowWaitSnapshot(
    raw: TRaw | undefined,
    definitionName: string,
    target: { readonly id?: string; readonly idempotencyKey?: string },
  ): Promise<WorkflowWaitSnapshot>;

  // --- Instance I/O primitive plane (channels, streams, events, attributes) ---
  sendChannelMessage(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    channel: string,
    payload: unknown,
  ): Promise<ChannelSendResult>;

  readStreamOffset(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    streamName: string,
    offset: number,
  ): Promise<
    | Exclude<StreamReadNowaitResult<unknown>, { readonly status: "not_set" }>
    | { readonly ok: false; readonly status: "not_set"; readonly instanceId?: string }
  >;

  checkEventSet(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    eventName: string,
  ): Promise<
    | Exclude<EventCheckResult, { readonly status: "not_set" }>
    | { readonly ok: false; readonly status: "not_set"; readonly instanceId?: string }
  >;

  getAttributeSnapshot(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    attrName: string,
    afterVersion?: number,
  ): Promise<
    | Exclude<AttributeGetNowaitResult<unknown>, { readonly status: "not_set" }>
    | { readonly ok: false; readonly status: "not_set"; readonly instanceId?: string }
  >;

  subscribePrimitiveWatch(
    rootDefinitionName: string,
    callback: (targetId: string) => void,
  ): Promise<() => Promise<void>>;

  subscribeWorkflowChannel(
    rootDefinitionName: string,
    callback: (targetId: string) => void,
  ): Promise<() => Promise<void>>;

  tryPopChannelAndCommitBatch(
    input: TryPopChannelAndCommitInput,
  ): Promise<TryPopChannelAndCommitResult>;

  // --- Attached child workflow runtime lifecycle ---
  upsertChildWorkflow(
    input: ChildWorkflowUpsertInput,
  ): Promise<ClaimedChildWorkflowSnapshot | null>;

  commitChildWorkflowBatch(
    input: ChildWorkflowBatchCommitInput,
  ): Promise<boolean>;

  haltChildWorkflow(input: ChildWorkflowHaltInput): Promise<boolean>;

  finalizeChildWorkflow(input: ChildWorkflowFinalizeInput): Promise<boolean>;

  terminateChildWorkflow(input: ChildWorkflowTerminateInput): Promise<boolean>;

  // --- Step compensation block runtime & operator actions ---
  upsertStepCompensation(
    input: StepCompensationUpsertInput,
  ): Promise<ClaimedStepCompensationSnapshot | null>;

  commitStepCompensationBatch(
    input: StepCompensationBatchCommitInput,
  ): Promise<boolean>;

  haltStepCompensation(input: StepCompensationHaltInput): Promise<boolean>;

  finalizeStepCompensation(
    input: StepCompensationFinalizeInput,
  ): Promise<boolean>;

  skipStepCompensation(
    raw: TRaw | undefined,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    compId: string,
    result: unknown,
    resultDefined: boolean,
  ): Promise<SkipOutcome<StepCompensationTerminalStatus>>;

  // --- Requests runtime & operator actions ---
  upsertRequest(input: RequestUpsertInput): Promise<RequestStateSnapshot>;

  fetchRequestState(
    requestName: string,
    requestId: string,
  ): Promise<RequestStateSnapshot | null>;

  claimEligibleRequests(
    requestName: string,
    workerId: string,
    limit: number,
    limits: AttemptLimits,
  ): Promise<readonly ClaimedRequestTask[]>;

  completeRequestAttempt(
    requestName: string,
    requestId: string,
    attemptNumber: number,
    response: unknown,
    responseDefined: boolean,
  ): Promise<boolean>;

  /** End an attempt that did not succeed. */
  endRequestAttempt(input: RequestAttemptEndInput): Promise<boolean>;

  /**
   * Apply, as the worker holding a request on `attemptNumber`, what
   * outsiders left in its inbox while it was held: a cancel, a resolve or an
   * escalation to manual, in arrival order. Resolves `true` while the
   * attempt still holds the request, nothing having been left; `false` once
   * it no longer does.
   *
   * An outsider acting on a request nobody holds applies its action itself,
   * and a claim applies what a lost holder left behind, so only a holder
   * sees the inbox. Each entry is announced on the request's abort channel.
   * Completing or ending an attempt applies the inbox first, and then
   * resolves `false` if it held anything.
   */
  applyRequestInbox(
    requestName: string,
    requestId: string,
    attemptNumber: number,
  ): Promise<boolean>;

  /**
   * Cancel a request. One nobody holds is settled at once; otherwise the
   * cancel goes to its inbox for its holder to apply (see
   * `applyRequestInbox`) and the outcome is `signalled`. Calling again while
   * it waits there leaves nothing more.
   */
  cancelRequest(
    requestName: string,
    requestId: string,
    reason: RequestCancellationReason,
  ): Promise<RequestCancelOutcome>;

  /** Resolve a request as an operator; like `cancelRequest` for one someone holds. */
  resolveRequest(
    raw: TRaw | undefined,
    requestName: string,
    requestId: string,
    response: unknown,
    responseDefined: boolean,
  ): Promise<RequestResolveOutcome | SignalledOutcome>;

  /** Hand a request to manual handling; like `cancelRequest` for one someone holds. */
  escalateRequestToManual(
    raw: TRaw | undefined,
    requestName: string,
    requestId: string,
    escalation: RequestManualEscalationRecord,
  ): Promise<RequestEscalateToManualOutcome | SignalledOutcome>;

  subscribeRequestNotify(
    requestName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;

  subscribeRequestSettlement(
    requestName: string,
    callback: (requestId: string) => void,
  ): Promise<() => Promise<void>>;

  subscribeRequestAbort(
    requestName: string,
    callback: (requestId: string) => void,
  ): Promise<() => Promise<void>>;

  // --- Request compensation runtime & operator actions ---
  upsertRequestCompensation(
    input: RequestCompUpsertInput,
  ): Promise<RequestCompStateSnapshot>;

  fetchRequestCompState(
    requestName: string,
    compId: string,
  ): Promise<RequestCompStateSnapshot | null>;

  claimEligibleRequestComps(
    requestName: string,
    workerId: string,
    limit: number,
    limits: AttemptLimits,
  ): Promise<readonly ClaimedRequestCompTask[]>;

  completeRequestCompAttempt(
    requestName: string,
    compId: string,
    attemptNumber: number,
    result: unknown,
    resultDefined: boolean,
  ): Promise<boolean>;

  /** End an attempt that did not succeed. */
  endRequestCompAttempt(input: RequestCompAttemptEndInput): Promise<boolean>;

  /**
   * Apply, as the worker holding a request compensation on `attemptNumber`,
   * the skips and escalations outsiders left in its inbox; see
   * `applyRequestInbox`.
   */
  applyRequestCompInbox(
    requestName: string,
    compId: string,
    attemptNumber: number,
  ): Promise<boolean>;

  /** Skip a compensation as an operator; like `cancelRequest` for one someone holds. */
  skipRequestComp(
    raw: TRaw | undefined,
    requestName: string,
    lookup: { readonly compId?: string; readonly requestId?: string },
    result: unknown,
    resultDefined: boolean,
  ): Promise<SkipOutcome<RequestCompensationTerminalStatus> | SignalledOutcome>;

  /** Hand a compensation to manual handling; like `cancelRequest` for one someone holds. */
  escalateRequestCompToManual(
    raw: TRaw | undefined,
    requestName: string,
    lookup: { readonly compId?: string; readonly requestId?: string },
    escalation: RequestManualEscalationRecord,
  ): Promise<RequestCompensationEscalateToManualOutcome | SignalledOutcome>;

  subscribeRequestCompNotify(
    requestName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;

  subscribeRequestCompSettlement(
    requestName: string,
    callback: (compId: string) => void,
  ): Promise<() => Promise<void>>;

  subscribeRequestCompAbort(
    requestName: string,
    callback: (compId: string) => void,
  ): Promise<() => Promise<void>>;

  // --- Queues runtime & dead-letter operator actions ---
  expireOverdueQueueMessages(queueName: string): Promise<number>;

  /** `limits.totalTimeoutSeconds` does not apply: a message's TTL is its time limit. */
  claimEligibleQueueMessages(
    queueName: string,
    workerId: string,
    limit: number,
    limits: AttemptLimits,
  ): Promise<readonly ClaimedQueueTask[]>;

  completeQueueMessageAttempt(
    queueName: string,
    messageId: string,
    attemptNumber: number,
  ): Promise<boolean>;

  /** End an attempt that did not succeed. */
  endQueueAttempt(input: QueueAttemptEndInput): Promise<boolean>;

  retryDeadLetter(
    raw: TRaw | undefined,
    queueName: string,
    deadLetterId: string,
    spec?: DeadLetterRetrySpec,
  ): Promise<DeadLetterRetryOutcome>;

  purgeDeadLetter(
    raw: TRaw | undefined,
    queueName: string,
    deadLetterId: string,
  ): Promise<DeadLetterPurgeOutcome>;

  subscribeQueueNotify(
    queueName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;

  // --- Topics runtime & consumer operator actions ---
  /** Total order over cursors produced by this backend (`< 0`, `0`, or `> 0`). */
  compareTopicCursors(a: TCursor, b: TCursor): number;

  ensureTopicConsumer(
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerState<TCursor>>;

  tryAcquireTopicConsumerLock(
    topicName: string,
    lockId: number,
    onLost?: () => void,
  ): Promise<(() => Promise<void>) | null>;

  fetchTopicConsumerState(
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerState<TCursor> | null>;

  checkAndHandleTopicOffsetExpiry(
    topicName: string,
    consumerName: string,
    policy: TopicFailureDisposition,
  ): Promise<{
    readonly expired: boolean;
    readonly status: TopicConsumerStatus;
    readonly cursor: TCursor;
  } | null>;

  fetchNextTopicRecords(
    input: FetchTopicRecordsInput<TCursor>,
  ): Promise<FetchTopicRecordsResult<TCursor>>;

  /**
   * Advance a consumer's cursor. `succeededAttempt` names the running
   * attempt whose success this records, if the cursor moves because a batch
   * was handled.
   */
  commitTopicConsumerCursor(
    topicName: string,
    consumerName: string,
    cursor: TCursor,
    succeededAttempt: number | null,
  ): Promise<boolean>;

  /**
   * Record that a consumer is about to run an attempt at a batch starting at
   * `fromCursor`, before its handler runs. Attempts at the same
   * position are numbered on from the last one, across workers. An attempt
   * still running at that position was abandoned by a worker that stopped
   * without recording an outcome; it is first ended as interrupted
   * (`worker_lost`). Resolves `null` if the consumer no longer exists.
   */
  startTopicConsumerAttempt(
    input: TopicAttemptStartInput<TCursor>,
  ): Promise<TopicAttemptStart | null>;

  /** End an attempt that did not succeed; see `startTopicConsumerAttempt`. */
  endTopicConsumerAttempt(input: TopicAttemptEndInput): Promise<boolean>;

  /**
   * Move a consumer past whatever stopped it. One no worker holds (see
   * `tryAcquireTopicConsumerLock`) is moved at once, after anything a lost
   * holder left behind; otherwise the skip goes to the consumer's inbox for
   * its holder to apply (see `applyTopicConsumerInbox`), the holder is told
   * with `inbox:<consumer>` on the topic channel, and the outcome is
   * `signalled`. Nothing more is left while a skip already waits there.
   */
  skipTopicConsumer(
    raw: TRaw | undefined,
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerSkipOutcome | SignalledOutcome>;

  /** Delete a consumer and its attempts; like `skipTopicConsumer` for one a worker holds. */
  deleteTopicConsumer(
    raw: TRaw | undefined,
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerDeleteOutcome | SignalledOutcome>;

  /**
   * Apply, as the worker holding a consumer's lock, the skips and deletes
   * outsiders left in its inbox, in arrival order, and resolve the
   * consumer's state afterwards: `null` once it is deleted. Applying a skip
   * announces `skipped:<consumer>`, a delete `deleted:<consumer>`.
   */
  applyTopicConsumerInbox(
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerState<TCursor> | null>;

  /**
   * Whether nothing outsiders left for a consumer still waits in its inbox.
   * What waits for a consumer no worker holds any more is applied here.
   */
  settleTopicConsumerInbox(topicName: string, consumerName: string): Promise<boolean>;

  subscribeTopicNotify(
    topicName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;

  // --- Schedules runtime worker actions ---
  claimDueSchedules(
    scheduleName: string,
    workerId: string,
    limit: number,
  ): Promise<readonly ClaimedScheduleTask[]>;

  completeScheduleTick(input: CompleteScheduleTickInput): Promise<boolean>;

  releaseScheduleLease(
    scheduleName: string,
    scheduleId: string,
    workerId: string,
  ): Promise<void>;

  subscribeScheduleNotify(
    scheduleName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;

  close?(): Promise<void>;
}

/**
 * Full runtime driver interface combining public operator sessions with a
 * concrete storage backend implementation.
 */
export interface BackendStorageDriver<
  TRaw,
  TCursor = OpaqueTopicCursor,
> extends StorageDriver<TRaw> {
  readonly [STORAGE_BACKEND_SYMBOL]: StorageBackend<TRaw, TCursor>;
  ensureSchema(catalog: StorageSchemaCatalog, session?: OperatorSession<TRaw>): Promise<void>;
  close(): Promise<void>;
}

export function getStorageBackend<TRaw, TCursor>(
  driver: BackendStorageDriver<TRaw, TCursor>,
): StorageBackend<TRaw, TCursor>;
export function getStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw, OpaqueTopicCursor>;
export function getStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw, OpaqueTopicCursor> {
  const candidate = (
    driver as StorageDriver<TRaw> & {
      readonly [STORAGE_BACKEND_SYMBOL]?: StorageBackend<TRaw, OpaqueTopicCursor>;
    }
  )[STORAGE_BACKEND_SYMBOL];
  if (!candidate) {
    throw new Error(
      "StorageDriver does not attach a runtime StorageBackend (use createPostgresDriver, createPgliteDriver, or implement BackendStorageDriver)",
    );
  }
  return candidate;
}

export function tryGetStorageBackend<TRaw, TCursor>(
  driver: BackendStorageDriver<TRaw, TCursor>,
): StorageBackend<TRaw, TCursor> | undefined;
export function tryGetStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw, OpaqueTopicCursor> | undefined;
export function tryGetStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw, OpaqueTopicCursor> | undefined {
  return (
    driver as StorageDriver<TRaw> & {
      readonly [STORAGE_BACKEND_SYMBOL]?: StorageBackend<TRaw, OpaqueTopicCursor>;
    }
  )[STORAGE_BACKEND_SYMBOL];
}
