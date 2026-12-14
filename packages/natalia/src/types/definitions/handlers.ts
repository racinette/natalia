import type { JsonSchemaConstraint } from "../json-input";
import type { StandardSchemaV1 } from "../standard-schema";
import type { ErrorDefinitions } from "./errors";
import type { RequestCompensationConfig } from "./requests";
import type { RequestCompensationInfo } from "./steps";
import type {
  QueueErrorFactories,
  RequestErrorFactories,
  TopicErrorFactories,
} from "../results";
import type { RetryPolicyOptions } from "./policies";
import type { WhereFn } from "../search-query";

/**
 * Function returned by client/runtime handler registration APIs.
 */
export type Unsubscribe = () => void;

/**
 * Runtime opts passed to retried handlers (abort signal per attempt).
 */
export interface HandlerContext {
  readonly signal: AbortSignal;
}

/**
 * Step `execute` context — decoded `args` and per-attempt `signal`.
 *
 * Steps require an `args` schema, so `args` is always present. There is no
 * `errors` map: step failures use thrown errors / `AttemptError`.
 */
export interface StepExecuteContext<
  TArgsSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
> extends HandlerContext {
  readonly args: StandardSchemaV1.InferOutput<TArgsSchema>;
}

/**
 * Queue handler context for the handler body (retried attempts).
 *
 * The handler receives decoded `ctx.message`, `ctx.signal`, and `ctx.errors`.
 * When the queue declares an `errors` map, `ctx.errors` exposes a factory per
 * code. Queues with no declared errors omit usable factories — only unhandled
 * throws remain.
 */
export interface QueueHandlerContext<
  TErrors extends ErrorDefinitions = Record<string, never>,
  TMessage = unknown,
> extends HandlerContext {
  readonly message: TMessage;
  readonly errors: QueueErrorFactories<TErrors>;
}

/**
 * Retry policy for queue handler registration.
 *
 * A failing message is retried until it succeeds, its TTL runs out
 * (`ttl_expired`), or the handler throws `ctx.errors.X(..., { deadLetter: true })`.
 * The TTL is the time limit to rely on. `maxAttempts` additionally caps the
 * number of attempts; attempts abandoned by a shutdown or a crash count too,
 * so `maxAttempts: 1` never runs a message twice. Omitted or `null`: no cap.
 */
export interface QueueHandlerRetryPolicy extends RetryPolicyOptions {
  readonly maxAttempts?: number | null;
}

/**
 * Terminal queue message status.
 */
export type QueueTerminalStatus = "processed" | "dead_lettered";

/**
 * Terminal forward request status (`manual` is non-terminal).
 */
export type RequestTerminalStatus = "resolved" | "cancelled";

/**
 * Request handler context for the forward handler body (retried attempts).
 *
 * The handler receives decoded `ctx.payload`, `ctx.signal`, and `ctx.errors`.
 * `ctx.errors` factories require `{ manual }` on every call.
 */
export interface RequestHandlerContext<
  TErrors extends ErrorDefinitions = Record<string, never>,
  TPayload = unknown,
> extends HandlerContext {
  readonly payload: TPayload;
  readonly errors: RequestErrorFactories<TErrors>;
}

/**
 * Request compensation handler context — original payload, forward outcome,
 * and the compensation block's own `errors` map. `return` reports outcome;
 * `throw ctx.errors.X(..., { manual })` chooses retry vs manual escalation.
 */
export interface RequestCompensationHandlerContext<
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
  TPayload = unknown,
  TForwardResponse = unknown,
  TForwardErrors extends ErrorDefinitions = Record<string, never>,
> extends HandlerContext {
  readonly payload: TPayload;
  readonly forward: RequestCompensationInfo<TForwardResponse, TForwardErrors>;
  readonly errors: RequestErrorFactories<TCompensationErrors>;
}

/**
 * Retry policy for forward request handler registration.
 *
 * `maxAttempts: null` retries without an attempt cap until the handler returns
 * a response, the workflow call cancels/times out, or `throw ctx.errors.X(..., {
 * manual: true })`.
 */
export interface RequestHandlerRetryPolicy extends RetryPolicyOptions {
  readonly maxAttempts?: number | null;
  readonly totalTimeoutSeconds?: number;
}

export type RequestCompensationHandlerReturn<
  TCompensation extends RequestCompensationConfig<any, any>,
> = TCompensation extends RequestCompensationConfig<infer TResultSchema, any>
  ? TResultSchema extends StandardSchemaV1<unknown, unknown>
    ? StandardSchemaV1.InferInput<TResultSchema>
    : never
  : never;

/**
 * Compensation handler registration nested under
 * {@link RequestHandlerRegistrationOptions.compensation}.
 *
 * When `handler` is set, `retryPolicy` is required.
 */
export type RequestCompensationRegistrationOptions<
  TPayload = unknown,
  TForwardResponse = unknown,
  TCompensation extends RequestCompensationConfig<any, any> = RequestCompensationConfig<
    JsonSchemaConstraint,
    Record<string, never>
  >,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
  TForwardErrors extends ErrorDefinitions = Record<string, never>,
