import {
  RETRY_LIMIT_ESCALATION,
  type AttemptLimits,
  type BackendQuerySpec,
  type ClaimedRequestCompTask,
  type ClaimedRequestTask,
  type RequestCompStateSnapshot,
  type RequestManualEscalationRecord,
  type RequestStateSnapshot,
  type StorageBackend,
  type StorageSchemaCatalog,
} from "../../internal/storage-backend";
import type {
  Predicate,
  RequestCancellationReason,
  RequestCompensationInstanceId,
  RequestCompensationRow,
  RequestCompensationStatus,
  RequestCompensationTerminalStatus,
  RequestEscalation,
  RequestHandlerAttempt,
  RequestId,
  RequestRow,
  RequestStatus,
} from "../../types";
import {
  attemptRowBase,
  endStoredAttempt,
  runningAttemptColumns,
  type StoredAttemptColumns,
  type StoredAttemptEnding,
} from "./attempts";
import { earliestAfter } from "./messaging-shared";
import {
  MEMORY_CHANNELS,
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
  | "renewRequestClaim"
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
  | "renewRequestCompClaim"
  | "endRequestCompAttempt"
  | "applyRequestCompInbox"
  | "skipRequestComp"
  | "escalateRequestCompToManual"
  | "subscribeRequestCompNotify"
  | "subscribeRequestCompSettlement"
  | "subscribeRequestCompAbort";

// =============================================================================
// TABLES
//
// Rows mirror the SQL columns of `ddl.ts`. Timestamps are epoch milliseconds;
// JSONB columns hold `undefined` for SQL NULL. A row lives in exactly one of
// the live/archive maps; `finishedAt` is set when it moves to the archive.
// =============================================================================

interface RequestRecord {
  id: string;
  /** Insertion order; breaks `createdAt` ties (PG timestamps are microsecond-precise). */
  seq: number;
  workflowId: string | null;
  workflowDefinition: string | null;
  status: RequestStatus;
  priority: number;
  attemptCount: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  eligibleAt: number;
  payload: unknown;
  response: unknown;
  responseDefined: boolean;
  cancelledReason: RequestCancellationReason | null;
  createdAt: number;
  claimedAt: number | null;
  resolvedAt: number | null;
  manualAt: number | null;
  cancelledAt: number | null;
  deadlineAt: number | null;
  escalation: RequestEscalation | null;
  finishedAt: number | null;
}

interface RequestCompRecord {
  id: string;
  seq: number;
  requestId: string;
  workflowId: string | null;
  workflowDefinition: string | null;
  status: RequestCompensationStatus;
  attemptCount: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  eligibleAt: number;
  payload: unknown;
  forwardInfo: ClaimedRequestCompTask["forwardInfo"];
  result: unknown;
  resultDefined: boolean;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  manualAt: number | null;
  skippedAt: number | null;
  escalation: RequestEscalation | null;
  finishedAt: number | null;
}

/** Row of the request attempts and request-compensation attempts tables. */
interface AttemptRecord extends StoredAttemptColumns {
  requestId: string;
  manual: boolean;
  finishedAt: number | null;
}

/** Attempts grouped by owner id (request id, or compensation id). */
type AttemptTable = Map<string, AttemptRecord[]>;

/** What an outsider left for the worker holding a request. */
type RequestSignal =
  | { readonly kind: "cancel"; readonly reason: RequestCancellationReason }
  | { readonly kind: "resolve"; readonly response: unknown; readonly responseDefined: boolean }
  | { readonly kind: "escalate"; readonly escalation: RequestEscalation };

/** What an outsider left for the worker holding a request compensation. */
type CompSignal =
  | { readonly kind: "skip"; readonly result: unknown; readonly resultDefined: boolean }
  | { readonly kind: "escalate"; readonly escalation: RequestEscalation };

interface RequestTables {
  live: Map<string, RequestRecord>;
  archive: Map<string, RequestRecord>;
  attemptsLive: AttemptTable;
  attemptsArchive: AttemptTable;
  compLive: Map<string, RequestCompRecord>;
  compArchive: Map<string, RequestCompRecord>;
  /** `request_id` index over `compLive` and `compArchive`. */
  compIdByRequest: Map<string, string>;
  compAttemptsLive: AttemptTable;
  compAttemptsArchive: AttemptTable;
  /** Signals for held requests, by request id, in arrival order. */
  inbox: Map<string, RequestSignal[]>;
  /** Signals for held compensations, by compensation id, in arrival order. */
  compInbox: Map<string, CompSignal[]>;
}

type CompLookup = { readonly compId?: string; readonly requestId?: string };
type AttemptOwner = {
  readonly requestId?: string;
  readonly compId?: string;
  readonly compByRequestId?: string;
};
type CompParentFilter = {
  readonly workflowDefinitionName: string;
  readonly workflowId?: string;
  readonly idempotencyKey?: string;
};

function allRequestTables(store: MemoryStore): Map<string, RequestTables> {
  return store.state("req:tables", () => new Map<string, RequestTables>())();
}

function tablesOf(store: MemoryStore, requestName: string): RequestTables {
  const all = allRequestTables(store);
  let t = all.get(requestName);
  if (!t) {
    t = {
      live: new Map(),
      archive: new Map(),
      attemptsLive: new Map(),
      attemptsArchive: new Map(),
      compLive: new Map(),
      compArchive: new Map(),
      compIdByRequest: new Map(),
      compAttemptsLive: new Map(),
      compAttemptsArchive: new Map(),
      inbox: new Map(),
      compInbox: new Map(),
    };
    all.set(requestName, t);
  }
  return t;
}

// =============================================================================
// ROW MAPPING
// =============================================================================

function dateOrNull(ms: number | null): Date | null {
  return ms === null ? null : new Date(ms);
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `priority DESC, created_at ASC, id ASC` */
function requestOrder(a: RequestRecord, b: RequestRecord): number {
  return (
    b.priority - a.priority ||
    a.createdAt - b.createdAt ||
    a.seq - b.seq ||
    compareIds(a.id, b.id)
  );
}

/** `created_at ASC, id ASC` */
function compClaimOrder(a: RequestCompRecord, b: RequestCompRecord): number {
  return a.createdAt - b.createdAt || a.seq - b.seq || compareIds(a.id, b.id);
}

/** `created_at DESC, id ASC` */
function compFindOrder(a: RequestCompRecord, b: RequestCompRecord): number {
  return b.createdAt - a.createdAt || b.seq - a.seq || compareIds(a.id, b.id);
}

/** A settled value reads as `null` unless it was explicitly recorded as defined. */
function settledValue(value: unknown, defined: boolean): unknown {
  return defined ? jsonClone(value) : null;
}

function toRequestRow(requestName: string, r: RequestRecord): RequestRow {
  return {
    id: r.id as RequestId,
    requestName,
    status: r.status,
    priority: r.priority,
    payload: jsonClone(r.payload),
    response: settledValue(r.response, r.responseDefined),
    cancelledReason: r.cancelledReason,
    createdAt: new Date(r.createdAt),
    claimedAt: dateOrNull(r.claimedAt),
    resolvedAt: dateOrNull(r.resolvedAt),
    manualAt: dateOrNull(r.manualAt),
    cancelledAt: dateOrNull(r.cancelledAt),
    deadlineAt: dateOrNull(r.deadlineAt),
    escalation: jsonClone(r.escalation),
  };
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

function toAttemptRow(a: AttemptRecord): RequestHandlerAttempt {
  // The shape of `error.details` depends on the request's declared errors.
  return {
    ...attemptRowBase(a),
    manual: a.manual,
    cancelReason: a.cancelReason,
  } as RequestHandlerAttempt;
}

function toRequestSnapshot(r: RequestRecord): RequestStateSnapshot {
  return {
    id: r.id,
    status: r.status,
    attemptCount: r.attemptCount,
    response: settledValue(r.response, r.responseDefined),
    responseDefined: r.responseDefined,
    cancelledReason: r.cancelledReason,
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

// =============================================================================
// TABLE HELPERS
// =============================================================================

function allRequests(t: RequestTables): RequestRecord[] {
  return [...t.live.values(), ...t.archive.values()].sort(requestOrder);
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

/** Live then archived attempts of one owner, as attempt rows. */
function attemptRows(t: RequestTables, owner: AttemptOwner): RequestHandlerAttempt[] {
  let records: AttemptRecord[];
  if (owner.requestId !== undefined) {
    records = [
      ...(t.attemptsLive.get(owner.requestId) ?? []),
      ...(t.attemptsArchive.get(owner.requestId) ?? []),
    ];
  } else if (owner.compId !== undefined) {
    records = [
      ...(t.compAttemptsLive.get(owner.compId) ?? []),
      ...(t.compAttemptsArchive.get(owner.compId) ?? []),
    ];
  } else {
    const requestId = owner.compByRequestId ?? "";
    records = [];
    for (const table of [t.compAttemptsLive, t.compAttemptsArchive]) {
      for (const list of table.values()) {
        // All attempts of one compensation share its request id.
        if (list[0]?.requestId === requestId) records.push(...list);
      }
    }
  }
  return records
    .map(toAttemptRow)
    .sort((a, b) => a.attemptNumber - b.attemptNumber);
}

function startAttempt(
  table: AttemptTable,
  ownerId: string,
  attempt: AttemptRecord,
): void {
  const list = table.get(ownerId);
  if (list) list.push(attempt);
  else table.set(ownerId, [attempt]);
}

/** End the running attempt of `ownerId`, if it has one. */
function endRunningAttempt(
  table: AttemptTable,
  ownerId: string,
  ending: StoredAttemptEnding,
  now: number,
): void {
  for (const attempt of table.get(ownerId) ?? []) {
    if (attempt.status === "running") endStoredAttempt(attempt, ending, now);
  }
}

/**
 * Whether work with `attemptCount` attempts behind it, created at
 * `createdAt`, already reached the claiming worker's limits.
 */
function limitsReached(
  limits: AttemptLimits,
  attemptCount: number,
  createdAt: number,
  now: number,
): boolean {
  return (
    (limits.maxAttempts !== null && attemptCount >= limits.maxAttempts) ||
    (limits.totalTimeoutSeconds !== null &&
      attemptCount >= 1 &&
      now - createdAt >= limits.totalTimeoutSeconds * 1000)
  );
}

/** End attempt `attemptNumber` of `ownerId`, if it is still running. */
function endAttemptOf(
  table: AttemptTable,
  ownerId: string,
  attemptNumber: number,
  ending: StoredAttemptEnding,
  manual: boolean,
  now: number,
): void {
  for (const attempt of table.get(ownerId) ?? []) {
    if (attempt.attemptNumber !== attemptNumber || attempt.status !== "running") {
      continue;
    }
    endStoredAttempt(attempt, ending, now);
    attempt.manual = manual;
  }
}

/** The escalation an operator's move to manual records. */
function operatorEscalation(
  escalation: RequestManualEscalationRecord,
): RequestEscalation {
  return {
    source: "operator",
    code: escalation.code,
    type: escalation.errorType,
    message: escalation.message,
    details: jsonClone(escalation.details),
  };
}

function archiveAttempts(
  live: AttemptTable,
  archive: AttemptTable,
  ownerId: string,
  finishedAt: number,
): void {
  const moved = live.get(ownerId);
  if (!moved) return;
  live.delete(ownerId);
  for (const attempt of moved) attempt.finishedAt = finishedAt;
  const archived = archive.get(ownerId);
  if (archived) archived.push(...moved);
  else archive.set(ownerId, moved);
}

/** Move a live request and its attempts to the archive with a terminal status. */
function archiveRequest(
  t: RequestTables,
  r: RequestRecord,
  finishedAt: number,
  outcome:
    | { readonly status: "resolved"; readonly response: unknown; readonly responseDefined: boolean }
    | { readonly status: "cancelled"; readonly reason: RequestCancellationReason },
  runningAttempt: StoredAttemptEnding,
): void {
  endRunningAttempt(t.attemptsLive, r.id, runningAttempt, finishedAt);
  t.live.delete(r.id);
  t.inbox.delete(r.id);
  r.finishedAt = finishedAt;
  r.leaseOwner = null;
  r.leaseExpiresAt = null;
  r.status = outcome.status;
  if (outcome.status === "resolved") {
    r.response = jsonClone(outcome.response);
    r.responseDefined = outcome.responseDefined;
    r.cancelledReason = null;
    r.resolvedAt = finishedAt;
    r.cancelledAt = null;
  } else {
    r.response = undefined;
    r.responseDefined = false;
    r.cancelledReason = outcome.reason;
    r.resolvedAt = null;
    r.cancelledAt = finishedAt;
  }
  t.archive.set(r.id, r);
  archiveAttempts(t.attemptsLive, t.attemptsArchive, r.id, finishedAt);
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
  c.leaseExpiresAt = null;
  c.status = status;
  c.result = jsonClone(result);
  c.resultDefined = resultDefined;
  c.completedAt = status === "completed" ? finishedAt : null;
  c.skippedAt = status === "skipped" ? finishedAt : null;
  t.compArchive.set(c.id, c);
  archiveAttempts(t.compAttemptsLive, t.compAttemptsArchive, c.id, finishedAt);
}

function wakeOwningWorkflow(
  store: MemoryStore,
  workflowDefinition: string | null,
  workflowId: string | null,
): void {
  if (!workflowDefinition || !workflowId) return;
  store.link("wakeWorkflow")(
    workflowDefinition,
    workflowId,
    `req:${workflowDefinition}:${workflowId}`,
  );
}

// =============================================================================
// INBOXES
//
// A worker holding a request or compensation is the only one that changes
// it. An outsider's cancel, resolve, skip or escalation of a held row waits
// in the row's inbox until its holder applies it; one nobody holds is
// applied by the outsider, after anything a lost holder left behind.
// =============================================================================

function requestHeld(r: RequestRecord, now: number): boolean {
  return r.status === "claimed" && r.leaseExpiresAt !== null && r.leaseExpiresAt > now;
}

function compHeld(c: RequestCompRecord, now: number): boolean {
  return c.status === "running" && c.leaseExpiresAt !== null && c.leaseExpiresAt > now;
}

/** Leave `signal` for the holder of `id`, unless one of its kind already waits. */
function queueSignal<T extends { readonly kind: string }>(
  inbox: Map<string, T[]>,
  id: string,
  signal: T,
): void {
  const list = inbox.get(id) ?? [];
  if (!list.some((queued) => queued.kind === signal.kind)) list.push(jsonClone(signal));
  inbox.set(id, list);
}

function takeSignals<T>(inbox: Map<string, T[]>, id: string): T[] {
  const list = inbox.get(id) ?? [];
  inbox.delete(id);
  return list;
}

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
  store.notify(MEMORY_CHANNELS.requestAbort(requestName), r.id);
  store.notify(MEMORY_CHANNELS.requestSettlement(requestName), r.id);
}

/** Hand a live request to manual handling; an already-manual one keeps its escalation. */
function escalateRequest(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  r: RequestRecord,
  escalation: RequestEscalation,
): void {
  if (r.status === "manual") return;
  const now = store.nowMs();
  r.status = "manual";
  r.leaseOwner = null;
  r.leaseExpiresAt = null;
  r.manualAt ??= now;
  r.escalation = jsonClone(escalation);
  endRunningAttempt(t.attemptsLive, r.id, { status: "cancelled", cancelReason: "escalated" }, now);
  store.notify(MEMORY_CHANNELS.requestAbort(requestName), r.id);
  store.notify(MEMORY_CHANNELS.requestSettlement(requestName), r.id);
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

/** Archive a live compensation as skipped and tell its handler and waiters. */
function skipComp(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  c: RequestCompRecord,
  result: unknown,
  resultDefined: boolean,
): void {
  archiveComp(t, c, store.nowMs(), "skipped", result, resultDefined, {
    status: "cancelled",
    cancelReason: "skipped",
  });
  wakeOwningWorkflow(store, c.workflowDefinition, c.workflowId);
  store.notify(MEMORY_CHANNELS.requestCompAbort(requestName), c.id);
  store.notify(MEMORY_CHANNELS.requestCompSettlement(requestName), c.id);
}

/** Hand a live compensation to manual handling; an already-manual one keeps its escalation. */
function escalateComp(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  c: RequestCompRecord,
  escalation: RequestEscalation,
): void {
  if (c.status === "manual") return;
  const now = store.nowMs();
  c.status = "manual";
  c.leaseOwner = null;
  c.leaseExpiresAt = null;
  c.manualAt ??= now;
  c.escalation = jsonClone(escalation);
  endRunningAttempt(t.compAttemptsLive, c.id, { status: "cancelled", cancelReason: "escalated" }, now);
  store.notify(MEMORY_CHANNELS.requestCompAbort(requestName), c.id);
  store.notify(MEMORY_CHANNELS.requestCompSettlement(requestName), c.id);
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

/**
 * Apply what lost holders left for requests and compensations whose lease ran
 * out, ending the attempts they abandoned first.
 */
function applyStrandedSignals(
  store: MemoryStore,
  requestName: string,
  t: RequestTables,
  now: number,
): void {
  for (const id of [...t.inbox.keys()]) {
    const r = t.live.get(id);
    if (!r || requestHeld(r, now)) continue;
    endRunningAttempt(t.attemptsLive, id, { status: "interrupted", interruption: "lease_expired" }, now);
    applyRequestSignals(store, requestName, t, r, takeSignals(t.inbox, id));
  }
  for (const id of [...t.compInbox.keys()]) {
    const c = t.compLive.get(id);
    if (!c || compHeld(c, now)) continue;
    endRunningAttempt(t.compAttemptsLive, id, { status: "interrupted", interruption: "lease_expired" }, now);
    applyCompSignals(store, requestName, t, c, takeSignals(t.compInbox, id));
  }
}

// =============================================================================
// BACKEND OPERATIONS
// =============================================================================

export function createRequestOps(
  store: MemoryStore,
): Pick<StorageBackend<MemoryTransaction>, RequestOpName> {
  store.links.cancelRequestsOwnedBy = (workflowId, finishedAt) => {
    for (const [requestName, t] of allRequestTables(store)) {
      for (const r of [...t.live.values()]) {
        if (r.workflowId !== workflowId) continue;
        if (requestHeld(r, finishedAt.getTime())) {
          queueSignal(t.inbox, r.id, { kind: "cancel", reason: "workflow_ended" });
          store.notify(MEMORY_CHANNELS.requestAbort(requestName), r.id);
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

    // --- Operator reads: request compensations ------------------------------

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
          leaseExpiresAt: null,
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
        store.notify(MEMORY_CHANNELS.request(input.requestName), r.id);
      }
      return toRequestSnapshot(r);
    },

    async fetchRequestState(requestName, requestId) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const r = t.live.get(requestId) ?? t.archive.get(requestId);
      return r ? toRequestSnapshot(r) : null;
    },

    async claimEligibleRequests(requestName, workerId, leaseSeconds, limit, limits) {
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
                r.leaseExpiresAt !== null &&
                r.leaseExpiresAt <= now)) &&
            (r.deadlineAt === null || r.deadlineAt > now),
        )
        .sort(requestOrder)
        .slice(0, limit);

      const tasks: ClaimedRequestTask[] = [];
      for (const r of candidates) {
        // An attempt still running here was abandoned: its lease ran out.
        endRunningAttempt(
          t.attemptsLive,
          r.id,
          { status: "interrupted", interruption: "lease_expired" },
          now,
        );
        if (limitsReached(limits, r.attemptCount, r.createdAt, now)) {
          r.status = "manual";
          r.leaseOwner = null;
          r.leaseExpiresAt = null;
          r.manualAt ??= now;
          r.escalation = RETRY_LIMIT_ESCALATION;
          continue;
        }
        r.status = "claimed";
        r.attemptCount += 1;
        r.leaseOwner = workerId;
        r.leaseExpiresAt = now + leaseSeconds * 1000;
        r.claimedAt ??= now;
        // Write-ahead attempt start, before the task reaches the worker.
        startAttempt(t.attemptsLive, r.id, {
          ...runningAttemptColumns(r.attemptCount, now),
          requestId: r.id,
          manual: false,
          finishedAt: null,
        });
        // The stale claim becomes reclaimable once the lease expires.
        store.notifyAt(
          new Date(r.leaseExpiresAt),
          MEMORY_CHANNELS.request(requestName),
          r.id,
        );
        tasks.push({
          id: r.id,
          requestName,
          workflowId: r.workflowId,
          workflowDefinitionName: r.workflowDefinition,
          attemptNumber: r.attemptCount,
          payload: jsonClone(r.payload),
          createdAt: new Date(r.createdAt),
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
      store.notify(MEMORY_CHANNELS.requestSettlement(requestName), requestId);
      return true;
    },

    async renewRequestClaim(requestName, requestId, attemptNumber, leaseSeconds) {
      await store.enter();
      const r = tablesOf(store, requestName).live.get(requestId);
      if (!r || r.status !== "claimed" || r.attemptCount !== attemptNumber) {
        return false;
      }
      r.leaseExpiresAt = store.nowMs() + leaseSeconds * 1000;
      store.notifyAt(
        new Date(r.leaseExpiresAt),
        MEMORY_CHANNELS.request(requestName),
        r.id,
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
      r.leaseExpiresAt = null;
      r.eligibleAt = input.nextEligibleAt ? input.nextEligibleAt.getTime() : now;
      if (manual) {
        r.manualAt ??= now;
        r.escalation = jsonClone(input.escalation);
      }
      endAttemptOf(t.attemptsLive, r.id, input.attemptNumber, input.ending, manual, now);
      if (r.status === "pending") {
        store.notifyAt(
          new Date(r.eligibleAt),
          MEMORY_CHANNELS.request(input.requestName),
          r.id,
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
        if (requestHeld(r, store.nowMs())) {
          queueSignal(t.inbox, requestId, { kind: "cancel", reason });
          store.notify(MEMORY_CHANNELS.requestAbort(requestName), requestId);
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
        if (requestHeld(r, store.nowMs())) {
          queueSignal(t.inbox, requestId, { kind: "resolve", response, responseDefined });
          store.notify(MEMORY_CHANNELS.requestAbort(requestName), requestId);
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
        if (requestHeld(r, store.nowMs())) {
          queueSignal(t.inbox, requestId, {
            kind: "escalate",
            escalation: operatorEscalation(escalation),
          });
          store.notify(MEMORY_CHANNELS.requestAbort(requestName), requestId);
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
      return store.subscribe(MEMORY_CHANNELS.request(requestName), callback);
    },

    subscribeRequestSettlement(requestName, callback) {
      return store.subscribe(MEMORY_CHANNELS.requestSettlement(requestName), callback);
    },

    subscribeRequestAbort(requestName, callback) {
      return store.subscribe(MEMORY_CHANNELS.requestAbort(requestName), callback);
    },

    // --- Request compensation runtime & operator actions --------------------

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
          leaseExpiresAt: null,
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
        store.notify(MEMORY_CHANNELS.requestComp(input.requestName), c.id);
      }
      return toCompSnapshot(c);
    },

    async fetchRequestCompState(requestName, compId) {
      await store.enter();
      const t = tablesOf(store, requestName);
      const c = t.compLive.get(compId) ?? t.compArchive.get(compId);
      return c ? toCompSnapshot(c) : null;
    },

    async claimEligibleRequestComps(requestName, workerId, leaseSeconds, limit, limits) {
      await store.enter();
      if (limit <= 0) return [];
      const t = tablesOf(store, requestName);
      const now = store.nowMs();
      applyStrandedSignals(store, requestName, t, now);
      const candidates = [...t.compLive.values()]
        .filter(
          (c) =>
            (c.status === "pending" && c.eligibleAt <= now) ||
            (c.status === "running" &&
              c.leaseExpiresAt !== null &&
              c.leaseExpiresAt <= now),
        )
        .sort(compClaimOrder)
        .slice(0, limit);

      const tasks: ClaimedRequestCompTask[] = [];
      for (const c of candidates) {
        // An attempt still running here was abandoned: its lease ran out.
        endRunningAttempt(
          t.compAttemptsLive,
          c.id,
          { status: "interrupted", interruption: "lease_expired" },
          now,
        );
        if (limitsReached(limits, c.attemptCount, c.createdAt, now)) {
          c.status = "manual";
          c.leaseOwner = null;
          c.leaseExpiresAt = null;
          c.manualAt ??= now;
          c.escalation = RETRY_LIMIT_ESCALATION;
          continue;
        }
        c.status = "running";
        c.attemptCount += 1;
        c.leaseOwner = workerId;
        c.leaseExpiresAt = now + leaseSeconds * 1000;
        c.startedAt ??= now;
        startAttempt(t.compAttemptsLive, c.id, {
          ...runningAttemptColumns(c.attemptCount, now),
          requestId: c.requestId,
          manual: false,
          finishedAt: null,
        });
        store.notifyAt(
          new Date(c.leaseExpiresAt),
          MEMORY_CHANNELS.requestComp(requestName),
          c.id,
        );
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
        });
      }
      return tasks;
    },

    async renewRequestCompClaim(requestName, compId, attemptNumber, leaseSeconds) {
      await store.enter();
      const c = tablesOf(store, requestName).compLive.get(compId);
      if (!c || c.status !== "running" || c.attemptCount !== attemptNumber) {
        return false;
      }
      c.leaseExpiresAt = store.nowMs() + leaseSeconds * 1000;
      store.notifyAt(
        new Date(c.leaseExpiresAt),
        MEMORY_CHANNELS.requestComp(requestName),
        c.id,
      );
      return true;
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
      store.notify(MEMORY_CHANNELS.requestCompSettlement(requestName), compId);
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
      c.leaseExpiresAt = null;
      c.eligibleAt = input.nextEligibleAt ? input.nextEligibleAt.getTime() : now;
      if (manual) {
        c.manualAt ??= now;
        c.escalation = jsonClone(input.escalation);
      }
      endAttemptOf(t.compAttemptsLive, c.id, input.attemptNumber, input.ending, manual, now);
      if (c.status === "pending") {
        store.notifyAt(
          new Date(c.eligibleAt),
          MEMORY_CHANNELS.requestComp(input.requestName),
          c.id,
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
        if (compHeld(c, store.nowMs())) {
          queueSignal(t.compInbox, compId, { kind: "skip", result, resultDefined });
          store.notify(MEMORY_CHANNELS.requestCompAbort(requestName), compId);
          return { status: "signalled" };
        }
        if (!applyCompSignals(store, requestName, t, c, takeSignals(t.compInbox, compId))) {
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
        if (compHeld(c, store.nowMs())) {
          queueSignal(t.compInbox, compId, {
            kind: "escalate",
            escalation: operatorEscalation(escalation),
          });
          store.notify(MEMORY_CHANNELS.requestCompAbort(requestName), compId);
          return { status: "signalled" };
        }
        if (!applyCompSignals(store, requestName, t, c, takeSignals(t.compInbox, compId))) {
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
      return store.subscribe(MEMORY_CHANNELS.requestComp(requestName), callback);
    },

    subscribeRequestCompSettlement(requestName, callback) {
      return store.subscribe(
        MEMORY_CHANNELS.requestCompSettlement(requestName),
        callback,
      );
    },

    subscribeRequestCompAbort(requestName, callback) {
      return store.subscribe(MEMORY_CHANNELS.requestCompAbort(requestName), callback);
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
    const cutoff = now - retention * 1000;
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
 * claimable (its retry is due, or a claim's lease ran out), after now.
 */
export function nextRequestDueAt(
  store: MemoryStore,
  requestName: string,
  holder: string,
): Date | null {
  const now = store.nowMs();
  const t = tablesOf(store, requestName);
  const times: (number | null)[] = [];
  for (const r of t.live.values()) {
    if (r.status === "pending") times.push(r.eligibleAt);
    else if (r.status === "claimed" && r.leaseOwner !== holder) times.push(r.leaseExpiresAt);
  }
  for (const c of t.compLive.values()) {
    if (c.status === "pending") times.push(c.eligibleAt);
    else if (c.status === "running" && c.leaseOwner !== holder) times.push(c.leaseExpiresAt);
  }
  return earliestAfter(now, times);
}
