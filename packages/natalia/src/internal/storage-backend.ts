import type {
  AttemptInterruption,
  AttributeGetNowaitResult,
  ChannelSendResult,
  CompensationBlockRow,
  CompensationBlockStatus,
  DeadLetterPurgeOutcome,
  DeadLetterReason,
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
  RequestCompensationStatus,
  RequestCompensationTerminalStatus,
  RequestEscalateToManualOutcome,
  RequestEscalation,
  RequestHandlerAttempt,
  RequestResolveOutcome,
  RequestRow,
  RequestStatus,
  RetentionValue,
  ScheduleRow,
  ScheduleTick,
  SearchSortDirection,
  SigkillOutcome,
  SkipOutcome,
  StepCompensationTerminalStatus,
  StorageDriver,
  StreamReadNowaitResult,
  TimeBoundary,
  TopicConsumerAttempt,
  TopicConsumerDeleteOutcome,
  TopicConsumerRow,
  TopicConsumerSkipOutcome,
  TopicConsumerStatus,
  TopicFailureDisposition,
  WorkflowErrorEnvelope,
  WorkflowId,
  WorkflowRow,
  WorkflowStatus,
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "../types";
import type { StandardSchemaV1 } from "../types/standard-schema";
import type { RuntimeClock } from "./clock";

// =============================================================================
// SCHEMA CATALOG — extracted from registered workflows, schedules, and topics
// =============================================================================

export interface RegisteredStepMeta {
  readonly name: string;
  readonly workflowNames: ReadonlySet<string>;
  readonly argsSchema?: StandardSchemaV1;
  readonly compensationResultSchema?: StandardSchemaV1;
  readonly compensationChildSlots?: Readonly<Record<string, RegisteredChildWorkflowMeta>>;
  readonly isCompensable: boolean;
}

export interface RegisteredRequestMeta {
  readonly name: string;
  readonly payloadSchema?: StandardSchemaV1;
  readonly responseSchema?: StandardSchemaV1;
  readonly errors?: Readonly<Record<string, unknown>>;
  readonly compensationResultSchema?: StandardSchemaV1;
  readonly compensationErrors?: Readonly<Record<string, unknown>>;
  readonly isCompensable: boolean;
  readonly retention?: RetentionValue;
}

export interface RegisteredQueueMeta {
  readonly name: string;
  readonly messageSchema?: StandardSchemaV1;
  readonly errors?: Readonly<Record<string, unknown>>;
  readonly defaultDelay?: TimeBoundary;
  readonly defaultTtl?: TimeBoundary | null;
  readonly retention?: RetentionValue;
  readonly deadLetterRetention?: RetentionValue;
}

export interface RegisteredTopicMeta {
  readonly name: string;
  readonly recordSchema?: StandardSchemaV1;
  readonly metadataSchema?: StandardSchemaV1;
  readonly retention?: RetentionValue;
}

export interface RegisteredScheduleMeta {
  readonly name: string;
  readonly workflowName: string;
  readonly paramsSchema?: StandardSchemaV1;
  readonly metadataSchema?: StandardSchemaV1;
  readonly identitySchema?: StandardSchemaV1;
  readonly deriveIdentity?: (input: {
    readonly params: unknown;
    readonly metadata: unknown;
  }) => unknown;
  readonly deriveIdempotencyKey?: (identity: unknown) => string;
  readonly expression?: string | ((input: { readonly params: unknown; readonly metadata: unknown }) => string);
  readonly timezone?: string | ((input: { readonly params: unknown; readonly metadata: unknown }) => string);
  readonly retention?: RetentionValue;
  readonly start?: (input: {
    readonly tick: ScheduleTick;
    readonly params: unknown;
    readonly metadata: unknown;
  }) => Record<string, unknown>;
}

export interface RegisteredWorkflowMeta {
  readonly slot: string;
  readonly name: string;
  readonly argsSchema?: StandardSchemaV1;
  readonly metadataSchema?: StandardSchemaV1;
  readonly resultSchema?: StandardSchemaV1;
  readonly identitySchema?: StandardSchemaV1;
  readonly deriveIdentity?: (input: {
    readonly args: unknown;
    readonly metadata: unknown;
  }) => unknown;
  readonly deriveIdempotencyKey?: (identity: unknown) => string;
  readonly retention?: RetentionValue;
  readonly childSlots: Readonly<Record<string, RegisteredChildWorkflowMeta>>;
  readonly externalSlots: Readonly<Record<string, string>>;
  readonly compensableStepSlots: Readonly<Record<string, string>>;
  readonly compensableRequestSlots: Readonly<Record<string, string>>;
}

export interface RegisteredChildWorkflowMeta {
  readonly slot: string;
  readonly name: string;
  readonly argsSchema?: StandardSchemaV1;
  readonly metadataSchema?: StandardSchemaV1;
  readonly resultSchema?: StandardSchemaV1;
}

export interface StorageSchemaCatalog {
  readonly workflowsByName: ReadonlyMap<string, RegisteredWorkflowMeta>;
  readonly workflowsBySlot: ReadonlyMap<string, RegisteredWorkflowMeta>;
  readonly stepsByName: ReadonlyMap<string, RegisteredStepMeta>;
  readonly requestsByName: ReadonlyMap<string, RegisteredRequestMeta>;
  readonly queuesByName: ReadonlyMap<string, RegisteredQueueMeta>;
  readonly topicsByName: ReadonlyMap<string, RegisteredTopicMeta>;
  readonly schedulesByName: ReadonlyMap<string, RegisteredScheduleMeta>;
}

// =============================================================================
// GENERIC BACKEND QUERY & COMMAND PARAMETERS
// =============================================================================

export interface BackendSortSpec {
  readonly path: string;
  readonly direction: SearchSortDirection;
}

export interface BackendQuerySpec {
  readonly where?: Predicate | true;
  readonly sort?: readonly BackendSortSpec[];
  readonly limit?: number;
  readonly fields?: Readonly<Record<string, true | undefined>>;
}

/**
 * How a terminate signal for a root workflow was taken: handled at once, or
 * `signalled` to the workflow's owner through its inbox.
 */
export type WorkflowSignalOutcome = SigkillOutcome | SignalledOutcome;

/**
 * An outsider's action on a row someone holds, left in the row's inbox for
 * its holder to apply.
 */
export interface SignalledOutcome {
  readonly status: "signalled";
}

/**
 * A signal an outsider left for the owner of a root workflow: `sigterm` (unwind
 * it), `sigkill` (it is archived as terminated) or `comp_skip` (the
 * compensation block `compId` was settled as skipped).
 */
export type WorkflowInboxSignal =
  | { readonly kind: "sigterm" }
  | { readonly kind: "sigkill" }
  | { readonly kind: "comp_skip"; readonly compId: string };

/**
 * A point in time for a new workflow: absolute, or relative to the moment the
 * backend records the start, on the clock that stamps its `createdAt`.
 */
export type WorkflowStartTime = Date | { readonly secondsFromNow: number };

export interface WorkflowStartRecordInput {
  readonly definitionName: string;
  readonly idempotencyKey: string;
  readonly args: unknown;
  readonly metadata: unknown;
  readonly scheduledAt: WorkflowStartTime | null;
  readonly deadlineAt: WorkflowStartTime | null;
  readonly seed: string | null;
}

export interface WorkflowStartRecordResult {
  readonly id: WorkflowId;
  readonly idempotencyKey: string;
  readonly created: boolean;
}

export interface ScheduleCreateRecordInput {
  readonly scheduleName: string;
  readonly idempotencyKey: string;
  readonly params: unknown;
  readonly metadata: unknown;
  readonly expression: string;
  readonly timezone: string;
  readonly nextTickAt: Date | null;
}

export interface ScheduleCreateRecordResult {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly created: boolean;
}

export interface WorkflowReplayEvent {
  readonly seq: number;
  readonly kind: string;
  readonly slot: string | null;
  readonly payload: unknown;
  readonly createdAt: Date;
}

export interface ClaimedWorkflowSnapshot {
  readonly id: WorkflowId;
  readonly definitionName: string;
  readonly idempotencyKey: string;
  readonly sigtermRequested: boolean;
  readonly leaseEpoch: number;
  readonly lastSeq: number;
  readonly seed: string | null;
  readonly args: unknown;
  readonly metadata: unknown;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly createdAt: Date;
  readonly startedAt: Date;
  readonly scheduledAt: Date | null;
  readonly deadlineAt: Date | null;
  readonly history: readonly WorkflowReplayEvent[];
}

export interface WorkflowNewEventInput {
  readonly seq: number;
  readonly kind: string;
  readonly slot?: string | null;
  readonly payload?: unknown;
}

export type WorkflowOutboundCommand =
  | {
      readonly kind: "start_external";
      readonly callerRootDefinitionName: string;
      readonly callerWorkflowId: string;
      readonly slot: string;
      readonly targetDefinitionName: string;
      readonly idempotencyKey: string;
      readonly args: unknown;
      readonly metadata: unknown;
      readonly scheduledAt: Date | null;
      readonly deadlineAt: Date | null;
      readonly seed: string | null;
    }
  | {
      readonly kind: "channel_send_external";
      readonly targetDefinitionName: string;
      readonly targetIdempotencyKey: string;
      readonly channel: string;
      readonly payload: unknown;
    }
  | {
      readonly kind: "channel_send_child";
      readonly rootDefinitionName: string;
      readonly childId: string;
      readonly channel: string;
      readonly payload: unknown;
    }
  | {
      readonly kind: "queue_enqueue";
      readonly queueName: string;
      readonly payload: unknown;
      readonly priority: number;
      readonly delaySeconds: number | null;
      readonly eligibleAt: Date | null;
      readonly ttlSeconds: number | null;
      readonly expiresAt: Date | null;
    }
  | {
      readonly kind: "topic_publish";
      readonly topicName: string;
      readonly record: unknown;
      readonly metadata: unknown;
    }
  | {
      readonly kind: "schedule_create";
      readonly scheduleName: string;
      readonly idempotencyKey: string;
      readonly params: unknown;
      readonly metadata: unknown;
      readonly expression: string;
      readonly timezone: string;
      readonly nextTickAt: Date | null;
    }
  | {
      readonly kind: "schedule_pause";
      readonly scheduleName: string;
      readonly idempotencyKey: string;
    }
  | {
      readonly kind: "schedule_resume";
      readonly scheduleName: string;
      readonly idempotencyKey: string;
      readonly nextTickAt?: Date | null;
    }
  | {
      readonly kind: "schedule_delete";
      readonly scheduleName: string;
      readonly idempotencyKey: string;
    };

export type PrimitivePlaneTarget =
  | {
      readonly kind: "workflow";
      readonly definitionName: string;
      readonly id?: string;
      readonly idempotencyKey?: string;
    }
  | {
      readonly kind: "child";
      readonly parentDefinitionName: string;
      readonly parentId?: string;
      readonly parentIdempotencyKey?: string;
      readonly parentIsComp: boolean;
      readonly childSlot: string;
      readonly childId: string;
    }
  | {
      readonly kind: "comp";
      readonly workflowDefinitionName: string;
      readonly compId: string;
    };

export interface WorkflowBatchCommitInput {
  readonly definitionName: string;
  readonly workflowId: WorkflowId;
  readonly expectedLeaseEpoch: number;
  readonly newLastSeq: number;
  readonly leaseOwner: string | null;
  readonly wakeAt: Date | null;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
}

/**
 * A worker's registration with storage. Work a worker claims stays its own
 * for as long as it is registered: there is no lease to renew. A worker whose
 * process dies loses its registration's liveness with it (its database
 * session, say), and the next `reapLostWorkers` removes it, which frees what
 * it held for any worker to claim.
 */
export interface WorkerRegistration {
  readonly workerId: string;
  /**
   * Call `callback` once if the registration is lost without `release`, such
   * as by its connection dropping. Work claimed under it is no longer this
   * worker's to finish. Returns a function that removes the callback.
   */
  onLost(callback: () => void): () => void;
  /** End the registration: what the worker still holds is free at once. */
  release(): Promise<void>;
  /**
   * Let go of the registration's liveness without ending it, as a process
   * that dies does. The registration stays until it is reaped.
   */
  abandon(): Promise<void>;
}

/**
 * The work of one definition, as `nextDueAt` asks about it. Work any
 * registered worker holds is left out: its holder acts when it finishes, and
 * a lost holder's work is announced when the holder is reaped.
 */
export interface DueTarget {
  readonly kind: "workflow" | "queue" | "request" | "schedule";
  readonly name: string;
}

export interface WorkflowHaltInput {
  readonly definitionName: string;
  readonly workflowId: WorkflowId;
  readonly expectedLeaseEpoch: number;
  readonly lastSeq: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly errorStacktrace: string | null;
  readonly errorDetails: unknown;
  /**
   * The compensation block whose halt halts the workflow, if one does. The
   * block halts first, in its own write; an operator may skip it before
   * this halt is recorded, too early for the skip to wake the workflow. So
   * if the block is no longer halted, the workflow is not halted: its lease
   * is released and it is woken to carry on.
   */
  readonly blockedOnCompId?: string | null;
}

export interface WorkflowFinalizeInput {
  readonly definitionName: string;
  readonly workflowId: WorkflowId;
  readonly idempotencyKey: string;
  readonly expectedLeaseEpoch: number;
  readonly status: WorkflowTerminalStatus;
  readonly result?: unknown;
  readonly resultDefined?: boolean;
  readonly error?: {
    readonly type: string | null;
    readonly code?: string | null;
    readonly message: string | null;
    readonly details: unknown;
  } | null;
  readonly terminationReason?: WorkflowTerminationReason | null;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
}

export interface TryPopChannelAndCommitInput {
  readonly target:
    | {
        readonly kind: "workflow";
        readonly definitionName: string;
        readonly workflowId: WorkflowId;
        readonly expectedLeaseEpoch: number;
      }
    | {
        readonly kind: "child";
        readonly rootDefinitionName: string;
        readonly rootWorkflowId: WorkflowId;
        readonly rootExpectedLeaseEpoch: number;
        readonly childId: string;
      }
    | {
        readonly kind: "comp";
        readonly rootDefinitionName: string;
        readonly rootWorkflowId: WorkflowId;
        readonly rootExpectedLeaseEpoch: number;
        readonly compId: string;
      };
  readonly channels: readonly string[];
  readonly currentSeq: number;
  readonly leaseOwner: string | null;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly precedingEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
  readonly buildConsumedEvent: (msg: {
    readonly seq: number;
    readonly channel: string;
    readonly payload: unknown;
    readonly payloadIsUndefined: boolean;
    readonly atMs: number;
  }) => WorkflowNewEventInput;
  readonly buildEmptyEvent?: (atMs: number, nextSeq: number) => WorkflowNewEventInput;
  readonly parkIfEmpty?: { readonly wakeAt: Date };
}

export type TryPopChannelAndCommitResult =
  | { readonly fenced: true }
  | {
      readonly fenced: false;
      readonly found: true;
      readonly channel: string;
      readonly payload: unknown;
      readonly payloadIsUndefined: boolean;
      readonly atMs: number;
      readonly newLastSeq: number;
    }
  | {
      readonly fenced: false;
      readonly found: false;
      readonly parked: boolean;
      readonly atMs: number;
      readonly newLastSeq: number;
    };

export interface ChildWorkflowUpsertInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly childId: string;
  readonly parentId: string;
  readonly parentIsComp: boolean;
  readonly childSlot: string;
  readonly childDefinitionName: string;
  readonly args: unknown;
  readonly metadata: unknown;
  readonly seed: string | null;
  readonly scheduledAt: Date | null;
  readonly deadlineAt: Date | null;
}

