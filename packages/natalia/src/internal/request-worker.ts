import type {
  HandlerAttemptFindOptions,
  HandlerAttemptsReadNamespace,
  Predicate,
  QueryPredicate,
  RequestCompensationRetryOptions,
  RequestEscalation,
  RequestHandlerAttempt,
  RequestHandlerRetryPolicy,
} from "../types";
import { RequestHandlerDeclaredError } from "../types/results";
import {
  createWhereScopeProxy,
  resolveSortOption,
} from "../types/search-query";
import { raceWithAttemptAbort } from "./attempt-abort";
import { MS_PER_SECOND, type ClockTimerHandle } from "./clock";
import {
  compileDeclaredErrors,
  decodeAttemptErrorRow,
  type DeclaredErrorRegistry,
} from "./declared-errors";
import {
  createEventMailbox,
  createWakeSignal,
  DEFAULT_FALLBACK_INTERVAL_MS,
  dueTargetMonotonicMs,
  remainingDelayMs,
  type WakeSignal,
} from "./event-loop";
import { decodeSchema, encodeSchema } from "./zod-schema";
import type {
  ClaimedRequestCompTask,
  ClaimedRequestTask,
  RegisteredRequestMeta,
  StorageBackend,
} from "./storage-backend";
import type { ActiveWorker, WorkerSession } from "./worker-session";

const DEFAULT_MAX_CONCURRENT = 10;
const DEFAULT_BACKOFF_RATE = 2;
const DEFAULT_MAX_RETRY_INTERVAL_SECONDS = 300;

function createRequestError(
  code: string,
  message: string,
  details: unknown,
  opts: unknown,
): RequestHandlerDeclaredError {
  const manual = Boolean(
    opts &&
      typeof opts === "object" &&
      (opts as { manual?: boolean }).manual,
  );
  return new RequestHandlerDeclaredError(code, message, details, manual);
}

export function buildRequestErrorFactories(
  contextLabel: string,
  errorDefs: Readonly<Record<string, unknown>> | undefined,
): Record<string, (...args: unknown[]) => RequestHandlerDeclaredError> {
  return compileDeclaredErrors(contextLabel, errorDefs).buildFactories(
    createRequestError,
  );
}

function resolveRequestFailure(params: {
  readonly err: unknown;
  readonly registry: DeclaredErrorRegistry;
  readonly attemptNumber: number;
  readonly totalElapsedMs: number;
  readonly policy: {
    readonly intervalSeconds?: number;
    readonly backoffRate?: number;
    readonly maxIntervalSeconds?: number;
    readonly maxAttempts?: number | null;
    readonly totalTimeoutSeconds?: number;
  };
}): {
  readonly ending: {
    readonly status: "failed";
    readonly code: string | null;
    readonly message: string;
    readonly errorType: string | null;
    readonly details:
      | undefined
      | { readonly ok: true; readonly status: "serialized"; readonly result: unknown }
      | { readonly status: "unspecified" };
  };
  readonly escalation: RequestEscalation | null;
  readonly retryAfterSeconds: number | null;
} {
  const { err, registry, attemptNumber, totalElapsedMs, policy } = params;
  const intervalSeconds = policy.intervalSeconds ?? 1;
  const backoffRate = policy.backoffRate ?? DEFAULT_BACKOFF_RATE;
  const maxIntervalSeconds =
    policy.maxIntervalSeconds ?? DEFAULT_MAX_RETRY_INTERVAL_SECONDS;
  const maxAttempts = policy.maxAttempts ?? null;
  const totalTimeoutSeconds = policy.totalTimeoutSeconds;

  const classified = registry.classifyAttemptFailure(
    err,
    (e): e is RequestHandlerDeclaredError =>
      e instanceof RequestHandlerDeclaredError,
  );

  const exhaustedAttempts =
    maxAttempts !== null && attemptNumber >= maxAttempts;
  const exceededTotalTimeout =
    totalTimeoutSeconds !== undefined &&
    totalElapsedMs >= totalTimeoutSeconds * MS_PER_SECOND;
  const failure = {
    code: classified.code,
    type: classified.errorType,
    message: classified.message,
    details: classified.details,
  };
  const escalation: RequestEscalation | null = classified.declared?.manual
    ? { source: "handler", ...failure }
    : exhaustedAttempts || exceededTotalTimeout
      ? { source: "retry_limit", ...failure }
      : null;

  const backoffSecs = Math.min(
    maxIntervalSeconds,
    intervalSeconds * Math.pow(backoffRate, attemptNumber - 1),
  );
  const retryAfterSeconds =
    escalation !== null ? null : Math.max(0, backoffSecs);

  return {
    ending: {
      status: "failed",
      code: classified.code,
      message: classified.message,
      errorType: classified.errorType,
      details: classified.details,
    },
    escalation,
    retryAfterSeconds,
  };
}

