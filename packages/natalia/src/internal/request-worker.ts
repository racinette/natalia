import { randomUUID } from "node:crypto";
import type {
  HandlerAttemptFindOptions,
  HandlerAttemptsReadNamespace,
  Predicate,
  QueryPredicate,
  RequestHandlerAttempt,
  RequestHandlerRetryPolicy,
  RequestCompensationRetryOptions,
  StorageDriver,
  RequestEscalation,
} from "../types";
import { RequestHandlerDeclaredError } from "../types/results";
import { createWhereScopeProxy, resolveSortOption } from "../types/search-query";
import type { StandardSchemaV1 } from "../types/standard-schema";
import { SYSTEM_CLOCK, resolveLeaseSeconds, type ClockTimerHandle } from "./clock";
import { DEFAULT_FALLBACK_INTERVAL_MS, startDueTimer } from "./due-timer";
import { keepLeaseAlive } from "./lease-keeper";
import { storableDetails, storableText } from "./storable";
import {
  validateStandardSchema,
  validateStandardSchemaSync,
} from "./standard-schema";
import type {
  ClaimedRequestCompTask,
  ClaimedRequestTask,
  RegisteredRequestMeta,
  StorageBackend,
} from "./storage-backend";
import { raceWithAttemptAbort } from "./attempt-abort";

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
  return Boolean(val && typeof val === "object" && "~standard" in val);
}

export function buildRequestErrorFactories(
  contextLabel: string,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
): Record<string, (...args: unknown[]) => RequestHandlerDeclaredError> {
  const factories: Record<
    string,
    (...args: unknown[]) => RequestHandlerDeclaredError
  > = {};
  if (!errorDefs) return factories;

  for (const [code, errDef] of Object.entries(errorDefs)) {
    if (errDef === true) {
      factories[code] = (message: unknown, opts: unknown) => {
        const manual = Boolean(
          opts && typeof opts === "object" && (opts as { manual?: boolean }).manual,
        );
        return new RequestHandlerDeclaredError(
          code,
          String(message ?? ""),
          undefined,
          manual,
        );
      };
    } else if (isStandardSchema(errDef)) {
      factories[code] = (message: unknown, details: unknown, opts: unknown) => {
        const validated = validateStandardSchemaSync(
          errDef,
          details,
          `${contextLabel}.errors.${code}`,
        );
        const manual = Boolean(
          opts && typeof opts === "object" && (opts as { manual?: boolean }).manual,
        );
        return new RequestHandlerDeclaredError(
          code,
          String(message ?? ""),
          validated,
          manual,
        );
      };
    }
  }
  return factories;
}

