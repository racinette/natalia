import { randomUUID } from "node:crypto";
import {
  RETRIES_EXHAUSTED_FAILURE,
  WORKER_SHUTDOWN_FAILURE,
} from "./abandoned-attempts";
import type {
  DeadLetterReason,
  QueueHandlerRegistrationOptions,
} from "../types";
import { QueueHandlerDeclaredError } from "../types/results";
import type { StandardSchemaV1 } from "../types/standard-schema";
import { SYSTEM_CLOCK, resolveLeaseSeconds, type ClockTimerHandle } from "./clock";
import { keepLeaseAlive } from "./lease-keeper";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "./standard-schema";
import type {
  ClaimedQueueTask,
  RegisteredQueueMeta,
  StorageBackend,
} from "./storage-backend";

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

export function buildQueueErrorFactories(
  queueName: string,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
): Record<string, (...args: unknown[]) => QueueHandlerDeclaredError> {
  const factories: Record<
    string,
    (...args: unknown[]) => QueueHandlerDeclaredError
  > = {};
  if (!errorDefs) return factories;

  for (const [code, errDef] of Object.entries(errorDefs)) {
    if (errDef === true) {
      factories[code] = (message: unknown, opts: unknown) => {
        const deadLetter = Boolean(
          opts &&
            typeof opts === "object" &&
            (opts as { deadLetter?: boolean }).deadLetter,
        );
        return new QueueHandlerDeclaredError(
          code,
          String(message ?? ""),
          undefined,
          deadLetter,
        );
      };
    } else if (isStandardSchema(errDef)) {
      factories[code] = (message: unknown, details: unknown, opts: unknown) => {
        const validated = validateStandardSchemaSync(
          errDef,
          details,
          `${queueName}.errors.${code}`,
        );
        const deadLetter = Boolean(
          opts &&
            typeof opts === "object" &&
            (opts as { deadLetter?: boolean }).deadLetter,
        );
        return new QueueHandlerDeclaredError(
          code,
          String(message ?? ""),
          validated,
          deadLetter,
        );
      };
    }
  }
  return factories;
}

function raceWithAttemptAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  abortReason: () => Error,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export interface RunningQueueWorker {
  readonly unsubscribe: () => void;
  readonly stop: () => Promise<void>;
}

/**
 * Start a competing background worker pump for a registered queue handler.
 */
