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
import type { StandardSchemaV1 } from "../types/standard-schema";
import {
  SYSTEM_CLOCK,
  type ClockTimerHandle,
  type RuntimeClock,
} from "./clock";
import { DEFAULT_FALLBACK_INTERVAL_MS, startDueTimer } from "./due-timer";
import { storableDetails, storableText } from "./storable";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "./standard-schema";
import type {
  RegisteredTopicMeta,
  StorageBackend,
  TopicFetchedRecord,
} from "./storage-backend";
import { raceWithAttemptAbort } from "./attempt-abort";

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

/** First and longest wait before looking again at records held back. */
const HELD_BACK_FIRST_RETRY_MS = 25;
const HELD_BACK_MAX_RETRY_MS = 1_000;

export function buildTopicErrorFactories(
  contextLabel: string,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
): Record<string, (...args: unknown[]) => TopicHandlerDeclaredError> {
  const factories: Record<
    string,
    (...args: unknown[]) => TopicHandlerDeclaredError
  > = {};
  if (!errorDefs) return factories;

  for (const [code, errDef] of Object.entries(errorDefs)) {
    if (errDef === true) {
      factories[code] = (message: unknown, opts: unknown) => {
        const action = (
          opts && typeof opts === "object" && "action" in opts
            ? (opts as { action: TopicErrorAction }).action
            : "retry"
        ) as TopicErrorAction;
        return new TopicHandlerDeclaredError(
          code,
          String(message ?? ""),
          undefined,
          action,
        );
      };
    } else if (isStandardSchema(errDef)) {
      factories[code] = (message: unknown, details: unknown, opts: unknown) => {
        const validated = validateStandardSchemaSync(
          errDef,
          details,
          `${contextLabel}.errors.${code}`,
        );
        const action = (
          opts && typeof opts === "object" && "action" in opts
            ? (opts as { action: TopicErrorAction }).action
            : "retry"
        ) as TopicErrorAction;
        return new TopicHandlerDeclaredError(
          code,
          String(message ?? ""),
          validated,
          action,
        );
      };
    }
  }
  return factories;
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

/**
 * Start a singleton active-standby consumer worker for a registered topic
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
  const clock = backend.clock ?? SYSTEM_CLOCK;
  const deliverMax =
    mode === "batch" ? Math.max(1, options.batch?.maxRecords ?? 100) : 1;
  // Single-record consumers still prefetch a small chunk in memory and deliver
  // records one by one, upholding the buffer-safe cursor invariant.
  const fetchTarget = mode === "batch" ? deliverMax : 32;
  const batchIntervalMs =
    mode === "batch"
      ? Math.max(0, (options.batch?.intervalSeconds ?? 5) * 1000)
      : 0;
  const onRetriesExhausted: TopicFailureDisposition =
    options.onRetriesExhausted ?? "halt";
  const onOffsetExpired: TopicFailureDisposition =
    options.onOffsetExpired ?? "skip";

  const filterPredicate: Predicate | true | undefined = options.filter
    ? options.filter(createWhereScopeProxy("") as never)
    : undefined;

  const errorFactories = buildTopicErrorFactories(
    `${topicMeta.name}.${consumerName}`,
    options.errors,
  );

  const workerAbort = new AbortController();
  let stopped = false;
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
  let batchFlushTimer: ClockTimerHandle | null = null;

  let tickBusy = false;
  let tickQueued = false;
  let activeTickPromise: Promise<void> = Promise.resolve();
  let inboxDirty = true;
  let subscribed = false;
  let consumerStatus: "active" | "halted" | "offset_expired" = "active";

  const clearBatchTimer = () => {
    if (batchFlushTimer) {
      batchFlushTimer.cancel();
      batchFlushTimer = null;
    }
  };

  const resetCursors = (xid: string, id: number) => {
    committedXid = xid;
    committedId = id;
    ghostXid = xid;
    ghostId = id;
    buffer = [];
    bufferFirstAddedAtMs = null;
    clearBatchTimer();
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

  const deliverBatch = async (
    batch: readonly TopicFetchedRecord[],
    leaseSignal: AbortSignal,
  ): Promise<void> => {
    if (batch.length === 0) return;

    const first = batch[0]!;
    const last = batch[batch.length - 1]!;
    const policy = options.retryPolicy ?? {};
    const intervalSeconds = policy.intervalSeconds ?? 1;
    const backoffRate = policy.backoffRate ?? 2;
    const maxIntervalSeconds = policy.maxIntervalSeconds ?? 300;
    const maxAttempts = policy.maxAttempts ?? null;
    const totalTimeoutMs =
      policy.totalTimeoutSeconds === undefined
        ? null
        : policy.totalTimeoutSeconds * 1000;
    const timeoutSeconds = policy.timeoutSeconds;

    // Decode payloads & metadata once before invoking handler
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

    /**
     * Record a failed attempt and apply its disposition. Returns `true` when
     * the batch should be attempted again.
     */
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
        // Consumer row was deleted externally.
        deleted = true;
        return false;
      }
      return applyDisposition(failure.disposition);
    };

    /** Act on what became of the batch. Returns `true` to attempt it again. */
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
        clearBatchTimer();
        return false;
      }
      return true;
    };

    /** Close the running attempt when the worker stops during it. */
    const concludeShutdown = (attemptNumber: number) =>
      deleted
        ? Promise.resolve()
        : backend
            .endTopicConsumerAttempt({
              topicName: topicMeta.name,
              consumerName,
              attemptNumber,
              ending: { status: "interrupted", interruption: "worker_shutdown" },
              disposition: "retry",
            })
            .then(
              () => undefined,
              () => undefined,
            );

    const stopSignal = AbortSignal.any([workerAbort.signal, leaseSignal]);

    for (;;) {
      if (stopped || deleted || stopSignal.aborted) {
        return;
      }

      // Written before the handler runs, so attempts are counted across
      // workers and an attempt a crashed worker abandoned is recorded.
      // An earlier attempt (an interrupted one, or one that failed just
      // before the time limit) may already have used up the limit; storage
      // then applies `onRetriesExhausted` instead of starting another.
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
      const startedLocallyAtMs = clock.now();
      const elapsedMs = () => started.elapsedMs + (clock.now() - startedLocallyAtMs);
      const limitReached = (attempts: number, elapsed: number) =>
        (maxAttempts !== null && attempts >= maxAttempts) ||
        (totalTimeoutMs !== null && elapsed >= totalTimeoutMs);

      const attemptAbort = new AbortController();
      let timedOut = false;
      const onStopAbort = () => attemptAbort.abort();
      stopSignal.addEventListener("abort", onStopAbort, {
        once: true,
      });
      // An abort that came before the listeners were added fires no event.
      if (stopSignal.aborted) onStopAbort();

      let timeoutTimer: ClockTimerHandle | null = null;
      if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
        timeoutTimer = clock.setTimeout(() => {
          timedOut = true;
          attemptAbort.abort();
        }, timeoutSeconds * 1000);
        timeoutTimer.unref();
      }

      try {
        const ctx =
          mode === "single"
            ? {
                id: decodedItems[0]!.id,
                record: decodedItems[0]!.record,
                metadata: decodedItems[0]!.metadata,
                signal: attemptAbort.signal,
                errors: errorFactories,
              }
            : {
                records: decodedItems,
                signal: attemptAbort.signal,
                errors: errorFactories,
              };

        await raceWithAttemptAbort(
          handler(ctx),
          attemptAbort.signal,
          () =>
            new Error(
              timedOut
                ? "Topic consumer attempt timeout exceeded"
                : "Topic consumer aborted",
            ),
        );

        if (stopped || deleted || (attemptAbort.signal.aborted && !timedOut)) {
          if (stopped && !leaseSignal.aborted) {
            await concludeShutdown(attemptNumber);
          }
          return;
        }

        // Batch succeeded: advance committed cursor using buffer-safe formula!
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
        if (stopped || deleted || (stopSignal.aborted && !timedOut)) {
          if (stopped && !leaseSignal.aborted) {
            await concludeShutdown(attemptNumber);
          }
          return;
        }

        const isDeclared =
          err instanceof TopicHandlerDeclaredError &&
          Boolean(
            options.errors &&
              Object.prototype.hasOwnProperty.call(options.errors, err.code),
          );

        const errorType = storableText(

          isDeclared ? err.code : err instanceof Error ? err.name : "Error",

        );
        const errorMessage =
          storableText(err instanceof Error ? err.message : String(err));
        const errorDetails = isDeclared ? storableDetails(err.details) : undefined;

        const requestedAction: TopicErrorAction = isDeclared
          ? err.action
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
          Math.max(0, backoffSecs) * 1000,
          stopSignal,
        );
      } finally {
        if (timeoutTimer) timeoutTimer.cancel();
        stopSignal.removeEventListener("abort", onStopAbort);
      }
    }
  };

  // Records held back by an older open transaction become deliverable when
  // it ends, which nothing announces: look again, backing off while they
  // stay held back.
  let heldBackTimer: ClockTimerHandle | null = null;
  let heldBackDelayMs = HELD_BACK_FIRST_RETRY_MS;
  const retryHeldBack = (heldBack: boolean): void => {
    if (!heldBack) {
      heldBackDelayMs = HELD_BACK_FIRST_RETRY_MS;
      return;
    }
    if (heldBackTimer || stopped || deleted) return;
    heldBackTimer = clock.setTimeout(() => {
      heldBackTimer = null;
      scheduleTick();
    }, heldBackDelayMs);
    heldBackTimer.unref();
    heldBackDelayMs = Math.min(heldBackDelayMs * 2, HELD_BACK_MAX_RETRY_MS);
  };

  const runTick = async (): Promise<void> => {
    if (stopped || deleted) return;

    // 1. Ensure durable consumer row & singleton advisory lock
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
          // The connection holding the advisory lock ended: drop leadership at
          // once, abort any running attempt, and clear buffered state so this
          // worker cannot commit without the lock after reconnecting.
          if (leaseAbort === lease) {
            releaseLock = null;
            leaseAbort = null;
          }
          buffer = [];
          bufferFirstAddedAtMs = null;
          clearBatchTimer();
          inboxDirty = true;
          lease.abort();
        },
      );
      if (!acquired) {
        return; // Standby: another worker holds the singleton lock.
      }
      if (stopped || deleted || lease.signal.aborted) {
        await acquired().catch(() => undefined);
        return;
      }
      releaseLock = acquired;
      leaseAbort = lease;
      // Reload fresh state after taking leadership (failover case!), first
      // applying what outsiders left for the last holder.
      const fresh = await backend.applyTopicConsumerInbox(
        topicMeta.name,
        consumerName,
      );
      if (!fresh) {
        if (lease.signal.aborted) return;
        deleted = true;
        const rel = releaseLock;
        releaseLock = null;
        leaseAbort = null;
        if (rel) await rel();
        return;
      }
      consumerStatus = fresh.status;
      inboxDirty = !subscribed;
      resetCursors(fresh.lastXid, fresh.lastId);
    }

    const activeLease = leaseAbort;
    if (!activeLease || activeLease.signal.aborted) return;

    // 2. Apply an operator's `skip()` or `delete()` left in the consumer's
    // inbox whenever signalled, before subscription settles, or on fallback.
    if (inboxDirty || !subscribed) {
      inboxDirty = !subscribed;
      const state = await backend.applyTopicConsumerInbox(
        topicMeta.name,
        consumerName,
      );
      if (!state) {
        if (activeLease.signal.aborted) return;
        deleted = true;
        buffer = [];
        clearBatchTimer();
        const rel = releaseLock;
        releaseLock = null;
        leaseAbort = null;
        if (rel) await rel();
        return;
      }
      consumerStatus = state.status;
      // If an operator called `skip()` and advanced DB cursor ahead of memory, re-sync!
      if (
        compareCursor(state.lastXid, state.lastId, committedXid, committedId) > 0
      ) {
        resetCursors(state.lastXid, state.lastId);
      }
    }

    if (consumerStatus === "halted" || consumerStatus === "offset_expired") {
      buffer = [];
      bufferFirstAddedAtMs = null;
      clearBatchTimer();
      return;
    }

    // 3. Only check offset expiry and fetch from storage when our buffer needs
    // more records to form the next delivery.
    let heldBack = false;
    if (buffer.length < deliverMax) {
      const expCheck = await backend.checkAndHandleTopicOffsetExpiry(
        topicMeta.name,
        consumerName,
        onOffsetExpired,
      );
      if (!expCheck) {
        if (activeLease.signal.aborted) return;
        deleted = true;
        return;
      }
      consumerStatus = expCheck.status;
      if (expCheck.status === "offset_expired") {
        buffer = [];
        bufferFirstAddedAtMs = null;
        clearBatchTimer();
        return;
      }
      if (expCheck.expired && expCheck.status === "active") {
        resetCursors(expCheck.lastXid, expCheck.lastId);
      }

      while (!stopped && !deleted && buffer.length < fetchTarget) {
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
            bufferFirstAddedAtMs = clock.now();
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
          const lastFetched = fetched.records[fetched.records.length - 1]!;
          ghostXid = lastFetched.xid;
          ghostId = lastFetched.id;
        }

        if (fetched.reachedCeiling || fetched.records.length === 0) {
          break;
        }
      }
    }

    retryHeldBack(heldBack);

    if (stopped || deleted || activeLease.signal.aborted || buffer.length === 0) {
      if (!stopped && !deleted && !activeLease.signal.aborted) {
        await persistSafeCursor();
      }
      return;
    }

    // 5. Evaluate batch flush triggers (size cap OR timer expiry)
    const elapsedMs =
      bufferFirstAddedAtMs !== null ? clock.now() - bufferFirstAddedAtMs : 0;
    const shouldFlush =
      mode === "single" ||
      buffer.length >= deliverMax ||
      elapsedMs >= batchIntervalMs;

    if (!shouldFlush) {
      // Persist leapfrog cursor while holding partial batch in memory.
      await persistSafeCursor();
      if (!batchFlushTimer) {
        const remainingMs = Math.max(5, batchIntervalMs - elapsedMs);
        batchFlushTimer = clock.setTimeout(() => {
          batchFlushTimer = null;
          scheduleTick();
        }, remainingMs);
        batchFlushTimer.unref();
      }
      return;
    }

    clearBatchTimer();
    const batchToDeliver = buffer.splice(0, deliverMax);
    bufferFirstAddedAtMs = buffer.length > 0 ? clock.now() : null;

    await deliverBatch(batchToDeliver, activeLease.signal);

    // If more rows remain in buffer or behind watermark, immediately pump again!
    if (!stopped && !deleted && !activeLease.signal.aborted) {
      tickQueued = true;
    }
  };

  const scheduleTick = () => {
    if (stopped || deleted) return;
    if (tickBusy) {
      tickQueued = true;
      return;
    }
    tickBusy = true;
    activeTickPromise = runTick()
      .catch(() => undefined)
      .finally(() => {
        tickBusy = false;
        if (tickQueued && !stopped && !deleted) {
          tickQueued = false;
          scheduleTick();
        }
      });
  };

  const unlisteners: (() => Promise<void>)[] = [];
  const initPromise = (async () => {
    if (stopped) return;
    try {
      unlisteners.push(
        await backend.subscribeTopicNotify(topicMeta.name, (payload) => {
          if (payload === `deleted:${consumerName}`) {
            // Stopping releases the singleton lock, so the name can be
            // registered again.
            deleted = true;
            void stop();
            return;
          }
          if (
            payload === "" ||
            payload === `inbox:${consumerName}` ||
            payload === `skipped:${consumerName}`
          ) {
            inboxDirty = true;
          }
          scheduleTick();
        }),
      );
      subscribed = true;
      inboxDirty = true;
    } catch {
      // The fallback wake looks for records instead.
    }
  })();

  // Records arrive by notification and retries wait in process, so nothing
  // here becomes due by time alone: only the fallback wake is armed.
  const fallback = startDueTimer({
    clock,
    fallbackIntervalMs: params.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS,
    onWake: () => {
      inboxDirty = true;
      scheduleTick();
    },
  });

  scheduleTick();

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    fallback.stop();
    heldBackTimer?.cancel();
    clearBatchTimer();
    workerAbort.abort();

    stopPromise = (async () => {
      await initPromise;
      for (const u of unlisteners.splice(0, unlisteners.length)) {
        await u().catch(() => undefined);
      }
      await activeTickPromise.catch(() => undefined);
      if (releaseLock) {
        const rel = releaseLock;
        releaseLock = null;
        leaseAbort = null;
        await rel().catch(() => undefined);
      }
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