export interface ClaimedChildWorkflowSnapshot {
  readonly id: string;
  readonly parentId: string;
  readonly childSlot: string;
  readonly definitionName: string;
  readonly status: WorkflowStatus;
  readonly lastSeq: number;
  readonly seed: string | null;
  readonly args: unknown;
  readonly metadata: unknown;
  readonly result: unknown;
  readonly resultDefined: boolean;
  readonly error: {
    readonly type: string | null;
    readonly code?: string | null;
    readonly message: string | null;
    readonly details: unknown;
  } | null;
  readonly terminationReason: WorkflowTerminationReason | null;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly createdAt: Date;
  readonly startedAt: Date;
  readonly scheduledAt: Date | null;
  readonly deadlineAt: Date | null;
  readonly history: readonly WorkflowReplayEvent[];
}

export interface ChildWorkflowBatchCommitInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly childId: string;
  readonly newLastSeq: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
}

export interface ChildWorkflowHaltInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly childId: string;
  readonly lastSeq: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly errorStacktrace: string | null;
  readonly errorDetails: unknown;
}

export interface ChildWorkflowFinalizeInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly childId: string;
  readonly status: WorkflowTerminalStatus;
  readonly result?: unknown;
  readonly resultDefined?: boolean;
  readonly error?: {
    readonly type: string | null;
    readonly code?: string | null;
    readonly message: string | null;
    readonly details: unknown;
  } | null;
  readonly terminationReason?: WorkflowTerminationReason | null;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
}

export interface ChildWorkflowTerminateInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly childId: string;
  readonly reason: WorkflowTerminationReason;
}

// =============================================================================
// STEP COMPENSATION RUNTIME CONTRACTS
// =============================================================================

export interface StepCompensationUpsertInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly compId: string;
  readonly stepName: string;
  readonly args: unknown;
  readonly info: unknown;
}

export interface ClaimedStepCompensationSnapshot {
  readonly id: string;
  readonly workflowId: WorkflowId;
  readonly stepName: string;
  readonly status: CompensationBlockStatus;
  readonly lastSeq: number;
  readonly args: unknown;
  readonly result: unknown;
  readonly resultDefined: boolean;
  readonly info: unknown;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly createdAt: Date;
  readonly startedAt: Date;
  readonly history: readonly WorkflowReplayEvent[];
}

export interface StepCompensationBatchCommitInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly compId: string;
  readonly newLastSeq: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
}

export interface StepCompensationHaltInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly compId: string;
  readonly lastSeq: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly errorStacktrace: string | null;
  readonly errorDetails: unknown;
}

export interface StepCompensationFinalizeInput {
  readonly rootDefinitionName: string;
  readonly rootWorkflowId: WorkflowId;
  readonly rootExpectedLeaseEpoch: number;
  readonly compId: string;
  readonly result?: unknown;
  readonly resultDefined?: boolean;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly events: Readonly<Record<string, boolean>>;
  readonly patches: Readonly<Record<string, boolean>>;
  readonly newEvents: readonly WorkflowNewEventInput[];
  readonly outboundCommands?: readonly WorkflowOutboundCommand[];
}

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
  readonly nextEligibleAt: Date | null;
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
}

