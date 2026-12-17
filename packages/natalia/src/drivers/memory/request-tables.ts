import { MS_PER_SECOND } from "../../internal/clock";
import type {
  AttemptLimits,
  ClaimedRequestCompTask,
  RequestManualEscalationRecord,
  RequestStateSnapshot,
} from "../../internal/storage-backend";
import type {
  RequestCancellationReason,
  RequestCompensationStatus,
  RequestEscalation,
  RequestHandlerAttempt,
  RequestId,
  RequestRow,
  RequestStatus,
} from "../../types";
import {
  attemptRowBase,
  endStoredAttempt,
  type StoredAttemptColumns,
  type StoredAttemptEnding,
} from "./attempts";
import { jsonClone, type MemoryStore } from "./store";

// =============================================================================
// TABLES
//
// Rows mirror the SQL columns of `ddl.ts`. Timestamps are epoch milliseconds;
// JSONB columns hold `undefined` for SQL NULL. A row lives in exactly one of
// the live/archive maps; `finishedAt` is set when it moves to the archive.
// =============================================================================

export interface RequestRecord {
  id: string;
  /** Insertion order; breaks `createdAt` ties (PG timestamps are microsecond-precise). */
  seq: number;
  workflowId: string | null;
  workflowDefinition: string | null;
  status: RequestStatus;
  priority: number;
  attemptCount: number;
  leaseOwner: string | null;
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

export interface RequestCompRecord {
  id: string;
  seq: number;
  requestId: string;
  workflowId: string | null;
  workflowDefinition: string | null;
  status: RequestCompensationStatus;
  attemptCount: number;
  leaseOwner: string | null;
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
export interface AttemptRecord extends StoredAttemptColumns {
  requestId: string;
  manual: boolean;
  finishedAt: number | null;
}

/** Attempts grouped by owner id (request id, or compensation id). */
export type AttemptTable = Map<string, AttemptRecord[]>;

/** What an outsider left for the worker holding a request. */
export type RequestSignal =
  | { readonly kind: "cancel"; readonly reason: RequestCancellationReason }
  | { readonly kind: "resolve"; readonly response: unknown; readonly responseDefined: boolean }
  | { readonly kind: "escalate"; readonly escalation: RequestEscalation };

/** What an outsider left for the worker holding a request compensation. */
export type CompSignal =
  | { readonly kind: "skip"; readonly result: unknown; readonly resultDefined: boolean }
  | { readonly kind: "escalate"; readonly escalation: RequestEscalation };

export interface RequestTables {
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

export type CompLookup = { readonly compId?: string; readonly requestId?: string };

export type AttemptOwner = {
  readonly requestId?: string;
  readonly compId?: string;
  readonly compByRequestId?: string;
};

export type CompParentFilter = {
  readonly workflowDefinitionName: string;
  readonly workflowId?: string;
  readonly idempotencyKey?: string;
};

export function allRequestTables(store: MemoryStore): Map<string, RequestTables> {
  return store.state("req:tables", () => new Map<string, RequestTables>())();
}

export function tablesOf(store: MemoryStore, requestName: string): RequestTables {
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

export function dateOrNull(ms: number | null): Date | null {
  return ms === null ? null : new Date(ms);
}

export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `priority DESC, created_at ASC, id ASC` */
export function requestOrder(a: RequestRecord, b: RequestRecord): number {
  return (
    b.priority - a.priority ||
    a.createdAt - b.createdAt ||
    a.seq - b.seq ||
    compareIds(a.id, b.id)
  );
}

/** A settled value reads as `null` unless it was explicitly recorded as defined. */
export function settledValue(value: unknown, defined: boolean): unknown {
  return defined ? jsonClone(value) : null;
}

export function toRequestRow(requestName: string, r: RequestRecord): RequestRow {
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

function toAttemptRow(a: AttemptRecord): RequestHandlerAttempt {
  // The shape of `error.details` depends on the request's declared errors.
  return {
    ...attemptRowBase(a),
    manual: a.manual,
    cancelReason: a.cancelReason,
  } as RequestHandlerAttempt;
}

export function toRequestSnapshot(r: RequestRecord): RequestStateSnapshot {
  return {
    id: r.id,
    status: r.status,
    attemptCount: r.attemptCount,
    response: settledValue(r.response, r.responseDefined),
    responseDefined: r.responseDefined,
    cancelledReason: r.cancelledReason,
  };
}

// =============================================================================
// TABLE HELPERS
// =============================================================================

export function allRequests(t: RequestTables): RequestRecord[] {
  return [...t.live.values(), ...t.archive.values()].sort(requestOrder);
}

/** Live then archived attempts of one owner, as attempt rows. */
export function attemptRows(t: RequestTables, owner: AttemptOwner): RequestHandlerAttempt[] {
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

export function startAttempt(
  table: AttemptTable,
  ownerId: string,
  attempt: AttemptRecord,
): void {
  const list = table.get(ownerId);
  if (list) list.push(attempt);
  else table.set(ownerId, [attempt]);
}

/** End the running attempt of `ownerId`, if it has one. */
export function endRunningAttempt(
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
export function limitsReached(
  limits: AttemptLimits,
  attemptCount: number,
  createdAt: number,
  now: number,
): boolean {
  return (
    (limits.maxAttempts !== null && attemptCount >= limits.maxAttempts) ||
    (limits.totalTimeoutSeconds !== null &&
      attemptCount >= 1 &&
      now - createdAt >= limits.totalTimeoutSeconds * MS_PER_SECOND)
  );
}

/** End attempt `attemptNumber` of `ownerId`, if it is still running. */
export function endAttemptOf(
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
export function operatorEscalation(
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

export function archiveAttempts(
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
export function archiveRequest(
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

export function wakeOwningWorkflow(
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
// INBOX HELPERS
// =============================================================================

export function requestHeld(store: MemoryStore, r: RequestRecord): boolean {
  return r.status === "claimed" && store.holds(r.leaseOwner);
}

/** Leave `signal` for the holder of `id`, unless one of its kind already waits. */
export function queueSignal<T extends { readonly kind: string }>(
  inbox: Map<string, T[]>,
  id: string,
  signal: T,
): void {
  const list = inbox.get(id) ?? [];
  if (!list.some((queued) => queued.kind === signal.kind)) list.push(jsonClone(signal));
  inbox.set(id, list);
}

export function takeSignals<T>(inbox: Map<string, T[]>, id: string): T[] {
  const list = inbox.get(id) ?? [];
  inbox.delete(id);
  return list;
}

/** End the attempt a lost worker left running on `r`, as abandoned. */
export function endAbandonedAttempt(
  store: MemoryStore,
  t: RequestTables,
  r: RequestRecord,
): void {
  if (r.status === "claimed" && !store.holds(r.leaseOwner)) {
    endRunningAttempt(
      t.attemptsLive,
      r.id,
      { status: "interrupted", interruption: "worker_lost" },
      store.nowMs(),
    );
  }
}
