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
