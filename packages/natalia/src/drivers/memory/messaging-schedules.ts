import { getNextCronTick } from "../../internal/cron";
import type {
  ScheduleCreateRecordInput,
  ScheduleCreateRecordResult,
  StorageBackend,
  StorageSchemaCatalog,
} from "../../internal/storage-backend";
import type { ScheduleId, ScheduleRow } from "../../types";
import { compareText, dueOnceAll, earliestAfter, removeBatch } from "./messaging-shared";
import {
  countRows,
  jsonClone,
  MEMORY_CHANNELS,
  projectRow,
  queryRows,
  type MemoryStore,
  type MemoryTransaction,
} from "./store";

// =============================================================================
// TABLES (one pair per schedule definition; all timestamps are epoch milliseconds)
// =============================================================================

interface ScheduleLiveRow {
  id: string;
  idempotencyKey: string;
  status: "active" | "paused";
  params: unknown;
  metadata: unknown;
  expression: string;
  timezone: string;
  tickIndex: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  lastTickAt: number | null;
  nextTickAt: number | null;
  createdAt: number;
}

interface ScheduleArchiveRow {
  finishedAt: number;
  id: string;
  idempotencyKey: string;
  status: "deleted";
  params: unknown;
  metadata: unknown;
  expression: string;
  timezone: string;
  tickIndex: number;
  lastTickAt: number | null;
  nextTickAt: number | null;
  createdAt: number;
  deletedAt: number;
}

interface ScheduleTables {
  /** Keyed by idempotency key (unique among live rows). */
  live: Map<string, ScheduleLiveRow>;
  archive: ScheduleArchiveRow[];
}

function scheduleTables(store: MemoryStore, scheduleName: string): ScheduleTables {
  return store.state<ScheduleTables>(`sched:${scheduleName}`, () => ({
    live: new Map(),
    archive: [],
  }))();
}

function findLiveById(t: ScheduleTables, scheduleId: string): ScheduleLiveRow | undefined {
  for (const row of t.live.values()) {
    if (row.id === scheduleId) return row;
  }
  return undefined;
}

// =============================================================================
// ROW MAPPING
// =============================================================================

function dateOrNull(ms: number | null): Date | null {
  return ms === null ? null : new Date(ms);
}

function mapScheduleRow(
  scheduleName: string,
  row: ScheduleLiveRow | ScheduleArchiveRow,
): ScheduleRow {
  return {
    id: row.id as ScheduleId,
    scheduleName,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    params: jsonClone(row.params),
    metadata: jsonClone(row.metadata),
    expression: row.expression,
    timezone: row.timezone,
    lastTickAt: dateOrNull(row.lastTickAt),
    nextTickAt: dateOrNull(row.nextTickAt),
    createdAt: new Date(row.createdAt),
    deletedAt: row.status === "deleted" ? new Date(row.deletedAt) : null,
  };
}

/** `live UNION ALL archive` as public rows. */
function mappedSchedules(store: MemoryStore, scheduleName: string): ScheduleRow[] {
  const t = scheduleTables(store, scheduleName);
  return [...t.live.values(), ...t.archive].map((row) =>
    mapScheduleRow(scheduleName, row),
  );
}

// =============================================================================
// SHARED MUTATIONS (also exposed to the workflows module as links)
// =============================================================================

type ScheduleActionOutcome<TStatus extends string> =
  | { readonly status: TStatus }
  | { readonly status: "already_terminal"; readonly current: "deleted" }
  | { readonly status: "not_found" };

function missingOutcome(
  t: ScheduleTables,
  idempotencyKey: string,
): ScheduleActionOutcome<never> {
  return t.archive.some((row) => row.idempotencyKey === idempotencyKey)
    ? { status: "already_terminal", current: "deleted" }
    : { status: "not_found" };
}

function createSchedule(
  store: MemoryStore,
  input: ScheduleCreateRecordInput,
): ScheduleCreateRecordResult {
  const t = scheduleTables(store, input.scheduleName);
  const { idempotencyKey } = input;

  // A deleted schedule keeps its idempotency key reserved: the most recently
  // archived row answers, and nothing is re-created.
  const existing =
    t.live.get(idempotencyKey) ??
    t.archive
      .filter((row) => row.idempotencyKey === idempotencyKey)
      .reduce<ScheduleArchiveRow | undefined>(
        (latest, row) => (latest && latest.finishedAt >= row.finishedAt ? latest : row),
        undefined,
      );
  if (existing) {
    return { id: existing.id, idempotencyKey, created: false };
  }

  const id = store.newId();
  const nextTick =
    input.nextTickAt ?? getNextCronTick(input.expression, input.timezone, store.now());
  t.live.set(idempotencyKey, {
    id,
    idempotencyKey,
    status: "active",
    params: jsonClone(input.params),
    metadata: jsonClone(input.metadata),
    expression: input.expression,
    timezone: input.timezone,
    tickIndex: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    lastTickAt: null,
    nextTickAt: nextTick.getTime(),
    createdAt: store.nowMs(),
  });

  const channel = MEMORY_CHANNELS.schedule(input.scheduleName);
  store.notify(channel, id);
  store.notifyAt(nextTick, channel, id);
  return { id, idempotencyKey, created: true };
}

