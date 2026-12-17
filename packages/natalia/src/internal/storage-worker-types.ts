import type {
  AttemptInterruption,
  DeadLetterReason,
  Predicate,
  RequestCancellationReason,
  RequestCompensationStatus,
  RequestEscalation,
  RequestStatus,
  TopicConsumerStatus,
  TopicFailureDisposition,
  WorkflowErrorEnvelope,
  WorkflowId,
} from "../types";
import type {
  SignalledOutcome,
  WorkflowStartRecordInput,
} from "./storage-workflow-types";

// =============================================================================
// REQUEST & REQUEST COMPENSATION RUNTIME CONTRACTS
// =============================================================================

export interface RequestUpsertInput {
  readonly requestName: string;
  readonly requestId: string;
  readonly workflowId: WorkflowId;
  readonly workflowDefinitionName: string;
  readonly priority: number;
  readonly payload: unknown;
  readonly deadlineAt: Date | null;
}

export interface RequestStateSnapshot {
  readonly id: string;
  readonly status: RequestStatus;
  readonly attemptCount: number;
  readonly response: unknown;
  readonly responseDefined: boolean;
  readonly cancelledReason: RequestCancellationReason | null;
}

export interface ClaimedRequestTask {
  readonly id: string;
  readonly requestName: string;
  readonly workflowId: string | null;
  readonly workflowDefinitionName: string | null;
  readonly attemptNumber: number;
  readonly payload: unknown;
  readonly createdAt: Date;
  /** Time since `createdAt` on the storage clock when this attempt was claimed. */
  readonly elapsedMs: number;
  readonly deadlineAt: Date | null;
}

/**
 * How a worker ends an attempt that did not succeed: its handler threw, or
 * the worker stopped while it ran. Storage itself ends attempts whose worker
 * stopped without saying so (`worker_lost`).
 */
export type AttemptEnding =
  | {
      readonly status: "failed";
      readonly code: string | null;
      readonly message: string | null;
      readonly errorType: string | null;
      readonly details: unknown;
    }
  | {
      readonly status: "interrupted";
      readonly interruption: Extract<AttemptInterruption, "worker_shutdown">;
    };

/**
 * The retry limits of the worker claiming work. Work whose earlier attempts
 * already reached them (an interrupted attempt that used up the last try, or
 * a retry that came due after the time limit) is not claimed: storage
 * exhausts it (dead-letters a message, moves a request to manual) without
 * starting another attempt.
 */
export interface AttemptLimits {
  readonly maxAttempts: number | null;
  /** Measured from the work's creation; checked once an attempt has run. */
  readonly totalTimeoutSeconds: number | null;
}

/** What storage records on a request it moves to manual at its retry limit. */
export const RETRY_LIMIT_ESCALATION: RequestEscalation = {
  source: "retry_limit",
  code: null,
  type: null,
  message: "The retry limit was reached before another attempt could start",
  details: undefined,
};

/** What storage records on a topic consumer it halts at its retry limit. */
export const RETRY_LIMIT_ERROR: WorkflowErrorEnvelope = {
  type: "RetryLimitReached",
  message: RETRY_LIMIT_ESCALATION.message,
  details: undefined,
};

export interface RequestAttemptEndInput {
  readonly requestName: string;
  readonly requestId: string;
  readonly attemptNumber: number;
  readonly ending: AttemptEnding;
  /** Set to move the request to manual, recording why. */
  readonly escalation: RequestEscalation | null;
  /** Seconds on the storage clock before retrying; `null` makes it eligible immediately. */
  readonly retryAfterSeconds: number | null;
}

export type RequestCancelResult =
  | { readonly status: "cancelled"; readonly attemptCount: number }
  | {
      readonly status: "already_resolved";
      readonly response: unknown;
      readonly responseDefined: boolean;
      readonly attemptCount: number;
    }
  | { readonly status: "already_cancelled"; readonly attemptCount: number }
  | { readonly status: "not_found" };

/**
 * How an outsider's cancel of a request was taken: at once, or `signalled`
 * to the worker holding it.
 */
export type RequestCancelOutcome = RequestCancelResult | SignalledOutcome;

export interface RequestManualEscalationRecord {
  readonly code: string | null;
  readonly message: string;
  readonly errorType: string | null;
  readonly details: unknown;
}

export interface RequestCompUpsertInput {
  readonly requestName: string;
  readonly compId: string;
  readonly requestId: string;
  readonly workflowId: WorkflowId;
  readonly workflowDefinitionName: string;
  readonly payload: unknown;
  readonly forwardInfo:
    | { readonly status: "completed"; readonly response: unknown; readonly responseDefined: boolean }
    | { readonly status: "cancelled"; readonly reason: RequestCancellationReason };
}

export interface RequestCompStateSnapshot {
  readonly id: string;
  readonly requestId: string;
  readonly status: RequestCompensationStatus;
  readonly result: unknown;
  readonly resultDefined: boolean;
}

export interface ClaimedRequestCompTask {
  readonly id: string;
  readonly requestId: string;
  readonly requestName: string;
  readonly workflowId: string | null;
  readonly workflowDefinitionName: string | null;
  readonly attemptNumber: number;
  readonly payload: unknown;
  readonly forwardInfo:
    | { readonly status: "completed"; readonly response: unknown; readonly responseDefined: boolean }
    | { readonly status: "cancelled"; readonly reason: RequestCancellationReason };
  readonly createdAt: Date;
  /** Time since `createdAt` on the storage clock when this attempt was claimed. */
  readonly elapsedMs: number;
}

