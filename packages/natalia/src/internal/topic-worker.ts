import type {
  ErrorDefinitions,
  Predicate,
  TopicBatchOptions,
  TopicConsumerRetryPolicy,
  TopicErrorAction,
  TopicFailureDisposition,
  WhereFn,
} from "../types";
import { TopicHandlerDeclaredError } from "../types/results";
import { createWhereScopeProxy } from "../types/search-query";
import { raceWithAttemptAbort } from "./attempt-abort";
import { MS_PER_SECOND, type ClockTimerHandle, type RuntimeClock } from "./clock";
import { compileDeclaredErrors } from "./declared-errors";
import {
  createEventMailbox,
  DEFAULT_FALLBACK_INTERVAL_MS,
  earliestNumber,
  remainingDelayMs,
} from "./event-loop";
import { validateStandardSchema } from "./standard-schema";
import type {
  RegisteredTopicMeta,
  StorageBackend,
  TopicFetchedRecord,
} from "./storage-backend";

/** First and longest wait before looking again at records held back. */
const HELD_BACK_FIRST_RETRY_MS = 25;
const HELD_BACK_MAX_RETRY_MS = 1_000;
const HELD_BACK_BACKOFF_MULTIPLIER = 2;
const DEFAULT_BATCH_MAX_RECORDS = 100;
const SINGLE_MODE_PREFETCH_LIMIT = 32;
const DEFAULT_BATCH_INTERVAL_SECONDS = 5;
const DEFAULT_BACKOFF_RATE = 2;
const DEFAULT_MAX_RETRY_INTERVAL_SECONDS = 300;
const MIN_BATCH_FLUSH_REMAINING_MS = 5;

function createTopicError(
  code: string,
  message: string,
  details: unknown,
  opts: unknown,
): TopicHandlerDeclaredError {
  const action = (
    opts && typeof opts === "object" && "action" in opts
      ? (opts as { action: TopicErrorAction }).action
      : "retry"
  ) as TopicErrorAction;
  return new TopicHandlerDeclaredError(code, message, details, action);
}

export function buildTopicErrorFactories(
  contextLabel: string,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
): Record<string, (...args: unknown[]) => TopicHandlerDeclaredError> {
  return compileDeclaredErrors(contextLabel, errorDefs).buildFactories(
    createTopicError,
  );
}

function compareCursor(
  aXid: string,
  aId: number,
  bXid: string,
  bId: number,
): number {
  const ax = BigInt(aXid);
  const bx = BigInt(bXid);
  if (ax < bx) return -1;
  if (ax > bx) return 1;
  if (aId < bId) return -1;
  if (aId > bId) return 1;
  return 0;
}

function predecessorCursor(rec: {
  readonly xid: string;
  readonly id: number;
}): { readonly xid: string; readonly id: number } {
  return { xid: rec.xid, id: Math.max(0, rec.id - 1) };
}

function sleepAbortable(
  clock: RuntimeClock,
  ms: number,
  signal: AbortSignal,
): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      timer.cancel();
      resolve();
    };
    const timer = clock.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface TopicWorkerRegistrationOptions {
  readonly errors?: ErrorDefinitions;
  readonly filter?: WhereFn<Record<string, unknown>>;
  readonly retryPolicy?: TopicConsumerRetryPolicy;
  readonly onRetriesExhausted?: TopicFailureDisposition;
  readonly onOffsetExpired?: TopicFailureDisposition;
  readonly batch?: TopicBatchOptions;
}

export interface RunningTopicWorker {
  readonly unsubscribe: () => void;
  readonly stop: () => Promise<void>;
}

type TopicWorkerEvent =
  | { readonly kind: "notify"; readonly payload: string }
  | { readonly kind: "lock_lost"; readonly lease: AbortController };

/**
 * Start a singleton active-standby consumer loop for a registered topic
 * (single-record or batch delivery) with SQL-compiled `filter`, `xid8`
 * watermark visibility, and buffer-safe cursor leapfrog.
 */
