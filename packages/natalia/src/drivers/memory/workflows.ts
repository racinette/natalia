import type { WorkflowId } from "../../types";
import { MS_PER_SECOND } from "../../internal/clock";
import type {
  ClaimedWorkflowSnapshot,
  StorageBackend,
  StorageSchemaCatalog,
} from "../../internal/storage-backend";
import { earliestAfter } from "./messaging-shared";
import {
  MEMORY_CHANNELS,
  MEMORY_EVENTS,
  jsonClone,
  type MemoryStore,
  type MemoryTransaction,
} from "./store";
import {
  createWorkflowPrimitiveOps,
  type WorkflowPrimitiveOpName,
} from "./workflows-primitives";
import {
  createWorkflowQueryOps,
  type WorkflowQueryOpName,
} from "./workflows-queries";
import {
  applyState,
  archiveRoot,
  createWorkflowContext,
  findArchivedRoot,
  findLiveRoot,
  hasWatchRelevantEvents,
  leasedRoot,
  replayHistory,
  resolveHaltsBefore,
  storedError,
} from "./workflows-shared";
import { copyDate, settledResult, workflowTables } from "./workflows-tables";

type WorkflowOpName =
  | WorkflowQueryOpName
  | WorkflowPrimitiveOpName
  | "startWorkflow"
  | "subscribeEngineWakeup"
  | "subscribeWorkflowSettlement"
  | "requeueHaltedWorkflows"
  | "expireOverdueWorkflows"
  | "claimEligibleWorkflows"
  | "commitWorkflowBatch"
  | "releaseWorkflowLease"
  | "haltWorkflow"
  | "finalizeWorkflow"
  | "applyWorkflowInbox"
  | "signalWorkflowTerminate"
  | "fetchWorkflowWaitSnapshot"
  | "subscribePrimitiveWatch"
  | "subscribeWorkflowChannel";

export type WorkflowOps = Pick<StorageBackend<MemoryTransaction>, WorkflowOpName>;

