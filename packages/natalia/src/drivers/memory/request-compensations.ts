import { MS_PER_SECOND } from "../../internal/clock";
import {
  RETRY_LIMIT_ESCALATION,
  type ClaimedRequestCompTask,
  type RequestCompStateSnapshot,
  type StorageBackend,
} from "../../internal/storage-backend";
import type {
  RequestCompensationInstanceId,
  RequestCompensationRow,
  RequestCompensationTerminalStatus,
  RequestEscalation,
} from "../../types";
import {
  runningAttemptColumns,
  type StoredAttemptEnding,
} from "./attempts";
import {
  archiveAttempts,
  compareIds,
  dateOrNull,
  endAttemptOf,
  endRunningAttempt,
  limitsReached,
  operatorEscalation,
  queueSignal,
  settledValue,
  startAttempt,
  tablesOf,
  takeSignals,
  wakeOwningWorkflow,
  type CompLookup,
  type CompParentFilter,
  type CompSignal,
  type RequestCompRecord,
  type RequestTables,
} from "./request-tables";
import {
  MEMORY_CHANNELS,
  MEMORY_EVENTS,
  countRows,
  jsonClone,
  projectRow,
  queryRows,
  type MemoryStore,
  type MemoryTransaction,
} from "./store";

export type RequestCompOpName =
  | "fetchRequestCompensationRow"
  | "findRequestCompensations"
  | "countRequestCompensations"
  | "upsertRequestCompensation"
  | "fetchRequestCompState"
  | "claimEligibleRequestComps"
  | "completeRequestCompAttempt"
  | "endRequestCompAttempt"
  | "applyRequestCompInbox"
  | "skipRequestComp"
  | "escalateRequestCompToManual"
  | "subscribeRequestCompNotify"
  | "subscribeRequestCompSettlement"
  | "subscribeRequestCompAbort";

/** `created_at ASC, id ASC` */
function compClaimOrder(a: RequestCompRecord, b: RequestCompRecord): number {
  return a.createdAt - b.createdAt || a.seq - b.seq || compareIds(a.id, b.id);
}

/** `created_at DESC, id ASC` */
function compFindOrder(a: RequestCompRecord, b: RequestCompRecord): number {
  return b.createdAt - a.createdAt || b.seq - a.seq || compareIds(a.id, b.id);
}

function toRequestCompRow(
  requestName: string,
  c: RequestCompRecord,
): RequestCompensationRow {
  return {
    id: c.id as RequestCompensationInstanceId,
    requestName,
    status: c.status,
    payload: jsonClone(c.payload),
    result: settledValue(c.result, c.resultDefined),
    createdAt: new Date(c.createdAt),
    startedAt: dateOrNull(c.startedAt),
    completedAt: dateOrNull(c.completedAt),
    manualAt: dateOrNull(c.manualAt),
    skippedAt: dateOrNull(c.skippedAt),
    escalation: jsonClone(c.escalation),
  };
}

function toCompSnapshot(c: RequestCompRecord): RequestCompStateSnapshot {
  return {
    id: c.id,
    requestId: c.requestId,
    status: c.status,
    result: settledValue(c.result, c.resultDefined),
    resultDefined: c.resultDefined,
  };
}

function resolveCompId(t: RequestTables, lookup: CompLookup): string | undefined {
  return lookup.compId
    ? lookup.compId
    : t.compIdByRequest.get(lookup.requestId ?? "");
}

/** Live and archived compensations in default find order, scoped to a parent workflow. */
function scopedComps(
  store: MemoryStore,
  t: RequestTables,
  parentFilter: CompParentFilter | undefined,
): RequestCompRecord[] {
  let comps = [...t.compLive.values(), ...t.compArchive.values()];
  if (parentFilter) {
    const workflowId = parentFilter.workflowId
      ? parentFilter.workflowId
      : parentFilter.idempotencyKey
        ? store.link("resolveWorkflowId")(parentFilter.workflowDefinitionName, {
            idempotencyKey: parentFilter.idempotencyKey,
          })
        : undefined;
    if (!workflowId) return [];
    comps = comps.filter((c) => c.workflowId === workflowId);
  }
  return comps.sort(compFindOrder);
}

