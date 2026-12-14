import type { JsonInput } from "./json-input";
import type { AnyWorkflowReference } from "./definitions/workflow-headers";
import type {
  CompensationBlockStatus,
  CompensationInfo,
  RequestCancellationReason,
} from "./definitions/steps";
import type { CompensationId } from "./results";

// =============================================================================
// BRANDED IDS
// =============================================================================

export type WorkflowId = string & { readonly __brand: "WorkflowId" };

export type AttachedChildWorkflowId<W extends AnyWorkflowReference> = string & {
  readonly __brand: "AttachedChildWorkflowId";
  readonly __workflow: W;
};

export type RequestCompensationInstanceId = string & {
  readonly __brand: "RequestCompensationInstanceId";
};

export type RequestId<TRequestName extends string = string> = string & {
  readonly __brand: "RequestId";
  readonly __request: TRequestName;
};

export type DeadLetterId<TQueueName extends string = string> = string & {
  readonly __brand: "DeadLetterId";
  readonly __queue: TQueueName;
};

export type ScheduleId<TScheduleName extends string = string> = string & {
  readonly __brand: "ScheduleId";
  readonly __schedule: TScheduleName;
};

// =============================================================================
// STATUS UNIONS
// =============================================================================

export type WorkflowTerminalStatus = "completed" | "failed" | "terminated";

export type WorkflowStatus =
  | "pending"
  | "running"
  | "halted"
  | WorkflowTerminalStatus;

export type RequestCompensationStatus =
  | "pending"
  | "running"
  | "completed"
  | "skipped"
  | "manual";

export type RequestStatus =
  | "pending"
  | "claimed"
  | "resolved"
  | "manual"
  | "cancelled";

export type DeadLetterReason =
  | "max_attempts"
  | "ttl_expired"
  | "invalid_payload"
  | "handler_reject";

export type ScheduleStatus = "active" | "paused" | "deleted";

export type TopicConsumerStatus = "active" | "halted" | "offset_expired";

// =============================================================================
// STEP / EVENT TYPE CATALOG
// =============================================================================

export type StepType =
  | "start_step"
  | "start_child_workflow"
  | "send_request"
  | "await_promise"
  | "execute_scope"
  | "sleep"
  | "sleep_until"
  | "channel_receive"
  | "channel_receive_nowait"
  | "patch_check"
  | "stream_write"
  | "event_set"
  | "attribute_set"
  | "register_compensation_instance"
  | "promote_compensation_instance"
  | "queue_enqueue"
  | "topic_publish"
  | "channel_send"
  | "start_external"
  | "schedule_command";

// =============================================================================
// ROW RECORD TYPES
// =============================================================================

export interface WorkflowErrorEnvelope {
  readonly type: string | null;
  readonly message: string | null;
  readonly details: JsonInput | undefined;
}

export interface WorkflowRow<
  TArgs = unknown,
  TResult = unknown,
  TMetadata = unknown,
> {
  readonly id: WorkflowId;
  readonly definitionName: string;
  readonly idempotencyKey: string | null;
  readonly status: WorkflowStatus;
  readonly args: TArgs;
  readonly result: TResult | null;
  readonly metadata: TMetadata;
  readonly error: WorkflowErrorEnvelope | null;
  readonly attached: boolean;
  readonly isCompensation: boolean;
  readonly compensationStepName: string | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly failedAt: Date | null;
  readonly terminatedAt: Date | null;
  readonly scheduledAt: Date | null;
  readonly deadlineAt: Date | null;
}

/** Why a request or a request compensation went to manual. */
export interface RequestEscalation {
  /**
   * - `handler`: its handler threw an error marked `manual`.
   * - `retry_limit`: its retry limit was reached.
   * - `operator`: an operator moved it to manual.
   */
  readonly source: "handler" | "retry_limit" | "operator";
  readonly code: string | null;
  readonly type: string | null;
  readonly message: string | null;
  readonly details: unknown;
}

export interface RequestCompensationRow<
  TPayload = unknown,
  TCompResult = unknown,