function pauseSchedule(
  store: MemoryStore,
  scheduleName: string,
  idempotencyKey: string,
): ScheduleActionOutcome<"paused"> {
  const t = scheduleTables(store, scheduleName);
  const row = t.live.get(idempotencyKey);
  if (!row) return missingOutcome(t, idempotencyKey);
  row.status = "paused";
  return { status: "paused" };
}

function resumeSchedule(
  store: MemoryStore,
  scheduleName: string,
  idempotencyKey: string,
  nextTickAt?: Date | null,
): ScheduleActionOutcome<"active"> {
  const t = scheduleTables(store, scheduleName);
  const row = t.live.get(idempotencyKey);
  if (!row) return missingOutcome(t, idempotencyKey);

  // Explicit `nextTickAt` (including `null`) wins; otherwise keep a still-future
  // tick and recompute one that elapsed while paused.
  const now = store.nowMs();
  let resolvedNext: number | null;
  if (nextTickAt !== undefined) {
    resolvedNext = nextTickAt === null ? null : nextTickAt.getTime();
  } else if (row.nextTickAt !== null && row.nextTickAt > now) {
    resolvedNext = row.nextTickAt;
  } else {
    resolvedNext = getNextCronTick(row.expression, row.timezone, new Date(now)).getTime();
  }
  row.status = "active";
  row.nextTickAt = resolvedNext;

  const channel = MEMORY_CHANNELS.schedule(scheduleName);
  store.notify(channel, row.id);
  store.notifyAt(dateOrNull(resolvedNext), channel, row.id);
  return { status: "active" };
}

function deleteSchedule(
  store: MemoryStore,
  scheduleName: string,
  idempotencyKey: string,
): ScheduleActionOutcome<"deleted"> {
  const t = scheduleTables(store, scheduleName);
  const row = t.live.get(idempotencyKey);
  if (!row) return missingOutcome(t, idempotencyKey);

  const now = store.nowMs();
  t.live.delete(idempotencyKey);
  t.archive.push({
    finishedAt: now,
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    status: "deleted",
    params: row.params,
    metadata: row.metadata,
    expression: row.expression,
    timezone: row.timezone,
    tickIndex: row.tickIndex,
    lastTickAt: row.lastTickAt,
    nextTickAt: null,
    createdAt: row.createdAt,
    deletedAt: now,
  });
  return { status: "deleted" };
}

// =============================================================================
// BACKEND OPERATIONS
// =============================================================================

type ScheduleOps = Pick<
  StorageBackend<MemoryTransaction>,
  | "createSchedule"
  | "fetchScheduleRowByKey"
  | "findSchedules"
  | "countSchedules"
  | "pauseSchedule"
  | "resumeSchedule"
  | "deleteSchedule"
  | "claimDueSchedules"
  | "completeScheduleTick"
  | "releaseScheduleLease"
  | "subscribeScheduleNotify"
>;

