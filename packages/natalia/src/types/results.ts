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

export interface Failure {
  readonly startedAt: Date;
  readonly failedAt: Date;
  readonly message: string | null;
  readonly type: string | null;
  readonly details: JsonInput | undefined;
}

export interface Attempt extends Failure {
  readonly attemptNumber: number;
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

export type DeclaredQueueHandlerAttempt<
  TErrors extends ErrorDefinitions,
  TCode extends keyof TErrors & string,
> = {
  readonly attemptNumber: number;
  readonly deadLetter: boolean;
  readonly code: TCode;
  readonly message: string;
  readonly details: TErrors[TCode] extends true
    ? undefined
    : QueueHandlerAttemptDetails<
        StandardSchemaV1.InferOutput<
          Extract<TErrors[TCode], StandardSchemaV1<unknown, unknown>>
        >
      >;
};

export type UnhandledQueueHandlerAttempt = {
  readonly attemptNumber: number;
  readonly deadLetter: boolean;
  readonly code: null;
  readonly message: string | null;
  readonly type: string | null;
  readonly details: { readonly status: "unspecified" };
};

export type QueueHandlerAttempt<
  TErrors extends ErrorDefinitions = Record<string, never>,
> =
  | UnhandledQueueHandlerAttempt
  | ([keyof TErrors & string] extends [never]
      ? never
      : {
          [K in keyof TErrors & string]: DeclaredQueueHandlerAttempt<
            TErrors,
            K
          >;
        }[keyof TErrors & string]);

export type AttemptWhereTemplate = Attempt;

export type QueueHandlerAttemptWhereTemplate<
  TErrors extends ErrorDefinitions = Record<string, never>,
> = QueueHandlerAttempt<TErrors>;

export type RequestHandlerAttemptWhereTemplate<
  TErrors extends ErrorDefinitions = Record<string, never>,
> = RequestHandlerAttempt<TErrors>;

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

export type DeclaredRequestHandlerAttempt<
  TErrors extends ErrorDefinitions,
  TCode extends keyof TErrors & string,
> = {
  readonly attemptNumber: number;
  readonly manual: boolean;
  readonly code: TCode;
  readonly message: string;
  readonly details: TErrors[TCode] extends true
    ? undefined
    : RequestHandlerAttemptDetails<
        StandardSchemaV1.InferOutput<
          Extract<TErrors[TCode], StandardSchemaV1<unknown, unknown>>
        >
      >;
};

export type UnhandledRequestHandlerAttempt = {
  readonly attemptNumber: number;
  readonly manual: boolean;
  readonly code: null;
  readonly message: string | null;
  readonly type: string | null;
  readonly details: { readonly status: "unspecified" };
};

export type RequestHandlerAttempt<
  TErrors extends ErrorDefinitions = Record<string, never>,
> =
  | UnhandledRequestHandlerAttempt
  | ([keyof TErrors & string] extends [never]
      ? never
      : {
          [K in keyof TErrors & string]: DeclaredRequestHandlerAttempt<
            TErrors,
            K
          >;
        }[keyof TErrors & string]);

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
