import type {
  DeadLetterReason,
  QueueHandlerRegistrationOptions,
} from "../types";
import { QueueHandlerDeclaredError } from "../types/results";
import { raceWithAttemptAbort } from "./attempt-abort";
import { MS_PER_SECOND, type ClockTimerHandle } from "./clock";
import { compileDeclaredErrors } from "./declared-errors";
import {
  createEventMailbox,
  DEFAULT_FALLBACK_INTERVAL_MS,
  dueTargetMonotonicMs,
  remainingDelayMs,
} from "./event-loop";
import { validateStandardSchema } from "./standard-schema";
import type {
  ClaimedQueueTask,
  RegisteredQueueMeta,
  StorageBackend,
} from "./storage-backend";
import type { ActiveWorker, WorkerSession } from "./worker-session";

const DEFAULT_MAX_CONCURRENT = 10;
const DEFAULT_BACKOFF_RATE = 2;
const DEFAULT_MAX_RETRY_INTERVAL_SECONDS = 300;

export function buildQueueErrorFactories(
  queueName: string,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
): Record<string, (...args: unknown[]) => QueueHandlerDeclaredError> {
  return compileDeclaredErrors(queueName, errorDefs).buildFactories(
    (code, message, details, opts) => {
      const deadLetter = Boolean(
        opts &&
          typeof opts === "object" &&
          (opts as { deadLetter?: boolean }).deadLetter,
      );
      return new QueueHandlerDeclaredError(code, message, details, deadLetter);
    },
  );
}

export interface RunningQueueWorker {
  readonly unsubscribe: () => void;
  readonly stop: () => Promise<void>;
}

type QueueWorkerEvent =
  | { readonly kind: "wake" }
  | { readonly kind: "task_done"; readonly id: string };

/**
 * Start a competing background worker loop for a registered queue handler.
 */
