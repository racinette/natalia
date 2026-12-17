import type {
  RequestCallOptions,
  RequestCancellationReason,
  TimeBoundary,
} from "../../types";
import { MS_PER_SECOND } from "../clock";
import { createWakeSignal, earliestDate } from "../event-loop";
import { deriveDeterministicRequestId, type SagaEntry } from "../saga-helpers";
import { decodeSchema, encodeSchema } from "../zod-schema";
import type { ScopeContextEnv } from "./runtime-state";
import {
  FAR_FUTURE_WAKE_AT,
  resolveTimeBoundaryMs,
  WorkflowSigtermSignal,
  WorkflowYieldSignal,
  wrapEntry,
  type InternalEntryControl,
} from "./signals";

// =============================================================================
// `ctx.requests` ACCESSORS (FORWARD DISPATCH, TIMEOUT, SCOPE-EXIT & COMP)
// =============================================================================

export function buildRequestsAccessors<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
  runRequestCompensation: (
    entry: Extract<SagaEntry, { kind: "request" }>,
  ) => Promise<void>,
): Record<string, (payload: unknown, callOpts?: RequestCallOptions) => unknown> {
  const { runtime, scopeAbortSignal, maxLocalOp } = scopeEnv;
  const {
    isRoot,
    effectiveEvictAfter,
    indexed,
    abortSignal,
    compensatedKeys,
    liveRequestsToCancel,
  } = runtime;
  const { backend, clock, wfDef, adapter, sigtermSignal } = runtime.params;

  const requestsAccessors: Record<
    string,
    (payload: unknown, callOpts?: RequestCallOptions) => unknown
  > = {};

  if (wfDef.requests) {
    for (const [reqSlot, reqDef] of Object.entries(wfDef.requests)) {
      requestsAccessors[reqSlot] = (
        rawPayload: unknown,
        callOpts?: RequestCallOptions,
      ) => {
        const opKey = scopeEnv.nextOpKey();
        const requestId = deriveDeterministicRequestId(
          adapter.rootWorkflowId,
          adapter.instanceId,
          opKey,
        );
        const priority = callOpts?.priority ?? 0;
        const hasTimeout = Boolean(
          callOpts && "timeout" in callOpts && callOpts.timeout !== undefined,
        );
        const isCompensable = reqDef.compensation !== undefined;

        const entryAbort = new AbortController();
        let consumed = false;
        let cancelledByScope = false;
        let settled = false;
        let settledValue: unknown = undefined;
        let hasSettledError = false;
        let settledError: unknown = undefined;
        const settledListeners = new Set<() => void>();
        let execPromise: Promise<unknown> | null = null;

        let reqSagaEntry: Extract<SagaEntry, { kind: "request" }> | null = null;
        const ensureReqSagaRegistered = (
          payloadVal: unknown,
        ): Extract<SagaEntry, { kind: "request" }> | null => {
          if (!isCompensable) return null;
          if (!reqSagaEntry) {
            reqSagaEntry = {
              kind: "request",
              key: requestId,
              requestId,
              opKey,
              reqSlot,
              reqDef,
              payload: payloadVal,
              status: "in_flight",
            };
            runtime.registerSagaEntry(reqSagaEntry);
          }
          return reqSagaEntry;
        };

        const notifySettled = () => {
          for (const fn of settledListeners) fn();
          settledListeners.clear();
        };

        const runRequestBody = (): Promise<unknown> =>
          runtime.trackWait(async () => {
            const histSettled = indexed.requestSettledByOp.get(opKey);
            if (histSettled) {
              if (histSettled.atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = histSettled.atMs;
              }
              if (scopeEnv.getLocalOpCounter() >= maxLocalOp) {
                runtime.isLive = true;
              }

              if (histSettled.outcome === "resolved") {
                if (isCompensable) {
                  const saga = ensureReqSagaRegistered(
                    encodeSchema(
                      reqDef.payload,
                      rawPayload,
                      `${reqDef.name}.payload`,
                    ),
                  );
                  if (saga) {
                    saga.status = "completed";
                    saga.response = histSettled.response;
                    saga.responseDefined = histSettled.responseDefined;
                  }
                }
                const decodedResp =
                  histSettled.responseDefined ||
                  histSettled.response !== undefined
                    ? decodeSchema(
                        reqDef.response,
                        histSettled.response,
                        `${reqDef.name}.response`,
                      )
                    : histSettled.response;
                return hasTimeout
                  ? { ok: true as const, result: decodedResp }
                  : decodedResp;
              }

              // Timeout or cancelled on replay: finish any pending eager compensation
              if (isCompensable && !compensatedKeys.has(requestId)) {
                const state = await backend.fetchRequestState(
                  reqDef.name,
                  requestId,
                );
                if (state && state.attemptCount >= 1) {
                  const saga = ensureReqSagaRegistered(
                    encodeSchema(
                      reqDef.payload,
                      rawPayload,
                      `${reqDef.name}.payload`,
                    ),
                  );
                  if (saga) {
                    saga.status = "cancelled";
                    saga.cancelReason =
                      (histSettled.reason as
                        | RequestCancellationReason
                        | undefined) ?? "timeout";
                    await runRequestCompensation(saga);
                  }
                }
              }
              return { ok: false as const, status: "timeout" as const };
            }

            runtime.isLive = true;
            await runtime.checkDeadlineOrAbort(scopeAbortSignal);

            const encodedPayload = encodeSchema(
              reqDef.payload,
              rawPayload,
              `${reqDef.name}.payload`,
            );

            const existingDispatch = indexed.requestDispatchedByOp.get(opKey);
            const dispatchAnchorMs =
              existingDispatch?.dispatchedAtMs ?? clock.now();
            const deadlineMs = existingDispatch
              ? existingDispatch.deadlineMs
              : hasTimeout
                ? resolveTimeBoundaryMs(
                    (callOpts as { readonly timeout: TimeBoundary }).timeout,
                    dispatchAnchorMs,
                  )
                : null;

            if (!existingDispatch) {
              runtime.bufferEvent("request_dispatched", reqSlot, {
                opId: opKey,
                requestId,
                reqName: reqDef.name,
                payload: encodedPayload,
                compensable: isCompensable,
                hasTimeout,
                dispatchedAtMs: dispatchAnchorMs,
                deadlineMs,
              });
              await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
            } else {
              await runtime.flushBatch({ onlyIfDirty: true });
            }

            ensureReqSagaRegistered(encodedPayload);
            liveRequestsToCancel.set(requestId, {
              reqName: reqDef.name,
              requestId,
            });

            const settleResolved = async (
              rawResp: unknown,
              respDefined: boolean,
            ) => {
              liveRequestsToCancel.delete(requestId);
              const decodedResp = decodeSchema(
                reqDef.response,
                rawResp,
                `${reqDef.name}.response`,
              );
              const atMs = clock.now();
              if (atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = atMs;
              }
              if (reqSagaEntry) {
                reqSagaEntry.status = "completed";
                reqSagaEntry.response = rawResp;
                reqSagaEntry.responseDefined = respDefined;
              }
              runtime.bufferEvent("request_settled", reqSlot, {
                opId: opKey,
                requestId,
                outcome: "resolved",
                response: rawResp,
                responseDefined: respDefined,
                atMs,
              });
              // When another wait runs concurrently, persist now so the result
              // is not lost while the sibling runs; otherwise piggyback onto
              // the next commit boundary (the request itself is already
              // durably archived in storage).
              if (runtime.getActiveWaits() > 1) {
                await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
              }
              return hasTimeout
                ? { ok: true as const, result: decodedResp }
                : decodedResp;
            };

            const settledWake = createWakeSignal();
            const combined = scopeAbortSignal
              ? AbortSignal.any([
                  abortSignal,
                  scopeAbortSignal,
                  entryAbort.signal,
                ])
              : AbortSignal.any([abortSignal, entryAbort.signal]);
            const stopSignal = sigtermSignal
              ? AbortSignal.any([combined, sigtermSignal])
              : combined;

            const subscribeSettlement = () =>
              backend.subscribeRequestSettlement(reqDef.name, (event) => {
                if (event.kind === "resync" || event.id === requestId) {
                  settledWake.notify();
                }
              });

            // On fresh dispatch, subscribe before upserting so we can reuse
            // the state returned by upsertRequest on iteration 0 without a
            // redundant fetchRequestState. On replay, upsert first so already-
            // resolved requests skip LISTEN/UNLISTEN altogether.
            let unsub: (() => Promise<void>) | null = null;
            let skipInitialFetch = false;
            try {
              let beforeCheck = settledWake.version;
              if (!existingDispatch) {
                unsub = await subscribeSettlement();
                beforeCheck = settledWake.version;
                skipInitialFetch = true;
              }

              let state = await backend.upsertRequest({
                requestName: reqDef.name,
                requestId,
                workflowId: adapter.rootWorkflowId,
                workflowDefinitionName: adapter.rootDefinitionName,
                priority,
                payload: encodedPayload,
                deadlineAt: deadlineMs !== null ? new Date(deadlineMs) : null,
              });

              if (state.status === "resolved") {
                return settleResolved(state.response, state.responseDefined);
              }

              const waitStartedAtMs = clock.monotonicNow();
              if (!unsub) {
                unsub = await subscribeSettlement();
              }

              for (;;) {
                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }
                await runtime.checkDeadlineOrAbort(scopeAbortSignal);

                if (skipInitialFetch && settledWake.version === beforeCheck) {
                  skipInitialFetch = false;
                } else {
                  skipInitialFetch = false;
                  beforeCheck = settledWake.version;
                  const latest = await backend.fetchRequestState(
                    reqDef.name,
                    requestId,
                  );
                  if (latest) state = latest;
                }

                if (state.status === "resolved") {
                  return settleResolved(state.response, state.responseDefined);
                }

                if (
                  state.status === "cancelled" ||
                  (deadlineMs !== null && clock.now() >= deadlineMs)
                ) {
                  const cancelRes = await runtime.cancelRequestSettled(
                    reqDef.name,
                    requestId,
                    "timeout",
                  );
                  liveRequestsToCancel.delete(requestId);

                  if (cancelRes.status === "already_resolved") {
                    return settleResolved(
                      cancelRes.response,
                      cancelRes.responseDefined,
                    );
                  }

                  const atMs = Math.max(clock.now(), deadlineMs ?? clock.now());
                  if (atMs > runtime.currentTimestampMs) {
                    runtime.currentTimestampMs = atMs;
                  }
                  runtime.bufferEvent("request_settled", reqSlot, {
                    opId: opKey,
                    requestId,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs,
                  });
                  await runtime.flushBatch({ wakeAt: null });

                  if (
                    isCompensable &&
                    (cancelRes.status === "cancelled" ||
                      cancelRes.status === "already_cancelled") &&
                    cancelRes.attemptCount >= 1
                  ) {
                    const saga = ensureReqSagaRegistered(rawPayload);
                    if (saga) {
                      saga.status = "cancelled";
                      saga.cancelReason = "timeout";
                      await runRequestCompensation(saga);
                    }
                  } else if (isCompensable) {
                    compensatedKeys.add(requestId);
                  }

                  return { ok: false as const, status: "timeout" as const };
                }

                if (
                  runtime.activeScopeDepth === 0 &&
                  effectiveEvictAfter !== undefined &&
                  effectiveEvictAfter !== null &&
                  clock.monotonicNow() - waitStartedAtMs >=
                    effectiveEvictAfter * MS_PER_SECOND
                ) {
                  const parkWakeAt =
                    deadlineMs !== null
                      ? new Date(deadlineMs)
                      : FAR_FUTURE_WAKE_AT;
                  if (isRoot) {
                    await runtime.flushBatch({
                      releaseLease: true,
                      wakeAt: parkWakeAt,
                    });
                    throw new WorkflowYieldSignal("passivated", {
                      alreadyReleasedLease: true,
                      wakeAt: parkWakeAt,
                    });
                  }
                  await runtime.flushBatch({ onlyIfDirty: true });
                  throw new WorkflowYieldSignal("passivated", {
                    alreadyReleasedLease: false,
                    wakeAt: parkWakeAt,
                  });
                }

                if (combined.aborted) {
                  if (cancelledByScope || entryAbort.signal.aborted) continue;
                  throw new WorkflowYieldSignal("fenced_or_aborted");
                }
                if (sigtermSignal?.aborted) {
                  throw new WorkflowSigtermSignal();
                }

                const waitUntil = earliestDate([
                  deadlineMs !== null ? new Date(deadlineMs) : null,
                  adapter.deadlineAt ?? null,
                ]);
                const evictDelayMs =
                  runtime.activeScopeDepth === 0 &&
                  effectiveEvictAfter !== undefined &&
                  effectiveEvictAfter !== null
                    ? Math.max(
                        0,
                        waitStartedAtMs +
                          effectiveEvictAfter * MS_PER_SECOND -
                          clock.monotonicNow(),
                      )
                    : null;
                await settledWake.waitSince(beforeCheck, {
                  until: waitUntil,
                  delayMs: evictDelayMs,
                  clock,
                  signal: stopSignal,
                  unref: false,
                });
                if (combined.aborted) {
                  if (cancelledByScope || entryAbort.signal.aborted) continue;
                  throw new WorkflowYieldSignal("fenced_or_aborted");
                }
                if (sigtermSignal?.aborted) {
                  throw new WorkflowSigtermSignal();
                }
              }
            } finally {
              if (unsub) await unsub();
            }
          });

        const control: InternalEntryControl = {
          opKey,
          entryKind: "request",
          start() {
            if (!execPromise) {
              execPromise = runRequestBody().then(
                (val) => {
                  settled = true;
                  settledValue = val;
                  notifySettled();
                  return val;
                },
                (err) => {
                  settled = true;
                  hasSettledError = true;
                  settledError = err;
                  notifySettled();
                  throw err;
                },
              );
              execPromise.catch(() => undefined);
            }
            return execPromise;
          },
          isConsumed: () => consumed,
          markConsumed: () => {
            consumed = true;
          },
          isSettled: () => settled,
          getSettledValue: () => settledValue,
          getSettledError: () => ({
            hasError: hasSettledError,
            error: settledError,
          }),
          onSettled(cb) {
            if (settled) {
              cb();
              return () => undefined;
            }
            settledListeners.add(cb);
            return () => {
              settledListeners.delete(cb);
            };
          },
          async cancelByScopeExit() {
            if (cancelledByScope) return;
            cancelledByScope = true;
            entryAbort.abort();
            if (execPromise) {
              await execPromise.catch(() => undefined);
            }
            liveRequestsToCancel.delete(requestId);
            const cancelRes = await runtime.cancelRequestSettled(
              reqDef.name,
              requestId,
              "scope_exit",
            );

            if (!indexed.requestSettledByOp.has(opKey)) {
              const atMs = clock.now();
              runtime.bufferEvent("request_settled", reqSlot, {
                opId: opKey,
                requestId,
                outcome: "cancelled",
                reason: "scope_exit",
                atMs,
              });
              await runtime.flushBatch({ wakeAt: null });
            }

            if (isCompensable && !compensatedKeys.has(requestId)) {
              const saga = ensureReqSagaRegistered(rawPayload);
              if (saga) {
                if (cancelRes.status === "already_resolved") {
                  saga.status = "completed";
                  saga.response = cancelRes.response;
                  saga.responseDefined = cancelRes.responseDefined;
                  await runRequestCompensation(saga);
                } else if (
                  (cancelRes.status === "cancelled" ||
                    cancelRes.status === "already_cancelled") &&
                  cancelRes.attemptCount >= 1
                ) {
                  saga.status = "cancelled";
                  saga.cancelReason = "scope_exit";
                  await runRequestCompensation(saga);
                } else {
                  compensatedKeys.add(requestId);
                }
              }
            }
          },
          makeScopeHandle() {
            return wrapEntry(control);
          },
        };

        return wrapEntry(control);
      };
    }
  }

  return requestsAccessors;
}