> {
  readonly id: RequestCompensationInstanceId;
  readonly requestName: string;
  readonly status: RequestCompensationStatus;
  readonly payload: TPayload;
  readonly result: TCompResult | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly manualAt: Date | null;
  readonly skippedAt: Date | null;
  /** Set while the compensation is, or once it was, in manual. */
  readonly escalation: RequestEscalation | null;
}

export interface RequestRow<
  TRequestName extends string = string,
  TPayload = unknown,
  TResponse = unknown,
> {
  readonly id: RequestId<TRequestName>;
  readonly requestName: TRequestName;
  readonly status: RequestStatus;
  readonly priority: number;
  readonly payload: TPayload;
  readonly response: TResponse | null;
  readonly cancelledReason: RequestCancellationReason | null;
  readonly createdAt: Date;
  readonly claimedAt: Date | null;
  readonly resolvedAt: Date | null;
  readonly manualAt: Date | null;
  readonly cancelledAt: Date | null;
  readonly deadlineAt: Date | null;
  /** Set while the request is, or once it was, in manual. */
  readonly escalation: RequestEscalation | null;
}

export interface DeadLetterRow<
  TQueueName extends string = string,
  TMessage = unknown,
> {
  readonly id: DeadLetterId<TQueueName>;
  readonly queueName: TQueueName;
  readonly payload: TMessage;
  readonly reason: DeadLetterReason;
  readonly priority: number;
  readonly attemptCount: number;
  readonly deadLetteredAt: Date;
  readonly createdAt: Date;
}

export interface ScheduleRow<
  TScheduleName extends string = string,
  TParams = unknown,
  TMetadata = unknown,
> {
  readonly id: ScheduleId<TScheduleName>;
  readonly scheduleName: TScheduleName;
  readonly idempotencyKey: string;
  readonly status: ScheduleStatus;
  readonly params: TParams;
  readonly metadata: TMetadata;
  readonly expression: string;
  readonly timezone: string;
  readonly lastTickAt: Date | null;
  readonly nextTickAt: Date | null;
  readonly createdAt: Date;
  readonly deletedAt: Date | null;
}

export interface TopicConsumerRow<TTopicName extends string = string> {
  readonly topicName: TTopicName;
  readonly name: string;
  readonly status: TopicConsumerStatus;
  readonly lastId: number;
  readonly lastError: WorkflowErrorEnvelope | null;
  readonly updatedAt: Date;
}

export interface CompensationBlockRow<TStep, TArgs = unknown, TResult = unknown> {
  readonly id: CompensationId<TStep>;
  readonly definitionName: string;
  readonly status: CompensationBlockStatus;
  readonly args: TArgs;
  readonly result: TResult | null;
  readonly info: CompensationInfo<unknown> | null;
  readonly createdAt: Date;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly haltedAt: Date | null;
  readonly skippedAt: Date | null;
}

// =============================================================================
// WHERE TEMPLATES
// =============================================================================

export type WorkflowWhereTemplate<
  TArgs = unknown,
  TResult = unknown,
  TMetadata = unknown,
> = WorkflowRow<TArgs, TResult, TMetadata>;

export type RequestCompensationWhereTemplate<
  TPayload = unknown,
  TCompResult = unknown,
> = RequestCompensationRow<TPayload, TCompResult>;

export type RequestWhereTemplate<
  TRequestName extends string = string,
  TPayload = unknown,
  TResponse = unknown,
> = RequestRow<TRequestName, TPayload, TResponse>;

export type DeadLetterWhereTemplate<
  TQueueName extends string = string,
  TMessage = unknown,
> = DeadLetterRow<TQueueName, TMessage>;

export type ScheduleWhereTemplate<
  TScheduleName extends string = string,
  TParams = unknown,
  TMetadata = unknown,
> = ScheduleRow<TScheduleName, TParams, TMetadata>;

export type TopicConsumerWhereTemplate<TTopicName extends string = string> =
  TopicConsumerRow<TTopicName>;

export type CompensationBlockWhereTemplate<
  TStep,
  TArgs = unknown,
  TResult = unknown,
> = CompensationBlockRow<TStep, TArgs, TResult>;