export function startQueueHandlerWorker<TRaw>(params: {
  readonly backend: StorageBackend<TRaw>;
  readonly queueMeta: RegisteredQueueMeta;
  readonly handler: (ctx: unknown) => Promise<void>;
  readonly options: QueueHandlerRegistrationOptions;
  readonly fallbackIntervalMs?: number;
  readonly session: WorkerSession;
}): RunningQueueWorker {
  const { backend, queueMeta, handler, options, session } = params;
  const { clock } = backend;
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const fallbackMs = params.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS;
  const errorRegistry = compileDeclaredErrors(queueMeta.name, queueMeta.errors);
  const errorFactories = errorRegistry.buildFactories(
    (code, message, details, opts) => {
      const deadLetter = Boolean(
        opts &&
          typeof opts === "object" &&
          (opts as { deadLetter?: boolean }).deadLetter,
      );
      return new QueueHandlerDeclaredError(code, message, details, deadLetter);
    },
  );

  const mailbox = createEventMailbox<QueueWorkerEvent>();
  const stopAbort = new AbortController();

  // A claim abandoned at shutdown goes back to the queue at once, with its
  // attempt recorded as interrupted by the shutdown.
  const releaseClaim = (task: ClaimedQueueTask): Promise<void> =>
    backend
      .endQueueAttempt({
        queueName: queueMeta.name,
        messageId: task.id,
        attemptNumber: task.attemptNumber,
        ending: { status: "interrupted", interruption: "worker_shutdown" },
        deadLetterReason: null,
        retryAfterSeconds: null,
      })
      .then(
        () => undefined,
        () => undefined,
      );

  const executeTask = async (
    task: ClaimedQueueTask,
    worker: ActiveWorker,
  ): Promise<void> => {
    const policy = options.retryPolicy ?? {};
    const intervalSeconds = policy.intervalSeconds ?? 1;
    const backoffRate = policy.backoffRate ?? DEFAULT_BACKOFF_RATE;
    const maxIntervalSeconds =
      policy.maxIntervalSeconds ?? DEFAULT_MAX_RETRY_INTERVAL_SECONDS;
    const maxAttempts = policy.maxAttempts ?? null;
    const timeoutSeconds = policy.timeoutSeconds;

    const attemptAbort = new AbortController();
    const signal = AbortSignal.any([
      stopAbort.signal,
      worker.lost,
      attemptAbort.signal,
    ]);

    let timedOutPerAttempt = false;
    let ttlExpired = false;
    const timers: ClockTimerHandle[] = [];

    if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
      timers.push(
        clock.setTimeout(() => {
          timedOutPerAttempt = true;
          attemptAbort.abort();
        }, timeoutSeconds * MS_PER_SECOND),
      );
    }

    if (task.expiresAt) {
      const rem = Math.max(0, task.expiresAt.getTime() - clock.now());
      timers.push(
        clock.setTimeout(() => {
          ttlExpired = true;
          attemptAbort.abort();
        }, rem),
      );
    }

    try {
      // 1. Validate stored payload before invoking the handler.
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
        const errMsg =
          validationErr instanceof Error
            ? validationErr.message
            : String(validationErr);
        const errType =
          validationErr instanceof Error
            ? validationErr.name
            : "ValidationError";
        await backend.endQueueAttempt({
          queueName: queueMeta.name,
          messageId: task.id,
          attemptNumber: task.attemptNumber,
          ending: {
            status: "failed",
            code: null,
            message: errMsg,
            errorType: errType,
            details: { status: "unspecified" as const },
          },
          deadLetterReason: "invalid_payload",
          retryAfterSeconds: null,
        });
        return;
      }

      // 2. Invoke user queue handler.
      await raceWithAttemptAbort(
        handler({
          message: decodedMessage,
          signal,
          errors: errorFactories,
        }),
        signal,
        () =>
          new Error(
            ttlExpired
              ? "Queue message TTL expired"
              : timedOutPerAttempt
                ? "Queue handler attempt timeout exceeded"
                : "Queue handler aborted",
          ),
      );

      if (stopAbort.signal.aborted) {
        await releaseClaim(task);
        return;
      }
      if (worker.lost.aborted) return;

      if (ttlExpired || (task.expiresAt && clock.now() >= task.expiresAt.getTime())) {
        await backend.endQueueAttempt({
          queueName: queueMeta.name,
          messageId: task.id,
          attemptNumber: task.attemptNumber,
          ending: {
            status: "failed",
            code: null,
            message: "Queue message TTL expired before acknowledgement",
            errorType: "TtlExpiredError",
            details: { status: "unspecified" as const },
          },
          deadLetterReason: "ttl_expired",
          retryAfterSeconds: null,
        });
        return;
      }

      await backend.completeQueueMessageAttempt(
        queueMeta.name,
        task.id,
        task.attemptNumber,
      );
    } catch (err) {
      if (stopAbort.signal.aborted) {
        await releaseClaim(task);
        return;
      }
      if (worker.lost.aborted) return;

      const classified = errorRegistry.classifyAttemptFailure(
        err,
        (e): e is QueueHandlerDeclaredError =>
          e instanceof QueueHandlerDeclaredError,
      );

      const exhaustedAttempts =
        maxAttempts !== null && task.cycleAttemptNumber >= maxAttempts;
      const pastTtl =
        ttlExpired ||
        (task.expiresAt !== null && clock.now() >= task.expiresAt.getTime());

      let deadLetterReason: DeadLetterReason | null = null;
      if (classified.declared?.deadLetter) {
        deadLetterReason = "handler_reject";
      } else if (pastTtl) {
        deadLetterReason = "ttl_expired";
      } else if (exhaustedAttempts) {
        deadLetterReason = "max_attempts";
      }
      const deadLetter = deadLetterReason !== null;

      const backoffSecs = Math.min(
        maxIntervalSeconds,
        intervalSeconds * Math.pow(backoffRate, task.cycleAttemptNumber - 1),
      );
      const retryAfterSeconds = deadLetter ? null : Math.max(0, backoffSecs);

      await backend.endQueueAttempt({
        queueName: queueMeta.name,
        messageId: task.id,
        attemptNumber: task.attemptNumber,
        ending: {
          status: "failed",
          code: classified.code,
          message: classified.message,
          errorType: classified.errorType,
          details: classified.details,
        },
        deadLetterReason,
        retryAfterSeconds,
      });
    } finally {
      for (const t of timers) t.cancel();
    }
  };

  const runLoop = async (): Promise<void> => {
    const active = new Map<string, Promise<void>>();
    let unlisten: (() => Promise<void>) | null = null;

    const applyEvents = (events: readonly QueueWorkerEvent[]) => {
      for (const ev of events) {
        if (ev.kind === "task_done") {
          active.delete(ev.id);
        }
      }
    };

    try {
      unlisten = await backend
        .subscribeQueueNotify(queueMeta.name, () => mailbox.push({ kind: "wake" }))
        .catch(() => null);

      while (!mailbox.closed) {
        applyEvents(mailbox.drainNow());
        let recheck = false;

        let nextDueTargetMs: number | null = null;
        try {
          await clock.ready();
          const worker = await session.acquire();
          await session.reapLostPeers(clock.monotonicNow());
          // Read before claiming so work coming due during the claim is not missed.
          const dueReadAt = clock.monotonicNow();
          const due = await backend.nextDueAt({
            kind: "queue",
            name: queueMeta.name,
          });
          nextDueTargetMs = dueTargetMonotonicMs([due], dueReadAt);
          await backend.expireOverdueQueueMessages(queueMeta.name);

          const midEvents = mailbox.drainNow();
          if (midEvents.length > 0) {
            applyEvents(midEvents);
            recheck = true;
          }
          const available = maxConcurrent - active.size;
          if (available > 0 && !mailbox.closed) {
            const claimed = await backend.claimEligibleQueueMessages(
              queueMeta.name,
              worker.workerId,
              available,
              {
                maxAttempts: options.retryPolicy?.maxAttempts ?? null,
                totalTimeoutSeconds: null,
              },
            );
            for (const [index, task] of claimed.entries()) {
              if (mailbox.closed) {
                await Promise.all(claimed.slice(index).map(releaseClaim));
                break;
              }
              const promise = executeTask(task, worker)
                .catch(() => undefined)
                .finally(() => {
                  mailbox.push({ kind: "task_done", id: task.id });
                });
              active.set(task.id, promise);
            }
          }
        } catch {
          // The fallback wake retries.
        }

        if (mailbox.closed) break;
        if (recheck) continue;

        const wait = await mailbox.wait({
          delayMs: remainingDelayMs(nextDueTargetMs, clock),
          fallbackMs,
          clock,
        });
        if (wait.kind === "closed") break;
        if (wait.kind === "events") applyEvents(wait.events);
      }
    } finally {
      if (unlisten) await unlisten().catch(() => undefined);
      await Promise.allSettled([...active.values()]);
    }
  };

  const loopPromise = runLoop();

  const stop = (): Promise<void> => {
    stopAbort.abort();
    mailbox.close();
    return loopPromise;
  };

  return {
    unsubscribe: () => {
      void stop();
    },
    stop,
  };
}
