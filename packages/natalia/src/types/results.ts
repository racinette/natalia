import type { ErrorDefinitions } from "./definitions/errors";
import type { JsonInput } from "./json-input";
import type { SchemaInvocationInput } from "./context/entries";
import type { StandardSchemaV1 } from "./standard-schema";
import type {
  CompensationBlockStatus,
} from "./definitions/steps";
import type {
  RequestCompensationStatus,
  WorkflowTerminalStatus,
} from "./schema";

// =============================================================================
// ERROR TYPES
// =============================================================================

export class ExplicitError<
  TCode extends string = string,
  TDetails = unknown,
> extends Error {
  readonly code: TCode;
  readonly details: TDetails;

  constructor(code: TCode, message: string, details: TDetails) {
    super(message);
    this.name = "ExplicitError";
    this.code = code;
    this.details = details;
  }
}

export type ErrorValue<TErrors> = {
  [K in keyof TErrors & string]: {
    readonly type: "ExplicitError";
    readonly code: K;
    readonly message: string;
    readonly details: TErrors[K] extends true
      ? undefined
      : TErrors[K] extends StandardSchemaV1<unknown, unknown>
        ? StandardSchemaV1.InferOutput<TErrors[K]>
        : never;
  };
}[keyof TErrors & string];

export type FailureInfo<TWorkflowErrors> = ErrorValue<TWorkflowErrors>;

// =============================================================================
// COMPENSATION BLOCK INSTANCE ID
// =============================================================================

export type CompensationId<TStep> = string & {
  readonly __brand: "CompensationId";
  readonly __step: TStep;
};

// =============================================================================
// ATTEMPTS
// =============================================================================

/**
 * What became of one attempt at running a handler or a step.
 *
 * - `running`: started, no outcome yet.
 * - `succeeded`: returned.
 * - `failed`: threw; `error` describes what.
 * - `interrupted`: its worker stopped before it ended; `interruption` says how.
 *   It counts toward attempt limits like any other attempt.
 * - `cancelled`: the work it was for ended while it ran; `cancelReason` says
 *   why.
 */
export type AttemptStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled";

/**
 * How an attempt was cut short.
 *
 * - `worker_shutdown`: its engine stopped cleanly and recorded it.
 * - `lease_expired`: its engine stopped renewing its claim (it crashed), and
 *   the claim ran out.
 * - `worker_lost`: a topic consumer was taken over while the attempt ran.
 */
export type AttemptInterruption =
  | "worker_shutdown"
  | "lease_expired"
  | "worker_lost";

/** What a failed step or topic consumer attempt threw. */
export interface AttemptFailure {
  readonly type: string | null;
  readonly message: string | null;
  readonly details: JsonInput | undefined;
}

/** Why a step attempt was cancelled: its scope exited, or its workflow ended. */
export type StepAttemptCancelReason = "scope_exit" | "workflow_ended";

/** One attempt at running a step. */
export interface StepAttempt {
  readonly attemptNumber: number;
  readonly status: AttemptStatus;
  readonly startedAt: Date;
  /** When the attempt ended; `null` while it runs. */
  readonly endedAt: Date | null;
  /** Set when `status` is `failed`. */
  readonly error: AttemptFailure | null;
  /** Set when `status` is `interrupted`. */
  readonly interruption: AttemptInterruption | null;
  /** Set when `status` is `cancelled`. */
  readonly cancelReason: StepAttemptCancelReason | null;
}

/** One attempt at handling a topic consumer's batch of records. */
export interface TopicConsumerAttempt {
  readonly attemptNumber: number;
  readonly status: Exclude<AttemptStatus, "cancelled">;
  readonly startedAt: Date;
  /** When the attempt ended; `null` while it runs. */
  readonly endedAt: Date | null;
  /** Set when `status` is `failed`. */
  readonly error: AttemptFailure | null;
  /** Set when `status` is `interrupted`. */
  readonly interruption: AttemptInterruption | null;
}

export class AttemptError extends Error {
  readonly type: string | null;
  readonly details: JsonInput | undefined;

