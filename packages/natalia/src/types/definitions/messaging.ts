import type { JsonSchemaConstraint } from "../json-input";
import type { ErrorDefinitions } from "./errors";
import type { QueueHandlerRetryPolicy } from "./handlers";
import type { RetentionValue, TimeBoundary } from "./policies";

/**
 * Workflow-side queue enqueue options (buffered; no operator session).
 *
 * `priority`: higher values are more urgent (default `0`).
 *
 * `delay`: omit or `0` = immediate; `number` = commit-relative seconds;
 * `Date` = absolute eligible time.
 *
 * `ttl`: omit = use the queue definition's `defaultTtl` (required on enqueue
 * when the definition has no default); `null` = never expires; `number` =
 * processing window in seconds measured from eligibility; `Date` = absolute expiry.
 */
export type QueueEnqueueOptions = {
  readonly priority?: number;
  readonly delay?: TimeBoundary;
  readonly ttl?: TimeBoundary | null;
};

/**
 * Enqueue options when the queue definition does not declare `defaultTtl`.
 */
export type QueueEnqueueOptionsWithRequiredTtl = QueueEnqueueOptions & {
  readonly ttl: TimeBoundary | null;
};

/**
 * Client-side queue handler registration options (runtime-owned IO).
 */
export interface QueueHandlerRegistrationOptions {
  /** Omitted: retry with the default backoff until the message's TTL runs out. */
  readonly retryPolicy?: QueueHandlerRetryPolicy;
  readonly maxConcurrent?: number;
}

/**
 * Queue definition — created via `defineQueue()`.
 *
 * Data-only: handlers register on `client.queues.<definitionName>`.
 */
export interface QueueDefinition<
  TName extends string = string,
  TMessageSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TErrors extends ErrorDefinitions = Record<string, never>,
  TDefaultTtl extends TimeBoundary | null | undefined = undefined,
> {
  readonly name: TName;
  /** Message schema for enqueued payloads and decoded handler messages. */
  readonly message: TMessageSchema;
  /** Optional declared handler error codes (`true` or schema per code). */
  readonly errors?: TErrors;
  /** Default enqueue delay. Omit = `0` (immediate). */
  readonly defaultDelay?: TimeBoundary;
  /** Default message TTL. Omit at definition time = enqueue must pass `ttl`. */
  readonly defaultTtl?: TDefaultTtl;
  /** Archive retention in seconds for `processed` messages, or `null` to keep forever. */
  readonly retention?: RetentionValue;
  /** Retention in seconds for `dead_lettered` messages, or `null` to keep forever. */
  readonly deadLetterRetention?: RetentionValue;
}

/**
 * Map of queue definitions.
 */
export type QueueDefinitions = Record<
  string,
  QueueDefinition<
    string,
    JsonSchemaConstraint,
    ErrorDefinitions,
    TimeBoundary | null | undefined
  >
>;

/**
 * Topic definition — created via `defineTopic()`.
 *
 * Data-only: consumers register on `client.topics.<definitionName>`.
 */
export interface TopicDefinition<
  TName extends string = string,
  TRecordSchema extends JsonSchemaConstraint = JsonSchemaConstraint,
  TMetadataSchema extends JsonSchemaConstraint | undefined = undefined,
> {
  readonly name: TName;
  /** Record schema for published payloads and decoded consumer records. */
  readonly record: TRecordSchema;
  /** Optional metadata schema attached to published records. */
  readonly metadata?: TMetadataSchema;
  /** Per-topic record retention in seconds from publish, or `null` to keep forever. */
  readonly retention?: RetentionValue;
}

/**
 * Map of topic definitions.
 */
export type TopicDefinitions = Record<
  string,
  TopicDefinition<string, JsonSchemaConstraint, JsonSchemaConstraint | undefined>
>;