export function createScheduleOps(store: MemoryStore): ScheduleOps {
  store.links.createScheduleRecord = (input) => createSchedule(store, input);
  store.links.pauseScheduleRecord = (scheduleName, idempotencyKey) => {
    pauseSchedule(store, scheduleName, idempotencyKey);
  };
  store.links.resumeScheduleRecord = (scheduleName, idempotencyKey, nextTickAt) => {
    resumeSchedule(store, scheduleName, idempotencyKey, nextTickAt);
  };
  store.links.deleteScheduleRecord = (scheduleName, idempotencyKey) => {
    deleteSchedule(store, scheduleName, idempotencyKey);
  };

  return {
    // --- operator API -------------------------------------------------------

    async createSchedule(raw, input) {
      await store.enter(raw);
      return createSchedule(store, input);
    },

    async fetchScheduleRowByKey(raw, scheduleName, idempotencyKey, fields) {
      await store.enter(raw);
      const latest = mappedSchedules(store, scheduleName)
        .filter((row) => row.idempotencyKey === idempotencyKey)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      return latest ? projectRow(latest, fields) : undefined;
    },

    async findSchedules(raw, scheduleName, query) {
      await store.enter(raw);
      const rows = queryRows(
        mappedSchedules(store, scheduleName),
        query,
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          compareText(a.id, b.id),
      );
      return rows.map((row) => ({
        id: row.id,
        idempotencyKey: row.idempotencyKey,
        row: query.fields ? projectRow(row, query.fields) : {},
      }));
    },

    async countSchedules(raw, scheduleName, where) {
      await store.enter(raw);
      return countRows(mappedSchedules(store, scheduleName), where);
    },

    async pauseSchedule(raw, scheduleName, idempotencyKey) {
      await store.enter(raw);
      return pauseSchedule(store, scheduleName, idempotencyKey);
    },

    async resumeSchedule(raw, scheduleName, idempotencyKey, nextTickAt) {
      await store.enter(raw);
      return resumeSchedule(store, scheduleName, idempotencyKey, nextTickAt);
    },

    async deleteSchedule(raw, scheduleName, idempotencyKey) {
      await store.enter(raw);
      return deleteSchedule(store, scheduleName, idempotencyKey);
    },

    // --- worker runtime -----------------------------------------------------

    async claimDueSchedules(scheduleName, workerId, leaseSeconds, limit) {
      await store.enter();
      if (limit <= 0) return [];
      const now = store.nowMs();
      const channel = MEMORY_CHANNELS.schedule(scheduleName);

      const due: (ScheduleLiveRow & { nextTickAt: number })[] = [];
      for (const row of scheduleTables(store, scheduleName).live.values()) {
        if (
          row.status === "active" &&
          row.nextTickAt !== null &&
          row.nextTickAt <= now &&
          (row.leaseExpiresAt === null || row.leaseExpiresAt <= now)
        ) {
          due.push(row as ScheduleLiveRow & { nextTickAt: number });
        }
      }
      due.sort(
        (a, b) => a.nextTickAt - b.nextTickAt || compareText(a.id, b.id),
      );

      return due.slice(0, limit).map((row) => {
        row.leaseOwner = workerId;
        row.leaseExpiresAt = now + leaseSeconds * 1000;
        store.notifyAt(new Date(row.leaseExpiresAt), channel, row.id);
        return {
          id: row.id,
          scheduleName,
          idempotencyKey: row.idempotencyKey,
          params: jsonClone(row.params),
          metadata: jsonClone(row.metadata),
          expression: row.expression,
          timezone: row.timezone,
          tickIndex: row.tickIndex,
          scheduledAt: new Date(row.nextTickAt),
        };
      });
    },

    async completeScheduleTick(input) {
      await store.enter();
      const row = findLiveById(scheduleTables(store, input.scheduleName), input.scheduleId);
      if (!row || row.leaseOwner !== input.workerId || row.status !== "active") {
        return false;
      }

      // Start the target first: if it throws, the tick must not advance
      // (PostgreSQL rolls the whole transaction back).
      store.link("startWorkflowRecord")(input.targetWorkflowStart);

      row.lastTickAt = input.scheduledAt.getTime();
      row.nextTickAt = input.nextScheduledAt.getTime();
      row.tickIndex += 1;
      row.leaseOwner = null;
      row.leaseExpiresAt = null;
      store.notifyAt(
        input.nextScheduledAt,
        MEMORY_CHANNELS.schedule(input.scheduleName),
        row.id,
      );
      return true;
    },

    async releaseScheduleLease(scheduleName, scheduleId, workerId) {
      await store.enter();
      const row = findLiveById(scheduleTables(store, scheduleName), scheduleId);
      if (row && row.leaseOwner === workerId) {
        row.leaseOwner = null;
        row.leaseExpiresAt = null;
      }
    },

    async subscribeScheduleNotify(scheduleName, callback) {
      await store.enter();
      return store.subscribe(MEMORY_CHANNELS.schedule(scheduleName), callback);
    },
  };
}

// =============================================================================
// RETENTION SWEEP
// =============================================================================

export function sweepExpiredScheduleRows(
  store: MemoryStore,
  catalog: StorageSchemaCatalog,
  batchSize: number,
): number {
  const now = store.nowMs();
  let total = 0;
  for (const sched of catalog.schedulesByName.values()) {
    if (typeof sched.retention !== "number" || sched.retention <= 0) continue;
    const t = scheduleTables(store, sched.name);
    const cutoff = now - sched.retention * 1000;
    const { kept, removed } = removeBatch(t.archive, (r) => r.finishedAt < cutoff, batchSize);
    t.archive = kept;
    total += removed.length;
  }
  return total;
}

/**
 * When a schedule of `scheduleName` next ticks (or a tick's claim lease runs
 * out), after now.
 */
export function nextScheduleDueAt(
  store: MemoryStore,
  scheduleName: string,
  holder: string,
): Date | null {
  const now = store.nowMs();
  const times: (number | null)[] = [];
  for (const row of scheduleTables(store, scheduleName).live.values()) {
    if (row.status !== "active") continue;
    if (row.leaseOwner === holder && (row.leaseExpiresAt ?? 0) > now) continue;
    times.push(dueOnceAll(row.nextTickAt, row.leaseExpiresAt));
  }
  return earliestAfter(now, times);
}