  constructor(options: {
    readonly type?: string | null;
    readonly message?: string | null;
    readonly details?: JsonInput;
  } = {}) {
    super(options.message ?? options.type ?? "AttemptError");
    this.name = "AttemptError";
    this.type = options.type ?? null;
    this.details = options.details;
  }
}

// =============================================================================
// QUEUE HANDLER ERRORS
// =============================================================================

export type BaseError = {
  readonly message: string | null;
  readonly type: string | null;
  readonly details: JsonInput | undefined;
};

export type QueueErrorDisposition = {
  readonly deadLetter: boolean;
};

export type QueueErrorFactories<TErrors extends ErrorDefinitions> = {
  [K in keyof TErrors & string]: TErrors[K] extends true
    ? (
        message: string,
        options: QueueErrorDisposition,
      ) => QueueHandlerDeclaredError<K, undefined>
    : TErrors[K] extends StandardSchemaV1<unknown, unknown>
      ? (
          message: string,
          details: SchemaInvocationInput<TErrors[K]>,
          options: QueueErrorDisposition,
        ) => QueueHandlerDeclaredError<
          K,
          StandardSchemaV1.InferOutput<TErrors[K]>
        >
      : never;
};

export class QueueHandlerDeclaredError<
  TCode extends string = string,
  TDetails = unknown,
> extends Error {
  readonly code: TCode;
  readonly details: TDetails;
  readonly deadLetter: boolean;

  constructor(
    code: TCode,
    message: string,
    details: TDetails,
    deadLetter: boolean,
  ) {
    super(message);
    this.name = "QueueHandlerDeclaredError";
    this.code = code;
    this.details = details;
    this.deadLetter = deadLetter;
  }
}

export type QueueHandlerAttemptDetails<TDetails> = [TDetails] extends [never]
  ? { readonly status: "unspecified" }
  :
      | {
          readonly ok: true;
          readonly status: "serialized";
          readonly result: TDetails;
        }
      | {
          readonly ok: false;
          readonly status: "serialization_error";
          readonly error: BaseError;
        }
      | { readonly ok: false; readonly status: "unspecified" };

/** A declared queue handler error, as a failed attempt records it. */
export type DeclaredQueueHandlerAttemptError<
  TErrors extends ErrorDefinitions,
  TCode extends keyof TErrors & string,
> = {
  readonly code: TCode;
  readonly type: null;
  readonly message: string;
  readonly details: TErrors[TCode] extends true
    ? undefined
    : QueueHandlerAttemptDetails<
        StandardSchemaV1.InferOutput<
          Extract<TErrors[TCode], StandardSchemaV1<unknown, unknown>>
        >
      >;
};

/** Anything else a queue handler threw, as a failed attempt records it. */
export type UnhandledHandlerAttemptError = {
  readonly code: null;
  readonly type: string | null;
  readonly message: string | null;
  readonly details: { readonly status: "unspecified" };
};

export type QueueHandlerAttemptError<
  TErrors extends ErrorDefinitions = Record<string, never>,
> =
  | UnhandledHandlerAttemptError
  | ([keyof TErrors & string] extends [never]
      ? never
      : {
          [K in keyof TErrors & string]: DeclaredQueueHandlerAttemptError<
            TErrors,
            K
          >;
        }[keyof TErrors & string]);

/** One attempt at handling a queue message. */
export interface QueueHandlerAttempt<
  TErrors extends ErrorDefinitions = Record<string, never>,
> {
  readonly attemptNumber: number;
  readonly status: Exclude<AttemptStatus, "cancelled">;
  readonly startedAt: Date;
  /** When the attempt ended; `null` while it runs. */
  readonly endedAt: Date | null;
  /** Set when `status` is `failed`. */
  readonly error: QueueHandlerAttemptError<TErrors> | null;
  /** Whether this attempt's failure moved the message to the dead letters. */
  readonly deadLetter: boolean;
  /** Set when `status` is `interrupted`. */
  readonly interruption: AttemptInterruption | null;
}

/**
 * The error fields a query over attempts can filter and sort on: those of
 * every error kind, so a predicate can test `error.code` or `error.type`
 * whichever kind the attempt recorded.
 */
