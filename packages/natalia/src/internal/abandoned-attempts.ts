/**
 * How a queue or request worker closes an attempt it abandons when it stops:
 * the attempt is recorded as failed with this error and the item is eligible
 * again at once, without backoff and without escalating, for the next worker.
 */
export const WORKER_SHUTDOWN_FAILURE = {
  code: null,
  message: "The worker stopped during this attempt",
  errorType: "WorkerShutdown",
  details: { status: "unspecified" as const },
  nextEligibleAt: null,
} as const;

/**
 * How storage closes the open attempt of a queue message, request or request
 * compensation when another worker claims it after its lease ran out: the
 * worker that held it stopped renewing (a crashed process) without recording
 * an outcome.
 */
export const LEASE_EXPIRED_FAILURE = {
  code: null,
  message: "The worker's lease ran out during this attempt",
  errorType: "LeaseExpired",
  details: { status: "unspecified" as const },
} as const;

/**
 * How a worker closes an attempt it claims after an interrupted one used up
 * the retry limit: the handler is not run, and the item is exhausted at once
 * (dead-lettered, or moved to manual). An interrupted attempt counts like any
 * other, so a cap of one attempt never runs a handler twice.
 */
export const RETRIES_EXHAUSTED_FAILURE = {
  code: null,
  message: "No retries remained after an interrupted attempt; the handler was not run",
  errorType: "RetriesExhausted",
  details: { status: "unspecified" as const },
  nextEligibleAt: null,
} as const;

/**
 * How storage closes a topic consumer attempt left open by a worker that
 * stopped without recording an outcome (a crashed process), when the next
 * attempt at the same records starts.
 */
export const WORKER_LOST_FAILURE = {
  code: null,
  message: "The worker stopped during this attempt without recording an outcome",
  errorType: "WorkerLost",
  details: { status: "unspecified" as const },
} as const;
