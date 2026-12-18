// =============================================================================
// TIME & RETRY POLICIES
// =============================================================================

/**
 * Universal wall-clock time bound across Natalia:
 * - `number` — relative duration in seconds
 * - `Date` — absolute point in time
 */
export type TimeBoundary = number | Date;

/**
 * Retry **strategy** for a retried operation (step definition default, per-call
 * `retry` override, handler registration, and similar).
 *
 * Stop conditions (`maxAttempts`, wall-clock `timeout` on the workflow call) live
 * on the **call site** (`StepBoundary` / `timeout` option), not here. Without a
 * caller timeout, a step retries according to this policy until `execute`
 * succeeds or the workflow is terminated.
 */
export interface RetryPolicyOptions {
  /** Initial retry interval in seconds (default: 1) */
  intervalSeconds?: number;
  /** Backoff multiplier (default: 2) */
  backoffRate?: number;
  /** Maximum retry interval cap in seconds (default: 300) */
  maxIntervalSeconds?: number;
  /** Per-attempt timeout in seconds (default: no timeout) */
  timeoutSeconds?: number;
}

/**
 * Optional start delay and execution deadline for workflow invocations.
 *
 * - `delay`: relative seconds or absolute `Date` before the workflow becomes eligible.
 * - `deadline`: execution window measured from eligibility (when numeric seconds)
 *   or absolute timestamp (`Date`).
 */
export interface DeadlineOptions {
  readonly delay?: TimeBoundary;
  readonly deadline?: TimeBoundary;
}

/**
 * Required invocation field: when the schema decodes to `undefined`, callers
 * must pass the key with value `undefined` (omission is not allowed).
 */
export type RequiredInvocationField<
  K extends string,
  T,
> = [T] extends [undefined] ? { readonly [P in K]: undefined } : { readonly [P in K]: T };

/**
 * Base invocation options bag for workflow starts and child calls (positional
 * `args` is passed as the first argument).
 */
export type WorkflowInvocationOptions<TMetadataInput> =
  RequiredInvocationField<"metadata", TMetadataInput> & {
    /** Optional deterministic RNG seed override for the workflow instance. */
    readonly seed?: string;
  } & DeadlineOptions;

// =============================================================================
// RETENTION
// =============================================================================

/**
 * Archive or log retention duration in seconds, or `null` to retain rows
 * indefinitely.
 */
export type RetentionValue = number | null;

/**
 * Storage-wide retention durations by entity category (in seconds, or `null`
 * to retain indefinitely). Any omitted category defaults to `null`.
 */
export interface RetentionPolicy {
  /** Archive retention in seconds for terminal workflows, or `null` to keep forever. */
  readonly workflows?: RetentionValue;
  /** Archive retention in seconds for terminal requests and request compensations, or `null` to keep forever. */
  readonly requests?: RetentionValue;
  /** Archive retention in seconds for processed queue messages, or `null` to keep forever. */
  readonly queues?: RetentionValue;
  /** Retention in seconds for dead-lettered queue messages, or `null` to keep forever. */
  readonly deadLetters?: RetentionValue;
  /** Retention in seconds for topic records from publish, or `null` to keep forever. */
  readonly topics?: RetentionValue;
  /** Archive retention in seconds for deleted schedules, or `null` to keep forever. */
  readonly schedules?: RetentionValue;
}

/**
 * Storage driver retention configuration:
 * - A scalar `RetentionValue` (`number | null`) sets archive and topic
 *   retention (`workflows`, `requests`, `queues`, `topics`, `schedules`) while
 *   keeping `deadLetters` retained until explicitly purged/retried.
 * - A `RetentionPolicy` object sets each category independently (omitted
 *   categories default to `null`).
 */
export type RetentionConfig = RetentionValue | RetentionPolicy;

/** Normalized retention policy with every category resolved to `number | null`. */
export interface ResolvedRetentionPolicy {
  readonly workflows: RetentionValue;
  readonly requests: RetentionValue;
  readonly queues: RetentionValue;
  readonly deadLetters: RetentionValue;
  readonly topics: RetentionValue;
  readonly schedules: RetentionValue;
}
