import { MS_PER_SECOND } from "../../internal/clock";
import {
  RETRY_LIMIT_ESCALATION,
  type BackendQuerySpec,
  type ClaimedRequestTask,
  type StorageBackend,
  type StorageSchemaCatalog,
} from "../../internal/storage-backend";
import type {
  Predicate,
  RequestCancellationReason,
  RequestEscalation,
} from "../../types";
import { runningAttemptColumns } from "./attempts";
import { earliestAfter } from "./messaging-shared";
import {
  applyStrandedCompSignals,
  createRequestCompOps,
} from "./request-compensations";
import {
  allRequestTables,
  allRequests,
  archiveRequest,
  attemptRows,
  dateOrNull,
  endAbandonedAttempt,
  endAttemptOf,
  endRunningAttempt,
  limitsReached,
  operatorEscalation,
  queueSignal,
  requestHeld,
  requestOrder,
  settledValue,
  startAttempt,
  tablesOf,
  takeSignals,
  toRequestRow,
  toRequestSnapshot,
  wakeOwningWorkflow,
  type AttemptRecord,
  type AttemptTable,
  type RequestRecord,
  type RequestSignal,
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

type RequestOpName =
  | "fetchRequestRow"
  | "findRequests"
  | "countRequests"
  | "fetchRequestCompensationRow"
  | "findRequestCompensations"
  | "countRequestCompensations"
  | "fetchRequestAttemptRow"
  | "findRequestAttempts"
  | "countRequestAttempts"
  | "upsertRequest"
  | "fetchRequestState"
  | "claimEligibleRequests"
  | "completeRequestAttempt"
  | "endRequestAttempt"
  | "applyRequestInbox"
  | "cancelRequest"
  | "resolveRequest"
  | "escalateRequestToManual"
  | "subscribeRequestNotify"
  | "subscribeRequestSettlement"
  | "subscribeRequestAbort"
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

// =============================================================================
// INBOXES
//
// A worker holding a request or compensation is the only one that changes
// it. An outsider's cancel, resolve, skip or escalation of a held row waits
// in the row's inbox until its holder applies it; one nobody holds is
// applied by the outsider, after anything a lost holder left behind.
// =============================================================================

/** Archive a live request as cancelled or resolved and tell its handler and waiters. */
function settleRequest(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  r: RequestRecord,
  outcome:
    | { readonly status: "resolved"; readonly response: unknown; readonly responseDefined: boolean }
    | { readonly status: "cancelled"; readonly reason: RequestCancellationReason },
): void {
  endAbandonedAttempt(store, t, r);
  archiveRequest(
    t,
    r,
    store.nowMs(),
    outcome,
    outcome.status === "resolved"
      ? { status: "cancelled", cancelReason: "resolved" }
      : { status: "cancelled", cancelReason: "request_cancelled" },
  );
  if (outcome.status === "resolved") {
    wakeOwningWorkflow(store, r.workflowDefinition, r.workflowId);
  }
  store.notify(MEMORY_CHANNELS.requestAbort(requestName), MEMORY_EVENTS.target(r.id));
  store.notify(MEMORY_CHANNELS.requestSettlement(requestName), MEMORY_EVENTS.target(r.id));
}

/** Hand a live request to manual handling; an already-manual one keeps its escalation. */
function escalateRequest(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  r: RequestRecord,
  escalation: RequestEscalation,
): void {
  endAbandonedAttempt(store, t, r);
  if (r.status === "manual") return;
  const now = store.nowMs();
  r.status = "manual";
  r.leaseOwner = null;
  r.manualAt ??= now;
  r.escalation = jsonClone(escalation);
  endRunningAttempt(t.attemptsLive, r.id, { status: "cancelled", cancelReason: "escalated" }, now);
  store.notify(MEMORY_CHANNELS.requestAbort(requestName), MEMORY_EVENTS.target(r.id));
  store.notify(MEMORY_CHANNELS.requestSettlement(requestName), MEMORY_EVENTS.target(r.id));
}

/** Apply `signals` to a live request in order; returns whether one settled it. */
function applyRequestSignals(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  r: RequestRecord,
  signals: readonly RequestSignal[],
): boolean {
  for (const signal of signals) {
    if (signal.kind === "escalate") {
      escalateRequest(store, requestName, t, r, signal.escalation);
      continue;
    }
    settleRequest(
      store,
      requestName,
      t,
      r,
      signal.kind === "cancel"
        ? { status: "cancelled", reason: signal.reason }
        : {
            status: "resolved",
            response: signal.response,
            responseDefined: signal.responseDefined,
          },
    );
    return true;
  }
  return false;
}

/**
 * Apply what lost holders left for requests and compensations no registered
 * worker holds, ending the attempts they abandoned first.
 */
function applyStrandedSignals(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  now: number,
): void {
  for (const id of [...t.inbox.keys()]) {
    const r = t.live.get(id);
    if (!r || requestHeld(store, r)) continue;
    endRunningAttempt(t.attemptsLive, id, { status: "interrupted", interruption: "worker_lost" }, now);
    applyRequestSignals(store, requestName, t, r, takeSignals(t.inbox, id));
  }
  applyStrandedCompSignals(store, requestName, t, now);
}

// =============================================================================
// BACKEND OPERATIONS
// =============================================================================

export function createRequestOps(
  store: MemoryStore,
): Pick<StorageBackend<MemoryTransaction>, RequestOpName> {
  store.links.cancelRequestsOwnedBy = (workflowId) => {
    for (const [requestName, t] of allRequestTables(store)) {
      for (const r of [...t.live.values()]) {
        if (r.workflowId !== workflowId) continue;
        if (requestHeld(store, r)) {
          queueSignal(t.inbox, r.id, { kind: "cancel", reason: "workflow_ended" });
          store.notify(MEMORY_CHANNELS.requestAbort(requestName), MEMORY_EVENTS.target(r.id));
          continue;
        }
        if (applyRequestSignals(store, requestName, t, r, takeSignals(t.inbox, r.id))) {
          continue;
        }
        settleRequest(store, requestName, t, r, {
          status: "cancelled",
          reason: "workflow_ended",
        });
      }
    }
  };

  return {
    ...createRequestCompOps(store),

    // --- Operator reads: requests -------------------------------------------

    async fetchRequestRow(raw, requestName, requestId, fields) {
      await store.enter(raw);
      const t = tablesOf(store, requestName);
      const r = t.live.get(requestId) ?? t.archive.get(requestId);
      return r ? projectRow(toRequestRow(requestName, r), fields) : undefined;
    },

    async findRequests(raw, requestName, query: BackendQuerySpec) {
      await store.enter(raw);
      const rows = allRequests(tablesOf(store, requestName)).map((r) =>
        toRequestRow(requestName, r),
      );
      return queryRows(rows, query).map((row) => ({
        id: row.id as string,
        row: query.fields ? projectRow(row, query.fields) : {},
      }));
    },

    async countRequests(raw, requestName, where?: Predicate | true) {
      await store.enter(raw);
      const rows = allRequests(tablesOf(store, requestName)).map((r) =>
        toRequestRow(requestName, r),
      );
      return countRows(rows, where);
    },

    // --- Operator reads: attempts -------------------------------------------

    async fetchRequestAttemptRow(raw, requestName, owner, attemptNumber, fields) {
      await store.enter(raw);
      const row = attemptRows(tablesOf(store, requestName), owner).find(
        (v) => v.attemptNumber === attemptNumber,
      );
      return row ? projectRow(row, fields) : undefined;
    },

    async findRequestAttempts(raw, requestName, owner, query) {
      await store.enter(raw);
      // Predicates and sorts address the raw columns, not the mapped attempt.
      const views = attemptRows(tablesOf(store, requestName), owner);
      return queryRows(views, query).map((view) => ({
        id: view.attemptNumber,
        row: query.fields ? projectRow(view, query.fields) : {},
      }));
    },

    async countRequestAttempts(raw, requestName, owner, where) {
      await store.enter(raw);
      return countRows(attemptRows(tablesOf(store, requestName), owner), where);
    },

    // --- Requests runtime & operator actions --------------------------------

    async upsertRequest(input) {
      await store.enter();
      const t = tablesOf(store, input.requestName);
      const archived = t.archive.get(input.requestId);
      if (archived) return toRequestSnapshot(archived);

      let r = t.live.get(input.requestId);
      if (!r) {
        const now = store.nowMs();
        r = {
          id: input.requestId,
          seq: store.nextSeq("req:rows"),
          workflowId: input.workflowId,
          workflowDefinition: input.workflowDefinitionName,
          status: "pending",
          priority: input.priority,
          attemptCount: 0,
          leaseOwner: null,
          eligibleAt: now,
          payload: jsonClone(input.payload),
          response: undefined,
          responseDefined: false,
          cancelledReason: null,
          createdAt: now,
          claimedAt: null,
          resolvedAt: null,
          manualAt: null,
          cancelledAt: null,
          deadlineAt: input.deadlineAt ? input.deadlineAt.getTime() : null,
          escalation: null,
          finishedAt: null,
        };
        t.live.set(r.id, r);
        store.notify(MEMORY_CHANNELS.request(input.requestName), undefined);
      }
      return toRequestSnapshot(r);
    },

    async fetchRequestState(requestName, requestId) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const r = t.live.get(requestId) ?? t.archive.get(requestId);
      return r ? toRequestSnapshot(r) : null;
    },

    async claimEligibleRequests(requestName, workerId, limit, limits) {
      await store.enter();
      if (limit <= 0) return [];
      const t = tablesOf(store, requestName);
      const now = store.nowMs();
      applyStrandedSignals(store, requestName, t, now);
      const candidates = [...t.live.values()]
        .filter(
          (r) =>
            ((r.status === "pending" && r.eligibleAt <= now) ||
              (r.status === "claimed" &&
                !store.holds(r.leaseOwner))) &&
            (r.deadlineAt === null || r.deadlineAt > now),
        )
        .sort(requestOrder)
        .slice(0, limit);

      const tasks: ClaimedRequestTask[] = [];
      for (const r of candidates) {
        // An attempt still running here was abandoned: its worker is gone.
        endRunningAttempt(
          t.attemptsLive,
          r.id,
          { status: "interrupted", interruption: "worker_lost" },
          now,
        );
        if (limitsReached(limits, r.attemptCount, r.createdAt, now)) {
          r.status = "manual";
          r.leaseOwner = null;
          r.manualAt ??= now;
          r.escalation = RETRY_LIMIT_ESCALATION;
          continue;
        }
        r.status = "claimed";
        r.attemptCount += 1;
        r.leaseOwner = workerId;
        r.claimedAt ??= now;
        // Write-ahead attempt start, before the task reaches the worker.
        startAttempt(t.attemptsLive, r.id, {
          ...runningAttemptColumns(r.attemptCount, now),
          requestId: r.id,
          manual: false,
          finishedAt: null,
        });
        tasks.push({
          id: r.id,
          requestName,
          workflowId: r.workflowId,
          workflowDefinitionName: r.workflowDefinition,
          attemptNumber: r.attemptCount,
          payload: jsonClone(r.payload),
          createdAt: new Date(r.createdAt),
          elapsedMs: Math.max(0, now - r.createdAt),
          deadlineAt: dateOrNull(r.deadlineAt),
        });
      }
      return tasks;
    },

    async completeRequestAttempt(
      requestName,
      requestId,
      attemptNumber,
      response,
      responseDefined,
    ) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const r = t.live.get(requestId);
      if (!r || r.status !== "claimed" || r.attemptCount !== attemptNumber) {
        return false;
      }
      const pending = takeSignals(t.inbox, requestId);
      if (pending.length > 0) {
        applyRequestSignals(store, requestName, t, r, pending);
        return false;
      }
      archiveRequest(
        t,
        r,
        store.nowMs(),
        { status: "resolved", response, responseDefined },
        { status: "succeeded" },
      );
      wakeOwningWorkflow(store, r.workflowDefinition, r.workflowId);
      store.notify(
        MEMORY_CHANNELS.requestSettlement(requestName),
        MEMORY_EVENTS.target(requestId),
      );
      return true;
    },

    async endRequestAttempt(input) {
      await store.enter();
      const t = tablesOf(store, input.requestName);
      const r = t.live.get(input.requestId);
      if (!r || r.status !== "claimed" || r.attemptCount !== input.attemptNumber) {
        return false;
      }
      const pending = takeSignals(t.inbox, input.requestId);
      if (pending.length > 0) {
        applyRequestSignals(store, input.requestName, t, r, pending);
        return false;
      }
      const now = store.nowMs();
      const manual = input.escalation !== null;
      r.status = manual ? "manual" : "pending";
      r.leaseOwner = null;
      r.eligibleAt =
        input.retryAfterSeconds !== null && input.retryAfterSeconds > 0
          ? now + input.retryAfterSeconds * MS_PER_SECOND
          : now;
      if (manual) {
        r.manualAt ??= now;
        r.escalation = jsonClone(input.escalation);
      }
      endAttemptOf(t.attemptsLive, r.id, input.attemptNumber, input.ending, manual, now);
      if (r.status === "pending") {
        store.notifyAt(
          new Date(r.eligibleAt),
          MEMORY_CHANNELS.request(input.requestName),
          undefined,
        );
      }
      return true;
    },

    async applyRequestInbox(requestName, requestId, attemptNumber) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const r = t.live.get(requestId);
      if (!r || r.status !== "claimed" || r.attemptCount !== attemptNumber) {
        return false;
      }
      const pending = takeSignals(t.inbox, requestId);
      if (pending.length === 0) return true;
      applyRequestSignals(store, requestName, t, r, pending);
      return false;
    },

    async cancelRequest(requestName, requestId, reason) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const r = t.live.get(requestId);
      if (r) {
        if (requestHeld(store, r)) {
          queueSignal(t.inbox, requestId, { kind: "cancel", reason });
          store.notify(
            MEMORY_CHANNELS.requestAbort(requestName),
            MEMORY_EVENTS.target(requestId),
          );
          return { status: "signalled" };
        }
        if (!applyRequestSignals(store, requestName, t, r, takeSignals(t.inbox, requestId))) {
          settleRequest(store, requestName, t, r, { status: "cancelled", reason });
          return { status: "cancelled", attemptCount: r.attemptCount };
        }
      }
      const archived = t.archive.get(requestId);
      if (!archived) return { status: "not_found" };
      if (archived.status === "resolved") {
        return {
          status: "already_resolved",
          response: settledValue(archived.response, archived.responseDefined),
          responseDefined: archived.responseDefined,
          attemptCount: archived.attemptCount,
        };
      }
      return { status: "already_cancelled", attemptCount: archived.attemptCount };
    },

    async resolveRequest(raw, requestName, requestId, response, responseDefined) {
      await store.enter(raw);
      const t = tablesOf(store, requestName);
      const r = t.live.get(requestId);
      if (r) {
        if (requestHeld(store, r)) {
          queueSignal(t.inbox, requestId, { kind: "resolve", response, responseDefined });
          store.notify(
            MEMORY_CHANNELS.requestAbort(requestName),
            MEMORY_EVENTS.target(requestId),
          );
          return { status: "signalled" };
        }
        if (!applyRequestSignals(store, requestName, t, r, takeSignals(t.inbox, requestId))) {
          settleRequest(store, requestName, t, r, {
            status: "resolved",
            response,
            responseDefined,
          });
          return { status: "resolved" };
        }
      }
      const archived = t.archive.get(requestId);
      if (!archived) return { status: "not_found" };
      return {
        status: "already_terminal",
        current: archived.status as "resolved" | "cancelled",
      };
    },

    async escalateRequestToManual(raw, requestName, requestId, escalation) {
      await store.enter(raw);
      const t = tablesOf(store, requestName);
      const r = t.live.get(requestId);
      if (r) {
        if (requestHeld(store, r)) {
          queueSignal(t.inbox, requestId, {
            kind: "escalate",
            escalation: operatorEscalation(escalation),
          });
          store.notify(
            MEMORY_CHANNELS.requestAbort(requestName),
            MEMORY_EVENTS.target(requestId),
          );
          return { status: "signalled" };
        }
        if (!applyRequestSignals(store, requestName, t, r, takeSignals(t.inbox, requestId))) {
          escalateRequest(store, requestName, t, r, operatorEscalation(escalation));
          return { status: "manual" };
        }
      }
      const archived = t.archive.get(requestId);
      if (!archived) return { status: "not_found" };
      return {
        status: "already_terminal",
        current: archived.status as "resolved" | "cancelled",
      };
    },

    subscribeRequestNotify(requestName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.request(requestName),
        callback,
        undefined,
      );
    },

    subscribeRequestSettlement(requestName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.requestSettlement(requestName),
        callback,
        MEMORY_EVENTS.targetResync,
      );
    },

    subscribeRequestAbort(requestName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.requestAbort(requestName),
        callback,
        MEMORY_EVENTS.targetResync,
      );
    },
  };
}