export interface AttemptErrorWhereTemplate {
  readonly code: string | null;
  readonly type: string | null;
  readonly message: string | null;
  readonly details: unknown;
}

/** Query template over step attempts. */
export type StepAttemptWhereTemplate = StepAttempt;

/** Query template over topic consumer attempts. */
export type TopicConsumerAttemptWhereTemplate = TopicConsumerAttempt;

/** Query template over queue attempts; see {@link AttemptErrorWhereTemplate}. */
export interface QueueHandlerAttemptWhereTemplate {
  readonly attemptNumber: number;
  readonly status: Exclude<AttemptStatus, "cancelled">;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly error: AttemptErrorWhereTemplate | null;
  readonly deadLetter: boolean;
  readonly interruption: AttemptInterruption | null;
}

/** Query template over request attempts; see {@link AttemptErrorWhereTemplate}. */
export interface RequestHandlerAttemptWhereTemplate {
  readonly attemptNumber: number;
  readonly status: AttemptStatus;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
  readonly error: AttemptErrorWhereTemplate | null;
  readonly manual: boolean;
  readonly interruption: AttemptInterruption | null;
  readonly cancelReason: RequestAttemptCancelReason | null;
}

// =============================================================================
// REQUEST HANDLER ERRORS
// =============================================================================

export type RequestErrorDisposition = {
  readonly manual: boolean;
};

export type RequestErrorFactories<TErrors extends ErrorDefinitions> = {
  [K in keyof TErrors & string]: TErrors[K] extends true
    ? (
        message: string,
        options: RequestErrorDisposition,
      ) => RequestHandlerDeclaredError<K, undefined>
    : TErrors[K] extends StandardSchemaV1<unknown, unknown>
      ? (
          message: string,
          details: SchemaInvocationInput<TErrors[K]>,
          options: RequestErrorDisposition,
        ) => RequestHandlerDeclaredError<
          K,
          StandardSchemaV1.InferOutput<TErrors[K]>
        >
      : never;
};

export class RequestHandlerDeclaredError<
  TCode extends string = string,
  TDetails = unknown,
> extends Error {
  readonly code: TCode;
  readonly details: TDetails;
  readonly manual: boolean;

  constructor(
    code: TCode,
    message: string,
    details: TDetails,
    manual: boolean,
  ) {
    super(message);
    this.name = "RequestHandlerDeclaredError";
    this.code = code;
    this.details = details;
    this.manual = manual;
  }
}

export type RequestHandlerAttemptDetails<TDetails> = QueueHandlerAttemptDetails<TDetails>;

/** A declared request handler error, as a failed attempt records it. */
export type DeclaredRequestHandlerAttemptError<
  TErrors extends ErrorDefinitions,
  TCode extends keyof TErrors & string,
> = {
  readonly code: TCode;
  readonly type: null;
  readonly message: string;
  readonly details: TErrors[TCode] extends true
    ? undefined
    : RequestHandlerAttemptDetails<
        StandardSchemaV1.InferOutput<
          Extract<TErrors[TCode], StandardSchemaV1<unknown, unknown>>
        >
      >;
};

export type RequestHandlerAttemptError<
  TErrors extends ErrorDefinitions = Record<string, never>,
> =
  | UnhandledHandlerAttemptError
  | ([keyof TErrors & string] extends [never]
      ? never
      : {
          [K in keyof TErrors & string]: DeclaredRequestHandlerAttemptError<
            TErrors,
            K
          >;
        }[keyof TErrors & string]);

/**
 * Why a request handler attempt was cancelled: the request ended while it
 * ran.
 *
 * - `request_cancelled`: its workflow cancelled the request.
 * - `resolved`: an operator resolved the request.
 * - `escalated`: an operator moved the request to manual.
 * - `skipped`: an operator skipped the compensation.
 */
export type RequestAttemptCancelReason =
  | "request_cancelled"
  | "resolved"
  | "escalated"
  | "skipped";

/** One attempt at handling a request or a request compensation. */
export interface RequestHandlerAttempt<
  TErrors extends ErrorDefinitions = Record<string, never>,