export interface RequestCompAttemptEndInput {
  readonly requestName: string;
  readonly compId: string;
  readonly attemptNumber: number;
  readonly ending: AttemptEnding;
  /** Set to move the compensation to manual, recording why. */
  readonly escalation: RequestEscalation | null;
  /** Seconds on the storage clock before retrying; `null` makes it eligible immediately. */
  readonly retryAfterSeconds: number | null;
}

// =============================================================================
// QUEUE, TOPIC, AND SCHEDULE RUNTIME CONTRACTS
// =============================================================================

export interface ClaimedQueueTask {
  readonly id: string;
  readonly queueName: string;
  readonly payload: unknown;
  readonly priority: number;
  readonly attemptNumber: number;
  readonly cycleAttemptNumber: number;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
}

export interface QueueAttemptEndInput {
  readonly queueName: string;
  readonly messageId: string;
  readonly attemptNumber: number;
  readonly ending: AttemptEnding;
  /** Set to move the message to the dead letters, for this reason. */
  readonly deadLetterReason: DeadLetterReason | null;
  /** Seconds on the storage clock before redelivery; `null` makes it eligible immediately. */
  readonly retryAfterSeconds: number | null;
}

export interface DeadLetterRetrySpec {
  readonly ttlSpecified: boolean;
  readonly ttlSeconds: number | null;
  readonly expiresAt: Date | null;
}

declare const TOPIC_CURSOR_BRAND: unique symbol;

/**
 * Erased cursor view seen by cursor-agnostic callers (`WorkflowClient`,
 * `WorkflowEngine`, `getStorageBackend` on a `StorageDriver`). Each backend
 * supplies its own concrete `TCursor` type when implementing `StorageBackend`.
 */
export interface OpaqueTopicCursor {
  readonly [TOPIC_CURSOR_BRAND]: typeof TOPIC_CURSOR_BRAND;
}

export interface TopicConsumerState<TCursor = OpaqueTopicCursor> {
  readonly name: string;
  readonly lockId: number;
  readonly status: TopicConsumerStatus;
  readonly cursor: TCursor;
  readonly updatedAt: Date;
}

export interface TopicFetchedRecord<TCursor = OpaqueTopicCursor> {
  readonly id: number;
  readonly cursor: TCursor;
  /** Cursor positioned immediately before this record (for buffer-safe commits). */
  readonly beforeCursor: TCursor;
  readonly record: unknown;
  readonly metadata: unknown;
}

export interface FetchTopicRecordsInput<TCursor = OpaqueTopicCursor> {
  readonly topicName: string;
  readonly afterCursor: TCursor;
  readonly filter?: Predicate | true;
  readonly limit: number;
}

export interface FetchTopicRecordsResult<TCursor = OpaqueTopicCursor> {
  readonly records: readonly TopicFetchedRecord<TCursor>[];
  readonly ceilingCursor: TCursor | null;
  readonly reachedCeiling: boolean;
}

/**
 * Event delivered to a topic consumer or operator waiting on a topic.
 *
 * - `wake`: new records may be readable or a consumer lock became available.
 * - `resync`: events may have been missed (or the backend polls); re-check
 *   consumer inbox and readable records.
 * - `inbox`: an operator left a skip or delete command for `consumerName`.
 * - `skipped`: `consumerName` was skipped.
 * - `deleted`: `consumerName` was deleted.
 */
export type TopicEvent =
  | { readonly kind: "wake" }
  | { readonly kind: "resync" }
  | { readonly kind: "inbox"; readonly consumerName: string }
  | { readonly kind: "skipped"; readonly consumerName: string }
  | { readonly kind: "deleted"; readonly consumerName: string };

export interface TopicAttemptEndInput {
  readonly topicName: string;
  readonly consumerName: string;
  readonly attemptNumber: number;
  readonly ending: AttemptEnding;
  /** What happens to the batch: tried again, skipped, or the consumer halts. */
  readonly disposition: TopicFailureDisposition | "retry";
}

/** The batch a topic consumer is about to hand to its handler. */
export interface TopicAttemptStartInput<TCursor = OpaqueTopicCursor> {
  readonly topicName: string;
  readonly consumerName: string;
  readonly fromCursor: TCursor;
  readonly toCursor: TCursor;
  /** Measured from the first attempt at the batch. */
  readonly limits: AttemptLimits;
  /** What happens to the batch when the limits are already reached. */
  readonly onRetriesExhausted: TopicFailureDisposition;
}

/**
 * The outcome of starting a topic consumer attempt: it started, or the
 * batch's earlier attempts already reached the limits, and storage applied
 * `onRetriesExhausted` without starting one.
 */
export type TopicAttemptStart =
  | {
      readonly kind: "started";
      /** Attempts at this batch so far, this one included. */
      readonly attemptNumber: number;
      /** When this attempt started, on the storage clock. */
      readonly startedAt: Date;
      /** Time since the first attempt at this batch started, on the storage clock. */
      readonly elapsedMs: number;
    }
  | { readonly kind: "exhausted"; readonly disposition: TopicFailureDisposition };

export interface ClaimedScheduleTask {
  readonly id: string;
  readonly scheduleName: string;
  readonly idempotencyKey: string;
  readonly params: unknown;
  readonly metadata: unknown;
  readonly expression: string;
  readonly timezone: string;
  readonly tickIndex: number;
  readonly scheduledAt: Date;
}

export interface CompleteScheduleTickInput {
  readonly scheduleName: string;
  readonly scheduleId: string;
  readonly workerId: string;
  readonly scheduledAt: Date;
  readonly nextScheduledAt: Date;
  readonly targetWorkflowStart: WorkflowStartRecordInput;
}
