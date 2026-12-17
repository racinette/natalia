import type {
  AttemptError,
  RetryPolicyOptions,
  StepCallOptions,
  StepCancellationReason,
  StepTimeoutCallOptions,
} from "../../types";
import { MS_PER_SECOND, type ClockTimerHandle } from "../clock";
import {
  runningStepAttempt,
  type MutableStepAttempt,
  type SagaEntry,
} from "../saga-helpers";
import { decodeSchema, encodeAndDecodeSchema, encodeSchema } from "../zod-schema";
import type { ScopeContextEnv } from "./runtime-state";
import {
  parseStepBoundary,
  WorkflowSigtermSignal,
  WorkflowYieldSignal,
  wrapEntry,
  type InternalEntryControl,
} from "./signals";

// =============================================================================
// `ctx.steps` ACCESSORS (WRITE-AHEAD ATTEMPTS + EAGER/LIFO COMPENSATION)
// =============================================================================

const DEFAULT_STEP_BACKOFF_RATE = 2;
const DEFAULT_STEP_MAX_RETRY_INTERVAL_SECONDS = 300;

export function buildStepsAccessors<TRaw>(
  scopeEnv: ScopeContextEnv<TRaw>,
  runStepCompensation: (
    entry: Extract<SagaEntry, { kind: "step" }>,
  ) => Promise<void>,
): Record<
  string,
  (args: unknown, callOpts?: StepCallOptions | StepTimeoutCallOptions) => unknown
