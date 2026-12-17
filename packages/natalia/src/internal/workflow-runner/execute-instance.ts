import type { WorkflowTerminationReason } from "../../types";
import { ExplicitError } from "../../types/results";
import { MS_PER_SECOND } from "../clock";
import { EngineShutdownError } from "../errors";
import { deserializeSagaRefs, flattenSagaEntries } from "../saga-helpers";
import {
  decodeSchema,
  encodeAndDecodeSchema,
  isZodSchema,
} from "../zod-schema";
import { createCompensationRunners } from "./compensations";
import {
  buildChannelsAccessors,
  buildInstanceAccessors,
  buildPatchesAccessor,
  createDurableTimerExecutor,
} from "./io-ops";
import {
  buildQueuesAccessors,
  buildSchedulesAccessors,
  buildTopicsAccessors,
  createTicksFactory,
} from "./messaging-ops";
import { buildRequestsAccessors } from "./request-ops";
import {
  createInstanceRuntime,
  type ScopeContextEnv,
} from "./runtime-state";
import { createScopeCombinators } from "./scopes";
import { createJoinFn, createSelectFn } from "./select-ops";
import {
  blockingCompId,
  FAR_FUTURE_WAKE_AT,
  WorkflowSigtermSignal,
  WorkflowYieldSignal,
  type ExecuteInstanceParams,
  type ExecutionInstanceOutcome,
} from "./signals";
import { buildStepsAccessors } from "./step-ops";
import {
  buildChildWorkflowsAccessors,
  buildExternalWorkflowsAccessors,
} from "./workflow-ops";

// =============================================================================
// UNIFIED WORKFLOW / ATTACHED CHILD / STEP COMPENSATION INSTANCE EXECUTOR
// =============================================================================

function toFaultError(thrown: unknown): Error {
  return thrown instanceof Error ? thrown : new Error(String(thrown));
}