function createDbRequestAttemptsReadNamespace<TRaw>(
  backend: StorageBackend<TRaw>,
  requestName: string,
  requestId: string,
  errorDefs?: Readonly<Record<string, unknown>>,
): HandlerAttemptsReadNamespace<RequestHandlerAttempt> {
  const getFn = async (
    attemptNumber: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ) => {
    const row = await backend.fetchRequestAttemptRow(
      undefined,
      requestName,
      { requestId },
      attemptNumber,
      fields,
    );
    return row ? decodeAttemptErrorRow(row, errorDefs, requestName) : undefined;
  };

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

    const items = await backend.findRequestAttempts(
      undefined,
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
      return items.map((item) =>
        decodeAttemptErrorRow(item.row, errorDefs, requestName),
      );
    }
    const fullRows = [];
    for (const item of items) {
      const full = await backend.fetchRequestAttemptRow(
        undefined,
        requestName,
        { requestId },
        item.id,
      );
      if (full) fullRows.push(decodeAttemptErrorRow(full, errorDefs, requestName));
    }
    return fullRows;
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
    return backend.countRequestAttempts(
      undefined,
      requestName,
      { requestId },
      where,
    );
  };

  return {
    get: getFn as HandlerAttemptsReadNamespace<RequestHandlerAttempt>["get"],
    find: findFn as HandlerAttemptsReadNamespace<RequestHandlerAttempt>["find"],
    count:
      countFn as HandlerAttemptsReadNamespace<RequestHandlerAttempt>["count"],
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

/** A request or compensation currently executing on this worker. */
interface ActiveClaim {
  readonly externalAbort: AbortController;
  readonly abortWake: WakeSignal;
  promise: Promise<void>;
}

type RequestWorkerEvent =
  | { readonly kind: "wake" }
  | { readonly kind: "forward_abort"; readonly id: string }
  | { readonly kind: "comp_abort"; readonly id: string }
  | { readonly kind: "forward_done"; readonly id: string }
  | { readonly kind: "comp_done"; readonly id: string };

/**
 * Start a procedural background worker loop for a registered request handler
 * (and its optional nested request compensation handler).
 */
export function startRequestHandlerWorker<TRaw>(params: {
  readonly backend: StorageBackend<TRaw>;
  readonly requestMeta: RegisteredRequestMeta;
  readonly forwardHandler: (ctx: unknown) => Promise<unknown>;
  readonly options?: RequestWorkerOptions;
  readonly fallbackIntervalMs?: number;
  readonly session: WorkerSession;
}): RunningRequestWorker {
  const { backend, requestMeta, forwardHandler, options, session } = params;
  const { clock } = backend;
  const maxConcurrent = options?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const compHandler = options?.compensation?.handler;
  const compMaxConcurrent =
    options?.compensation?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const fallbackIntervalMs =
    params.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS;

  const forwardErrorRegistry = compileDeclaredErrors(
    requestMeta.name,
    requestMeta.errors,
  );
  const compErrorRegistry = compileDeclaredErrors(
    `${requestMeta.name}.compensation`,
    requestMeta.compensationErrors,
  );
  const forwardErrorFactories =
    forwardErrorRegistry.buildFactories(createRequestError);
  const compErrorFactories =
    compErrorRegistry.buildFactories(createRequestError);

  const mailbox = createEventMailbox<RequestWorkerEvent>();
  const stopAbort = new AbortController();

  /**
   * Something other than this worker stopped an attempt: an outsider's
   * cancel, resolve, skip or escalation in the claim's inbox, or the request's
   * deadline after which its workflow cancels it. Keep holding the claim until
   * `apply` clears it through its inbox, waking on each abort notification or
   * at `fallbackIntervalMs`; hand it back if the worker stops first.
   */
  const settleThroughInbox = async (
    claim: ActiveClaim,
    worker: ActiveWorker,
    apply: () => Promise<boolean>,
    release: () => Promise<void>,
  ): Promise<void> => {
    const stopSignal = AbortSignal.any([stopAbort.signal, worker.lost]);
    while (!stopSignal.aborted) {
      const beforeCheck = claim.abortWake.version;
      const stillHeld = await apply().catch(() => true);
      if (!stillHeld) return;
      const wait = await claim.abortWake.waitSince(beforeCheck, {
        delayMs: clock.isVirtual ? fallbackIntervalMs : null,
        fallbackMs: fallbackIntervalMs,
        clock,
        signal: stopSignal,
      });
      if (wait === "aborted" || wait === "closed") break;
    }
    if (stopAbort.signal.aborted && !worker.lost.aborted) {
      await release();
    }
  };

  const releaseForwardClaim = (task: ClaimedRequestTask): Promise<void> =>
    backend
      .endRequestAttempt({
        requestName: requestMeta.name,
        requestId: task.id,
        attemptNumber: task.attemptNumber,
        ending: { status: "interrupted", interruption: "worker_shutdown" },
        escalation: null,
        retryAfterSeconds: null,
      })
      .then(
        () => undefined,
        () => undefined,
      );

  const releaseCompClaim = (task: ClaimedRequestCompTask): Promise<void> =>
    backend
      .endRequestCompAttempt({
        requestName: requestMeta.name,
        compId: task.id,
        attemptNumber: task.attemptNumber,
        ending: { status: "interrupted", interruption: "worker_shutdown" },
        escalation: null,
        retryAfterSeconds: null,
      })
      .then(
        () => undefined,
        () => undefined,
      );

  const yieldForwardClaim = (
    task: ClaimedRequestTask,
    claim: ActiveClaim,
    worker: ActiveWorker,
  ) =>
    stopAbort.signal.aborted
      ? releaseForwardClaim(task)
      : worker.lost.aborted
        ? Promise.resolve()
        : settleThroughInbox(
            claim,
            worker,
            () =>
              backend.applyRequestInbox(
                requestMeta.name,
                task.id,
                task.attemptNumber,
              ),
            () => releaseForwardClaim(task),
          );

  const yieldCompClaim = (
    task: ClaimedRequestCompTask,
    claim: ActiveClaim,
    worker: ActiveWorker,
  ) =>
    stopAbort.signal.aborted
      ? releaseCompClaim(task)
      : worker.lost.aborted
        ? Promise.resolve()
        : settleThroughInbox(
            claim,
            worker,
            () =>
              backend.applyRequestCompInbox(
                requestMeta.name,
                task.id,
                task.attemptNumber,
              ),
            () => releaseCompClaim(task),
          );

  const executeForwardTask = async (
    task: ClaimedRequestTask,
    claim: ActiveClaim,
    worker: ActiveWorker,
  ): Promise<void> => {
    const policy = options?.retryPolicy ?? {};
    const timeoutSeconds = policy.timeoutSeconds;

    const startedAtMonotonic = clock.monotonicNow();
    const localAbort = new AbortController();
    const signal = AbortSignal.any([
      stopAbort.signal,
      worker.lost,
      claim.externalAbort.signal,
      localAbort.signal,
    ]);

    let timedOutPerAttempt = false;
    const timers: ClockTimerHandle[] = [];
    if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
      timers.push(
        clock.setTimeout(() => {
          timedOutPerAttempt = true;
          localAbort.abort();
        }, timeoutSeconds * MS_PER_SECOND),
      );
    }
    if (task.deadlineAt) {
      const rem = Math.max(0, task.deadlineAt.getTime() - clock.now());
      timers.push(
        clock.setTimeout(() => {
          localAbort.abort();
        }, rem),
      );
    }

    try {
      const decodedPayload = requestMeta.payloadSchema
        ? decodeSchema(
            requestMeta.payloadSchema,
            task.payload,
            `${requestMeta.name}.payload`,
          )
        : task.payload;

      const rawResponse = await raceWithAttemptAbort(
        forwardHandler({
          payload: decodedPayload,
          signal,
          errors: forwardErrorFactories,
        }),
        signal,
        () =>
          new Error(
            timedOutPerAttempt
              ? "Request attempt timeout exceeded"
              : "Request attempt aborted",
          ),
      );

      if (signal.aborted) {
        if (timedOutPerAttempt) {
          throw new Error("Request attempt timeout exceeded");
        }
        await yieldForwardClaim(task, claim, worker);
        return;
      }

      const encodedResponse = requestMeta.responseSchema
        ? encodeSchema(
            requestMeta.responseSchema,
            rawResponse,
            `${requestMeta.name}.response`,
          )
        : rawResponse;

      await backend.completeRequestAttempt(
        requestMeta.name,
        task.id,
        task.attemptNumber,
        encodedResponse,
        true,
      );
    } catch (err) {
      if (signal.aborted && !timedOutPerAttempt) {
        await yieldForwardClaim(task, claim, worker);
        return;
      }

      const outcome = resolveRequestFailure({
        err,
        registry: forwardErrorRegistry,
        attemptNumber: task.attemptNumber,
        totalElapsedMs:
          task.elapsedMs + Math.max(0, clock.monotonicNow() - startedAtMonotonic),
        policy,
      });

      await backend.endRequestAttempt({
        requestName: requestMeta.name,
        requestId: task.id,
        attemptNumber: task.attemptNumber,
        ending: outcome.ending,
        escalation: outcome.escalation,
        retryAfterSeconds: outcome.retryAfterSeconds,
      });
    } finally {
      for (const t of timers) t.cancel();
    }
  };

  const executeCompTask = async (
    task: ClaimedRequestCompTask,
    claim: ActiveClaim,
    worker: ActiveWorker,
  ): Promise<void> => {
    if (!compHandler) return;
    const policy = options?.compensation?.retryPolicy ?? {};
    const timeoutSeconds = policy.timeoutSeconds;

    const startedAtMonotonic = clock.monotonicNow();
    const localAbort = new AbortController();
    const signal = AbortSignal.any([
      stopAbort.signal,
      worker.lost,
      claim.externalAbort.signal,
      localAbort.signal,
    ]);

    let timedOutPerAttempt = false;
    const timers: ClockTimerHandle[] = [];
    if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
      timers.push(
        clock.setTimeout(() => {
          timedOutPerAttempt = true;
          localAbort.abort();
        }, timeoutSeconds * MS_PER_SECOND),
      );
    }

    try {
      const decodedPayload = requestMeta.payloadSchema
        ? decodeSchema(
            requestMeta.payloadSchema,
            task.payload,
            `${requestMeta.name}.payload`,
          )
        : task.payload;

      const attempts = createDbRequestAttemptsReadNamespace(
        backend,
        requestMeta.name,
        task.requestId,
        requestMeta.errors,
      );

      let forwardCtx: unknown;
      if (task.forwardInfo.status === "completed") {
        const decodedResponse =
          requestMeta.responseSchema && task.forwardInfo.responseDefined
            ? decodeSchema(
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
          signal,
          errors: compErrorFactories,
        }),
        signal,
        () =>
          new Error(
            timedOutPerAttempt
              ? "Request compensation attempt timeout exceeded"
              : "Request compensation attempt aborted",
          ),
      );

      if (signal.aborted) {
        if (timedOutPerAttempt) {
          throw new Error("Request compensation attempt timeout exceeded");
        }
        await yieldCompClaim(task, claim, worker);
        return;
      }

      const encodedResult = requestMeta.compensationResultSchema
        ? encodeSchema(
            requestMeta.compensationResultSchema,
            rawResult,
            `${requestMeta.name}.compensation.result`,
          )
        : rawResult;

      await backend.completeRequestCompAttempt(
        requestMeta.name,
        task.id,
        task.attemptNumber,
        encodedResult,
        true,
      );
    } catch (err) {
      if (signal.aborted && !timedOutPerAttempt) {
        await yieldCompClaim(task, claim, worker);
        return;
      }

      const outcome = resolveRequestFailure({
        err,
        registry: compErrorRegistry,
        attemptNumber: task.attemptNumber,
        totalElapsedMs:
          task.elapsedMs + Math.max(0, clock.monotonicNow() - startedAtMonotonic),
        policy,
      });

      await backend.endRequestCompAttempt({
        requestName: requestMeta.name,
        compId: task.id,
        attemptNumber: task.attemptNumber,
        ending: outcome.ending,
        escalation: outcome.escalation,
        retryAfterSeconds: outcome.retryAfterSeconds,
      });
    } finally {
      for (const t of timers) t.cancel();
    }
  };

  const runLoop = async (): Promise<void> => {
    const activeForward = new Map<string, ActiveClaim>();
    const activeComp = new Map<string, ActiveClaim>();
    const unlisteners: (() => Promise<void>)[] = [];

    const applyEvents = (events: readonly RequestWorkerEvent[]) => {
      for (const ev of events) {
        switch (ev.kind) {
          case "forward_abort": {
            const claim = activeForward.get(ev.id);
            claim?.externalAbort.abort();
            claim?.abortWake.notify();
            break;
          }
          case "comp_abort": {
            const claim = activeComp.get(ev.id);
            claim?.externalAbort.abort();
            claim?.abortWake.notify();
            break;
          }
          case "forward_done":
            activeForward.delete(ev.id);
            break;
          case "comp_done":
            activeComp.delete(ev.id);
            break;
          case "wake":
            break;
        }
      }
    };

    try {
      const sub = async (fn: () => Promise<() => Promise<void>>) => {
        const unlisten = await fn().catch(() => null);
        if (unlisten) unlisteners.push(unlisten);
      };
      await sub(() =>
        backend.subscribeRequestNotify(requestMeta.name, () =>
          mailbox.push({ kind: "wake" }),
        ),
      );
      await sub(() =>
        backend.subscribeRequestAbort(requestMeta.name, (reqId) =>
          mailbox.push({ kind: "forward_abort", id: reqId }),
        ),
      );
      if (compHandler) {
        await sub(() =>
          backend.subscribeRequestCompNotify(requestMeta.name, () =>
            mailbox.push({ kind: "wake" }),
          ),
        );
        await sub(() =>
          backend.subscribeRequestCompAbort(requestMeta.name, (compId) =>
            mailbox.push({ kind: "comp_abort", id: compId }),
          ),
        );
      }

      while (!mailbox.closed) {
        applyEvents(mailbox.drainNow());
        let recheck = false;

        let nextDueTargetMs: number | null = null;
        try {
          await clock.ready();
          const worker = await session.acquire();
          await session.reapLostPeers(clock.monotonicNow());
          applyEvents(mailbox.drainNow());

          const forwardSlots = maxConcurrent - activeForward.size;
          const compSlots = compHandler
            ? compMaxConcurrent - activeComp.size
            : 0;

          if ((forwardSlots > 0 || compSlots > 0) && !mailbox.closed) {
            // Read before claiming so retries coming due during claiming are not missed.
            const dueReadAt = clock.monotonicNow();
            const due = await backend.nextDueAt({
              kind: "request",
              name: requestMeta.name,
            });
            nextDueTargetMs = dueTargetMonotonicMs([due], dueReadAt);
          }

          if (forwardSlots > 0 && !mailbox.closed) {
            const policy = options?.retryPolicy;
            const claimed = await backend.claimEligibleRequests(
              requestMeta.name,
              worker.workerId,
              forwardSlots,
              {
                maxAttempts: policy?.maxAttempts ?? null,
                totalTimeoutSeconds: policy?.totalTimeoutSeconds ?? null,
              },
            );
            for (const [index, task] of claimed.entries()) {
              if (mailbox.closed) {
                await Promise.all(
                  claimed.slice(index).map(releaseForwardClaim),
                );
                break;
              }
              const claim: ActiveClaim = {
                externalAbort: new AbortController(),
                abortWake: createWakeSignal(),
                promise: Promise.resolve(),
              };
              activeForward.set(task.id, claim);
              claim.promise = executeForwardTask(task, claim, worker)
                .catch(() => undefined)
                .finally(() => {
                  claim.abortWake.close();
                  mailbox.push({ kind: "forward_done", id: task.id });
                });
            }
          }

          const midEvents = mailbox.drainNow();
          if (midEvents.length > 0) {
            applyEvents(midEvents);
            recheck = true;
          }

          if (compHandler && compSlots > 0 && !mailbox.closed) {
            const policy = options?.compensation?.retryPolicy;
            const claimed = await backend.claimEligibleRequestComps(
              requestMeta.name,
              worker.workerId,
              compSlots,
              {
                maxAttempts: policy?.maxAttempts ?? null,
                totalTimeoutSeconds: policy?.totalTimeoutSeconds ?? null,
              },
            );
            for (const [index, task] of claimed.entries()) {
              if (mailbox.closed) {
                await Promise.all(claimed.slice(index).map(releaseCompClaim));
                break;
              }
              const claim: ActiveClaim = {
                externalAbort: new AbortController(),
                abortWake: createWakeSignal(),
                promise: Promise.resolve(),
              };
              activeComp.set(task.id, claim);
              claim.promise = executeCompTask(task, claim, worker)
                .catch(() => undefined)
                .finally(() => {
                  claim.abortWake.close();
                  mailbox.push({ kind: "comp_done", id: task.id });
                });
            }
          }
        } catch {
          // The fallback wake retries.
        }

        if (mailbox.closed) break;
        if (recheck) continue;

        const wait = await mailbox.wait({
          delayMs: remainingDelayMs(nextDueTargetMs, clock),
          fallbackMs: fallbackIntervalMs,
          clock,
        });
        if (wait.kind === "closed") break;
        if (wait.kind === "events") applyEvents(wait.events);
      }
    } finally {
      for (const unlisten of unlisteners) {
        await unlisten().catch(() => undefined);
      }
      for (const claim of [...activeForward.values(), ...activeComp.values()]) {
        claim.abortWake.close();
      }
      await Promise.allSettled([
        ...[...activeForward.values()].map((c) => c.promise),
        ...[...activeComp.values()].map((c) => c.promise),
      ]);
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