> =
  | {
      readonly handler: (
        ctx: RequestCompensationHandlerContext<
          TCompensationErrors,
          TPayload,
          TForwardResponse,
          TForwardErrors
        >,
      ) => Promise<RequestCompensationHandlerReturn<TCompensation>>;
      readonly retryPolicy: RequestCompensationRetryOptions;
      readonly maxConcurrent?: number;
    }
  | {
      readonly handler?: never;
      readonly retryPolicy?: never;
      readonly maxConcurrent?: never;
    };

/**
 * Client-side forward request handler registration options.
 */
export type RequestHandlerRegistrationOptions<
  TErrors extends ErrorDefinitions = Record<string, never>,
  TPayload = unknown,
  TResponse = unknown,
  TCompensation extends RequestCompensationConfig<any, any> | undefined = undefined,
  TCompensationErrors extends ErrorDefinitions = Record<string, never>,
> = {
  readonly retryPolicy?: RequestHandlerRetryPolicy;
  readonly maxConcurrent?: number;
} & ([TCompensation] extends [undefined]
  ? { readonly compensation?: never }
  : {
      readonly compensation?: RequestCompensationRegistrationOptions<
        TPayload,
        TResponse,
        Extract<TCompensation, RequestCompensationConfig<any, any>>,
        TCompensationErrors,
        TErrors
      >;
    });

// =============================================================================
// TOPIC CONSUMERS
// =============================================================================

/**
 * One delivered topic record item inside a batch consumer handler.
 */
export interface TopicDeliveredRecord<TRecord = unknown, TMetadata = undefined> {
  readonly id: number;
  readonly record: TRecord;
  readonly metadata: TMetadata;
}

/**
 * Single-record topic consumer handler context (`client.topics.<name>.registerConsumer`).
 */
export interface TopicConsumerContext<
  TErrors extends ErrorDefinitions = Record<string, never>,
  TRecord = unknown,
  TMetadata = undefined,
> extends HandlerContext {
  readonly id: number;
  readonly record: TRecord;
  readonly metadata: TMetadata;
  readonly errors: TopicErrorFactories<TErrors>;
}

/**
 * Batch topic consumer handler context (`client.topics.<name>.registerBatchConsumer`).
 */
export interface TopicBatchConsumerContext<
  TErrors extends ErrorDefinitions = Record<string, never>,
  TRecord = unknown,
  TMetadata = undefined,
> extends HandlerContext {
  readonly records: readonly TopicDeliveredRecord<TRecord, TMetadata>[];
  readonly errors: TopicErrorFactories<TErrors>;
}

/**
 * Retry policy for topic consumer handlers.
 *
 * A failing record is retried until it succeeds, the handler throws
 * `ctx.errors.X(..., { action: "skip" | "halt" })`, or a limit is reached;
 * `onRetriesExhausted` then decides what happens.
 */
export interface TopicConsumerRetryPolicy extends RetryPolicyOptions {
  /**
   * Stop retrying a record this many seconds after its first attempt. The
   * limit to rely on. Omitted: no time limit.
   */
  readonly totalTimeoutSeconds?: number;
  /** Cap on the number of attempts at a record. Omitted or `null`: no cap. */
  readonly maxAttempts?: number | null;
}

/**
 * Batch flush window (`maxRecords` size cap OR `intervalSeconds` timer).
 */
export interface TopicBatchOptions {
  readonly maxRecords: number;
  readonly intervalSeconds: number;
}

export type TopicFailureDisposition = "skip" | "halt";

export type TopicFilterTemplate<TRecord, TMetadata> = [TMetadata] extends [undefined]
  ? { readonly record: TRecord }
  : { readonly record: TRecord; readonly metadata: TMetadata };

export interface TopicConsumerRegistrationOptions<
  TRecord = unknown,
  TMetadata = undefined,
  TErrors extends ErrorDefinitions = Record<string, never>,
> {
  readonly errors?: TErrors;
  readonly filter?: WhereFn<TopicFilterTemplate<TRecord, TMetadata>>;
  /** Omitted: retry with the default backoff and no limit. */
  readonly retryPolicy?: TopicConsumerRetryPolicy;
  /** What happens to a record once a retry limit is reached. Default `"halt"`. */
  readonly onRetriesExhausted?: TopicFailureDisposition;
  readonly onOffsetExpired?: TopicFailureDisposition;
}

export interface TopicBatchConsumerRegistrationOptions<
  TRecord = unknown,
  TMetadata = undefined,
  TErrors extends ErrorDefinitions = Record<string, never>,
> extends TopicConsumerRegistrationOptions<TRecord, TMetadata, TErrors> {
  readonly batch: TopicBatchOptions;
}

/**
 * Options for retried handlers.
 */
export interface RequestCompensationRetryOptions extends RetryPolicyOptions {
  /** Cap on the number of attempts. Omitted or `null`: no cap. */
  readonly maxAttempts?: number | null;
  readonly totalTimeoutSeconds?: number;
}
