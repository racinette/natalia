import type { StepCancellationReason } from "../../types";
import type { ClockTimerHandle } from "../clock";
import { createStepAttemptsReadNamespace } from "../predicate-eval";
import {
  deriveDeterministicCompId,
  deriveDeterministicRequestCompId,
  flattenSagaEntries,
  toPublicAttempts,
  type RawRuntimeWorkflowDef,
  type SagaEntry,
  type SerializedStepAttempt,
} from "../saga-helpers";
import { validateStandardSchema } from "../standard-schema";
import type { InstanceRuntime } from "./runtime-state";
import {
  FAR_FUTURE_WAKE_AT,
  StepCompensationHaltedError,
  WorkflowYieldSignal,
  type ExecuteNestedInstanceFn,
  type ExecutionInstanceAdapter,
} from "./signals";

// =============================================================================
// STEP & REQUEST COMPENSATION RUNNERS (EAGER + LIFO UNWIND)
// =============================================================================

export interface CompensationRunners {
  readonly runStepCompensation: (
    entry: Extract<SagaEntry, { kind: "step" }>,
  ) => Promise<void>;
  readonly runRequestCompensation: (
    entry: Extract<SagaEntry, { kind: "request" }>,
  ) => Promise<void>;
  readonly unwindSagaLifo: () => Promise<void>;
}