/** Move a live compensation and its attempts to the archive with a terminal status. */
function archiveComp(
  t: RequestTables,
  c: RequestCompRecord,
  finishedAt: number,
  status: RequestCompensationTerminalStatus,
  result: unknown,
  resultDefined: boolean,
  runningAttempt: StoredAttemptEnding,
): void {
  endRunningAttempt(t.compAttemptsLive, c.id, runningAttempt, finishedAt);
  t.compLive.delete(c.id);
  t.compInbox.delete(c.id);
  c.finishedAt = finishedAt;
  c.leaseOwner = null;
  c.status = status;
  c.result = jsonClone(result);
  c.resultDefined = resultDefined;
  c.completedAt = status === "completed" ? finishedAt : null;
  c.skippedAt = status === "skipped" ? finishedAt : null;
  t.compArchive.set(c.id, c);
  archiveAttempts(t.compAttemptsLive, t.compAttemptsArchive, c.id, finishedAt);
}

function compHeld(store: MemoryStore, c: RequestCompRecord): boolean {
  return c.status === "running" && store.holds(c.leaseOwner);
}

/** End the attempt a lost worker left running on `c`, as abandoned. */
function endAbandonedCompAttempt(
  store: MemoryStore,
  t: RequestTables,
  c: RequestCompRecord,
): void {
  if (c.status === "running" && !store.holds(c.leaseOwner)) {
    endRunningAttempt(
      t.compAttemptsLive,
      c.id,
      { status: "interrupted", interruption: "worker_lost" },
      store.nowMs(),
    );
  }
}

/** Archive a live compensation as skipped and tell its handler and waiters. */
function skipComp(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  c: RequestCompRecord,
  result: unknown,
  resultDefined: boolean,
): void {
  endAbandonedCompAttempt(store, t, c);
  archiveComp(t, c, store.nowMs(), "skipped", result, resultDefined, {
    status: "cancelled",
    cancelReason: "skipped",
  });
  wakeOwningWorkflow(store, c.workflowDefinition, c.workflowId);
  store.notify(
    MEMORY_CHANNELS.requestCompAbort(requestName),
    MEMORY_EVENTS.target(c.id),
  );
  store.notify(
    MEMORY_CHANNELS.requestCompSettlement(requestName),
    MEMORY_EVENTS.target(c.id),
  );
}

/** Hand a live compensation to manual handling; an already-manual one keeps its escalation. */
function escalateComp(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  c: RequestCompRecord,
  escalation: RequestEscalation,
): void {
  endAbandonedCompAttempt(store, t, c);
  if (c.status === "manual") return;
  const now = store.nowMs();
  c.status = "manual";
  c.leaseOwner = null;
  c.manualAt ??= now;
  c.escalation = jsonClone(escalation);
  endRunningAttempt(
    t.compAttemptsLive,
    c.id,
    { status: "cancelled", cancelReason: "escalated" },
    now,
  );
  store.notify(
    MEMORY_CHANNELS.requestCompAbort(requestName),
    MEMORY_EVENTS.target(c.id),
  );
  store.notify(
    MEMORY_CHANNELS.requestCompSettlement(requestName),
    MEMORY_EVENTS.target(c.id),
  );
}

/** Apply `signals` to a live compensation in order; returns whether one settled it. */
function applyCompSignals(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  c: RequestCompRecord,
  signals: readonly CompSignal[],
): boolean {
  for (const signal of signals) {
    if (signal.kind === "escalate") {
      escalateComp(store, requestName, t, c, signal.escalation);
      continue;
    }
    skipComp(store, requestName, t, c, signal.result, signal.resultDefined);
    return true;
  }
  return false;
}

/** Apply stranded compensation inbox signals left behind by lost workers. */
export function applyStrandedCompSignals(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  now: number,
): void {
  for (const id of [...t.compInbox.keys()]) {
    const c = t.compLive.get(id);
    if (!c || compHeld(store, c)) continue;
    endRunningAttempt(
      t.compAttemptsLive,
      id,
      { status: "interrupted", interruption: "worker_lost" },
      now,
    );
    applyCompSignals(store, requestName, t, c, takeSignals(t.compInbox, id));
  }
}

