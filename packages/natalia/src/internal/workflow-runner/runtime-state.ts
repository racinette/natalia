import type { RequestCancellationReason } from "../../types";
import type { ClockTimerHandle } from "../clock";
import {
  endStepAttemptRecord,
  type MutableStepAttempt,
  type SagaEntry,
  type StepAttemptEnding,
} from "../saga-helpers";
import { ScopeRuntimeRegistry } from "../scope-runtime-registry";
import type {
  RequestCancelResult,
  WorkflowNewEventInput,
  WorkflowOutboundCommand,
} from "../storage-backend";
import { indexHistory, type IndexedOpHistory } from "./history-index";
import {
  sleepAbortable,
  WorkflowSigtermSignal,
  WorkflowYieldSignal,
  type ExecuteInstanceParams,
} from "./signals";

// =============================================================================
// INSTANCE EXECUTION RUNTIME STATE & COMMIT/WAIT COORDINATOR
// =============================================================================

export interface OpenStepAttemptEntry {
  readonly slot: string;
  readonly stepName: string;
  readonly attempt: MutableStepAttempt;
}

export interface InstanceRuntime<TRaw> {
  readonly params: ExecuteInstanceParams<TRaw>;
  readonly isRoot: boolean;
  readonly isChild: boolean;
  readonly isComp: boolean;
  readonly effectiveEvictAfter: number | null | undefined;
  readonly instanceStopAbort: AbortController;
  readonly abortSignal: AbortSignal;
  readonly indexed: IndexedOpHistory;
  readonly scopeRegistry: ScopeRuntimeRegistry;
  readonly attributesState: Record<string, unknown>;
  readonly eventsState: Record<string, boolean>;
  readonly patchesState: Record<string, boolean>;
  readonly patchDecisions: Map<string, boolean>;
  readonly compensatedKeys: Set<string>;
  readonly sagaEntries: SagaEntry[];
  readonly sagaEntryByKey: Map<string, SagaEntry>;
  readonly liveRequestsToCancel: Map<
    string,
    { readonly reqName: string; readonly requestId: string }
  >;
  readonly streamWriteCounters: Map<string, number>;
  readonly attrWriteCounters: Map<string, number>;
  readonly openStepAttempts: Map<string, OpenStepAttemptEntry>;

  currentSeq: number;
  currentTimestampMs: number;
  isLive: boolean;
  activeScopeDepth: number;

  registerSagaEntry(entry: SagaEntry): void;
  bufferEvent(kind: string, slot: string | null, payload: unknown): void;
  bufferOutboundCommand(scopePrefix: string, cmd: WorkflowOutboundCommand): void;
  drainBufferedToSequenced(): {
    readonly events: WorkflowNewEventInput[];
    readonly commands: WorkflowOutboundCommand[];
  };
  trackWait<T>(fn: () => Promise<T>): Promise<T>;
  getActiveWaits(): number;
  endOpenStepAttempt(
    opKey: string,
    ending: StepAttemptEnding,
    endedAtMs?: number,
  ): void;
  endAllOpenStepAttempts(ending: StepAttemptEnding): void;
  withCommitLock<T>(fn: () => Promise<T>): Promise<T>;
  recordShutdownOfOpenAttempts(): Promise<void>;
  flushBatch(options?: {
    releaseLease?: boolean;
    wakeAt?: Date | null;
    onlyIfDirty?: boolean;
  }): Promise<void>;
  cancelRequestSettled(
    requestName: string,
    requestId: string,
    reason: RequestCancellationReason,
  ): Promise<RequestCancelResult>;
  cancelAllLiveRequestsForWorkflowEnd(): Promise<void>;
  checkDeadlineOrAbort(
    localAbort?: AbortSignal,
    allowSigterm?: boolean,
  ): Promise<void>;
  maybePassivateForWait(
    targetWakeMs: number,
    localAbort?: AbortSignal,
  ): Promise<void>;
  waitForChannelOrTimeout(
    waitUntilMs: number | null,
    seenNotifications: number,
    localAbort?: AbortSignal,
  ): Promise<void>;
}

export interface ScopeContextEnv<TRaw> {
  readonly runtime: InstanceRuntime<TRaw>;
  readonly scopePrefix: string;
  readonly scopePath: readonly string[];
  readonly scopeAbortSignal?: AbortSignal;
  readonly maxLocalOp: number;
  nextOpKey(): string;
  getLocalOpCounter(): number;
}