export function createCompensationRunners<TRaw>(
  runtime: InstanceRuntime<TRaw>,
  executeNestedInstance: ExecuteNestedInstanceFn<TRaw>,
): CompensationRunners {
  const {
    params,
    isRoot,
    effectiveEvictAfter,
    abortSignal,
    compensatedKeys,
    sagaEntries,
  } = runtime;
  const {
    backend,
    clock,
    wfDef,
    definitionLookup,
    adapter,
    channelHub,
    executorId,
    fallbackIntervalMs,
    defaultEvictAfterSeconds,
    registerCompSkipAbort,
  } = params;

  const runStepCompensation = async (
    entry: Extract<SagaEntry, { kind: "step" }>,
  ): Promise<void> => {
    if (compensatedKeys.has(entry.key)) return;
    const compDef = entry.stepDef.compensation;
    if (!compDef) return;

    const compId = deriveDeterministicCompId(
      adapter.rootWorkflowId,
      entry.ownerInstanceId,
      entry.opKey,
    );

    const serializedAttempts: SerializedStepAttempt[] = entry.attempts.map(
      (a) => ({ ...a }),
    );

    const infoForStorage =
      entry.status === "completed"
        ? {
            status: "completed" as const,
            result: entry.result,
            attempts: serializedAttempts,
          }
        : {
            status: "cancelled" as const,
            reason: entry.cancelReason ?? ("workflow_ended" as const),
            attempts: serializedAttempts,
          };

    await runtime.flushBatch({ onlyIfDirty: true });

    const compSnap = await backend.upsertStepCompensation({
      rootDefinitionName: adapter.rootDefinitionName,
      rootWorkflowId: adapter.rootWorkflowId,
      rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
      compId,
      stepName: entry.stepDef.name,
      args: entry.rawArgs,
      info: infoForStorage,
    });

    if (!compSnap) {
      throw new WorkflowYieldSignal("fenced_or_aborted");
    }

    if (compSnap.status === "completed" || compSnap.status === "skipped") {
      compensatedKeys.add(entry.key);
      runtime.bufferEvent("compensation_settled", entry.stepSlot, {
        targetKey: entry.key,
        compId,
        status: compSnap.status,
      });
      if (runtime.getActiveWaits() > 1) {
        await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
      }
      return;
    }

    // Reconstruct immutable attempts & decoded forward result from persisted `compSnap.info`
    const storedInfo = (compSnap.info ?? infoForStorage) as {
      readonly status: "completed" | "cancelled";
      readonly result?: unknown;
      readonly reason?: StepCancellationReason;
      readonly attempts?: readonly SerializedStepAttempt[];
    };
    const publicAttempts = toPublicAttempts(
      storedInfo.attempts ?? serializedAttempts,
    );
    const attemptsNs = createStepAttemptsReadNamespace(publicAttempts);

    let liveCompInfo: unknown;
    if (storedInfo.status === "completed") {
      const decodedFwdResult = await validateStandardSchema(
        entry.stepDef.result,
        storedInfo.result,
        `${entry.stepDef.name}.result`,
      );
      liveCompInfo = {
        status: "completed" as const,
        result: decodedFwdResult,
        attempts: attemptsNs,
      };
    } else {
      liveCompInfo = {
        status: "cancelled" as const,
        reason: storedInfo.reason ?? "workflow_ended",
        attempts: attemptsNs,
      };
    }

    const compSkipAbort = new AbortController();
    const unregSkip = registerCompSkipAbort
      ? registerCompSkipAbort(compId, compSkipAbort)
      : () => undefined;

    const compAdapter: ExecutionInstanceAdapter = {
      instanceKind: "comp",
      instanceId: compSnap.id,
      rootDefinitionName: adapter.rootDefinitionName,
      rootWorkflowId: adapter.rootWorkflowId,
      rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
      definitionName: entry.stepDef.name,
      idempotencyKey: null,
      sigtermRequested: false,
      seed: null,
      args: compSnap.args,
      attributes: compSnap.attributes,
      events: compSnap.events,
      patches: compSnap.patches,
      startedAt: compSnap.startedAt,
      scheduledAt: null,
      deadlineAt: null,
      history: compSnap.history,
      lastSeq: compSnap.lastSeq,
      commitBatch: (p) =>
        backend.commitStepCompensationBatch({
          rootDefinitionName: adapter.rootDefinitionName,
          rootWorkflowId: adapter.rootWorkflowId,
          rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
          compId: compSnap.id,
          newLastSeq: p.newLastSeq,
          attributes: p.attributes,
          events: p.events,
          patches: p.patches,
          newEvents: p.newEvents,
          outboundCommands: p.outboundCommands,
        }),
      tryPopChannel: (p) =>
        backend.tryPopChannelAndCommitBatch({
          target: {
            kind: "comp",
            rootDefinitionName: adapter.rootDefinitionName,
            rootWorkflowId: adapter.rootWorkflowId,
            rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
            compId: compSnap.id,
          },
          channels: p.channels,
          currentSeq: p.currentSeq,
          leaseOwner: executorId,
          attributes: p.attributes,
          events: p.events,
          patches: p.patches,
          precedingEvents: p.precedingEvents,
          outboundCommands: p.outboundCommands,
          buildConsumedEvent: p.buildConsumedEvent,
          buildEmptyEvent: p.buildEmptyEvent,
          parkIfEmpty: p.parkIfEmpty,
        }),
      halt: (p) =>
        backend.haltStepCompensation({
          rootDefinitionName: adapter.rootDefinitionName,
          rootWorkflowId: adapter.rootWorkflowId,
          rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
          compId: compSnap.id,
          lastSeq: p.lastSeq,
          attributes: p.attributes,
          events: p.events,
          patches: p.patches,
          newEvents: p.newEvents,
          outboundCommands: p.outboundCommands,
          errorType: p.errorType,
          errorMessage: p.errorMessage,
          errorStacktrace: p.errorStacktrace,
          errorDetails: p.errorDetails,
        }),
      finalize: (p) =>
        backend.finalizeStepCompensation({
          rootDefinitionName: adapter.rootDefinitionName,
          rootWorkflowId: adapter.rootWorkflowId,
          rootExpectedLeaseEpoch: adapter.rootExpectedLeaseEpoch,
          compId: compSnap.id,
          result: p.result,
          resultDefined: p.resultDefined,
          attributes: p.attributes,
          events: p.events,
          patches: p.patches,
          newEvents: p.newEvents,
          outboundCommands: p.outboundCommands,
        }),
    };

    const syntheticCompWfDef: RawRuntimeWorkflowDef = {
      name: entry.stepDef.name,
      args: entry.stepDef.args,
      metadata: entry.stepDef.args, // unused for comp
      result: compDef.result,
      channels: compDef.channels,
      streams: compDef.streams,
      events: compDef.events,
      attributes: compDef.attributes,
      steps: compDef.steps,
      requests: compDef.requests,
      queues: compDef.queues,
      topics: compDef.topics,
      schedules: compDef.schedules,
      childWorkflows: compDef.childWorkflows,
      externalWorkflows: compDef.externalWorkflows,
      evictAfterSeconds: wfDef.evictAfterSeconds,
      execute: compDef.undo,
    };

    try {
      const compOutcome = await executeNestedInstance({
        backend,
        clock,
        wfDef: syntheticCompWfDef,
        definitionLookup,
        adapter: compAdapter,
        channelHub,
        executorId,
        fallbackIntervalMs,
        defaultEvictAfterSeconds,
        logger: params.logger,
        abortSignal: AbortSignal.any([abortSignal, compSkipAbort.signal]),
        sigtermSignal: undefined, // Compensations are NOT interrupted by sigterm!
        compInfo: liveCompInfo,
        registerCompSkipAbort,
      });

      if (compSkipAbort.signal.aborted && !abortSignal.aborted) {
        // Operator skipped this compensation block while it was running!
        compensatedKeys.add(entry.key);
        runtime.bufferEvent("compensation_settled", entry.stepSlot, {
          targetKey: entry.key,
          compId,
          status: "skipped",
        });
        await runtime.flushBatch({ wakeAt: null });
        return;
      }

      if (compOutcome.kind === "yielded") {
        throw new WorkflowYieldSignal(compOutcome.reason, {
          alreadyReleasedLease: compOutcome.alreadyReleasedLease,
          wakeAt: compOutcome.wakeAt,
        });
      }

      if (compOutcome.kind === "halted") {
        throw new StepCompensationHaltedError(
          compId,
          entry.stepDef.name,
          compOutcome.errorType,
          compOutcome.errorMessage,
        );
      }

      compensatedKeys.add(entry.key);
      runtime.bufferEvent("compensation_settled", entry.stepSlot, {
        targetKey: entry.key,
        compId,
        status: "completed",
      });
      // The compensation block is already durably finalized in storage; flush
      // immediately only if a sibling wait runs concurrently, otherwise let
      // this ride onto the next commit boundary (halt or workflow finalize).
      if (runtime.getActiveWaits() > 1) {
        await runtime.flushBatch({ wakeAt: null, onlyIfDirty: true });
      }
    } finally {
      unregSkip();
    }
  };

  const runRequestCompensation = async (
    entry: Extract<SagaEntry, { kind: "request" }>,
  ): Promise<void> => {
    if (compensatedKeys.has(entry.key)) return;
    if (!entry.reqDef.compensation) return;

    const compId = deriveDeterministicRequestCompId(entry.requestId);
    const forwardInfo =
      entry.status === "completed"
        ? {
            status: "completed" as const,
            response: entry.response,
            responseDefined: Boolean(entry.responseDefined),
          }
        : {
            status: "cancelled" as const,
            reason: entry.cancelReason ?? ("workflow_ended" as const),
          };

    await runtime.flushBatch({ onlyIfDirty: true });

    const initial = await backend.upsertRequestCompensation({
      requestName: entry.reqDef.name,
      compId,
      requestId: entry.requestId,
      workflowId: adapter.rootWorkflowId,
      workflowDefinitionName: adapter.rootDefinitionName,
      payload: entry.payload,
      forwardInfo,
    });

    if (initial.status === "completed" || initial.status === "skipped") {
      compensatedKeys.add(entry.key);
      runtime.bufferEvent("compensation_settled", entry.reqSlot, {
        targetKey: entry.key,
        compId: initial.id,
        status: initial.status,
      });
      await runtime.flushBatch({ wakeAt: null });
      return;
    }

    const waitStartedAtMs = clock.now();
    let wakeResolve: (() => void) | null = null;
    // Counts settlement notifications, so one arriving between a read and
    // the wait that follows it is not lost.
    let wakeSeq = 0;
    const triggerWake = () => {
      wakeSeq += 1;
      if (wakeResolve) {
        const r = wakeResolve;
        wakeResolve = null;
        r();
      }
    };

    const unsub = await backend.subscribeRequestCompSettlement(
      entry.reqDef.name,
      (settledCompId) => {
        if (!settledCompId || settledCompId === initial.id) {
          triggerWake();
        }
      },
    );

    try {
      for (;;) {
        if (abortSignal.aborted) {
          throw new WorkflowYieldSignal("fenced_or_aborted");
        }
        const seenWakeSeq = wakeSeq;
        const state = await backend.fetchRequestCompState(
          entry.reqDef.name,
          initial.id,
        );
        if (
          state &&
          (state.status === "completed" || state.status === "skipped")
        ) {
          compensatedKeys.add(entry.key);
          runtime.bufferEvent("compensation_settled", entry.reqSlot, {
            targetKey: entry.key,
            compId: initial.id,
            status: state.status,
          });
          await runtime.flushBatch({ wakeAt: null });
          return;
        }

        if (
          effectiveEvictAfter !== undefined &&
          effectiveEvictAfter !== null &&
          clock.now() - waitStartedAtMs >= effectiveEvictAfter * 1000
        ) {
          if (isRoot) {
            await runtime.flushBatch({
              releaseLease: true,
              wakeAt: FAR_FUTURE_WAKE_AT,
            });
            throw new WorkflowYieldSignal("passivated", {
              alreadyReleasedLease: true,
              wakeAt: FAR_FUTURE_WAKE_AT,
            });
          }
          await runtime.flushBatch({ onlyIfDirty: true });
          throw new WorkflowYieldSignal("passivated", {
            alreadyReleasedLease: false,
            wakeAt: FAR_FUTURE_WAKE_AT,
          });
        }

        if (wakeSeq !== seenWakeSeq) continue;
        await new Promise<void>((resolve, reject) => {
          const timer: ClockTimerHandle | null = clock.isVirtual
            ? null
            : clock.setTimeout(() => {
                cleanup();
                resolve();
              }, Math.max(20, fallbackIntervalMs));
          const onAbort = () => {
            cleanup();
            reject(new WorkflowYieldSignal("fenced_or_aborted"));
          };
          const cleanup = () => {
            timer?.cancel();
            abortSignal.removeEventListener("abort", onAbort);
            if (wakeResolve === onNotify) wakeResolve = null;
          };
          const onNotify = () => {
            cleanup();
            resolve();
          };
          wakeResolve = onNotify;
          abortSignal.addEventListener("abort", onAbort, { once: true });
          // An abort that came before the listeners were added fires no event.
          if (abortSignal.aborted) onAbort();
        });
      }
    } finally {
      await unsub();
    }
  };

  const unwindSagaLifo = async (): Promise<void> => {
    await runtime.cancelAllLiveRequestsForWorkflowEnd();
    const flat = flattenSagaEntries(sagaEntries);
    for (let i = flat.length - 1; i >= 0; i--) {
      const entry = flat[i]!;
      if (compensatedKeys.has(entry.key)) continue;

      if (entry.kind === "step") {
        await runStepCompensation(entry);
      } else if (entry.kind === "request") {
        if (entry.status === "in_flight") {
          const cancelRes = await runtime.cancelRequestSettled(
            entry.reqDef.name,
            entry.requestId,
            "workflow_ended",
          );
          if (cancelRes.status === "already_resolved") {
            entry.status = "completed";
            entry.response = cancelRes.response;
            entry.responseDefined = cancelRes.responseDefined;
          } else if (
            (cancelRes.status === "cancelled" ||
              cancelRes.status === "already_cancelled") &&
            cancelRes.attemptCount >= 1
          ) {
            entry.status = "cancelled";
            entry.cancelReason = "workflow_ended";
          } else {
            compensatedKeys.add(entry.key);
            continue;
          }
        }
        await runRequestCompensation(entry);
      }
    }
  };

  return {
    runStepCompensation,
    runRequestCompensation,
    unwindSagaLifo,
  };
}