export function createRequestCompOps(
  store: MemoryStore,
): Pick<StorageBackend<MemoryTransaction>, RequestCompOpName> {
  return {
    async fetchRequestCompensationRow(raw, requestName, lookup, fields) {
      await store.enter(raw);
      const t = tablesOf(store, requestName);
      const compId = resolveCompId(t, lookup);
      if (compId === undefined) return undefined;
      const c = t.compLive.get(compId) ?? t.compArchive.get(compId);
      if (!c) return undefined;
      return { id: c.id, row: projectRow(toRequestCompRow(requestName, c), fields) };
    },

    async findRequestCompensations(raw, requestName, query, parentFilter) {
      await store.enter(raw);
      const t = tablesOf(store, requestName);
      const rows = scopedComps(store, t, parentFilter).map((c) =>
        toRequestCompRow(requestName, c),
      );
      return queryRows(rows, query).map((row) => ({
        id: row.id as string,
        row: query.fields ? projectRow(row, query.fields) : {},
      }));
    },

    async countRequestCompensations(raw, requestName, where, parentFilter) {
      await store.enter(raw);
      const t = tablesOf(store, requestName);
      const rows = scopedComps(store, t, parentFilter).map((c) =>
        toRequestCompRow(requestName, c),
      );
      return countRows(rows, where);
    },

    async upsertRequestCompensation(input) {
      await store.enter();
      const t = tablesOf(store, input.requestName);
      const existingId = t.compIdByRequest.get(input.requestId);

      // Archive match on `id = compId OR request_id = requestId`, latest first.
      const archived = [input.compId, existingId]
        .map((id) => (id === undefined ? undefined : t.compArchive.get(id)))
        .filter((c): c is RequestCompRecord => c !== undefined)
        .sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))[0];
      if (archived) return toCompSnapshot(archived);

      let c = existingId === undefined ? undefined : t.compLive.get(existingId);
      if (!c) {
        if (t.compLive.has(input.compId)) {
          // Primary-key violation: this id already compensates another request.
          throw new Error(
            `Failed to upsert request compensation "${input.requestName}" (${input.requestId})`,
          );
        }
        const now = store.nowMs();
        c = {
          id: input.compId,
          seq: store.nextSeq("req:rows"),
          requestId: input.requestId,
          workflowId: input.workflowId,
          workflowDefinition: input.workflowDefinitionName,
          status: "pending",
          attemptCount: 0,
          leaseOwner: null,
          eligibleAt: now,
          payload: jsonClone(input.payload),
          forwardInfo: jsonClone(input.forwardInfo),
          result: undefined,
          resultDefined: false,
          createdAt: now,
          startedAt: null,
          completedAt: null,
          manualAt: null,
          skippedAt: null,
          escalation: null,
          finishedAt: null,
        };
        t.compLive.set(c.id, c);
        t.compIdByRequest.set(c.requestId, c.id);
        store.notify(MEMORY_CHANNELS.requestComp(input.requestName), undefined);
      }
      return toCompSnapshot(c);
    },

    async fetchRequestCompState(requestName, compId) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const c = t.compLive.get(compId) ?? t.compArchive.get(compId);
      return c ? toCompSnapshot(c) : null;
    },

    async claimEligibleRequestComps(requestName, workerId, limit, limits) {
      await store.enter();
      if (limit <= 0) return [];
      const t = tablesOf(store, requestName);
      const now = store.nowMs();
      applyStrandedCompSignals(store, requestName, t, now);
      const candidates = [...t.compLive.values()]
        .filter(
          (c) =>
            (c.status === "pending" && c.eligibleAt <= now) ||
            (c.status === "running" && !store.holds(c.leaseOwner)),
        )
        .sort(compClaimOrder)
        .slice(0, limit);

      const tasks: ClaimedRequestCompTask[] = [];
      for (const c of candidates) {
        // An attempt still running here was abandoned: its worker is gone.
        endRunningAttempt(
          t.compAttemptsLive,
          c.id,
          { status: "interrupted", interruption: "worker_lost" },
          now,
        );
        if (limitsReached(limits, c.attemptCount, c.createdAt, now)) {
          c.status = "manual";
          c.leaseOwner = null;
          c.manualAt ??= now;
          c.escalation = RETRY_LIMIT_ESCALATION;
          continue;
        }
        c.status = "running";
        c.attemptCount += 1;
        c.leaseOwner = workerId;
        c.startedAt ??= now;
        startAttempt(t.compAttemptsLive, c.id, {
          ...runningAttemptColumns(c.attemptCount, now),
          requestId: c.requestId,
          manual: false,
          finishedAt: null,
        });
        tasks.push({
          id: c.id,
          requestId: c.requestId,
          requestName,
          workflowId: c.workflowId,
          workflowDefinitionName: c.workflowDefinition,
          attemptNumber: c.attemptCount,
          payload: jsonClone(c.payload),
          forwardInfo: jsonClone(c.forwardInfo),
          createdAt: new Date(c.createdAt),
          elapsedMs: Math.max(0, now - c.createdAt),
        });
      }
      return tasks;
    },

    async completeRequestCompAttempt(
      requestName,
      compId,
      attemptNumber,
      result,
      resultDefined,
    ) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const c = t.compLive.get(compId);
      if (!c || c.status !== "running" || c.attemptCount !== attemptNumber) {
        return false;
      }
      const pending = takeSignals(t.compInbox, compId);
      if (pending.length > 0) {
        applyCompSignals(store, requestName, t, c, pending);
        return false;
      }
      archiveComp(t, c, store.nowMs(), "completed", result, resultDefined, {
        status: "succeeded",
      });
      wakeOwningWorkflow(store, c.workflowDefinition, c.workflowId);
      store.notify(
        MEMORY_CHANNELS.requestCompSettlement(requestName),
        MEMORY_EVENTS.target(compId),
      );
      return true;
    },

    async endRequestCompAttempt(input) {
      await store.enter();
      const t = tablesOf(store, input.requestName);
      const c = t.compLive.get(input.compId);
      if (!c || c.status !== "running" || c.attemptCount !== input.attemptNumber) {
        return false;
      }
      const pending = takeSignals(t.compInbox, input.compId);
      if (pending.length > 0) {
        applyCompSignals(store, input.requestName, t, c, pending);
        return false;
      }
      const now = store.nowMs();
      const manual = input.escalation !== null;
      c.status = manual ? "manual" : "pending";
      c.leaseOwner = null;
      c.eligibleAt =
        input.retryAfterSeconds !== null && input.retryAfterSeconds > 0
          ? now + input.retryAfterSeconds * MS_PER_SECOND
          : now;
      if (manual) {
        c.manualAt ??= now;
        c.escalation = jsonClone(input.escalation);
      }
      endAttemptOf(
        t.compAttemptsLive,
        c.id,
        input.attemptNumber,
        input.ending,
        manual,
        now,
      );
      if (c.status === "pending") {
        store.notifyAt(
          new Date(c.eligibleAt),
          MEMORY_CHANNELS.requestComp(input.requestName),
          undefined,
        );
      }
      return true;
    },

    async applyRequestCompInbox(requestName, compId, attemptNumber) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const c = t.compLive.get(compId);
      if (!c || c.status !== "running" || c.attemptCount !== attemptNumber) {
        return false;
      }
      const pending = takeSignals(t.compInbox, compId);
      if (pending.length === 0) return true;
      applyCompSignals(store, requestName, t, c, pending);
      return false;
    },

    async skipRequestComp(raw, requestName, lookup, result, resultDefined) {
      await store.enter(raw);
      const t = tablesOf(store, requestName);
      const compId = resolveCompId(t, lookup);
      if (compId === undefined) return { status: "not_found" };
      const c = t.compLive.get(compId);
      if (c) {
        if (compHeld(store, c)) {
          queueSignal(t.compInbox, compId, { kind: "skip", result, resultDefined });
          store.notify(
            MEMORY_CHANNELS.requestCompAbort(requestName),
            MEMORY_EVENTS.target(compId),
          );
          return { status: "signalled" };
        }
        if (
          !applyCompSignals(store, requestName, t, c, takeSignals(t.compInbox, compId))
        ) {
          skipComp(store, requestName, t, c, result, resultDefined);
          return { status: "skipped" };
        }
      }
      const archived = t.compArchive.get(compId);
      if (!archived) return { status: "not_found" };
      return {
        status: "already_terminal",
        current: archived.status as RequestCompensationTerminalStatus,
      };
    },

    async escalateRequestCompToManual(raw, requestName, lookup, escalation) {
      await store.enter(raw);
      const t = tablesOf(store, requestName);
      const compId = resolveCompId(t, lookup);
      if (compId === undefined) return { status: "not_found" };
      const c = t.compLive.get(compId);
      if (c) {
        if (compHeld(store, c)) {
          queueSignal(t.compInbox, compId, {
            kind: "escalate",
            escalation: operatorEscalation(escalation),
          });
          store.notify(
            MEMORY_CHANNELS.requestCompAbort(requestName),
            MEMORY_EVENTS.target(compId),
          );
          return { status: "signalled" };
        }
        if (
          !applyCompSignals(store, requestName, t, c, takeSignals(t.compInbox, compId))
        ) {
          escalateComp(store, requestName, t, c, operatorEscalation(escalation));
          return { status: "manual" };
        }
      }
      const archived = t.compArchive.get(compId);
      if (!archived) return { status: "not_found" };
      return {
        status: "already_terminal",
        current: archived.status as RequestCompensationTerminalStatus,
      };
    },

    subscribeRequestCompNotify(requestName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.requestComp(requestName),
        callback,
        undefined,
      );
    },

    subscribeRequestCompSettlement(requestName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.requestCompSettlement(requestName),
        callback,
        MEMORY_EVENTS.targetResync,
      );
    },

    subscribeRequestCompAbort(requestName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.requestCompAbort(requestName),
        callback,
        MEMORY_EVENTS.targetResync,
      );
    },
  };
}