export function createInstanceRuntime<TRaw>(
  params: ExecuteInstanceParams<TRaw>,
): InstanceRuntime<TRaw> {
  const {
    backend,
    clock,
    wfDef,
    adapter,
    channelHub,
    fallbackIntervalMs,
    defaultEvictAfterSeconds,
    abortSignal: externalAbortSignal,
    sigtermSignal,
  } = params;

  const instanceStopAbort = new AbortController();
  const abortSignal = AbortSignal.any([
    externalAbortSignal,
    instanceStopAbort.signal,
  ]);

  const isRoot = adapter.instanceKind === "root";
  const isChild = adapter.instanceKind === "child";
  const isComp = adapter.instanceKind === "comp";

  const effectiveEvictAfter =
    wfDef.evictAfterSeconds !== undefined
      ? wfDef.evictAfterSeconds
      : defaultEvictAfterSeconds;

  const indexed = indexHistory(adapter.instanceId, adapter.history);
  const scopeRegistry = new ScopeRuntimeRegistry();

  const attributesState: Record<string, unknown> = { ...adapter.attributes };
  const eventsState: Record<string, boolean> = { ...adapter.events };
  for (const evName of indexed.eventsFromEvents) eventsState[evName] = true;
  const patchesState: Record<string, boolean> = { ...adapter.patches };
  for (const [k, v] of indexed.patchesFromEvents.entries()) patchesState[k] = v;

  const patchDecisions = new Map<string, boolean>();
  for (const [k, v] of Object.entries(patchesState)) {
    patchDecisions.set(k, Boolean(v));
  }

  const compensatedKeys = new Set<string>(indexed.compensatedKeys);
  const sagaEntries: SagaEntry[] = [];
  const sagaEntryByKey = new Map<string, SagaEntry>();
  const liveRequestsToCancel = new Map<
    string,
    { readonly reqName: string; readonly requestId: string }
  >();
  const streamWriteCounters = new Map<string, number>();
  const attrWriteCounters = new Map<string, number>();
  const outboundCmdCountersByScope = new Map<string, number>();
  const openStepAttempts = new Map<string, OpenStepAttemptEntry>();

  interface PendingEventDraft {
    readonly kind: string;
    readonly slot: string | null;
    readonly payload: unknown;
  }

  const pendingEvents: PendingEventDraft[] = [];
  const pendingOutboundCommands: WorkflowOutboundCommand[] = [];
  let activeWaits = 0;
  let commitTail: Promise<unknown> = Promise.resolve();
  let commitInFlight = false;
  let fatalCommitError: unknown = null;

  const runtime: InstanceRuntime<TRaw> = {
    params,
    isRoot,
    isChild,
    isComp,
    effectiveEvictAfter,
    instanceStopAbort,
    abortSignal,
    indexed,
    scopeRegistry,
    attributesState,
    eventsState,
    patchesState,
    patchDecisions,
    compensatedKeys,
    sagaEntries,
    sagaEntryByKey,
    liveRequestsToCancel,
    streamWriteCounters,
    attrWriteCounters,
    openStepAttempts,

    currentSeq: adapter.lastSeq,
    currentTimestampMs: adapter.startedAt.getTime(),
    isLive: adapter.history.length === 0,
    activeScopeDepth: params.inScopeContext ? 1 : 0,

    registerSagaEntry(entry: SagaEntry): void {
      if (!sagaEntryByKey.has(entry.key)) {
        sagaEntryByKey.set(entry.key, entry);
        sagaEntries.push(entry);
      }
    },

    bufferEvent(kind: string, slot: string | null, payload: unknown): void {
      pendingEvents.push({ kind, slot, payload });
    },

    bufferOutboundCommand(
      scopePrefix: string,
      cmd: WorkflowOutboundCommand,
    ): void {
      const nextIndex = (outboundCmdCountersByScope.get(scopePrefix) ?? 0) + 1;
      outboundCmdCountersByScope.set(scopePrefix, nextIndex);
      const persisted = indexed.outboundCmdCountByScope.get(scopePrefix) ?? 0;
      if (nextIndex <= persisted) return;
      runtime.isLive = true;
      runtime.bufferEvent("outbound_command", scopePrefix, {
        scopePrefix,
        cmdIndex: nextIndex,
        cmdKind: cmd.kind,
      });
      pendingOutboundCommands.push(cmd);
    },

    drainBufferedToSequenced() {
      const drafts = pendingEvents.splice(0, pendingEvents.length);
      const commands = pendingOutboundCommands.splice(
        0,
        pendingOutboundCommands.length,
      );
      const events: WorkflowNewEventInput[] = drafts.map((d) => ({
        seq: ++runtime.currentSeq,
        kind: d.kind,
        slot: d.slot,
        payload: d.payload,
      }));
      return { events, commands };
    },

    async trackWait<T>(fn: () => Promise<T>): Promise<T> {
      activeWaits += 1;
      try {
        return await fn();
      } finally {
        activeWaits -= 1;
      }
    },

    getActiveWaits(): number {
      return activeWaits;
    },

    endOpenStepAttempt(
      opKey: string,
      ending: StepAttemptEnding,
      endedAtMs = clock.now(),
    ): void {
      const open = openStepAttempts.get(opKey);
      if (!open) return;
      openStepAttempts.delete(opKey);
      bufferStepAttemptEnded(opKey, open, open.attempt, ending, endedAtMs);
    },

    endAllOpenStepAttempts(ending: StepAttemptEnding): void {
      const endedAtMs = clock.now();
      for (const opKey of [...openStepAttempts.keys()]) {
        runtime.endOpenStepAttempt(opKey, ending, endedAtMs);
      }
    },

    withCommitLock<T>(fn: () => Promise<T>): Promise<T> {
      const next = commitTail.then(fn, fn);
      commitTail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },

    async recordShutdownOfOpenAttempts(): Promise<void> {
      await runtime.withCommitLock(async () => {
        if (
          openStepAttempts.size === 0 &&
          pendingEvents.length === 0 &&
          pendingOutboundCommands.length === 0
        ) {
          return;
        }
        runtime.endAllOpenStepAttempts({
          status: "interrupted",
          interruption: "worker_shutdown",
        });
        const { events, commands } = runtime.drainBufferedToSequenced();
        await adapter.commitBatch({
          newLastSeq: runtime.currentSeq,
          releaseLease: false,
          wakeAt: null,
          attributes: attributesState,
          events: eventsState,
          patches: patchesState,
          newEvents: events,
          outboundCommands: commands,
        });
      });
    },

    async flushBatch(options?: {
      releaseLease?: boolean;
      wakeAt?: Date | null;
      onlyIfDirty?: boolean;
    }): Promise<void> {
      if (
        !commitInFlight &&
        fatalCommitError === null &&
        options?.onlyIfDirty &&
        pendingEvents.length === 0 &&
        pendingOutboundCommands.length === 0
      ) {
        return;
      }
      await runtime.withCommitLock(async () => {
        if (fatalCommitError !== null) {
          throw fatalCommitError;
        }
        if (abortSignal.aborted) {
          throw new WorkflowYieldSignal("fenced_or_aborted");
        }
        const { events, commands } = runtime.drainBufferedToSequenced();
        if (
          options?.onlyIfDirty &&
          events.length === 0 &&
          commands.length === 0
        ) {
          return;
        }
        commitInFlight = true;
        let ok: boolean;
        try {
          ok = await adapter.commitBatch({
            newLastSeq: runtime.currentSeq,
            releaseLease: Boolean(options?.releaseLease),
            wakeAt: options?.wakeAt ?? null,
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            newEvents: events,
            outboundCommands: commands,
          });
        } catch (err) {
          fatalCommitError = err;
          throw err;
        } finally {
          commitInFlight = false;
        }
        if (!ok) {
          const fencedErr = new WorkflowYieldSignal("fenced_or_aborted");
          fatalCommitError = fencedErr;
          instanceStopAbort.abort();
          throw fencedErr;
        }
      });
    },

    async cancelRequestSettled(
      requestName: string,
      requestId: string,
      reason: RequestCancellationReason,
    ): Promise<RequestCancelResult> {
      const first = await backend.cancelRequest(requestName, requestId, reason);
      if (first.status !== "signalled") return first;

      let wakeSeq = 0;
      let wakeResolve: (() => void) | null = null;
      const unsub = await backend.subscribeRequestSettlement(
        requestName,
        (settledId) => {
          if (settledId && settledId !== requestId) return;
          wakeSeq += 1;
          const resolve = wakeResolve;
          wakeResolve = null;
          resolve?.();
        },
      );
      try {
        for (;;) {
          const seenWakeSeq = wakeSeq;
          const outcome = await backend.cancelRequest(
            requestName,
            requestId,
            reason,
          );
          if (outcome.status !== "signalled") return outcome;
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
    },

    async cancelAllLiveRequestsForWorkflowEnd(): Promise<void> {
      for (const [reqId, info] of [...liveRequestsToCancel.entries()]) {
        liveRequestsToCancel.delete(reqId);
        const cancelRes = await runtime.cancelRequestSettled(
          info.reqName,
          info.requestId,
          "workflow_ended",
        );
        const saga = sagaEntryByKey.get(reqId);
        if (saga && saga.kind === "request") {
          if (cancelRes.status === "already_resolved") {
            saga.status = "completed";
            saga.response = cancelRes.response;
            saga.responseDefined = cancelRes.responseDefined;
          } else if (
            (cancelRes.status === "cancelled" ||
              cancelRes.status === "already_cancelled") &&
            cancelRes.attemptCount >= 1
          ) {
            saga.status = "cancelled";
            saga.cancelReason = "workflow_ended";
          } else {
            // 0 attempts started -> not eligible!
            compensatedKeys.add(reqId);
          }
        }
      }
    },

    async checkDeadlineOrAbort(
      localAbort?: AbortSignal,
      allowSigterm = true,
    ): Promise<void> {
      if (abortSignal.aborted) {
        throw new WorkflowYieldSignal("fenced_or_aborted");
      }
      if (localAbort?.aborted) {
        throw new WorkflowYieldSignal("fenced_or_aborted");
      }
      if (allowSigterm && sigtermSignal?.aborted) {
        throw new WorkflowSigtermSignal();
      }
      if (adapter.deadlineAt && clock.now() >= adapter.deadlineAt.getTime()) {
        // Requests are owned by the root workflow, so a child past its deadline
        // cancels its own; a deadline runs no compensation.
        await runtime.cancelAllLiveRequestsForWorkflowEnd();
        await runtime.withCommitLock(async () => {
          runtime.endAllOpenStepAttempts({
            status: "cancelled",
            cancelReason: "workflow_ended",
          });
          const { events, commands } = runtime.drainBufferedToSequenced();
          await adapter.finalize({
            status: "terminated",
            terminationReason: "deadline_exceeded",
            attributes: attributesState,
            events: eventsState,
            patches: patchesState,
            newEvents: events,
            outboundCommands: commands,
          });
        });
        throw new WorkflowYieldSignal("fenced_or_aborted");
      }
    },

    async maybePassivateForWait(
      targetWakeMs: number,
      localAbort?: AbortSignal,
    ): Promise<void> {
      const remainingMs = targetWakeMs - clock.now();
      if (remainingMs <= 0) return;

      if (
        runtime.activeScopeDepth === 0 &&
        effectiveEvictAfter !== undefined &&
        effectiveEvictAfter !== null &&
        remainingMs > effectiveEvictAfter * 1000
      ) {
        const wakeAt = new Date(targetWakeMs);
        if (isRoot) {
          await runtime.flushBatch({ releaseLease: true, wakeAt });
          throw new WorkflowYieldSignal("passivated", {
            alreadyReleasedLease: true,
            wakeAt,
          });
        }
        await runtime.flushBatch({ onlyIfDirty: true });
        throw new WorkflowYieldSignal("passivated", {
          alreadyReleasedLease: false,
          wakeAt,
        });
      }

      while (clock.now() < targetWakeMs) {
        await runtime.checkDeadlineOrAbort(localAbort);
        const now = clock.now();
        const deadlineRemaining = adapter.deadlineAt
          ? Math.max(0, adapter.deadlineAt.getTime() - now)
          : Number.POSITIVE_INFINITY;
        const heartbeatMs = clock.isVirtual
          ? Number.POSITIVE_INFINITY
          : Math.max(250, fallbackIntervalMs);
        const chunkMs = Math.min(
          targetWakeMs - now,
          deadlineRemaining,
          heartbeatMs,
        );
        if (chunkMs <= 0) {
          await runtime.checkDeadlineOrAbort(localAbort);
          break;
        }
        const combined = localAbort
          ? AbortSignal.any([abortSignal, localAbort])
          : abortSignal;
        await sleepAbortable(chunkMs, clock, combined, sigtermSignal);
        if (clock.now() < targetWakeMs) {
          await runtime.flushBatch({ wakeAt: null });
        }
      }
      await runtime.checkDeadlineOrAbort(localAbort);
    },

    async waitForChannelOrTimeout(
      waitUntilMs: number | null,
      seenNotifications: number,
      localAbort?: AbortSignal,
    ): Promise<void> {
      const combinedSignal = localAbort
        ? AbortSignal.any([abortSignal, localAbort])
        : abortSignal;
      if (combinedSignal.aborted) {
        throw new WorkflowYieldSignal("fenced_or_aborted");
      }
      if (sigtermSignal?.aborted) {
        throw new WorkflowSigtermSignal();
      }

      const now = clock.now();
      const deadlineMs =
        adapter.deadlineAt?.getTime() ?? Number.POSITIVE_INFINITY;
      const pollStopMs = clock.isVirtual
        ? Number.POSITIVE_INFINITY
        : now + Math.max(20, fallbackIntervalMs);
      const stopMs = Math.min(
        waitUntilMs ?? Number.POSITIVE_INFINITY,
        deadlineMs,
        pollStopMs,
      );
      const delayMs =
        stopMs === Number.POSITIVE_INFINITY
          ? Number.POSITIVE_INFINITY
          : Math.max(0, stopMs - now);
      if (delayMs === 0) return;
      if (channelHub.seq(adapter.instanceId) !== seenNotifications) return;

      await new Promise<void>((resolve, reject) => {
        let unsubHub: (() => void) | null = null;
        let done = false;

        const finish = (err?: unknown) => {
          if (done) return;
          done = true;
          timer?.cancel();
          combinedSignal.removeEventListener("abort", onAbort);
          sigtermSignal?.removeEventListener("abort", onSigterm);
          if (unsubHub) {
            unsubHub();
            unsubHub = null;
          }
          if (err !== undefined) reject(err);
          else resolve();
        };

        const onAbort = () =>
          finish(new WorkflowYieldSignal("fenced_or_aborted"));
        const onSigterm = () => finish(new WorkflowSigtermSignal());
        const timer: ClockTimerHandle | null =
          delayMs === Number.POSITIVE_INFINITY
            ? null
            : clock.setTimeout(() => finish(), delayMs);
        combinedSignal.addEventListener("abort", onAbort, { once: true });
        sigtermSignal?.addEventListener("abort", onSigterm, { once: true });
        unsubHub = channelHub.listen(adapter.instanceId, () => finish());
        // An abort that came before the listeners were added fires no event.
        if (combinedSignal.aborted) onAbort();
        else if (sigtermSignal?.aborted) onSigterm();
      });
    },
  };

  /** Buffer the event recording how a step attempt ended. */
  const bufferStepAttemptEnded = (
    opKey: string,
    origin: { readonly slot: string | null; readonly stepName: string },
    attempt: MutableStepAttempt,
    ending: StepAttemptEnding,
    endedAtMs: number,
  ): void => {
    endStepAttemptRecord(attempt, ending, endedAtMs);
    runtime.bufferEvent("step_attempt_ended", origin.slot, {
      opId: opKey,
      stepName: origin.stepName,
      attemptNumber: attempt.attemptNumber,
      endedAtMs,
      ending,
    });
  };

  // A step attempt this instance's history leaves running was interrupted:
  // the engine running it went away without recording an outcome. It counts like any other attempt.
  {
    const endedAtMs = clock.now();
    for (const [opKey, attempts] of indexed.stepAttemptsByOp) {
      const last = attempts[attempts.length - 1];
      if (!last || last.status !== "running") continue;
      bufferStepAttemptEnded(
        opKey,
        indexed.stepAttemptOriginByOp.get(opKey) ?? { slot: null, stepName: "" },
        last,
        { status: "interrupted", interruption: "worker_lost" },
        endedAtMs,
      );
    }
  }

  return runtime;
}