function createDbRequestAttemptsReadNamespace<TRaw>(
  driver: StorageDriver<TRaw>,
  backend: StorageBackend<TRaw>,
  requestName: string,
  requestId: string,
): HandlerAttemptsReadNamespace<RequestHandlerAttempt> {
  const getFn = async (
    attemptNumber: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ) =>
    driver.session((s) =>
      backend.fetchRequestAttemptRow(
        s.raw,
        requestName,
        { requestId },
        attemptNumber,
        fields,
      ),
    );

  const findFn = async (
    arg0?:
      | QueryPredicate<RequestHandlerAttempt>
      | (HandlerAttemptFindOptions<RequestHandlerAttempt> & {
          readonly fields?: Readonly<Record<string, true | undefined>>;
        }),
    arg1?: HandlerAttemptFindOptions<RequestHandlerAttempt> & {
      readonly fields?: Readonly<Record<string, true | undefined>>;
    },
  ) => {
    let where: Predicate | true | undefined;
    let opts:
      | (HandlerAttemptFindOptions<RequestHandlerAttempt> & {
          readonly fields?: Readonly<Record<string, true | undefined>>;
        })
      | undefined;

    if (typeof arg0 === "function") {
      where = (arg0 as (s: unknown) => Predicate | true)(
        createWhereScopeProxy(""),
      );
      opts = arg1;
    } else {
      opts = arg0;
    }

    return driver.session(async (s) => {
      const items = await backend.findRequestAttempts(
        s.raw,
        requestName,
        { requestId },
        {
          where,
          sort: resolveSortOption(opts?.sort),
          limit: opts?.limit,
          fields: opts?.fields,
        },
      );
      if (opts?.fields) {
        return items.map((item) => item.row);
      }
      // Fetch full rows when `fields` was omitted
      const fullRows = [];
      for (const item of items) {
        const full = await backend.fetchRequestAttemptRow(
          s.raw,
          requestName,
          { requestId },
          item.id,
        );
        if (full) fullRows.push(full);
      }
      return fullRows;
    });
  };

  const countFn = async (
    arg0?:
      | QueryPredicate<RequestHandlerAttempt>
      | HandlerAttemptFindOptions<RequestHandlerAttempt>,
  ) => {
    const where =
      typeof arg0 === "function"
        ? (arg0 as (s: unknown) => Predicate | true)(createWhereScopeProxy(""))
        : undefined;
    return driver.session((s) =>
      backend.countRequestAttempts(s.raw, requestName, { requestId }, where),
    );
  };

  return {
    get: getFn as HandlerAttemptsReadNamespace<RequestHandlerAttempt>["get"],
    find: findFn as HandlerAttemptsReadNamespace<RequestHandlerAttempt>["find"],
    count: countFn as HandlerAttemptsReadNamespace<RequestHandlerAttempt>["count"],
  };
}


export interface RequestWorkerOptions {
  readonly retryPolicy?: RequestHandlerRetryPolicy;
  readonly maxConcurrent?: number;
  readonly compensation?: {
    readonly handler?: (ctx: unknown) => Promise<unknown>;
    readonly retryPolicy?: RequestCompensationRetryOptions;
    readonly maxConcurrent?: number;
  };
}

export interface RunningRequestWorker {
  readonly unsubscribe: () => void;
  readonly stop: () => Promise<void>;
}

/** A request or compensation this worker is handling. */
interface ActiveClaim {
  readonly abort: AbortController;
  promise: Promise<void>;
  /** Wakes the claim while it waits on its inbox. */
  nudge: () => void;
}

function activeClaim(): ActiveClaim {
  return {
    abort: new AbortController(),
    promise: Promise.resolve(),
    nudge: () => undefined,
  };
}

/**
 * Start background worker pump(s) for a registered request handler (and its
 * optional nested request compensation handler).
 */