export function startQueueHandlerWorker<TRaw>(params: {
  readonly backend: StorageBackend<TRaw>;
  readonly queueMeta: RegisteredQueueMeta;
  readonly handler: (ctx: unknown) => Promise<void>;
  readonly options: QueueHandlerRegistrationOptions;
  readonly pollIntervalMs?: number;
  readonly leaseSeconds?: number;
}): RunningQueueWorker {
  const { backend, queueMeta, handler, options } = params;
  const workerId = `queue-worker-${randomUUID().slice(0, 8)}`;
  const clock = backend.clock ?? SYSTEM_CLOCK;
  const pollMs = params.pollIntervalMs ?? 100;
  const leaseSeconds = resolveLeaseSeconds(clock, params.leaseSeconds ?? 30);
  const maxConcurrent = options.maxConcurrent ?? 10;

  let stopped = false;
  const active = new Map<
    string,
    { readonly abort: AbortController; readonly promise: Promise<void> }
  >();
  const retryTimers = new Set<ClockTimerHandle>();

  let pumpBusy = false;
  let pumpQueued = false;

  const errorFactories = buildQueueErrorFactories(
    queueMeta.name,
    queueMeta.errors,
  );

  const scheduleDelayedPump = (delayMs: number) => {
    if (stopped) return;
    const timer = clock.setTimeout(() => {
      retryTimers.delete(timer);
      schedulePump();
    }, Math.max(5, delayMs));
    timer.unref();
    retryTimers.add(timer);
  };

  // A claim this worker abandons at shutdown goes back to the queue at once
  // instead of waiting out its lease.
  const releaseClaim = (task: ClaimedQueueTask): Promise<void> =>
    backend
      .recordQueueAttemptFailure({
        queueName: queueMeta.name,
        messageId: task.id,
        attemptNumber: task.attemptNumber,
        deadLetter: false,
        deadLetterReason: null,
        ...WORKER_SHUTDOWN_FAILURE,
      })
      .then(
        () => undefined,
        () => undefined,
      );

  const executeTask = async (
    task: ClaimedQueueTask,
    abortCtrl: AbortController,
  ): Promise<void> => {
    const policy = options.retryPolicy ?? {};
    const intervalSeconds = policy.intervalSeconds ?? 1;
    const backoffRate = policy.backoffRate ?? 2;
    const maxIntervalSeconds = policy.maxIntervalSeconds ?? 300;
    const maxAttempts = policy.maxAttempts ?? null;
    const timeoutSeconds = policy.timeoutSeconds;

    // The previous attempt was interrupted and used the last one allowed.
    if (maxAttempts !== null && task.cycleAttemptNumber > maxAttempts) {
      await backend.recordQueueAttemptFailure({
        queueName: queueMeta.name,
        messageId: task.id,
        attemptNumber: task.attemptNumber,
        deadLetter: true,
        deadLetterReason: "max_attempts",
        ...RETRIES_EXHAUSTED_FAILURE,
      });
      return;
    }

    let timedOutPerAttempt = false;
    let ttlExpired = false;
    const timers: ClockTimerHandle[] = [];

    if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
      timers.push(
        clock.setTimeout(() => {
          timedOutPerAttempt = true;
          abortCtrl.abort();
        }, timeoutSeconds * 1000),
      );
    }

    if (task.expiresAt) {
      const rem = Math.max(0, task.expiresAt.getTime() - clock.now());
      timers.push(
        clock.setTimeout(() => {
          ttlExpired = true;
          abortCtrl.abort();
        }, rem),
      );
    }

    // 1. Validate stored payload before handler invocation (`invalid_payload` dead-letter reason).
    let decodedMessage: unknown;
    try {
      decodedMessage = queueMeta.messageSchema
        ? await validateStandardSchema(
            queueMeta.messageSchema,
            task.payload,
            `${queueMeta.name}.message`,
          )
        : task.payload;
    } catch (validationErr) {
      for (const t of timers) t.cancel();
      const errMsg =
        validationErr instanceof Error
          ? validationErr.message
          : String(validationErr);
      const errType =
        validationErr instanceof Error ? validationErr.name : "ValidationError";
      await backend.recordQueueAttemptFailure({
        queueName: queueMeta.name,
        messageId: task.id,
        attemptNumber: task.attemptNumber,
        deadLetter: true,
        deadLetterReason: "invalid_payload",
        code: null,
        message: errMsg,
        errorType: errType,
        details: { status: "unspecified" as const },
        nextEligibleAt: null,
      });
      return;
    }

    // 2. Invoke user queue handler
    try {
      await raceWithAttemptAbort(
        handler({
          message: decodedMessage,
          signal: abortCtrl.signal,
          errors: errorFactories,
        }),
        abortCtrl.signal,
        () =>
          new Error(
            ttlExpired
              ? "Queue message TTL expired"
              : timedOutPerAttempt
                ? "Queue handler attempt timeout exceeded"
                : "Queue handler aborted",
          ),
      );

      if (abortCtrl.signal.aborted && !timedOutPerAttempt && !ttlExpired) {
        if (stopped) await releaseClaim(task);
        return;
      }

      if (ttlExpired || (task.expiresAt && clock.now() >= task.expiresAt.getTime())) {
        await backend.recordQueueAttemptFailure({
          queueName: queueMeta.name,
          messageId: task.id,
          attemptNumber: task.attemptNumber,
          deadLetter: true,
          deadLetterReason: "ttl_expired",
          code: null,
          message: "Queue message TTL expired before acknowledgement",
          errorType: "TtlExpiredError",
          details: { status: "unspecified" as const },
          nextEligibleAt: null,
        });
        return;
      }

      await backend.completeQueueMessageAttempt(
        queueMeta.name,
        task.id,
        task.attemptNumber,
      );
    } catch (err) {
      // Shutdown / unsubscribe abort: hand the message back to the queue.
      if (abortCtrl.signal.aborted && !timedOutPerAttempt && !ttlExpired) {
        if (stopped) await releaseClaim(task);
        return;
      }

      const isDeclared =
        err instanceof QueueHandlerDeclaredError &&
        Boolean(
          queueMeta.errors &&
            Object.prototype.hasOwnProperty.call(queueMeta.errors, err.code),
        );

      const errDef = isDeclared ? queueMeta.errors?.[err.code] : undefined;
      const attemptCode = isDeclared ? err.code : null;
      const attemptMessage =
        err instanceof Error ? err.message : String(err);
      const attemptType = isDeclared
        ? null
        : err instanceof Error
          ? err.name
          : "Error";
      const attemptDetails = isDeclared
        ? errDef === true
          ? undefined
          : {
              ok: true as const,
              status: "serialized" as const,
              result: err.details,
            }
        : { status: "unspecified" as const };

      const exhaustedAttempts =
        maxAttempts !== null && task.cycleAttemptNumber >= maxAttempts;
      const pastTtl =
        ttlExpired ||
        (task.expiresAt !== null && clock.now() >= task.expiresAt.getTime());

      let deadLetter = false;
      let deadLetterReason: DeadLetterReason | null = null;

      if (isDeclared && err.deadLetter) {
        deadLetter = true;
        deadLetterReason = "handler_reject";
      } else if (pastTtl) {
        deadLetter = true;
        deadLetterReason = "ttl_expired";
      } else if (exhaustedAttempts) {
        deadLetter = true;
        deadLetterReason = "max_attempts";
      }

      const backoffSecs = Math.min(
        maxIntervalSeconds,
        intervalSeconds * Math.pow(backoffRate, task.cycleAttemptNumber - 1),
      );
      const nextEligibleAt = deadLetter
        ? null
        : new Date(clock.now() + Math.max(0, backoffSecs) * 1000);

      await backend.recordQueueAttemptFailure({
        queueName: queueMeta.name,
        messageId: task.id,
        attemptNumber: task.attemptNumber,
        deadLetter,
        deadLetterReason,
        code: attemptCode,
        message: attemptMessage,
        errorType: attemptType,
        details: attemptDetails,
        nextEligibleAt,
      });

      if (!deadLetter && nextEligibleAt) {
        const wakeAtMs = task.expiresAt
          ? Math.min(nextEligibleAt.getTime(), task.expiresAt.getTime())
          : nextEligibleAt.getTime();
        scheduleDelayedPump(Math.max(10, wakeAtMs - clock.now()));
      }
    } finally {
      for (const t of timers) t.cancel();
    }
  };

  let pumpRun: Promise<void> = Promise.resolve();
  const schedulePump = () => {
    if (stopped) return;
    if (pumpBusy) {
      pumpQueued = true;
      return;
    }
    pumpBusy = true;
    pumpRun = (async () => {
      try {
        if (stopped) return;
        await backend.expireOverdueQueueMessages(queueMeta.name);

        const available = maxConcurrent - active.size;
        if (available <= 0 || stopped) return;

        const claimed = await backend.claimEligibleQueueMessages(
          queueMeta.name,
          workerId,
          leaseSeconds,
          available,
        );
        for (const [index, task] of claimed.entries()) {
          if (stopped) {
            await Promise.all(claimed.slice(index).map(releaseClaim));
            return;
          }
          const abortCtrl = new AbortController();
          // A handler that outlasts the lease keeps the message; one whose
          // claim was taken over stops.
          const stopRenewing = keepLeaseAlive({
            clock,
            leaseSeconds,
            renew: () =>
              backend.renewQueueClaim(
                queueMeta.name,
                task.id,
                task.attemptNumber,
                leaseSeconds,
              ),
            onLost: () => abortCtrl.abort(),
          });
          const promise = executeTask(task, abortCtrl)
            .catch(() => undefined)
            .finally(() => {
              stopRenewing();
              active.delete(task.id);
              schedulePump();
            });
          active.set(task.id, { abort: abortCtrl, promise });
        }
      } catch {
        // Retry on next poll tick.
      } finally {
        pumpBusy = false;
        if (pumpQueued && !stopped) {
          pumpQueued = false;
          schedulePump();
        }
      }
    })();
  };

  const unlisteners: (() => Promise<void>)[] = [];
  const initPromise = (async () => {
    if (stopped) return;
    try {
      unlisteners.push(
        await backend.subscribeQueueNotify(queueMeta.name, () => {
          schedulePump();
        }),
      );
    } catch {
      // Fallback polling remains active.
    }
  })();

  // A virtual clock never polls: the backend notifies when work becomes eligible.
  const pollInterval = clock.isVirtual
    ? null
    : setInterval(() => {
        schedulePump();
      }, pollMs);
  pollInterval?.unref();

  schedulePump();

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    if (pollInterval) clearInterval(pollInterval);
    for (const t of retryTimers) t.cancel();
    retryTimers.clear();
    for (const a of active.values()) a.abort.abort();

    stopPromise = (async () => {
      await initPromise;
      for (const u of unlisteners.splice(0, unlisteners.length)) {
        await u().catch(() => undefined);
      }
      await pumpRun;
      await Promise.allSettled([...active.values()].map((a) => a.promise));
    })();
    return stopPromise;
  };

  return {
    unsubscribe: () => {
      void stop();
    },
    stop,
  };
}