export function startTopicConsumerWorker<TRaw>(params: {
  readonly backend: StorageBackend<TRaw>;
  readonly topicMeta: RegisteredTopicMeta;
  readonly consumerName: string;
  readonly mode: "single" | "batch";
  readonly handler: (ctx: unknown) => Promise<void>;
  readonly options: TopicWorkerRegistrationOptions;
  /**
   * How often to look for records whose notification was lost, and, for a
   * standby instance, to try the consumer's lock in case its holder died
   * (which nothing announces).
   */
  readonly fallbackIntervalMs?: number;
}): RunningTopicWorker {
  const { backend, topicMeta, consumerName, mode, handler, options } = params;
  const { clock } = backend;
  const fallbackMs = params.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS;
  const deliverMax =
    mode === "batch"
      ? Math.max(1, options.batch?.maxRecords ?? DEFAULT_BATCH_MAX_RECORDS)
      : 1;
  // Single-record consumers still prefetch a small chunk in memory and deliver
  // records one by one, upholding the buffer-safe cursor invariant.
  const fetchTarget = mode === "batch" ? deliverMax : SINGLE_MODE_PREFETCH_LIMIT;
  const batchIntervalMs =
    mode === "batch"
      ? Math.max(
          0,
          (options.batch?.intervalSeconds ?? DEFAULT_BATCH_INTERVAL_SECONDS) *
            MS_PER_SECOND,
        )
      : 0;
  const onRetriesExhausted: TopicFailureDisposition =
    options.onRetriesExhausted ?? "halt";
  const onOffsetExpired: TopicFailureDisposition =
    options.onOffsetExpired ?? "skip";

  const filterPredicate: Predicate | true | undefined = options.filter
    ? options.filter(createWhereScopeProxy("") as never)
    : undefined;

  const errorRegistry = compileDeclaredErrors(
    `${topicMeta.name}.${consumerName}`,
    options.errors,
  );
  const errorFactories = errorRegistry.buildFactories(createTopicError);

  const mailbox = createEventMailbox<TopicWorkerEvent>();
  const stopAbort = new AbortController();
  const deletedAbort = new AbortController();

  const runLoop = async (): Promise<void> => {
    let unlisten: (() => Promise<void>) | null = null;
    let deleted = false;
    let lockId: number | null = null;
    let releaseLock: (() => Promise<void>) | null = null;
    let leaseAbort: AbortController | null = null;

    let committedXid = "0";
    let committedId = 0;
    let ghostXid = "0";
    let ghostId = 0;
    let buffer: TopicFetchedRecord[] = [];
    let bufferFirstAddedAtMs: number | null = null;
    let inboxDirty = true;
    let consumerStatus: "active" | "halted" | "offset_expired" = "active";
    let heldBackDelayMs = HELD_BACK_FIRST_RETRY_MS;

    const resetCursors = (xid: string, id: number) => {
      committedXid = xid;
      committedId = id;
      ghostXid = xid;
      ghostId = id;
      buffer = [];
      bufferFirstAddedAtMs = null;
    };

    const dropLeadership = async (releaseDbLock: boolean) => {
      const rel = releaseLock;
      releaseLock = null;
      leaseAbort = null;
      buffer = [];
      bufferFirstAddedAtMs = null;
      inboxDirty = true;
      if (releaseDbLock && rel) {
        await rel().catch(() => undefined);
      }
    };

    const persistSafeCursor = async (): Promise<boolean> => {
      const target =
        buffer.length === 0
          ? { xid: ghostXid, id: ghostId }
          : predecessorCursor(buffer[0]!);
      if (compareCursor(target.xid, target.id, committedXid, committedId) <= 0) {
        return true;
      }
      const ok = await backend.commitTopicConsumerCursor(
        topicMeta.name,
        consumerName,
        target.xid,
        target.id,
        null,
      );
      if (ok) {
        committedXid = target.xid;
        committedId = target.id;
      }
      return ok;
    };

    const applyEvents = (events: readonly TopicWorkerEvent[]) => {
      for (const ev of events) {
        if (ev.kind === "lock_lost") {
          if (leaseAbort === ev.lease) {
            releaseLock = null;
            leaseAbort = null;
            buffer = [];
            bufferFirstAddedAtMs = null;
            inboxDirty = true;
          }
        } else if (ev.kind === "notify") {
          if (
            ev.payload === "" ||
            ev.payload === `inbox:${consumerName}` ||
            ev.payload === `skipped:${consumerName}`
          ) {
            inboxDirty = true;
          }
        }
      }
    };

    const deliverBatch = async (
      batch: readonly TopicFetchedRecord[],
      leaseSignal: AbortSignal,
    ): Promise<void> => {
      if (batch.length === 0) return;

      const first = batch[0]!;
      const last = batch[batch.length - 1]!;
      const policy = options.retryPolicy ?? {};
      const intervalSeconds = policy.intervalSeconds ?? 1;
      const backoffRate = policy.backoffRate ?? DEFAULT_BACKOFF_RATE;
      const maxIntervalSeconds =
        policy.maxIntervalSeconds ?? DEFAULT_MAX_RETRY_INTERVAL_SECONDS;
      const maxAttempts = policy.maxAttempts ?? null;
      const totalTimeoutMs =
        policy.totalTimeoutSeconds === undefined
          ? null
          : policy.totalTimeoutSeconds * MS_PER_SECOND;
      const timeoutSeconds = policy.timeoutSeconds;

      const decodedItems: {
        readonly id: number;
        readonly record: unknown;
        readonly metadata: unknown;
      }[] = [];
      for (const item of batch) {
        const decodedRec = topicMeta.recordSchema
          ? await validateStandardSchema(
              topicMeta.recordSchema,
              item.record,
              `${topicMeta.name}.record`,
            )
          : item.record;
        const decodedMeta = topicMeta.metadataSchema
          ? await validateStandardSchema(
              topicMeta.metadataSchema,
              item.metadata,
              `${topicMeta.name}.metadata`,
            )
          : item.metadata;
        decodedItems.push({
          id: item.id,
          record: decodedRec,
          metadata: decodedMeta,
        });
      }

      const applyDisposition = async (
        disposition: "retry" | "skip" | "halt",
      ): Promise<boolean> => {
        if (disposition === "skip") {
          committedXid = last.xid;
          committedId = last.id;
          await persistSafeCursor();
          return false;
        }
        if (disposition === "halt") {
          consumerStatus = "halted";
          buffer = [];
          bufferFirstAddedAtMs = null;
          return false;
        }
        return true;
      };

      const concludeFailure = async (failure: {
        readonly attemptNumber: number;
        readonly errorType: string;
        readonly errorMessage: string;
        readonly errorDetails: unknown;
        readonly disposition: "retry" | "skip" | "halt";
      }): Promise<boolean> => {
        const recorded = await backend.endTopicConsumerAttempt({
          topicName: topicMeta.name,
          consumerName,
          attemptNumber: failure.attemptNumber,
          ending: {
            status: "failed",
            code: null,
            message: failure.errorMessage,
            errorType: failure.errorType,
            details: failure.errorDetails,
          },
          disposition: failure.disposition,
        });
        if (!recorded) {
          if (leaseSignal.aborted) return false;
          deleted = true;
          return false;
        }
        return applyDisposition(failure.disposition);
      };

      const concludeShutdown = (attemptNumber: number) =>
        deleted || deletedAbort.signal.aborted
          ? Promise.resolve()
          : backend
              .endTopicConsumerAttempt({
                topicName: topicMeta.name,
                consumerName,
                attemptNumber,
                ending: {
                  status: "interrupted",
                  interruption: "worker_shutdown",
                },
                disposition: "retry",
              })
              .then(
                () => undefined,
                () => undefined,
              );

      const stopSignal = AbortSignal.any([
        stopAbort.signal,
        deletedAbort.signal,
        leaseSignal,
      ]);

      for (;;) {
        if (deleted || stopSignal.aborted) return;

        // Written before the handler runs so attempts are counted across
        // workers and an attempt a crashed worker abandoned is recorded.
        const started = await backend.startTopicConsumerAttempt({
          topicName: topicMeta.name,
          consumerName,
          fromXid: first.xid,
          fromId: first.id,
          toXid: last.xid,
          toId: last.id,
          limits: {
            maxAttempts,
            totalTimeoutSeconds: policy.totalTimeoutSeconds ?? null,
          },
          onRetriesExhausted,
        });
        if (!started) {
          if (leaseSignal.aborted) return;
          deleted = true;
          return;
        }
        if (started.kind === "exhausted") {
          await applyDisposition(started.disposition);
          return;
        }
        const { attemptNumber } = started;
        const startedLocallyAtMs = clock.monotonicNow();
        const elapsedMs = () =>
          started.elapsedMs +
          Math.max(0, clock.monotonicNow() - startedLocallyAtMs);
        const limitReached = (attempts: number, elapsed: number) =>
          (maxAttempts !== null && attempts >= maxAttempts) ||
          (totalTimeoutMs !== null && elapsed >= totalTimeoutMs);

        const timeoutAbort = new AbortController();
        const attemptSignal = AbortSignal.any([stopSignal, timeoutAbort.signal]);
        let timedOut = false;
        let timeoutTimer: ClockTimerHandle | null = null;
        if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
          timeoutTimer = clock.setTimeout(() => {
            timedOut = true;
            timeoutAbort.abort();
          }, timeoutSeconds * MS_PER_SECOND);
          timeoutTimer.unref();
        }

        try {
          const ctx =
            mode === "single"
              ? {
                  id: decodedItems[0]!.id,
                  record: decodedItems[0]!.record,
                  metadata: decodedItems[0]!.metadata,
                  signal: attemptSignal,
                  errors: errorFactories,
                }
              : {
                  records: decodedItems,
                  signal: attemptSignal,
                  errors: errorFactories,
                };

          await raceWithAttemptAbort(
            handler(ctx),
            attemptSignal,
            () =>
              new Error(
                timedOut
                  ? "Topic consumer attempt timeout exceeded"
                  : "Topic consumer aborted",
              ),
          );

          if (deleted || (attemptSignal.aborted && !timedOut)) {
            if (stopAbort.signal.aborted && !leaseSignal.aborted) {
              await concludeShutdown(attemptNumber);
            }
            return;
          }

          // Batch succeeded: advance committed cursor using buffer-safe formula.
          const target =
            buffer.length === 0
              ? { xid: ghostXid, id: ghostId }
              : predecessorCursor(buffer[0]!);
          const effectiveTarget =
            compareCursor(target.xid, target.id, last.xid, last.id) >= 0
              ? target
              : { xid: last.xid, id: last.id };

          const committed = await backend.commitTopicConsumerCursor(
            topicMeta.name,
            consumerName,
            effectiveTarget.xid,
            effectiveTarget.id,
            attemptNumber,
          );
          if (committed) {
            committedXid = effectiveTarget.xid;
            committedId = effectiveTarget.id;
          }
          return;
        } catch (err) {
          if (deleted || (stopSignal.aborted && !timedOut)) {
            if (stopAbort.signal.aborted && !leaseSignal.aborted) {
              await concludeShutdown(attemptNumber);
            }
            return;
          }

          const declared =
            err instanceof TopicHandlerDeclaredError &&
            errorRegistry.has(err.code)
              ? err
              : null;

          const errorType = declared
            ? declared.code
            : err instanceof Error
              ? err.name
              : "Error";
          const errorMessage =
            err instanceof Error ? err.message : String(err);
          const errorDetails = declared ? declared.details : undefined;

          const requestedAction: TopicErrorAction = declared
            ? declared.action
            : "retry";

          let disposition: "retry" | "skip" | "halt";
          if (requestedAction === "skip") {
            disposition = "skip";
          } else if (requestedAction === "halt") {
            disposition = "halt";
          } else {
            disposition = limitReached(attemptNumber, elapsedMs())
              ? onRetriesExhausted
              : "retry";
          }

          const again = await concludeFailure({
            attemptNumber,
            errorType,
            errorMessage,
            errorDetails,
            disposition,
          });
          if (!again) return;

          const backoffSecs = Math.min(
            maxIntervalSeconds,
            intervalSeconds * Math.pow(backoffRate, attemptNumber - 1),
          );
          await sleepAbortable(
            clock,
            Math.max(0, backoffSecs) * MS_PER_SECOND,
            stopSignal,
          );
        } finally {
          timeoutTimer?.cancel();
        }
      }
    };

    try {
      const deletedPayload = `deleted:${consumerName}`;
      unlisten = await backend
        .subscribeTopicNotify(topicMeta.name, (payload) => {
          if (payload === deletedPayload) {
            deletedAbort.abort();
            mailbox.close();
            return;
          }
          mailbox.push({ kind: "notify", payload });
        })
        .catch(() => null);

      const subscribed = unlisten !== null;

      while (!mailbox.closed && !deleted) {
        applyEvents(mailbox.drainNow());

        let nextWakeTargetMs: number | null = null;
        let continueImmediately = false;

        try {
          await clock.ready();
          // 1. Ensure durable consumer row & singleton advisory lock.
          if (lockId === null) {
            const ensured = await backend.ensureTopicConsumer(
              topicMeta.name,
              consumerName,
            );
            lockId = ensured.lockId;
            resetCursors(ensured.lastXid, ensured.lastId);
          }

          if (!releaseLock) {
            const lease = new AbortController();
            const acquired = await backend.tryAcquireTopicConsumerLock(
              topicMeta.name,
              lockId,
              () => {
                lease.abort();
                mailbox.push({ kind: "lock_lost", lease });
              },
            );
            if (acquired) {
              if (mailbox.closed || deleted || lease.signal.aborted) {
                await acquired().catch(() => undefined);
              } else {
                releaseLock = acquired;
                leaseAbort = lease;
                // Reload fresh state after taking leadership (failover case),
                // first applying what outsiders left for the last holder.
                const fresh = await backend.applyTopicConsumerInbox(
                  topicMeta.name,
                  consumerName,
                );
                if (!fresh) {
                  if (!lease.signal.aborted) {
                    deleted = true;
                    await dropLeadership(true);
                  }
                } else {
                  consumerStatus = fresh.status;
                  inboxDirty = false;
                  resetCursors(fresh.lastXid, fresh.lastId);
                }
              }
            }
          }

          applyEvents(mailbox.drainNow());
          const activeLease = leaseAbort;

          if (
            activeLease &&
            !activeLease.signal.aborted &&
            !mailbox.closed &&
            !deleted
          ) {
            // 2. Apply operator `skip()` / `delete()` inbox commands when signalled.
            if (inboxDirty || !subscribed) {
              inboxDirty = !subscribed;
              const state = await backend.applyTopicConsumerInbox(
                topicMeta.name,
                consumerName,
              );
              if (!state) {
                if (!activeLease.signal.aborted) {
                  deleted = true;
                  await dropLeadership(true);
                }
              } else {
                consumerStatus = state.status;
                if (
                  compareCursor(
                    state.lastXid,
                    state.lastId,
                    committedXid,
                    committedId,
                  ) > 0
                ) {
                  resetCursors(state.lastXid, state.lastId);
                }
              }
            }

            if (deleted || activeLease.signal.aborted) {
              // Leadership dropped or deleted while checking inbox.
            } else if (
              consumerStatus === "halted" ||
              consumerStatus === "offset_expired"
            ) {
              buffer = [];
              bufferFirstAddedAtMs = null;
              heldBackDelayMs = HELD_BACK_FIRST_RETRY_MS;
            } else {
              // 3. Check offset expiry and fetch into buffer when needed.
              let heldBack = false;
              if (buffer.length < deliverMax) {
                const expCheck = await backend.checkAndHandleTopicOffsetExpiry(
                  topicMeta.name,
                  consumerName,
                  onOffsetExpired,
                );
                if (!expCheck) {
                  if (!activeLease.signal.aborted) {
                    deleted = true;
                    await dropLeadership(true);
                  }
                } else {
                  consumerStatus = expCheck.status;
                  if (expCheck.status === "offset_expired") {
                    buffer = [];
                    bufferFirstAddedAtMs = null;
                  } else {
                    if (expCheck.expired && expCheck.status === "active") {
                      resetCursors(expCheck.lastXid, expCheck.lastId);
                    }

                    while (
                      !mailbox.closed &&
                      !deleted &&
                      !activeLease.signal.aborted &&
                      buffer.length < fetchTarget
                    ) {
                      const need = fetchTarget - buffer.length;
                      const fetched = await backend.fetchNextTopicRecords({
                        topicName: topicMeta.name,
                        afterXid: ghostXid,
                        afterId: ghostId,
                        filter: filterPredicate,
                        limit: need,
                      });

                      heldBack = fetched.heldBack;
                      if (fetched.records.length > 0) {
                        if (buffer.length === 0) {
                          bufferFirstAddedAtMs = clock.monotonicNow();
                        }
                        buffer.push(...fetched.records);
                      }

                      if (
                        fetched.reachedCeiling &&
                        fetched.ceilingXid !== null &&
                        fetched.ceilingId !== null
                      ) {
                        ghostXid = fetched.ceilingXid;
                        ghostId = fetched.ceilingId;
                      } else if (fetched.records.length > 0) {
                        const lastFetched =
                          fetched.records[fetched.records.length - 1]!;
                        ghostXid = lastFetched.xid;
                        ghostId = lastFetched.id;
                      }

                      if (
                        fetched.reachedCeiling ||
                        fetched.records.length === 0
                      ) {
                        break;
                      }
                    }
                  }
                }
              }

              // Records held back by an older open transaction become
              // deliverable when it ends (which nothing announces): back off.
              let heldBackTargetMs: number | null = null;
              if (heldBack) {
                heldBackTargetMs = clock.monotonicNow() + heldBackDelayMs;
                heldBackDelayMs = Math.min(
                  heldBackDelayMs * HELD_BACK_BACKOFF_MULTIPLIER,
                  HELD_BACK_MAX_RETRY_MS,
                );
              } else {
                heldBackDelayMs = HELD_BACK_FIRST_RETRY_MS;
              }

              if (
                !mailbox.closed &&
                !deleted &&
                !activeLease.signal.aborted &&
                consumerStatus === "active"
              ) {
                if (buffer.length === 0) {
                  await persistSafeCursor();
                  nextWakeTargetMs = heldBackTargetMs;
                } else {
                  const elapsedMs =
                    bufferFirstAddedAtMs !== null
                      ? Math.max(0, clock.monotonicNow() - bufferFirstAddedAtMs)
                      : 0;
                  const shouldFlush =
                    mode === "single" ||
                    buffer.length >= deliverMax ||
                    elapsedMs >= batchIntervalMs;

                  if (!shouldFlush) {
                    await persistSafeCursor();
                    const remainingMs = Math.max(
                      MIN_BATCH_FLUSH_REMAINING_MS,
                      batchIntervalMs - elapsedMs,
                    );
                    const batchFlushTargetMs =
                      clock.monotonicNow() + remainingMs;
                    nextWakeTargetMs = earliestNumber([
                      heldBackTargetMs,
                      batchFlushTargetMs,
                    ]);
                  } else {
                    const batchToDeliver = buffer.splice(0, deliverMax);
                    bufferFirstAddedAtMs =
                      buffer.length > 0 ? clock.monotonicNow() : null;
                    await deliverBatch(batchToDeliver, activeLease.signal);
                    if (
                      !mailbox.closed &&
                      !deleted &&
                      !activeLease.signal.aborted
                    ) {
                      continueImmediately = true;
                    }
                  }
                }
              }
            }
          }
        } catch {
          // The fallback wake retries.
        }

        if (mailbox.closed || deleted) break;
        if (continueImmediately) continue;

        const wait = await mailbox.wait({
          delayMs: remainingDelayMs(nextWakeTargetMs, clock),
          fallbackMs,
          clock,
        });
        if (wait.kind === "closed") break;
        if (wait.kind === "fallback") inboxDirty = true;
        if (wait.kind === "events") applyEvents(wait.events);
      }
    } finally {
      if (unlisten) await unlisten().catch(() => undefined);
      await dropLeadership(true);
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