export function createWorkflowOps(store: MemoryStore): WorkflowOps {
  const ctx = createWorkflowContext(store);
  const {
    tables,
    notifyEngine,
    notifyWatch,
    scheduleWake,
    startWorkflowRecord,
    insertEvents,
    insertHalt,
    archiveWorkflowSubtree,
    executeOutboundCommands,
    isUnowned,
    queueSignal,
    applySigterm,
    applySigkill,
    applyInbox,
  } = ctx;

  return {
    ...createWorkflowQueryOps(ctx),
    ...createWorkflowPrimitiveOps(ctx),

    // --- Root workflows ------------------------------------------------------

    async startWorkflow(raw, input) {
      await store.enter(raw);
      return startWorkflowRecord(input);
    },

    // --- Runtime: subscriptions ----------------------------------------------
    // Subscriptions do not go through `store.enter`: they touch no table state,
    // and waiting for an open operator transaction could deadlock a caller
    // that subscribes from inside it.

    subscribeEngineWakeup(callback) {
      return store.subscribe(
        MEMORY_CHANNELS.engine,
        callback,
        MEMORY_EVENTS.engineResync,
      );
    },

    subscribeWorkflowSettlement(definitionName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.workflowSettlement(definitionName),
        callback,
        MEMORY_EVENTS.targetResync,
      );
    },

    subscribePrimitiveWatch(rootDefinitionName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.workflowWatch(rootDefinitionName),
        callback,
        MEMORY_EVENTS.targetResync,
      );
    },

    subscribeWorkflowChannel(rootDefinitionName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.workflowChannel(rootDefinitionName),
        callback,
        MEMORY_EVENTS.targetResync,
      );
    },

    // --- Runtime: root workflow lifecycle ------------------------------------

    async requeueHaltedWorkflows(definitionName) {
      await store.enter();
      const t = tables(definitionName);
      // A halted root is held by nobody; children and compensation blocks of
      // a root an engine holds are left to that engine.
      const owned = new Set<string>();
      for (const row of t.live.values()) {
        if (store.holds(row.leaseOwner)) owned.add(row.id);
      }
      for (const comp of t.compLive.values()) {
        if (owned.has(comp.workflowId)) owned.add(comp.id);
      }
      for (let grew = true; grew; ) {
        grew = false;
        for (const child of t.childrenLive.values()) {
          if (!owned.has(child.id) && owned.has(child.parentId)) {
            owned.add(child.id);
            grew = true;
          }
        }
      }
      for (const child of t.childrenLive.values()) {
        if (child.status === "halted" && !owned.has(child.id)) {
          child.status = "running";
        }
      }
      for (const comp of t.compLive.values()) {
        if (comp.status === "halted" && !owned.has(comp.workflowId)) {
          comp.status = "running";
        }
      }
      let requeued = 0;
      for (const row of t.live.values()) {
        if (row.status !== "halted") continue;
        row.status = "running";
        row.wakeAt = store.now();
        row.leaseOwner = null;
        requeued++;
      }
      return requeued;
    },

    async expireOverdueWorkflows(definitionName) {
      await store.enter();
      const t = tables(definitionName);
      const finishedAt = store.now();
      // A workflow an engine holds is ended by that engine when its
      // deadline passes.
      const overdue = [...t.live.values()].filter(
        (row) =>
          row.deadlineAt !== null &&
          row.deadlineAt.getTime() <= finishedAt.getTime() &&
          (row.status === "pending" || row.status === "running") &&
          !store.holds(row.leaseOwner),
      );
      for (const row of overdue) {
        archiveRoot(t, row, {
          finishedAt,
          status: "terminated",
          result: undefined,
          resultDefined: false,
          error: null,
          terminationReason: "deadline_exceeded",
        });
        archiveWorkflowSubtree(definitionName, row.id, finishedAt, true);
        store.notify(
          MEMORY_CHANNELS.workflowSettlement(definitionName),
          MEMORY_EVENTS.target(row.idempotencyKey),
        );
      }
      return overdue.map((row) => row.id);
    },

    async claimEligibleWorkflows(definitionName, executorId, limit) {
      await store.enter();
      if (limit <= 0) return [];
      const t = tables(definitionName);
      const nowMs = store.nowMs();
      const due = (at: Date | null): boolean => at === null || at.getTime() <= nowMs;
      const candidates = [...t.live.values()]
        .filter(
          (row) =>
            (row.status === "pending" || row.status === "running") &&
            (due(row.wakeAt) || t.inbox.has(row.id)) &&
            !store.holds(row.leaseOwner) &&
            (row.deadlineAt === null || row.deadlineAt.getTime() > nowMs),
        )
        .sort(
          (a, b) =>
            (a.wakeAt ?? a.createdAt).getTime() -
              (b.wakeAt ?? b.createdAt).getTime() ||
            a.createdAt.getTime() - b.createdAt.getTime(),
        )
        .slice(0, limit);

      return candidates.flatMap((row): ClaimedWorkflowSnapshot[] => {
        row.status = "running";
        row.leaseOwner = executorId;
        row.wakeRequested = false;
        row.leaseEpoch += 1;
        const applied = applyInbox(definitionName, row);
        if (applied.some((signal) => signal.kind === "sigkill")) return [];
        const startedAt = row.startedAt ?? new Date(nowMs);
        row.startedAt = startedAt;
        return [
          {
            id: row.id as WorkflowId,
            definitionName,
            idempotencyKey: row.idempotencyKey,
            sigtermRequested: row.sigtermRequested,
            leaseEpoch: row.leaseEpoch,
            lastSeq: row.lastSeq,
            seed: row.seed,
            args: jsonClone(row.args),
            metadata: jsonClone(row.metadata),
            attributes: jsonClone(row.attributes),
            events: jsonClone(row.events),
            patches: jsonClone(row.patches),
            createdAt: new Date(row.createdAt),
            startedAt: new Date(startedAt),
            scheduledAt: copyDate(row.scheduledAt),
            deadlineAt: copyDate(row.deadlineAt),
            history: replayHistory(t, row.id),
          },
        ];
      });
    },

    async releaseWorkflowLease(definitionName, workflowId, expectedLeaseEpoch) {
      await store.enter();
      const row = leasedRoot(tables(definitionName), workflowId, expectedLeaseEpoch);
      if (!row) return;
      row.leaseOwner = null;
      row.wakeAt = store.now();
      row.wakeRequested = false;
      notifyEngine();
    },

    async commitWorkflowBatch(input) {
      await store.enter();
      const t = tables(input.definitionName);
      const row = leasedRoot(t, input.workflowId, input.expectedLeaseEpoch);
      if (!row) return false;

      const now = store.now();
      row.lastSeq = input.newLastSeq;
      row.leaseOwner = input.leaseOwner;
      row.wakeAt = copyDate(input.wakeAt);
      if (input.leaseOwner === null) {
        if (row.wakeRequested) row.wakeAt = now;
        row.wakeRequested = false;
      }
      applyState(row, input);

      insertEvents(t, input.workflowId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      resolveHaltsBefore(
        t,
        (h) => h.workflowId === input.workflowId && h.compId === null,
        input.newLastSeq,
        now,
      );
      if (hasWatchRelevantEvents(input.newEvents)) {
        notifyWatch(input.definitionName, input.workflowId);
      }
      scheduleWake(input.wakeAt);
      return true;
    },

    async haltWorkflow(input) {
      await store.enter();
      const t = tables(input.definitionName);
      const row = leasedRoot(t, input.workflowId, input.expectedLeaseEpoch);
      if (!row) return false;

      // Signals that arrived while it ran are applied before it lets go:
      // a halted workflow is claimed by nobody, so none would see them.
      const applied = applyInbox(input.definitionName, row);
      if (applied.some((signal) => signal.kind === "sigkill")) return false;

      // The block it would halt on was skipped first, or the workflow is to
      // unwind: carry on instead.
      const blockedOn =
        input.blockedOnCompId == null
          ? undefined
          : t.compLive.get(input.blockedOnCompId);
      const unblocked =
        applied.some((signal) => signal.kind === "sigterm") ||
        (blockedOn !== undefined && blockedOn.status !== "halted");

      row.status = unblocked ? "running" : "halted";
      row.lastSeq = input.lastSeq;
      row.leaseOwner = null;
      row.wakeAt = unblocked ? store.now() : null;
      applyState(row, input);

      insertEvents(t, input.workflowId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      if (unblocked) {
        notifyEngine();
        return true;
      }
      insertHalt(t, { workflowId: input.workflowId, compId: null }, input.lastSeq, input);
      if (hasWatchRelevantEvents(input.newEvents)) {
        notifyWatch(input.definitionName, input.workflowId);
      }
      return true;
    },

    async finalizeWorkflow(input) {
      await store.enter();
      const t = tables(input.definitionName);
      const row = leasedRoot(t, input.workflowId, input.expectedLeaseEpoch);
      if (!row) return false;

      const finishedAt = store.now();
      applyState(row, input);
      archiveRoot(t, row, {
        finishedAt,
        status: input.status,
        result: jsonClone(input.result),
        resultDefined: Boolean(input.resultDefined),
        error: storedError(input.error),
        terminationReason: input.terminationReason ?? null,
      });

      insertEvents(t, input.workflowId, input.newEvents);
      executeOutboundCommands(input.outboundCommands);
      archiveWorkflowSubtree(
        input.definitionName,
        input.workflowId,
        finishedAt,
        input.status === "terminated",
      );
      store.notify(
        MEMORY_CHANNELS.workflowSettlement(input.definitionName),
        MEMORY_EVENTS.target(input.idempotencyKey),
      );
      return true;
    },

    async applyWorkflowInbox(definitionName, workflowId, expectedLeaseEpoch) {
      await store.enter();
      const row = leasedRoot(tables(definitionName), workflowId, expectedLeaseEpoch);
      return row ? applyInbox(definitionName, row) : [];
    },

    async signalWorkflowTerminate(raw, definitionName, target, signalKind) {
      await store.enter(raw);
      const t = tables(definitionName);
      const live = findLiveRoot(t, target);

      if (live) {
        if (!isUnowned(live)) {
          queueSignal(
            definitionName,
            live,
            signalKind === "sigkill" ? { kind: "sigkill" } : { kind: "sigterm" },
          );
          return { status: "signalled" };
        }
        // SIGTERM on a workflow that has started (or halted) asks the engine to
        // unwind it; an untouched pending workflow is terminated on the spot.
        const untouched = live.status === "pending" && live.lastSeq === 0;
        if (signalKind === "sigterm" && !untouched) {
          applySigterm(t, live);
          notifyEngine({ kind: "sigterm", workflowId: live.id });
        } else {
          applySigkill(definitionName, live);
        }
        return { status: "terminated" };
      }

      const archived = findArchivedRoot(t, target);
      if (archived) {
        return { status: "already_terminal", current: archived.status };
      }
      return { status: "not_found" };
    },

    async fetchWorkflowWaitSnapshot(raw, definitionName, target) {
      await store.enter(raw);
      const t = tables(definitionName);
      const live = findLiveRoot(t, target);
      if (live) {
        return {
          state: "live",
          id: live.id as WorkflowId,
          idempotencyKey: live.idempotencyKey,
        };
      }
      const archived = findArchivedRoot(t, target);
      if (archived) {
        return {
          state: "terminal",
          id: archived.id as WorkflowId,
          idempotencyKey: archived.idempotencyKey,
          status: archived.status,
          result: jsonClone(settledResult(archived.result, archived.resultDefined)),
          resultDefined: archived.resultDefined,
          error: storedError(archived.error),
          terminationReason: archived.terminationReason,
        };
      }
      return { state: "not_found" };
    },
  };
}