export interface RequestCompAttemptEndInput {
  readonly requestName: string;
  readonly compId: string;
  readonly attemptNumber: number;
  readonly ending: AttemptEnding;
  /** Set to move the compensation to manual, recording why. */
  readonly escalation: RequestEscalation | null;
  readonly nextEligibleAt: Date | null;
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
  readonly nextEligibleAt: Date | null;
}

export interface DeadLetterRetrySpec {
  readonly ttlSpecified: boolean;
  readonly ttlSeconds: number | null;
  readonly expiresAt: Date | null;
}

export interface TopicConsumerState {
  readonly name: string;
  readonly lockId: number;
  readonly status: TopicConsumerStatus;
  readonly lastXid: string;
  readonly lastId: number;
  readonly updatedAt: Date;
}

export interface TopicFetchedRecord {
  readonly xid: string;
  readonly id: number;
  readonly record: unknown;
  readonly metadata: unknown;
}

export interface FetchTopicRecordsInput {
  readonly topicName: string;
  readonly afterXid: string;
  readonly afterId: number;
  readonly filter?: Predicate | true;
  readonly limit: number;
}

export interface FetchTopicRecordsResult {
  readonly records: readonly TopicFetchedRecord[];
  readonly ceilingXid: string | null;
  readonly ceilingId: number | null;
  readonly reachedCeiling: boolean;
  /**
   * Committed records past the cursor are held back: a transaction older
   * than them is still open, so they cannot be delivered in order yet. That
   * transaction may have nothing to do with the topic, and its end announces
   * nothing, so the consumer must look again.
   */
  readonly heldBack: boolean;
}

