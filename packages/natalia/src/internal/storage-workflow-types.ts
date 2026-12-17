import type {
  CompensationBlockStatus,
  Predicate,
  RetentionValue,
  ScheduleTick,
  SearchSortDirection,
  SigkillOutcome,
  TimeBoundary,
  WorkflowId,
  WorkflowStatus,
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
  ZodSchema,
} from "../types";
import { MS_PER_SECOND } from "./clock";

// =============================================================================
// SCHEMA CATALOG — extracted from registered workflows, schedules, and topics
// =============================================================================

export interface RegisteredStepMeta {
  readonly name: string;
  readonly workflowNames: ReadonlySet<string>;
  readonly argsSchema?: ZodSchema;
  readonly compensationResultSchema?: ZodSchema;
  readonly compensationChildSlots?: Readonly<Record<string, RegisteredChildWorkflowMeta>>;
  readonly isCompensable: boolean;
}

export interface RegisteredRequestMeta {
  readonly name: string;
  readonly payloadSchema?: ZodSchema;
  readonly responseSchema?: ZodSchema;
  readonly errors?: Readonly<Record<string, unknown>>;
  readonly compensationResultSchema?: ZodSchema;
  readonly compensationErrors?: Readonly<Record<string, unknown>>;
  readonly isCompensable: boolean;
  readonly retention?: RetentionValue;
}

export interface RegisteredQueueMeta {
  readonly name: string;
  readonly messageSchema?: ZodSchema;
  readonly errors?: Readonly<Record<string, unknown>>;
  readonly defaultDelay?: TimeBoundary;
  readonly defaultTtl?: TimeBoundary | null;
  readonly retention?: RetentionValue;
  readonly deadLetterRetention?: RetentionValue;
}

export interface RegisteredTopicMeta {
  readonly name: string;
  readonly recordSchema?: ZodSchema;
  readonly metadataSchema?: ZodSchema;
  readonly retention?: RetentionValue;
}

export interface RegisteredScheduleMeta {
  readonly name: string;
  readonly workflowName: string;
  readonly paramsSchema?: ZodSchema;
  readonly metadataSchema?: ZodSchema;
  readonly identitySchema?: ZodSchema;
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
  readonly argsSchema?: ZodSchema;
  readonly metadataSchema?: ZodSchema;
  readonly resultSchema?: ZodSchema;
  readonly errors?: Readonly<Record<string, unknown>>;
  readonly identitySchema?: ZodSchema;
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
  readonly argsSchema?: ZodSchema;
  readonly metadataSchema?: ZodSchema;
  readonly resultSchema?: ZodSchema;
  readonly errors?: Readonly<Record<string, unknown>>;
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

/**
 * The start delay and deadline of a new workflow. Relative values are left
 * for the backend to anchor when it records the start; a numeric deadline
 * counts from the end of the delay.
 */
export function resolveStartTiming(
  delay: TimeBoundary | undefined,
  deadline: TimeBoundary | undefined,
): {
  readonly scheduledAt: WorkflowStartTime | null;
  readonly deadlineAt: WorkflowStartTime | null;
} {
  const scheduledAt =
    delay === undefined
      ? null
      : delay instanceof Date
        ? delay
        : { secondsFromNow: delay };
  if (deadline === undefined) return { scheduledAt, deadlineAt: null };
  if (deadline instanceof Date) return { scheduledAt, deadlineAt: deadline };
  if (delay instanceof Date) {
    return {
      scheduledAt,
      deadlineAt: new Date(delay.getTime() + deadline * MS_PER_SECOND),
    };
  }
  return {
    scheduledAt,
    deadlineAt: { secondsFromNow: (delay ?? 0) + deadline },
  };
}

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

/**
 * Earliest future due timestamp reported by `nextDueAt`, paired with the
 * storage clock reading from the same evaluation so workers can compute exact
 * relative sleep delays independent of host clock skew.
 */
export interface NextDueResult {
  readonly dueAt: Date | null;
  readonly now: Date;
}

/**
 * Event delivered to an engine watching for workflow work or signals.
 *
 * - `wake`: new or updated work may be claimable.
 * - `resync`: events may have been missed (e.g. after a transport reconnect,
 *   lost-worker reap, or driver reconciliation pass); re-check active inboxes
 *   and eligible work.
 * - `inbox`: a signal was left in `workflowId`'s inbox for its owner to apply.
 * - `abort`: `workflowId` was forcibly terminated (`sigkill`).
 * - `sigterm`: `workflowId` was marked for graceful termination (`sigterm`).
 */
export type EngineWakeupEvent =
  | { readonly kind: "wake" }
  | { readonly kind: "resync" }
  | { readonly kind: "inbox"; readonly workflowId: string }
  | { readonly kind: "abort"; readonly workflowId: string }
  | { readonly kind: "sigterm"; readonly workflowId: string };

/**
 * Event delivered to subscribers watching a specific entity (workflow
 * settlement, primitive watch, workflow channel, request settlement/abort).
 *
 * - `target`: change targeting `id`.
 * - `resync`: individual events may have been missed (or the backend polls);
 *   waiters should re-check state.
 */
export type TargetEvent =
  | { readonly kind: "target"; readonly id: string }
  | { readonly kind: "resync" };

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
  /** Hint that this workflow may own child workflow or step compensation rows (defaults to true). */
  readonly mayHaveNestedInstances?: boolean;
  /** Hint that this workflow may own external lineage link rows (defaults to true). */
  readonly mayHaveExternalLinks?: boolean;
  /** Hint that this workflow may already have rows in `events_live` (defaults to true). */
  readonly mayHaveLiveEvents?: boolean;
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