// =============================================================================
// RETENTION SWEEP & HOUSEKEEPING
// =============================================================================

/**
 * Delete archived workflow rows older than the workflow's numeric `retention`
 * (seconds), at most `batchSize` per table. Returns the total rows deleted.
 */
export function sweepExpiredWorkflowRows(
  store: MemoryStore,
  catalog: StorageSchemaCatalog,
  batchSize: number,
): number {
  const nowMs = store.nowMs();
  let total = 0;

  for (const wf of catalog.workflowsByName.values()) {
    const retention = wf.retention;
    if (typeof retention !== "number" || retention <= 0) continue;
    const cutoffMs = nowMs - retention * MS_PER_SECOND;
    const t = workflowTables(store, wf.name);

    const takeExpired = <T extends { finishedAt: Date }>(
      rows: Iterable<T>,
      budget: number,
    ): Set<T> => {
      const expired = new Set<T>();
      for (const row of rows) {
        if (expired.size >= budget) break;
        if (row.finishedAt.getTime() < cutoffMs) expired.add(row);
      }
      return expired;
    };
    const sweepMap = <T extends { finishedAt: Date; id: string }>(
      rows: Map<string, T>,
    ): Set<T> => {
      const expired = takeExpired(rows.values(), batchSize);
      for (const row of expired) rows.delete(row.id);
      total += expired.size;
      return expired;
    };

    for (const row of sweepMap(t.archive)) {
      if (t.idByKey.get(row.idempotencyKey) === row.id) {
        t.idByKey.delete(row.idempotencyKey);
      }
    }

    let eventBudget = batchSize;
    for (const [instanceId, events] of t.eventsArchive) {
      if (eventBudget <= 0) break;
      const expired = takeExpired(events, eventBudget);
      if (expired.size === 0) continue;
      eventBudget -= expired.size;
      total += expired.size;
      if (expired.size === events.length) {
        t.eventsArchive.delete(instanceId);
      } else {
        t.eventsArchive.set(
          instanceId,
          events.filter((ev) => !expired.has(ev)),
        );
      }
    }

    sweepMap(t.childrenArchive);

    const expiredLinks = takeExpired(t.linksArchive, batchSize);
    t.linksArchive = t.linksArchive.filter((l) => !expiredLinks.has(l));
    total += expiredLinks.size;

    sweepMap(t.compArchive);

    const expiredHalts = takeExpired(t.haltsArchive, batchSize);
    t.haltsArchive = t.haltsArchive.filter((h) => !expiredHalts.has(h));
    total += expiredHalts.size;
  }

  return total;
}

/**
 * Drop every lease on live root workflows of `definitionName` and make them
 * claimable now, as if the executor that held them had crashed. Used when a
 * test harness loads an exported history into a fresh engine.
 */
export function releaseWorkflowLeases(
  store: MemoryStore,
  definitionName: string,
): void {
  const now = store.now();
  for (const row of workflowTables(store, definitionName).live.values()) {
    if (row.status === "halted") continue;
    row.leaseOwner = null;
    row.wakeAt = now;
  }
}

/**
 * When a workflow of `definitionName` that no worker holds next becomes
 * claimable (its wake time passed) or reaches its deadline, after now.
 */
export function nextWorkflowDueAt(
  store: MemoryStore,
  definitionName: string,
): Date | null {
  const now = store.nowMs();
  const times: (number | null)[] = [];
  for (const row of workflowTables(store, definitionName).live.values()) {
    if (row.status !== "pending" && row.status !== "running") continue;
    if (store.holds(row.leaseOwner)) continue;
    times.push(row.wakeAt?.getTime() ?? null, row.deadlineAt?.getTime() ?? null);
  }
  return earliestAfter(now, times);
}