> {
  readonly attemptNumber: number;
  readonly status: AttemptStatus;
  readonly startedAt: Date;
  /** When the attempt ended; `null` while it runs. */
  readonly endedAt: Date | null;
  /** Set when `status` is `failed`. */
  readonly error: RequestHandlerAttemptError<TErrors> | null;
  /** Whether this attempt's failure moved the request to manual. */
  readonly manual: boolean;
  /** Set when `status` is `interrupted`. */
  readonly interruption: AttemptInterruption | null;
  /** Set when `status` is `cancelled`. */
  readonly cancelReason: RequestAttemptCancelReason | null;
}

export type RequestUntypedManualEscalationInput = {
  readonly message: string;
  readonly type?: string | null;
  readonly code?: never;
};

export type RequestDeclaredManualEscalationInput<
  TErrors extends ErrorDefinitions,
> = {
  [K in keyof TErrors & string]: TErrors[K] extends true
    ? { readonly code: K; readonly message: string }
    : {
        readonly code: K;
        readonly message: string;
        readonly details: SchemaInvocationInput<
          Extract<TErrors[K], StandardSchemaV1<unknown, unknown>>
        >;
      };
}[keyof TErrors & string];

export type RequestManualEscalationInput<
  TErrors extends ErrorDefinitions = Record<string, never>,
> =
  | RequestUntypedManualEscalationInput
  | ([keyof TErrors & string] extends [never]
      ? never
      : RequestDeclaredManualEscalationInput<TErrors>);

// =============================================================================
// TOPIC CONSUMER ERRORS
// =============================================================================

export type TopicErrorAction = "skip" | "halt" | "retry";

export type TopicErrorDisposition = {
  readonly action: TopicErrorAction;
};

export type TopicErrorFactories<TErrors extends ErrorDefinitions> = {
  [K in keyof TErrors & string]: TErrors[K] extends true
    ? (
        message: string,
        options: TopicErrorDisposition,
      ) => TopicHandlerDeclaredError<K, undefined>
    : TErrors[K] extends StandardSchemaV1<unknown, unknown>
      ? (
          message: string,
          details: SchemaInvocationInput<TErrors[K]>,
          options: TopicErrorDisposition,
        ) => TopicHandlerDeclaredError<
          K,
          StandardSchemaV1.InferOutput<TErrors[K]>
        >
      : never;
};

export class TopicHandlerDeclaredError<
  TCode extends string = string,
  TDetails = unknown,
> extends Error {
  readonly code: TCode;
  readonly details: TDetails;
  readonly action: TopicErrorAction;

  constructor(
    code: TCode,
    message: string,
    details: TDetails,
    action: TopicErrorAction,
  ) {
    super(message);
    this.name = "TopicHandlerDeclaredError";
    this.code = code;
    this.details = details;
    this.action = action;
  }
}

export type HaltWhereTemplate = HaltRecord;

export interface WorkflowExecutionError {
  readonly message: string;
  readonly type: string;
  readonly timestamp: number;
  readonly details?: Record<string, unknown>;
}

export type WorkflowTerminationReason =
  | "deadline_exceeded"
  | "terminated_by_signal"
  | "terminated_by_parent";

// =============================================================================
// HALT STATUS & RECORD
// =============================================================================

/**
 * Durable halt state for workflow execution halts:
 * - `'pending'` — currently halted awaiting patch + replay or termination.
 * - `'resolved'` — resumed past the faulting point via patch + replay.
 * - `'abandoned'` — workflow was terminated (`sigterm` / `sigkill`) while halted.
 */
export type WorkflowHaltStatus = "pending" | "resolved" | "abandoned";

/**
 * Durable halt state for step compensation block halts:
 * - `'pending'` — currently halted awaiting patch + replay or `skip(result)`.
 * - `'resolved'` — resumed past the faulting point via patch + replay.
 * - `'skipped'` — resolved manually by operator `skip(result)`.
 */
export type CompensationBlockHaltStatus =
  | "pending"
  | "resolved"
  | "skipped";

export type HaltStatus = WorkflowHaltStatus | CompensationBlockHaltStatus;