export async function executeWorkflowInstance<TRaw>(
  params: ExecuteInstanceParams<TRaw>,
): Promise<ExecutionInstanceOutcome> {
  const {
    clock,
    wfDef,
    definitionLookup,
    adapter,
    abortSignal: externalAbortSignal,
    sigtermSignal,
    compInfo,
  } = params;

  const runtime = createInstanceRuntime(params);
  const {
    isRoot,
    isChild,
    isComp,
    instanceStopAbort,
    abortSignal,
    indexed,
    attributesState,
    eventsState,
    patchesState,
    compensatedKeys,
    sagaEntries,
    liveRequestsToCancel,
  } = runtime;

  const { runStepCompensation, runRequestCompensation, unwindSagaLifo } =
    createCompensationRunners(runtime, executeWorkflowInstance);

  // ===========================================================================
  // IMMEDIATE SIGTERM UNWIND (e.g. `sigterm()` received while passivated/halted)
  // ===========================================================================
  if (adapter.sigtermRequested || sigtermSignal?.aborted) {
    // Reconstruct every eligible compensation from persisted history!
    const reconstructed = deserializeSagaRefs(
      indexed.historySagaRefs,
      definitionLookup,
    );
    for (const e of reconstructed) {
      runtime.registerSagaEntry(e);
    }
    // Also cancel any non-compensable live requests recorded in history!
    for (const [opKey, disp] of indexed.requestDispatchedByOp.entries()) {
      if (!indexed.requestSettledByOp.has(opKey)) {
        liveRequestsToCancel.set(disp.requestId, {
          reqName: disp.reqName,
          requestId: disp.requestId,
        });
      }
    }
    try {
      await unwindSagaLifo();
      const termReason: WorkflowTerminationReason = isChild
        ? "terminated_by_parent"
        : "terminated_by_signal";
      await runtime.withCommitLock(async () => {
        const { events, commands } = runtime.drainBufferedToSequenced();
        await adapter.finalize({
          status: "terminated",
          terminationReason: termReason,
          attributes: attributesState,
          events: eventsState,
          patches: patchesState,
          newEvents: events,
          outboundCommands: commands,
        });
      });
      return { kind: "terminated", reason: termReason };
    } catch (unwindErr) {
      if (unwindErr instanceof WorkflowYieldSignal) {
        if (
          unwindErr.reason === "passivated" &&
          !unwindErr.alreadyReleasedLease &&
          isRoot
        ) {
          await runtime
            .flushBatch({
              releaseLease: true,
              wakeAt: unwindErr.wakeAt ?? FAR_FUTURE_WAKE_AT,
            })
            .catch(() => undefined);
        }
        return {
          kind: "yielded",
          reason: unwindErr.reason,
          alreadyReleasedLease: unwindErr.alreadyReleasedLease,
          wakeAt: unwindErr.wakeAt,
        };
      }
      const fault = toFaultError(unwindErr);
      const blockedOnCompId = blockingCompId(unwindErr);
      await runtime.withCommitLock(async () => {
        const { events, commands } = runtime.drainBufferedToSequenced();
        await adapter.halt({
          lastSeq: runtime.currentSeq,
          attributes: attributesState,
          events: eventsState,
          patches: patchesState,
          newEvents: events,
          outboundCommands: commands,
          errorType: fault.name,
          errorMessage: fault.message,
          errorStacktrace: fault.stack ?? null,
          errorDetails: undefined,
          blockedOnCompId,
        });
      });
      return {
        kind: "halted",
        errorType: fault.name,
        errorMessage: fault.message,
        blockedOnCompId,
      };
    }
  }

  // Wait until `scheduledAt` if delayed (e.g. attached child with `delay`)
  if (adapter.scheduledAt && clock.now() < adapter.scheduledAt.getTime()) {
    try {
      await runtime.maybePassivateForWait(adapter.scheduledAt.getTime());
    } catch (err) {
      if (err instanceof WorkflowSigtermSignal) {
        const termReason: WorkflowTerminationReason = isChild
          ? "terminated_by_parent"
          : "terminated_by_signal";
        await runtime.withCommitLock(async () => {
          const { events, commands } = runtime.drainBufferedToSequenced();
          await adapter.finalize({
            status: "terminated",
            terminationReason: termReason,
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            newEvents: events,
            outboundCommands: commands,
          });
        });
        return { kind: "terminated", reason: termReason };
      }
      if (err instanceof WorkflowYieldSignal) {
        if (adapter.deadlineAt && clock.now() >= adapter.deadlineAt.getTime()) {
          return { kind: "terminated", reason: "deadline_exceeded" };
        }
        return {
          kind: "yielded",
          reason: err.reason,
          alreadyReleasedLease: err.alreadyReleasedLease,
          wakeAt: err.wakeAt,
        };
      }
      throw err;
    }
  }

  // Decode args upfront
  let decodedArgs: unknown;
  try {
    decodedArgs = decodeSchema(
      wfDef.args,
      adapter.args,
      `${wfDef.name}.args`,
    );
  } catch (err) {
    const e = toFaultError(err);
    await runtime.withCommitLock(async () => {
      await adapter.halt({
        lastSeq: runtime.currentSeq,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: [],
        outboundCommands: [],
        errorType: e.name,
        errorMessage: e.message,
        errorStacktrace: e.stack ?? null,
        errorDetails: undefined,
      });
    });
    return {
      kind: "halted",
      errorType: e.name,
      errorMessage: e.message,
      blockedOnCompId: null,
    };
  }

  const {
    replayLogger,
    errorFactories,
    declaredErrorDefs,
    rngAccessors,
    streamsAccessors,
    eventsAccessors,
    attributesAccessors,
  } = buildInstanceAccessors(runtime);

  const buildScopedContext = (
    scopePrefix: string,
    scopePath: readonly string[],
    scopeAbortSignal?: AbortSignal,
  ): Record<string, unknown> => {
    let localOpCounter = 0;
    const scopeEnv: ScopeContextEnv<TRaw> = {
      runtime,
      scopePrefix,
      scopePath,
      scopeAbortSignal,
      maxLocalOp: indexed.maxLocalOpByPrefix.get(scopePrefix) ?? 0,
      nextOpKey: () => `${scopePrefix}${++localOpCounter}`,
      getLocalOpCounter: () => localOpCounter,
    };

    const patchesAccessor = buildPatchesAccessor(scopeEnv);
    const executeDurableTimer = createDurableTimerExecutor(scopeEnv);
    const channelsAccessors = buildChannelsAccessors(scopeEnv);
    const stepsAccessors = buildStepsAccessors(scopeEnv, runStepCompensation);
    const requestsAccessors = buildRequestsAccessors(
      scopeEnv,
      runRequestCompensation,
    );
    const childWorkflowsAccessors = buildChildWorkflowsAccessors(
      scopeEnv,
      executeWorkflowInstance,
    );
    const externalWorkflowsAccessors = buildExternalWorkflowsAccessors(scopeEnv);
    const queuesAccessors = buildQueuesAccessors(scopeEnv);
    const topicsAccessors = buildTopicsAccessors(scopeEnv);
    const schedulesAccessors = buildSchedulesAccessors(scopeEnv);
    const ticksFn = createTicksFactory(scopeEnv, executeDurableTimer);
    const joinFn = createJoinFn(scopeEnv);
    const selectFn = createSelectFn(scopeEnv);
    const { scopeFn, allFn, firstFn, atLeastFn, atMostFn, someFn } =
      createScopeCombinators(scopeEnv, buildScopedContext);

    const ctxObj: Record<string, unknown> = {
      workflowId: adapter.instanceId,
      args: decodedArgs,
      logger: replayLogger,
      rng: rngAccessors,
      patches: patchesAccessor,
      errors: errorFactories,
      steps: stepsAccessors,
      channels: channelsAccessors,
      streams: streamsAccessors,
      events: eventsAccessors,
      attributes: attributesAccessors,
      requests: requestsAccessors,
      queues: queuesAccessors,
      topics: topicsAccessors,
      schedules: schedulesAccessors,
      childWorkflows: childWorkflowsAccessors,
      externalWorkflows: externalWorkflowsAccessors,
      get timestamp(): number {
        return runtime.currentTimestampMs;
      },
      get date(): Date {
        return new Date(runtime.currentTimestampMs);
      },
      sleep(seconds: number) {
        return executeDurableTimer(
          () => runtime.currentTimestampMs + Math.max(0, seconds) * MS_PER_SECOND,
        );
      },
      sleepUntil(target: Date | number) {
        return executeDurableTimer(() =>
          target instanceof Date ? target.getTime() : target,
        );
      },
      join: joinFn,
      select: selectFn,
      scope: scopeFn,
      all: allFn,
      first: firstFn,
      atLeast: atLeastFn,
      atMost: atMostFn,
      some: someFn,
    };

    if (scopePath.length === 0 && !isComp) {
      ctxObj.ticks = ticksFn;
    }

    if (compInfo !== undefined) {
      ctxObj.info = compInfo;
    }

    return ctxObj;
  };

  const rootCtx = buildScopedContext("", []);

  try {
    await runtime.checkDeadlineOrAbort();
    const rawWorkflowReturn = await wfDef.execute(rootCtx);
    await runtime.checkDeadlineOrAbort();

    const { encoded: storedResult, decoded: decodedWorkflowResult } =
      encodeAndDecodeSchema(
        wfDef.result,
        rawWorkflowReturn,
        `${wfDef.name}.result`,
      );

    await runtime.withCommitLock(async () => {
      const { events, commands } = runtime.drainBufferedToSequenced();
      await adapter.finalize({
        status: "completed",
        result: storedResult,
        resultDefined: true,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: events,
        outboundCommands: commands,
      });
    });

    const remainingEligible = flattenSagaEntries(sagaEntries).filter(
      (e) => !compensatedKeys.has(e.key),
    );

    return {
      kind: "completed",
      rawResult: storedResult,
      decodedResult: decodedWorkflowResult,
      eligibleCompensations: remainingEligible,
    };
  } catch (err) {
    let caughtErr: unknown = err;
    // The workflow ends here unless it only yielded: a step attempt still
    // running is cut off by its end.
    if (!(caughtErr instanceof WorkflowYieldSignal)) {
      runtime.endAllOpenStepAttempts({
        status: "cancelled",
        cancelReason: "workflow_ended",
      });
    }

    // 1. Graceful `sigterm` (or attached child scope-exit cancellation) -> LIFO unwind!
    if (caughtErr instanceof WorkflowSigtermSignal) {
      try {
        await unwindSagaLifo();
        const termReason: WorkflowTerminationReason = isChild
          ? "terminated_by_parent"
          : "terminated_by_signal";
        await runtime.withCommitLock(async () => {
          const { events, commands } = runtime.drainBufferedToSequenced();
          await adapter.finalize({
            status: "terminated",
            terminationReason: termReason,
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            newEvents: events,
            outboundCommands: commands,
          });
        });
        return { kind: "terminated", reason: termReason };
      } catch (unwindErr) {
        caughtErr = unwindErr;
      }
    }

    // 2. Yield / Passivation / Lease fenced / sigkill abort
    if (caughtErr instanceof WorkflowYieldSignal) {
      if (externalAbortSignal.reason instanceof EngineShutdownError) {
        await runtime.recordShutdownOfOpenAttempts().catch(() => undefined);
      }
      if (
        caughtErr.reason === "passivated" &&
        !caughtErr.alreadyReleasedLease &&
        isRoot
      ) {
        await runtime
          .flushBatch({
            releaseLease: true,
            wakeAt: caughtErr.wakeAt ?? FAR_FUTURE_WAKE_AT,
          })
          .catch(() => undefined);
      }
      if (adapter.deadlineAt && clock.now() >= adapter.deadlineAt.getTime()) {
        return { kind: "terminated", reason: "deadline_exceeded" };
      }
      return {
        kind: "yielded",
        reason: caughtErr.reason,
        alreadyReleasedLease: caughtErr.alreadyReleasedLease,
        wakeAt: caughtErr.wakeAt,
      };
    }

    if (abortSignal.aborted) {
      return {
        kind: "yielded",
        reason: "fenced_or_aborted",
        alreadyReleasedLease: false,
        wakeAt: null,
      };
    }

    // 3. Declared ExplicitError -> LIFO compensation unwind, then terminal `failed`!
    if (
      !isComp &&
      caughtErr instanceof ExplicitError &&
      Object.hasOwn(declaredErrorDefs, caughtErr.code)
    ) {
      const explicitErr = caughtErr;
      const errDef = declaredErrorDefs[explicitErr.code];
      try {
        const detailsPair =
          errDef === true
            ? { encoded: undefined, decoded: undefined }
            : isZodSchema(errDef)
              ? encodeAndDecodeSchema(
                  errDef,
                  explicitErr.details,
                  `${wfDef.name}.errors.${explicitErr.code}`,
                )
              : { encoded: explicitErr.details, decoded: explicitErr.details };

        await unwindSagaLifo();

        await runtime.withCommitLock(async () => {
          const { events, commands } = runtime.drainBufferedToSequenced();
          await adapter.finalize({
            status: "failed",
            error: {
              type: explicitErr.code,
              code: explicitErr.code,
              message: explicitErr.message,
              details: detailsPair.encoded,
            },
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            newEvents: events,
            outboundCommands: commands,
          });
        });

        return {
          kind: "failed",
          code: explicitErr.code,
          message: explicitErr.message,
          rawDetails: detailsPair.encoded,
          details: detailsPair.decoded,
        };
      } catch (unwindOrValidationFault) {
        if (unwindOrValidationFault instanceof WorkflowYieldSignal) {
          if (
            unwindOrValidationFault.reason === "passivated" &&
            !unwindOrValidationFault.alreadyReleasedLease &&
            isRoot
          ) {
            await runtime
              .flushBatch({
                releaseLease: true,
                wakeAt: unwindOrValidationFault.wakeAt ?? FAR_FUTURE_WAKE_AT,
              })
              .catch(() => undefined);
          }
          return {
            kind: "yielded",
            reason: unwindOrValidationFault.reason,
            alreadyReleasedLease: unwindOrValidationFault.alreadyReleasedLease,
            wakeAt: unwindOrValidationFault.wakeAt,
          };
        }
        caughtErr = unwindOrValidationFault;
      }
    }

    // 4. Any other throw -> Execution Halt (`status = 'halted'`)
    const fault = toFaultError(caughtErr);
    const blockedOnCompId = blockingCompId(caughtErr);

    await runtime.withCommitLock(async () => {
      const { events, commands } = runtime.drainBufferedToSequenced();
      await adapter.halt({
        blockedOnCompId,
        lastSeq: runtime.currentSeq,
        attributes: attributesState,
        events: eventsState,
        patches: patchesState,
        newEvents: events,
        outboundCommands: commands,
        errorType: fault.name,
        errorMessage: fault.message,
        errorStacktrace: fault.stack ?? null,
        errorDetails:
          caughtErr instanceof ExplicitError
            ? {
                undeclaredCode: caughtErr.code,
                details: caughtErr.details,
              }
            : undefined,
      });
    });

    return {
      kind: "halted",
      errorType: fault.name,
      errorMessage: fault.message,
      blockedOnCompId,
    };
  } finally {
    instanceStopAbort.abort();
  }
}