> {
  const { runtime, scopeAbortSignal, maxLocalOp } = scopeEnv;
  const { indexed, abortSignal, compensatedKeys, openStepAttempts } = runtime;
  const { clock, wfDef, adapter, sigtermSignal } = runtime.params;

  const stepsAccessors: Record<
    string,
    (
      args: unknown,
      callOpts?: StepCallOptions | StepTimeoutCallOptions,
    ) => unknown
  > = {};

  if (wfDef.steps) {
    for (const [slot, stepDef] of Object.entries(wfDef.steps)) {
      stepsAccessors[slot] = (
        rawStepArgs: unknown,
        callOpts?: StepCallOptions | StepTimeoutCallOptions,
      ) => {
        const opKey = scopeEnv.nextOpKey();
        const hasTimeout = Boolean(
          callOpts && "timeout" in callOpts && callOpts.timeout !== undefined,
        );
        const sagaKey = `${adapter.instanceId}:${opKey}`;
        const isCompensable = stepDef.compensation !== undefined;

        const entryAbort = new AbortController();
        let consumed = false;
        let cancelledByScope = false;
        let settled = false;
        let settledValue: unknown = undefined;
        let hasSettledError = false;
        let settledError: unknown = undefined;
        const settledListeners = new Set<() => void>();
        let execPromise: Promise<unknown> | null = null;

        // Track persisted attempts for this step invocation
        const attemptsList: MutableStepAttempt[] = [
          ...(indexed.stepAttemptsByOp.get(opKey) ?? []).map((a) => ({
            ...a,
          })),
        ];

        let stepSagaEntry: Extract<SagaEntry, { kind: "step" }> | null = null;
        const ensureStepSagaRegistered = (): Extract<
          SagaEntry,
          { kind: "step" }
        > | null => {
          if (!isCompensable) return null;
          if (!stepSagaEntry) {
            stepSagaEntry = {
              kind: "step",
              key: sagaKey,
              ownerInstanceId: adapter.instanceId,
              opKey,
              stepSlot: slot,
              stepDef,
              rawArgs: encodeSchema(
                stepDef.args,
                rawStepArgs,
                `${stepDef.name}.args`,
              ),
              status: "cancelled",
              cancelReason: "workflow_ended",
              attempts: attemptsList,
            };
            runtime.registerSagaEntry(stepSagaEntry);
          }
          return stepSagaEntry;
        };

        const notifySettled = () => {
          for (const fn of settledListeners) fn();
          settledListeners.clear();
        };

        const triggerEagerStepComp = async (
          reason: StepCancellationReason,
        ): Promise<void> => {
          if (!isCompensable || attemptsList.length === 0) return;
          const saga = ensureStepSagaRegistered();
          if (!saga) return;
          saga.status = "cancelled";
          saga.cancelReason = reason;
          await runStepCompensation(saga);
        };

        const runStepBody = (): Promise<unknown> =>
          runtime.trackWait(async () => {
            const histSettled = indexed.stepSettledByOp.get(opKey);
            if (histSettled) {
              if (histSettled.atMs > runtime.currentTimestampMs) {
                runtime.currentTimestampMs = histSettled.atMs;
              }
              if (scopeEnv.getLocalOpCounter() >= maxLocalOp) {
                runtime.isLive = true;
              }

              if (histSettled.outcome === "timeout") {
                // If previous run crashed mid-eager-compensation, finish it now!
                if (
                  isCompensable &&
                  attemptsList.length > 0 &&
                  !compensatedKeys.has(sagaKey)
                ) {
                  await triggerEagerStepComp(
                    (histSettled.reason as StepCancellationReason | undefined) ??
                      "timeout",
                  );
                }
                return { ok: false as const, status: "timeout" as const };
              }
              if (histSettled.outcome === "cancelled") {
                if (
                  isCompensable &&
                  attemptsList.length > 0 &&
                  !compensatedKeys.has(sagaKey)
                ) {
                  await triggerEagerStepComp(
                    (histSettled.reason as StepCancellationReason | undefined) ??
                      "scope_exit",
                  );
                }
                return { ok: false as const, status: "cancelled" as const };
              }

              // Re-register completed compensable step on replay so LIFO unwind includes it!
              if (isCompensable && attemptsList.length > 0) {
                const saga = ensureStepSagaRegistered();
                if (saga) {
                  saga.status = "completed";
                  saga.result = histSettled.result;
                }
              }

              const decodedRes = decodeSchema(
                stepDef.result,
                histSettled.result,
                `${stepDef.name}.result`,
              );
              return hasTimeout
                ? { ok: true as const, result: decodedRes }
                : decodedRes;
            }

            runtime.isLive = true;
            await runtime.checkDeadlineOrAbort(scopeAbortSignal);

            const { encoded: encodedStepArgs, decoded: decodedStepArgs } =
              encodeAndDecodeSchema(
                stepDef.args,
                rawStepArgs,
                `${stepDef.name}.args`,
              );

            const existingDispatch = indexed.stepDispatchedByOp.get(opKey);
            const dispatchAnchorMs =
              existingDispatch?.dispatchedAtMs ?? clock.now();
            if (!existingDispatch) {
              // Buffered without flushing: commits together with attempt 1's
              // write-ahead `step_attempt_started` (or immediate `step_settled`).
              runtime.bufferEvent("step_dispatched", slot, {
                opId: opKey,
                stepName: stepDef.name,
                args: encodedStepArgs,
                hasTimeout,
                dispatchedAtMs: dispatchAnchorMs,
              });
            }

            // If previous run already recorded >=1 attempts before crashing, ensure saga registered!
            if (attemptsList.length > 0) {
              ensureStepSagaRegistered();
            }

            const retryPolicy: Required<
              Pick<
                RetryPolicyOptions,
                "intervalSeconds" | "backoffRate" | "maxIntervalSeconds"
              >
            > & { timeoutSeconds?: number } = {
              intervalSeconds:
                callOpts?.retry?.intervalSeconds ??
                stepDef.retryPolicy?.intervalSeconds ??
                1,
              backoffRate:
                callOpts?.retry?.backoffRate ??
                stepDef.retryPolicy?.backoffRate ??
                DEFAULT_STEP_BACKOFF_RATE,
              maxIntervalSeconds:
                callOpts?.retry?.maxIntervalSeconds ??
                stepDef.retryPolicy?.maxIntervalSeconds ??
                DEFAULT_STEP_MAX_RETRY_INTERVAL_SECONDS,
              timeoutSeconds:
                callOpts?.retry?.timeoutSeconds ??
                stepDef.retryPolicy?.timeoutSeconds,
            };

            const boundary = parseStepBoundary(
              hasTimeout
                ? (callOpts as StepTimeoutCallOptions).timeout
                : undefined,
              dispatchAnchorMs,
            );

            let attemptNumber = indexed.stepAttemptCountByOp.get(opKey) ?? 0;

            for (;;) {
              if (cancelledByScope || entryAbort.signal.aborted) {
                return { ok: false as const, status: "cancelled" as const };
              }
              await runtime.checkDeadlineOrAbort(scopeAbortSignal);

              if (
                boundary.wallDeadlineMs !== undefined &&
                clock.now() >= boundary.wallDeadlineMs
              ) {
                const atMs = clock.now();
                if (atMs > runtime.currentTimestampMs) {
                  runtime.currentTimestampMs = atMs;
                }
                runtime.bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "timeout",
                  atMs,
                });
                await runtime.flushBatch({ wakeAt: null });
                await triggerEagerStepComp("timeout");
                return { ok: false as const, status: "timeout" as const };
              }

              if (
                boundary.maxAttempts !== undefined &&
                attemptNumber >= boundary.maxAttempts
              ) {
                const atMs = clock.now();
                if (atMs > runtime.currentTimestampMs) {
                  runtime.currentTimestampMs = atMs;
                }
                runtime.bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "timeout",
                  reason: "attempts_exhausted",
                  atMs,
                });
                await runtime.flushBatch({ wakeAt: null });
                await triggerEagerStepComp("attempts_exhausted");
                return { ok: false as const, status: "timeout" as const };
              }

              attemptNumber += 1;
              const attemptStartedAtMs = clock.now();
              const currentAttemptObj = runningStepAttempt(
                attemptNumber,
                attemptStartedAtMs,
              );
              attemptsList.push(currentAttemptObj);

              // Write-ahead attempt start BEFORE invoking `stepDef.execute`!
              runtime.bufferEvent("step_attempt_started", slot, {
                opId: opKey,
                stepName: stepDef.name,
                attemptNumber,
                startedAtMs: attemptStartedAtMs,
                compensable: isCompensable,
                args: attemptNumber === 1 ? encodedStepArgs : undefined,
              });
              openStepAttempts.set(opKey, {
                slot,
                stepName: stepDef.name,
                attempt: currentAttemptObj,
              });
              await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });

              // Now durably eligible for compensation!
              ensureStepSagaRegistered();

              if (cancelledByScope || entryAbort.signal.aborted) {
                runtime.endOpenStepAttempt(opKey, {
                  status: "cancelled",
                  cancelReason: "scope_exit",
                });
                return { ok: false as const, status: "cancelled" as const };
              }

              const attemptAbort = new AbortController();
              const timers: ClockTimerHandle[] = [];
              let abortedByWallDeadline = false;
              let abortedByAttemptTimeout = false;
              let abortedBySigterm = false;
              // Set when the run stops mid-attempt (engine stopping, worker
              // lost): the attempt stays open for the run to end as it stops.
              let attemptInterrupted = false;

              const onAbortForward = () => attemptAbort.abort();
              const onSigtermForward = () => {
                abortedBySigterm = true;
                attemptAbort.abort();
              };
              abortSignal.addEventListener("abort", onAbortForward, {
                once: true,
              });
              entryAbort.signal.addEventListener("abort", onAbortForward, {
                once: true,
              });
              scopeAbortSignal?.addEventListener("abort", onAbortForward, {
                once: true,
              });
              sigtermSignal?.addEventListener("abort", onSigtermForward, {
                once: true,
              });
              // An abort that came before the listeners were added fires no event.
              if (
                abortSignal.aborted ||
                entryAbort.signal.aborted ||
                scopeAbortSignal?.aborted
              ) {
                onAbortForward();
              } else if (sigtermSignal?.aborted) {
                onSigtermForward();
              }

              if (boundary.wallDeadlineMs !== undefined) {
                const rem = Math.max(0, boundary.wallDeadlineMs - clock.now());
                timers.push(
                  clock.setTimeout(() => {
                    abortedByWallDeadline = true;
                    attemptAbort.abort();
                  }, rem),
                );
              }

              if (
                retryPolicy.timeoutSeconds !== undefined &&
                retryPolicy.timeoutSeconds > 0
              ) {
                timers.push(
                  clock.setTimeout(() => {
                    abortedByAttemptTimeout = true;
                    attemptAbort.abort();
                  }, retryPolicy.timeoutSeconds * MS_PER_SECOND),
                );
              }

              if (adapter.deadlineAt) {
                const wfRem = Math.max(
                  0,
                  adapter.deadlineAt.getTime() - clock.now(),
                );
                timers.push(
                  clock.setTimeout(() => {
                    attemptAbort.abort();
                  }, wfRem),
                );
              }

              try {
                const stepExecPromise = stepDef.execute({
                  args: decodedStepArgs,
                  signal: attemptAbort.signal,
                });

                const rawResult = await new Promise<unknown>(
                  (resolve, reject) => {
                    const onStepAbort = () => {
                      if (cancelledByScope || entryAbort.signal.aborted) {
                        reject(new Error("__scope_cancelled__"));
                      } else if (abortedBySigterm || sigtermSignal?.aborted) {
                        reject(new WorkflowSigtermSignal());
                      } else if (
                        abortSignal.aborted ||
                        scopeAbortSignal?.aborted
                      ) {
                        reject(new WorkflowYieldSignal("fenced_or_aborted"));
                      } else if (abortedByWallDeadline) {
                        reject(new Error("Step wall-clock timeout exceeded"));
                      } else if (abortedByAttemptTimeout) {
                        reject(new Error("Step per-attempt timeout exceeded"));
                      } else {
                        reject(new Error("Workflow deadline exceeded"));
                      }
                    };
                    // Settling an already settled promise does nothing, so the
                    // step is observed even when the abort wins: a step that
                    // rejects afterwards is no unhandled rejection.
                    if (attemptAbort.signal.aborted) {
                      onStepAbort();
                    } else {
                      attemptAbort.signal.addEventListener("abort", onStepAbort, {
                        once: true,
                      });
                    }
                    stepExecPromise.then(
                      (val) => {
                        attemptAbort.signal.removeEventListener(
                          "abort",
                          onStepAbort,
                        );
                        resolve(val);
                      },
                      (err) => {
                        attemptAbort.signal.removeEventListener(
                          "abort",
                          onStepAbort,
                        );
                        reject(err);
                      },
                    );
                  },
                );

                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }

                await runtime.checkDeadlineOrAbort(scopeAbortSignal);

                if (
                  abortedByWallDeadline ||
                  (boundary.wallDeadlineMs !== undefined &&
                    clock.now() >= boundary.wallDeadlineMs)
                ) {
                  const atMs = clock.now();
                  if (atMs > runtime.currentTimestampMs) {
                    runtime.currentTimestampMs = atMs;
                  }
                  // The attempt returned, after the step's deadline.
                  runtime.endOpenStepAttempt(opKey, { status: "succeeded" }, atMs);
                  runtime.bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs,
                  });
                  await runtime.flushBatch({ wakeAt: null });
                  await triggerEagerStepComp("timeout");
                  return { ok: false as const, status: "timeout" as const };
                }

                const { encoded: encodedResult, decoded: decodedResult } =
                  encodeAndDecodeSchema(
                    stepDef.result,
                    rawResult,
                    `${stepDef.name}.result`,
                  );
                const atMs = clock.now();
                if (atMs > runtime.currentTimestampMs) {
                  runtime.currentTimestampMs = atMs;
                }

                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }

                runtime.endOpenStepAttempt(opKey, { status: "succeeded" }, atMs);
                runtime.bufferEvent("step_settled", slot, {
                  opId: opKey,
                  stepName: stepDef.name,
                  outcome: "completed",
                  result: encodedResult,
                  atMs,
                });
                // If another wait is still running concurrently in this
                // execution, persist this result now so it is not lost while
                // the sibling runs; otherwise piggyback onto the next commit
                // boundary (next step's write-ahead, suspension, or finalize).
                if (runtime.getActiveWaits() > 1) {
                  await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
                }

                if (stepSagaEntry) {
                  stepSagaEntry.status = "completed";
                  stepSagaEntry.result = encodedResult;
                }

                return hasTimeout
                  ? { ok: true as const, result: decodedResult }
                  : decodedResult;
              } catch (stepErr) {
                if (runtime.getFatalCommitError() !== null) {
                  throw stepErr;
                }
                if (cancelledByScope || entryAbort.signal.aborted) {
                  return { ok: false as const, status: "cancelled" as const };
                }
                if (stepErr instanceof WorkflowSigtermSignal) {
                  // The workflow is ending; its compensations see this.
                  runtime.endOpenStepAttempt(opKey, {
                    status: "cancelled",
                    cancelReason: "workflow_ended",
                  });
                  attemptInterrupted = true;
                  throw stepErr;
                }
                if (stepErr instanceof WorkflowYieldSignal) {
                  attemptInterrupted = true;
                  throw stepErr;
                }
                await runtime.checkDeadlineOrAbort(scopeAbortSignal);

                const failedAtMs = clock.now();
                const asAttemptErr = stepErr as Partial<AttemptError> & {
                  readonly name?: string;
                  readonly message?: string;
                };
                const errType =
                  asAttemptErr.name === "AttemptError"
                    ? (asAttemptErr.type ?? "AttemptError")
                    : (asAttemptErr.name ?? "Error");
                const errMsg =
                  typeof asAttemptErr.message === "string"
                    ? asAttemptErr.message
                    : String(stepErr);
                const errDetails =
                  asAttemptErr.name === "AttemptError"
                    ? asAttemptErr.details
                    : undefined;

                runtime.endOpenStepAttempt(
                  opKey,
                  {
                    status: "failed",
                    error: { type: errType, message: errMsg, details: errDetails },
                  },
                  failedAtMs,
                );

                if (abortedByWallDeadline) {
                  if (failedAtMs > runtime.currentTimestampMs) {
                    runtime.currentTimestampMs = failedAtMs;
                  }
                  runtime.bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs: failedAtMs,
                  });
                  await runtime.flushBatch({ wakeAt: null });
                  await triggerEagerStepComp("timeout");
                  return { ok: false as const, status: "timeout" as const };
                }

                if (
                  boundary.maxAttempts !== undefined &&
                  attemptNumber >= boundary.maxAttempts
                ) {
                  if (failedAtMs > runtime.currentTimestampMs) {
                    runtime.currentTimestampMs = failedAtMs;
                  }
                  runtime.bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "attempts_exhausted",
                    atMs: failedAtMs,
                  });
                  await runtime.flushBatch({ wakeAt: null });
                  await triggerEagerStepComp("attempts_exhausted");
                  return { ok: false as const, status: "timeout" as const };
                }

                await runtime.flushBatch({ wakeAt: null });

                const rawBackoffSecs = Math.min(
                  retryPolicy.maxIntervalSeconds,
                  retryPolicy.intervalSeconds *
                    Math.pow(retryPolicy.backoffRate, attemptNumber - 1),
                );
                const nextRetryMs =
                  clock.now() + Math.max(0, rawBackoffSecs) * MS_PER_SECOND;

                if (
                  boundary.wallDeadlineMs !== undefined &&
                  nextRetryMs >= boundary.wallDeadlineMs
                ) {
                  try {
                    await runtime.maybePassivateForWait(
                      boundary.wallDeadlineMs,
                      entryAbort.signal,
                    );
                  } catch (waitErr) {
                    if (cancelledByScope || entryAbort.signal.aborted) {
                      return { ok: false as const, status: "cancelled" as const };
                    }
                    throw waitErr;
                  }
                  const timeoutAtMs = clock.now();
                  if (timeoutAtMs > runtime.currentTimestampMs) {
                    runtime.currentTimestampMs = timeoutAtMs;
                  }
                  runtime.bufferEvent("step_settled", slot, {
                    opId: opKey,
                    stepName: stepDef.name,
                    outcome: "timeout",
                    reason: "timeout",
                    atMs: timeoutAtMs,
                  });
                  await runtime.flushBatch({ wakeAt: null });
                  await triggerEagerStepComp("timeout");
                  return { ok: false as const, status: "timeout" as const };
                }

                try {
                  await runtime.maybePassivateForWait(
                    nextRetryMs,
                    entryAbort.signal,
                  );
                } catch (waitErr) {
                  if (cancelledByScope || entryAbort.signal.aborted) {
                    return { ok: false as const, status: "cancelled" as const };
                  }
                  throw waitErr;
                }
              } finally {
                // Left open only when its scope cancelled the step mid-attempt.
                if (!attemptInterrupted) {
                  runtime.endOpenStepAttempt(opKey, {
                    status: "cancelled",
                    cancelReason: "scope_exit",
                  });
                }
                for (const t of timers) t.cancel();
                abortSignal.removeEventListener("abort", onAbortForward);
                entryAbort.signal.removeEventListener("abort", onAbortForward);
                scopeAbortSignal?.removeEventListener("abort", onAbortForward);
                sigtermSignal?.removeEventListener("abort", onSigtermForward);
              }
            }
          });

        const control: InternalEntryControl = {
          opKey,
          entryKind: "step",
          start() {
            if (!execPromise) {
              execPromise = runStepBody().then(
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
            if (!indexed.stepSettledByOp.has(opKey)) {
              const atMs = clock.now();
              runtime.bufferEvent("step_settled", slot, {
                opId: opKey,
                stepName: stepDef.name,
                outcome: "cancelled",
                reason: "scope_exit",
                atMs,
              });
              await runtime.flushBatch({ wakeAt: null });
            }
            // Eager step compensation on scope_exit if >= 1 attempt started!
            await triggerEagerStepComp("scope_exit");
          },
          makeScopeHandle() {
            return wrapEntry(control);
          },
        };

        return wrapEntry(control);
      };
    }
  }

  return stepsAccessors;
}