export interface TopicAttemptEndInput {
  readonly topicName: string;
  readonly consumerName: string;
  readonly attemptNumber: number;
  readonly ending: AttemptEnding;
  /** What happens to the batch: tried again, skipped, or the consumer halts. */
  readonly disposition: TopicFailureDisposition | "retry";
}

/** The batch a topic consumer is about to hand to its handler. */
export interface TopicAttemptStartInput {
  readonly topicName: string;
  readonly consumerName: string;
  readonly fromXid: string;
  readonly fromId: number;
  readonly toXid: string;
  readonly toId: number;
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

export type WorkflowWaitSnapshot =
  | { readonly state: "not_found" }
  | {
      readonly state: "live";
      readonly id: WorkflowId;
      readonly idempotencyKey: string;
    }
  | {
      readonly state: "terminal";
      readonly id: WorkflowId;
      readonly idempotencyKey: string;
      readonly status: WorkflowTerminalStatus;
      readonly result: unknown;
      readonly resultDefined: boolean;
      readonly error: {
        readonly type: string | null;
        readonly code?: string | null;
        readonly message: string | null;
        readonly details: unknown;
      } | null;
      readonly terminationReason: WorkflowTerminationReason | null;
    };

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
export interface StorageBackend<TRaw> {
  /** Optional clock override (set by `createMemoryDriver({ clock })` for virtual time). */
  readonly clock?: RuntimeClock;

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
   * eligibility or TTL, a request's retry or a schedule's next tick. Workers
   * set one timer for it instead of polling. `null` when nothing of `target`
   * waits on time.
   */
  nextDueAt(target: DueTarget): Promise<Date | null>;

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
  ): Promise<StreamReadNowaitResult<unknown>>;