// =============================================================================
// RETENTION SWEEP
// =============================================================================

/**
 * Delete archived request rows (requests, compensations, and their attempts)
 * whose `finishedAt` is older than the request's numeric `retention` seconds;
 * at most `batchSize` rows per table. Returns the number of rows deleted.
 */
export function sweepExpiredRequestRows(
  store: MemoryStore,
  catalog: StorageSchemaCatalog,
  batchSize: number,
): number {
  let totalDeleted = 0;
  const now = store.nowMs();

  for (const req of catalog.requestsByName.values()) {
    const retention = req.retention;
    if (typeof retention !== "number" || retention <= 0) continue;
    const cutoff = now - retention * MS_PER_SECOND;
    const expired = (row: { finishedAt: number | null }): boolean =>
      row.finishedAt !== null && row.finishedAt < cutoff;
    const t = tablesOf(store, req.name);

    const sweepRows = <TRow extends { finishedAt: number | null }>(
      table: Map<string, TRow>,
      onDelete?: (row: TRow) => void,
    ): void => {
      let budget = batchSize;
      for (const [id, row] of table) {
        if (budget <= 0) break;
        if (!expired(row)) continue;
        table.delete(id);
        onDelete?.(row);
        budget--;
        totalDeleted++;
      }
    };

    const sweepAttempts = (table: AttemptTable): void => {
      let budget = batchSize;
      for (const [ownerId, list] of table) {
        if (budget <= 0) break;
        const kept: AttemptRecord[] = [];
        for (const attempt of list) {
          if (budget > 0 && expired(attempt)) {
            budget--;
            totalDeleted++;
          } else {
            kept.push(attempt);
          }
        }
        if (kept.length === 0) table.delete(ownerId);
        else if (kept.length !== list.length) table.set(ownerId, kept);
      }
    };

    sweepRows(t.archive);
    sweepAttempts(t.attemptsArchive);
    sweepRows(t.compArchive, (c) => {
      if (t.compIdByRequest.get(c.requestId) === c.id) {
        t.compIdByRequest.delete(c.requestId);
      }
    });
    sweepAttempts(t.compAttemptsArchive);
  }

  return totalDeleted;
}

/**
 * When a request or request compensation of `requestName` next becomes
 * claimable (its retry is due), after now.
 */
export function nextRequestDueAt(store: MemoryStore, requestName: string): Date | null {
  const now = store.nowMs();
  const t = tablesOf(store, requestName);
  const times: (number | null)[] = [];
  for (const r of t.live.values()) {
    if (r.status === "pending") times.push(r.eligibleAt);
  }
  for (const c of t.compLive.values()) {
    if (c.status === "pending") times.push(c.eligibleAt);
  }
  return earliestAfter(now, times);
}
