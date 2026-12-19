import type {
  DeadLetterPurgeOutcome,
  DeadLetterRetryOutcome,
  DeadLetterRow,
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
  TopicConsumerAttempt,
  TopicConsumerDeleteOutcome,
  TopicConsumerRow,
  TopicConsumerSkipOutcome,
  TopicConsumerStatus,
  TopicFailureDisposition,
} from "../types";
import type {
  BackendQuerySpec,
  ScheduleCreateRecordInput,
  ScheduleCreateRecordResult,
  SignalledOutcome,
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
  TopicConsumerLockResult,
  TopicConsumerState,
  TopicEvent,
} from "./storage-worker-types";

/**
 * Storage backend operations for requests, request compensations, queues,
 * topics, and schedules. Extended by `StorageBackend`.
 */
export interface StorageWorkerBackend<TRaw, TCursor = OpaqueTopicCursor> {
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
    callback: () => void,
  ): Promise<() => Promise<void>>;

  subscribeRequestSettlement(
    requestName: string,
    requestId: string,
    callback: () => void,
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
    callback: () => void,
  ): Promise<() => Promise<void>>;

  subscribeRequestCompSettlement(
    requestName: string,
    compId: string | undefined,
    callback: () => void,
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
    callback: () => void,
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
    consumerName: string,
    onLost?: () => void,
  ): Promise<TopicConsumerLockResult>;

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
   * with `{ kind: "inbox" }`, and the outcome is `signalled`. Nothing more is
   * left while a skip already waits there.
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
   * announces `{ kind: "skipped" }`, a delete `{ kind: "deleted" }`.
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
    consumerName: string,
    callback: (event: TopicEvent) => void,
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
    callback: () => void,
  ): Promise<() => Promise<void>>;
}