  checkEventSet(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    eventName: string,
  ): Promise<EventCheckResult>;

  getAttributeSnapshot(
    raw: TRaw | undefined,
    target: PrimitivePlaneTarget,
    attrName: string,
    afterVersion?: number,
  ): Promise<AttributeGetNowaitResult<unknown>>;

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
  ensureTopicConsumer(
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerState>;

  tryAcquireTopicConsumerLock(
    topicName: string,
    lockId: number,
  ): Promise<(() => Promise<void>) | null>;

  fetchTopicConsumerState(
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerState | null>;

  checkAndHandleTopicOffsetExpiry(
    topicName: string,
    consumerName: string,
    policy: TopicFailureDisposition,
  ): Promise<{
    readonly expired: boolean;
    readonly status: TopicConsumerStatus;
    readonly lastXid: string;
    readonly lastId: number;
  } | null>;

  fetchNextTopicRecords(
    input: FetchTopicRecordsInput,
  ): Promise<FetchTopicRecordsResult>;

  /**
   * Advance a consumer's cursor. `succeededAttempt` names the running
   * attempt whose success this records, if the cursor moves because a batch
   * was handled.
   */
  commitTopicConsumerCursor(
    topicName: string,
    consumerName: string,
    xid: string,
    id: number,
    succeededAttempt: number | null,
  ): Promise<boolean>;

  /**
   * Record that a consumer is about to run an attempt at a batch starting at
   * `(fromXid, fromId)`, before its handler runs. Attempts at the same
   * position are numbered on from the last one, across workers. An attempt
   * still running at that position was abandoned by a worker that stopped
   * without recording an outcome; it is first ended as interrupted
   * (`worker_lost`). Resolves `null` if the consumer no longer exists.
   */
  startTopicConsumerAttempt(
    input: TopicAttemptStartInput,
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
  ): Promise<TopicConsumerState | null>;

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
export interface BackendStorageDriver<TRaw> extends StorageDriver<TRaw> {
  readonly [STORAGE_BACKEND_SYMBOL]: StorageBackend<TRaw>;
  ensureSchema(catalog: StorageSchemaCatalog, session?: OperatorSession<TRaw>): Promise<void>;
  close(): Promise<void>;
}

export function getStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw> {
  const candidate = (
    driver as StorageDriver<TRaw> & {
      readonly [STORAGE_BACKEND_SYMBOL]?: StorageBackend<TRaw>;
    }
  )[STORAGE_BACKEND_SYMBOL];
  if (!candidate) {
    throw new Error(
      "StorageDriver does not attach a runtime StorageBackend (use createPostgresDriver, createPgliteDriver, or implement BackendStorageDriver)",
    );
  }
  return candidate;
}

export function tryGetStorageBackend<TRaw>(
  driver: StorageDriver<TRaw>,
): StorageBackend<TRaw> | undefined {
  return (
    driver as StorageDriver<TRaw> & {
      readonly [STORAGE_BACKEND_SYMBOL]?: StorageBackend<TRaw>;
    }
  )[STORAGE_BACKEND_SYMBOL];
}