export interface HaltRecord {
  readonly id: number;
  readonly workflowId: string;
  readonly afterStepId: number | null;
  readonly status: HaltStatus;
  readonly errorType: string | null;
  readonly errorMessage: string | null;
  readonly errorStacktrace: string | null;
  readonly errorDetails: JsonInput | undefined;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

// =============================================================================
// OPERATOR-ACTION OUTCOMES & VERBS
// =============================================================================

export type SigkillOutcome =
  | { readonly status: "terminated" }
  | { readonly status: "already_terminal"; readonly current: WorkflowTerminalStatus }
  | { readonly status: "not_found" };

export type SigtermOutcome =
  | { readonly status: "terminated" }
  | { readonly status: "already_terminal"; readonly current: WorkflowTerminalStatus }
  | { readonly status: "not_found" };

export type StepCompensationTerminalStatus = Extract<
  CompensationBlockStatus,
  "completed" | "skipped"
>;

export type RequestCompensationTerminalStatus = Extract<
  RequestCompensationStatus,
  "completed" | "skipped"
>;

export type SkipOutcome<
  TTerminal extends string = StepCompensationTerminalStatus,
> =
  | { readonly status: "skipped" }
  | { readonly status: "already_terminal"; readonly current: TTerminal }
  | { readonly status: "not_found" };

/**
 * Operator-action verbs on globally addressable workflows.
 *
 * Workflows do not expose `skip` (their body is stateful); halted workflows
 * exit via patch + replay or `sigterm` / `sigkill`.
 */
export interface WorkflowOperatorActions {
  sigkill(): Promise<SigkillOutcome>;
  sigterm(): Promise<SigtermOutcome>;
}

/**
 * Operator-action verbs on isolated step compensation blocks.
 *
 * `skip` is valid on any non-terminal compensation block (halted or running),
 * abandoning a running `undo` and recording the operator-supplied result.
 */
export interface CompensationBlockOperatorActions<TResult> {
  skip(
    ...args: [TResult] extends [void] ? [] : [result: TResult]
  ): Promise<SkipOutcome<StepCompensationTerminalStatus>>;
}

// =============================================================================
// RESULT TYPES — TERMINAL WAIT
// =============================================================================

export type WorkflowResult<T, TError = WorkflowExecutionError> =
  | { ok: true; status: "completed"; data: T }
  | { ok: false; status: "failed"; error: TError }
  | {
      ok: false;
      status: "terminated";
      reason: WorkflowTerminationReason;
    };

export type WorkflowWaitResult<T, TError = WorkflowExecutionError> =
  | WorkflowResult<T, TError>
  | { ok: false; status: "not_found" };

// =============================================================================
// RESULT TYPES — EXTERNAL CHANNELS, STREAMS, EVENTS, ATTRIBUTES
// =============================================================================

export type ChannelSendResult =
  | { ok: true; status: "sent" }
  | { ok: false; status: "not_found" };

export type StreamReadResult<T> =
  | { ok: true; status: "read"; data: T; offset: number }
  | { ok: false; status: "never" }
  | { ok: false; status: "not_found" };

export type StreamReadNowaitResult<T> =
  | { ok: true; status: "read"; data: T; offset: number }
  | { ok: false; status: "not_set" }
  | { ok: false; status: "never" }
  | { ok: false; status: "not_found" };

export type EventWaitResult =
  | { ok: true; status: "set" }
  | { ok: false; status: "never" }
  | { ok: false; status: "not_found" };

export type EventCheckResult =
  | { ok: true; status: "set" }
  | { ok: false; status: "not_set" }
  | { ok: false; status: "never" }
  | { ok: false; status: "not_found" };

export type AttributeGetResult<T> =
  | { ok: true; status: "ok"; value: T; version: number }
  | { ok: false; status: "never" }
  | { ok: false; status: "not_found" };

export type AttributeGetNowaitResult<T> =
  | { ok: true; status: "ok"; value: T; version: number }
  | { ok: false; status: "not_set" }
  | { ok: false; status: "never" }
  | { ok: false; status: "not_found" };

// =============================================================================
// EXTERNAL WAIT OPTIONS
// =============================================================================

export interface ExternalWaitOptions {
  signal?: AbortSignal;
}