export function startRequestHandlerWorker<TRaw>(params: {
  readonly driver: StorageDriver<TRaw>;
  readonly backend: StorageBackend<TRaw>;
  readonly requestMeta: RegisteredRequestMeta;
  readonly forwardHandler: (ctx: unknown) => Promise<unknown>;
  readonly options?: RequestWorkerOptions;
  readonly fallbackIntervalMs?: number;
  readonly leaseSeconds?: number;
}): RunningRequestWorker {
  const { driver, backend, requestMeta, forwardHandler, options } = params;
  const workerId = `req-worker-${randomUUID().slice(0, 8)}`;
  const clock = backend.clock ?? SYSTEM_CLOCK;
  const leaseSeconds = resolveLeaseSeconds(clock, params.leaseSeconds ?? 30);
  const maxConcurrent = options?.maxConcurrent ?? 10;

  const fallbackIntervalMs = params.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS;

  let stopped = false;
  const activeForward = new Map<string, ActiveClaim>();
  const activeComp = new Map<string, ActiveClaim>();
  const retryTimers = new Set<ClockTimerHandle>();

  let fwdPumpBusy = false;
  let fwdPumpRun: Promise<void> = Promise.resolve();
  let compPumpRun: Promise<void> = Promise.resolve();
  let fwdPumpQueued = false;
  let compPumpBusy = false;
  let compPumpQueued = false;

  const forwardErrorFactories = buildRequestErrorFactories(
    requestMeta.name,
    requestMeta.errors,
  );
  const compErrorFactories = buildRequestErrorFactories(
    `${requestMeta.name}.compensation`,
    requestMeta.compensationErrors,
  );

  const scheduleDelayedPump = (delayMs: number, fn: () => void) => {
    if (stopped) return;
    const timer = clock.setTimeout(() => {
      retryTimers.delete(timer);
      fn();
    }, Math.max(5, delayMs));
    timer.unref();
    retryTimers.add(timer);
  };

  // Retries and other workers' leases become due by time alone: one timer
  // wakes both runners when the next of them does.
  const dueTimer = startDueTimer({
    clock,
    fallbackIntervalMs,
    onWake: () => {
      scheduleForwardPump();
      if (compHandler) scheduleCompPump();
    },
  });
  // Read before claiming, so work coming due during the claim is in the
  // reading rather than missed by both.
  const readNextDue = (): Promise<Date | null> =>
    backend.nextDueAt({ kind: "request", name: requestMeta.name, holder: workerId });

  /**
   * Something other than this worker stopped an attempt: an outsider's
   * cancel, resolve, skip or escalation, now in the claim's inbox, or the
   * request's deadline, after which its workflow cancels it. Keep the claim
   * until `apply` finds something in its inbox, looking again on each abort
   * notification for it and at the fallback interval; hand it back if the
   * worker stops first.
   */
  const settleThroughInbox = async (
    claim: ActiveClaim,
    apply: () => Promise<boolean>,
    release: () => Promise<void>,
  ): Promise<void> => {
    while (!stopped) {
      const nudged = new Promise<void>((resolve) => {
        claim.nudge = resolve;
      });
      const held = await apply().catch(() => true);
      if (!held) return;
      const timer = clock.setTimeout(() => claim.nudge(), fallbackIntervalMs);
      timer.unref();
      await nudged;
      timer.cancel();
    }
    await release();
  };

  // --- Forward request runner ---
  // A claim this worker abandons at shutdown is handed back at once
  // instead of waiting out its lease.
  const releaseForwardClaim = (task: ClaimedRequestTask): Promise<void> =>
    backend
      .endRequestAttempt({
        requestName: requestMeta.name,
        requestId: task.id,
        attemptNumber: task.attemptNumber,
        ending: { status: "interrupted", interruption: "worker_shutdown" },
        escalation: null,
        nextEligibleAt: null,
      })
      .then(
        () => undefined,
        () => undefined,
      );

  const yieldForwardClaim = (task: ClaimedRequestTask, claim: ActiveClaim) =>
    stopped
      ? releaseForwardClaim(task)
      : settleThroughInbox(
          claim,
          () =>
            backend.applyRequestInbox(requestMeta.name, task.id, task.attemptNumber),
          () => releaseForwardClaim(task),
        );

  const executeForwardTask = async (
    task: ClaimedRequestTask,
    claim: ActiveClaim,
  ): Promise<void> => {
    const abortCtrl = claim.abort;
    const policy = options?.retryPolicy ?? {};
    const intervalSeconds = policy.intervalSeconds ?? 1;
    const backoffRate = policy.backoffRate ?? 2;
    const maxIntervalSeconds = policy.maxIntervalSeconds ?? 300;
    const maxAttempts = policy.maxAttempts ?? null;
    const timeoutSeconds = policy.timeoutSeconds;
    const totalTimeoutSeconds = policy.totalTimeoutSeconds;

    let timedOutPerAttempt = false;
    const timers: ClockTimerHandle[] = [];
    if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
      timers.push(
        clock.setTimeout(() => {
          timedOutPerAttempt = true;
          abortCtrl.abort();
        }, timeoutSeconds * 1000),
      );
    }
    if (task.deadlineAt) {
      const rem = Math.max(0, task.deadlineAt.getTime() - clock.now());
      timers.push(
        clock.setTimeout(() => {
          abortCtrl.abort();
        }, rem),
      );
    }

    try {
      const decodedPayload = requestMeta.payloadSchema
        ? await validateStandardSchema(
            requestMeta.payloadSchema,
            task.payload,
            `${requestMeta.name}.payload`,
          )
        : task.payload;

      const rawResponse = await raceWithAttemptAbort(
        forwardHandler({
          payload: decodedPayload,
          signal: abortCtrl.signal,
          errors: forwardErrorFactories,
        }),
        abortCtrl.signal,
        () =>
          new Error(
            timedOutPerAttempt
              ? "Request attempt timeout exceeded"
              : "Request attempt aborted",
          ),
      );

      if (abortCtrl.signal.aborted) {
        if (timedOutPerAttempt) throw new Error("Request attempt timeout exceeded");
        await yieldForwardClaim(task, claim);
        return;
      }

      if (requestMeta.responseSchema) {
        await validateStandardSchema(
          requestMeta.responseSchema,
          rawResponse,
          `${requestMeta.name}.response`,
        );
      }

      await backend.completeRequestAttempt(
        requestMeta.name,
        task.id,
        task.attemptNumber,
        rawResponse,
        true,
      );
    } catch (err) {
      // If aborted externally (resolved / cancelled / escalated / shutdown) rather than attempt timeout, stop quietly!
      if (abortCtrl.signal.aborted && !timedOutPerAttempt) {
        await yieldForwardClaim(task, claim);
        return;
      }

      const isDeclared =
        err instanceof RequestHandlerDeclaredError &&
        Boolean(
          requestMeta.errors &&
            Object.prototype.hasOwnProperty.call(requestMeta.errors, err.code),
        );

      const errDef = isDeclared ? requestMeta.errors?.[err.code] : undefined;
      const attemptCode = isDeclared ? err.code : null;
      const attemptMessage =
        storableText(err instanceof Error ? err.message : String(err));
      const attemptType = isDeclared
        ? null
        : storableText(err instanceof Error ? err.name : "Error");
      const attemptDetails = isDeclared
        ? errDef === true
          ? undefined
          : {
              ok: true as const,
              status: "serialized" as const,
              result: storableDetails(err.details),
            }
        : { status: "unspecified" as const };

      const exhaustedAttempts =
        maxAttempts !== null && task.attemptNumber >= maxAttempts;
      const exceededTotalTimeout =
        totalTimeoutSeconds !== undefined &&
        clock.now() - task.createdAt.getTime() >= totalTimeoutSeconds * 1000;
      const failure = {
        code: attemptCode,
        type: attemptType,
        message: attemptMessage,
        details: attemptDetails,
      };
      const escalation: RequestEscalation | null =
        isDeclared && err.manual
          ? { source: "handler", ...failure }
          : exhaustedAttempts || exceededTotalTimeout
            ? { source: "retry_limit", ...failure }
            : null;
      const escalateToManual = escalation !== null;

      const backoffSecs = Math.min(
        maxIntervalSeconds,
        intervalSeconds * Math.pow(backoffRate, task.attemptNumber - 1),
      );
      const nextEligibleAt = escalateToManual
        ? null
        : new Date(clock.now() + Math.max(0, backoffSecs) * 1000);

      await backend.endRequestAttempt({
        requestName: requestMeta.name,
        requestId: task.id,
        attemptNumber: task.attemptNumber,
        ending: {
          status: "failed",
          code: attemptCode,
          message: attemptMessage,
          errorType: attemptType,
          details: attemptDetails,
        },
        escalation,
        nextEligibleAt,
      });

      if (!escalateToManual && nextEligibleAt) {
        scheduleDelayedPump(
          Math.max(10, nextEligibleAt.getTime() - clock.now()),
          scheduleForwardPump,
        );
      }
    } finally {
      for (const t of timers) t.cancel();
    }
  };

  const scheduleForwardPump = () => {
    if (stopped) return;
    if (fwdPumpBusy) {
      fwdPumpQueued = true;
      return;
    }
    fwdPumpBusy = true;
    fwdPumpRun = (async () => {
      try {
        const nextDue = await readNextDue();
        const available = maxConcurrent - activeForward.size;
        if (available <= 0 || stopped) return;

        const policy = options?.retryPolicy;
        const claimed = await backend.claimEligibleRequests(
          requestMeta.name,
          workerId,
          leaseSeconds,
          available,
          {
            maxAttempts: policy?.maxAttempts ?? null,
            totalTimeoutSeconds: policy?.totalTimeoutSeconds ?? null,
          },
        );
        for (const [index, task] of claimed.entries()) {
          if (stopped) {
            await Promise.all(claimed.slice(index).map(releaseForwardClaim));
            return;
          }
          const claim = activeClaim();
          const abortCtrl = claim.abort;
          // A handler that outlasts the lease keeps the request; one whose
          // claim was taken over stops.
          const stopRenewing = keepLeaseAlive({
            clock,
            leaseSeconds,
            renew: () =>
              backend.renewRequestClaim(
                requestMeta.name,
                task.id,
                task.attemptNumber,
                leaseSeconds,
              ),
            onLost: () => abortCtrl.abort(),
          });
          activeForward.set(task.id, claim);
          claim.promise = executeForwardTask(task, claim)
            .catch(() => undefined)
            .finally(() => {
              stopRenewing();
              activeForward.delete(task.id);
              scheduleForwardPump();
            });
        }
        if (!stopped) dueTimer.arm(nextDue);
      } catch {
        // The fallback wake retries.
      } finally {
        fwdPumpBusy = false;
        if (fwdPumpQueued && !stopped) {
          fwdPumpQueued = false;
          scheduleForwardPump();
        }
      }
    })();
  };

  // --- Request compensation runner ---
  const compHandler = options?.compensation?.handler;
  const compMaxConcurrent = options?.compensation?.maxConcurrent ?? 10;

  // A claim this worker abandons at shutdown is handed back at once
  // instead of waiting out its lease.
  const releaseCompClaim = (task: ClaimedRequestCompTask): Promise<void> =>
    backend
      .endRequestCompAttempt({
        requestName: requestMeta.name,
        compId: task.id,
        attemptNumber: task.attemptNumber,
        ending: { status: "interrupted", interruption: "worker_shutdown" },
        escalation: null,
        nextEligibleAt: null,
      })
      .then(
        () => undefined,
        () => undefined,
      );

  const yieldCompClaim = (task: ClaimedRequestCompTask, claim: ActiveClaim) =>
    stopped
      ? releaseCompClaim(task)
      : settleThroughInbox(
          claim,
          () =>
            backend.applyRequestCompInbox(requestMeta.name, task.id, task.attemptNumber),
          () => releaseCompClaim(task),
        );

  const executeCompTask = async (
    task: ClaimedRequestCompTask,
    claim: ActiveClaim,
  ): Promise<void> => {
    const abortCtrl = claim.abort;
    if (!compHandler) return;
    const policy = options?.compensation?.retryPolicy ?? {};
    const intervalSeconds = policy.intervalSeconds ?? 1;
    const backoffRate = policy.backoffRate ?? 2;
    const maxIntervalSeconds = policy.maxIntervalSeconds ?? 300;
    const maxAttempts = policy.maxAttempts ?? null;
    const timeoutSeconds = policy.timeoutSeconds;
    const totalTimeoutSeconds = policy.totalTimeoutSeconds;

    let timedOutPerAttempt = false;
    const timers: ClockTimerHandle[] = [];
    if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
      timers.push(
        clock.setTimeout(() => {
          timedOutPerAttempt = true;
          abortCtrl.abort();
        }, timeoutSeconds * 1000),
      );
    }

    try {
      const decodedPayload = requestMeta.payloadSchema
        ? await validateStandardSchema(
            requestMeta.payloadSchema,
            task.payload,
            `${requestMeta.name}.payload`,
          )
        : task.payload;

      const attempts = createDbRequestAttemptsReadNamespace(
        driver,
        backend,
        requestMeta.name,
        task.requestId,
      );

      let forwardCtx: unknown;
      if (task.forwardInfo.status === "completed") {
        const decodedResponse =
          requestMeta.responseSchema && task.forwardInfo.responseDefined
            ? await validateStandardSchema(
                requestMeta.responseSchema,
                task.forwardInfo.response,
                `${requestMeta.name}.response`,
              )
            : task.forwardInfo.response;
        forwardCtx = {
          status: "completed" as const,
          response: decodedResponse,
          attempts,
        };
      } else {
        forwardCtx = {
          status: "cancelled" as const,
          reason: task.forwardInfo.reason,
          attempts,
        };
      }

      const rawResult = await raceWithAttemptAbort(
        compHandler({
          payload: decodedPayload,
          forward: forwardCtx,
          signal: abortCtrl.signal,
          errors: compErrorFactories,
        }),
        abortCtrl.signal,
        () =>
          new Error(
            timedOutPerAttempt
              ? "Request compensation attempt timeout exceeded"
              : "Request compensation attempt aborted",
          ),
      );

      if (abortCtrl.signal.aborted) {
        if (timedOutPerAttempt) {
          throw new Error("Request compensation attempt timeout exceeded");
        }
        await yieldCompClaim(task, claim);
        return;
      }

      if (requestMeta.compensationResultSchema) {
        await validateStandardSchema(
          requestMeta.compensationResultSchema,
          rawResult,
          `${requestMeta.name}.compensation.result`,
        );
      }

      await backend.completeRequestCompAttempt(
        requestMeta.name,
        task.id,
        task.attemptNumber,
        rawResult,
        true,
      );
    } catch (err) {
      if (abortCtrl.signal.aborted && !timedOutPerAttempt) {
        await yieldCompClaim(task, claim);
        return;
      }

      const isDeclared =
        err instanceof RequestHandlerDeclaredError &&
        Boolean(
          requestMeta.compensationErrors &&
            Object.prototype.hasOwnProperty.call(
              requestMeta.compensationErrors,
              err.code,
            ),
        );

      const errDef = isDeclared
        ? requestMeta.compensationErrors?.[err.code]
        : undefined;
      const attemptCode = isDeclared ? err.code : null;
      const attemptMessage =
        storableText(err instanceof Error ? err.message : String(err));
      const attemptType = isDeclared
        ? null
        : storableText(err instanceof Error ? err.name : "Error");
      const attemptDetails = isDeclared
        ? errDef === true
          ? undefined
          : {
              ok: true as const,
              status: "serialized" as const,
              result: storableDetails(err.details),
            }
        : { status: "unspecified" as const };

      const exhaustedAttempts =
        maxAttempts !== null && task.attemptNumber >= maxAttempts;
      const exceededTotalTimeout =
        totalTimeoutSeconds !== undefined &&
        clock.now() - task.createdAt.getTime() >= totalTimeoutSeconds * 1000;
      const failure = {
        code: attemptCode,
        type: attemptType,
        message: attemptMessage,
        details: attemptDetails,
      };
      const escalation: RequestEscalation | null =
        isDeclared && err.manual
          ? { source: "handler", ...failure }
          : exhaustedAttempts || exceededTotalTimeout
            ? { source: "retry_limit", ...failure }
            : null;
      const escalateToManual = escalation !== null;

      const backoffSecs = Math.min(
        maxIntervalSeconds,
        intervalSeconds * Math.pow(backoffRate, task.attemptNumber - 1),
      );
      const nextEligibleAt = escalateToManual
        ? null
        : new Date(clock.now() + Math.max(0, backoffSecs) * 1000);

      await backend.endRequestCompAttempt({
        requestName: requestMeta.name,
        compId: task.id,
        attemptNumber: task.attemptNumber,
        ending: {
          status: "failed",
          code: attemptCode,
          message: attemptMessage,
          errorType: attemptType,
          details: attemptDetails,
        },
        escalation,
        nextEligibleAt,
      });

      if (!escalateToManual && nextEligibleAt) {
        scheduleDelayedPump(
          Math.max(10, nextEligibleAt.getTime() - clock.now()),
          scheduleCompPump,
        );
      }
    } finally {
      for (const t of timers) t.cancel();
    }
  };

  const scheduleCompPump = () => {
    if (stopped || !compHandler) return;
    if (compPumpBusy) {
      compPumpQueued = true;
      return;
    }
    compPumpBusy = true;
    compPumpRun = (async () => {
      try {
        const nextDue = await readNextDue();
        const available = compMaxConcurrent - activeComp.size;
        if (available <= 0 || stopped) return;

        const policy = options?.compensation?.retryPolicy;
        const claimed = await backend.claimEligibleRequestComps(
          requestMeta.name,
          workerId,
          leaseSeconds,
          available,
          {
            maxAttempts: policy?.maxAttempts ?? null,
            totalTimeoutSeconds: policy?.totalTimeoutSeconds ?? null,
          },
        );
        for (const [index, task] of claimed.entries()) {
          if (stopped) {
            await Promise.all(claimed.slice(index).map(releaseCompClaim));
            return;
          }
          const claim = activeClaim();
          const abortCtrl = claim.abort;
          const stopRenewing = keepLeaseAlive({
            clock,
            leaseSeconds,
            renew: () =>
              backend.renewRequestCompClaim(
                requestMeta.name,
                task.id,
                task.attemptNumber,
                leaseSeconds,
              ),
            onLost: () => abortCtrl.abort(),
          });
          activeComp.set(task.id, claim);
          claim.promise = executeCompTask(task, claim)
            .catch(() => undefined)
            .finally(() => {
              stopRenewing();
              activeComp.delete(task.id);
              scheduleCompPump();
            });
        }
        if (!stopped) dueTimer.arm(nextDue);
      } catch {
        // The fallback wake retries.
      } finally {
        compPumpBusy = false;
        if (compPumpQueued && !stopped) {
          compPumpQueued = false;
          scheduleCompPump();
        }
      }
    })();
  };

  // Start subscriptions & poll timers
  const unlisteners: (() => Promise<void>)[] = [];
  const initPromise = (async () => {
    if (stopped) return;
    try {
      unlisteners.push(
        await backend.subscribeRequestNotify(requestMeta.name, () => {
          scheduleForwardPump();
        }),
      );
      unlisteners.push(
        await backend.subscribeRequestAbort(requestMeta.name, (reqId) => {
          const claim = activeForward.get(reqId);
          claim?.abort.abort();
          claim?.nudge();
        }),
      );
      if (compHandler) {
        unlisteners.push(
          await backend.subscribeRequestCompNotify(requestMeta.name, () => {
            scheduleCompPump();
          }),
        );
        unlisteners.push(
          await backend.subscribeRequestCompAbort(requestMeta.name, (compId) => {
            const claim = activeComp.get(compId);
            claim?.abort.abort();
            claim?.nudge();
          }),
        );
      }
    } catch {
      // The fallback wake looks for work instead.
    }
  })();

  scheduleForwardPump();
  if (compHandler) scheduleCompPump();

  let stopPromise: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    dueTimer.stop();
    for (const t of retryTimers) t.cancel();
    retryTimers.clear();
    for (const claim of [...activeForward.values(), ...activeComp.values()]) {
      claim.abort.abort();
      claim.nudge();
    }

    stopPromise = (async () => {
      await initPromise;
      for (const u of unlisteners.splice(0, unlisteners.length)) {
        await u().catch(() => undefined);
      }
      await Promise.all([fwdPumpRun, compPumpRun]);
      await Promise.allSettled([
        ...[...activeForward.values()].map((a) => a.promise),
        ...[...activeComp.values()].map((a) => a.promise),
      ]);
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
