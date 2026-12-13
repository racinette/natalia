import { LEASE_EXPIRED_FAILURE } from "../../internal/abandoned-attempts";
import type {
  ClaimedQueueTask,
  StorageBackend,
  StorageSchemaCatalog,
  WorkflowOutboundCommand,
} from "../../internal/storage-backend";
import type {
  DeadLetterId,
  DeadLetterReason,
  DeadLetterRow,
  QueueHandlerAttempt,
} from "../../types";
import { compareText, removeBatch } from "./messaging-shared";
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
// TABLES (one set per queue; all timestamps are epoch milliseconds)
// =============================================================================

interface QueueLiveRow {
  id: string;
  payload: unknown;
  priority: number;
  attemptCount: number;
  cycleAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  eligibleAt: number;
  expiresAt: number | null;
  originalWindowSecs: number | null;
  createdAt: number;
}

interface QueueArchiveRow {
  finishedAt: number;
  id: string;
  payload: unknown;
  priority: number;
  attemptCount: number;
  createdAt: number;
}

interface QueueDeadLetterRow {
  id: string;
  payload: unknown;
  reason: DeadLetterReason;
  priority: number;
  attemptCount: number;
  originalWindowSecs: number | null;
  deadLetteredAt: number;
  createdAt: number;
}

interface QueueAttemptRow {
  /** Set only on rows of `attemptsArchive`. */
  finishedAt: number | null;
  messageId: string;
  attemptNumber: number;
  deadLetter: boolean;
  code: string | null;
  message: string | null;
  errorType: string | null;
  details: unknown;
  startedAt: number;
  failedAt: number | null;
}

interface QueueTables {
  live: Map<string, QueueLiveRow>;
  archive: QueueArchiveRow[];
  deadLetters: Map<string, QueueDeadLetterRow>;
  attemptsLive: QueueAttemptRow[];
  attemptsArchive: QueueAttemptRow[];
}

function queueTables(store: MemoryStore, queueName: string): QueueTables {
  return store.state<QueueTables>(`queue:${queueName}`, () => ({
    live: new Map(),
    archive: [],
    deadLetters: new Map(),
    attemptsLive: [],
    attemptsArchive: [],
  }))();
}

// =============================================================================
// ROW MAPPING
// =============================================================================

function mapDeadLetterRow(queueName: string, row: QueueDeadLetterRow): DeadLetterRow {
  return {
    id: row.id as DeadLetterId,
    queueName,
    payload: jsonClone(row.payload),
    reason: row.reason,
    priority: row.priority,
    attemptCount: row.attemptCount,
    deadLetteredAt: new Date(row.deadLetteredAt),
    createdAt: new Date(row.createdAt),
  };
}

function mappedDeadLetters(store: MemoryStore, queueName: string): DeadLetterRow[] {
  return [...queueTables(store, queueName).deadLetters.values()].map((row) =>
    mapDeadLetterRow(queueName, row),
  );
}

/**
 * Queryable view of an attempt row: predicates and sorts see the stored
 * columns (as the SQL does), not the public `QueueHandlerAttempt` union.
 */
interface QueueAttemptQueryRow {
  readonly attemptNumber: number;
  readonly deadLetter: boolean;
  readonly code: string | null;
  readonly message: string | null;
  readonly type: string | null;
  readonly details: unknown;
}

function toAttemptQueryRow(row: QueueAttemptRow): QueueAttemptQueryRow {
  return {
    attemptNumber: row.attemptNumber,
    deadLetter: row.deadLetter,
    code: row.code,
    message: row.message,
    type: row.errorType,
    details: jsonClone(row.details),
  };
}

function mapQueueAttemptRow(
  row: QueueAttemptQueryRow,
  fields?: Readonly<Record<string, true | undefined>>,
): Partial<QueueHandlerAttempt> {
  const full: QueueHandlerAttempt =
    row.code === null
      ? {
          attemptNumber: row.attemptNumber,
          deadLetter: row.deadLetter,
          code: null,
          message: row.message,
          type: row.type,
          details: { status: "unspecified" },
        }
      : ({
          attemptNumber: row.attemptNumber,
          deadLetter: row.deadLetter,
          code: row.code,
          message: row.message ?? "",
          details: row.details,
        } as unknown as QueueHandlerAttempt);
  return projectRow(full, fields);
}

/** `attempts_live UNION ALL attempts_archive` restricted to one message. */
function attemptQueryRows(
  store: MemoryStore,
  queueName: string,
  messageId: string,
): QueueAttemptQueryRow[] {
  const t = queueTables(store, queueName);
  return [...t.attemptsLive, ...t.attemptsArchive]
    .filter((row) => row.messageId === messageId)
    .map(toAttemptQueryRow);
}

// =============================================================================
// SHARED MUTATIONS
// =============================================================================

type QueueEnqueueCommand = Extract<
  WorkflowOutboundCommand,
  { readonly kind: "queue_enqueue" }
>;

function enqueueQueueMessage(store: MemoryStore, cmd: QueueEnqueueCommand): void {
  const now = store.nowMs();
  let eligibleAt = now;
  if (cmd.eligibleAt) {
    eligibleAt = cmd.eligibleAt.getTime();
  } else if (cmd.delaySeconds !== null && cmd.delaySeconds > 0) {
    eligibleAt = now + cmd.delaySeconds * 1000;
  }

  let expiresAt: number | null = null;
  let windowSecs: number | null = null;
  if (cmd.expiresAt) {
    expiresAt = cmd.expiresAt.getTime();
    windowSecs = Math.max(0, (expiresAt - eligibleAt) / 1000);
  } else if (cmd.ttlSeconds !== null) {
    expiresAt = eligibleAt + cmd.ttlSeconds * 1000;
    windowSecs = cmd.ttlSeconds;
  }

  const id = store.newId();
  queueTables(store, cmd.queueName).live.set(id, {
    id,
    payload: jsonClone(cmd.payload),
    priority: cmd.priority,
    attemptCount: 0,
    cycleAttempts: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    eligibleAt,
    expiresAt,
    originalWindowSecs: windowSecs,
    createdAt: now,
  });

  const channel = MEMORY_CHANNELS.queue(cmd.queueName);
  store.notify(channel, id);
  wakeAt(store, channel, id, eligibleAt);
  wakeAt(store, channel, id, expiresAt);
}

/** Wake the queue worker when a message becomes eligible / reclaimable / expired later. */
function wakeAt(
  store: MemoryStore,
  channel: string,
  messageId: string,
  atMs: number | null,
): void {
  if (atMs !== null && atMs > store.nowMs()) {
    store.notifyAt(new Date(atMs), channel, messageId);
  }
}

/** `DELETE FROM live ... INSERT INTO dead_letters ... ON CONFLICT (id) DO NOTHING`. */
function moveToDeadLetters(
  t: QueueTables,
  msg: QueueLiveRow,
  reason: DeadLetterReason,
  now: number,
): boolean {
  t.live.delete(msg.id);
  if (t.deadLetters.has(msg.id)) return false;
  t.deadLetters.set(msg.id, {
    id: msg.id,
    payload: msg.payload,
    reason,
    priority: msg.priority,
    attemptCount: msg.attemptCount,
    originalWindowSecs: msg.originalWindowSecs,
    deadLetteredAt: now,
    createdAt: msg.createdAt,
  });
  return true;
}

// =============================================================================
// BACKEND OPERATIONS
// =============================================================================

type QueueOps = Pick<
  StorageBackend<MemoryTransaction>,
  | "fetchDeadLetterRow"
  | "findDeadLetters"
  | "countDeadLetters"
  | "fetchQueueAttemptRow"
  | "findQueueAttempts"
  | "countQueueAttempts"
  | "expireOverdueQueueMessages"
  | "claimEligibleQueueMessages"
  | "completeQueueMessageAttempt"
  | "recordQueueAttemptFailure"
  | "renewQueueClaim"
  | "retryDeadLetter"
  | "purgeDeadLetter"
  | "subscribeQueueNotify"
>;

export function createQueueOps(store: MemoryStore): QueueOps {
  store.links.enqueueQueueMessage = (cmd) => {
    enqueueQueueMessage(store, cmd);
  };

  return {
    // --- dead letters (operator reads) --------------------------------------

    async fetchDeadLetterRow(raw, queueName, deadLetterId, fields) {
      await store.enter(raw);
      const row = queueTables(store, queueName).deadLetters.get(deadLetterId);
      return row ? projectRow(mapDeadLetterRow(queueName, row), fields) : undefined;
    },

    async findDeadLetters(raw, queueName, query) {
      await store.enter(raw);
      const rows = queryRows(
        mappedDeadLetters(store, queueName),
        query,
        (a, b) =>
          b.deadLetteredAt.getTime() - a.deadLetteredAt.getTime() ||
          compareText(a.id, b.id),
      );
      return rows.map((row) => ({
        id: row.id,
        row: query.fields ? projectRow(row, query.fields) : {},
      }));
    },

    async countDeadLetters(raw, queueName, where) {
      await store.enter(raw);
      return countRows(mappedDeadLetters(store, queueName), where);
    },

    // --- handler attempts (operator reads) ----------------------------------

    async fetchQueueAttemptRow(raw, queueName, messageId, attemptNumber, fields) {
      await store.enter(raw);
      const row = attemptQueryRows(store, queueName, messageId).find(
        (r) => r.attemptNumber === attemptNumber,
      );
      return row ? mapQueueAttemptRow(row, fields) : undefined;
    },

    async findQueueAttempts(raw, queueName, messageId, query) {
      await store.enter(raw);
      const rows = queryRows(
        attemptQueryRows(store, queueName, messageId),
        query,
        (a, b) => a.attemptNumber - b.attemptNumber,
      );
      return rows.map((row) => ({
        id: row.attemptNumber,
        row: query.fields ? mapQueueAttemptRow(row, query.fields) : {},
      }));
    },

    async countQueueAttempts(raw, queueName, messageId, where) {
      await store.enter(raw);
      return countRows(attemptQueryRows(store, queueName, messageId), where);
    },

    // --- worker runtime -----------------------------------------------------

    async expireOverdueQueueMessages(queueName) {
      await store.enter();
      const t = queueTables(store, queueName);
      const now = store.nowMs();
      let count = 0;
      for (const msg of [...t.live.values()]) {
        const expired = msg.expiresAt !== null && msg.expiresAt <= now;
        const leaseFree = msg.leaseExpiresAt === null || msg.leaseExpiresAt <= now;
        if (expired && leaseFree && moveToDeadLetters(t, msg, "ttl_expired", now)) {
          count++;
        }
      }
      return count;
    },

    async claimEligibleQueueMessages(queueName, workerId, leaseSeconds, limit) {
      await store.enter();
      if (limit <= 0) return [];
      const t = queueTables(store, queueName);
      const now = store.nowMs();
      const channel = MEMORY_CHANNELS.queue(queueName);

      const candidates = [...t.live.values()]
        .filter(
          (m) =>
            m.eligibleAt <= now &&
            (m.expiresAt === null || m.expiresAt > now) &&
            (m.leaseExpiresAt === null || m.leaseExpiresAt <= now),
        )
        .sort(
          (a, b) =>
            b.priority - a.priority ||
            a.eligibleAt - b.eligibleAt ||
            compareText(a.id, b.id),
        )
        .slice(0, limit);

      const tasks: ClaimedQueueTask[] = [];
      for (const msg of candidates) {
        // An attempt still open here was abandoned: its lease ran out.
        for (const att of t.attemptsLive) {
          if (att.messageId !== msg.id || att.failedAt !== null) continue;
          att.code = LEASE_EXPIRED_FAILURE.code;
          att.message = LEASE_EXPIRED_FAILURE.message;
          att.errorType = LEASE_EXPIRED_FAILURE.errorType;
          att.details = jsonClone(LEASE_EXPIRED_FAILURE.details);
          att.failedAt = now;
        }
        msg.attemptCount += 1;
        msg.cycleAttempts += 1;
        msg.leaseOwner = workerId;
        msg.leaseExpiresAt = now + leaseSeconds * 1000;
        wakeAt(store, channel, msg.id, msg.leaseExpiresAt);

        // Write-ahead attempt row before the handler executes.
        t.attemptsLive.push({
          finishedAt: null,
          messageId: msg.id,
          attemptNumber: msg.attemptCount,
          deadLetter: false,
          code: null,
          message: null,
          errorType: null,
          details: undefined,
          startedAt: now,
          failedAt: null,
        });
        tasks.push({
          id: msg.id,
          queueName,
          payload: jsonClone(msg.payload),
          priority: msg.priority,
          attemptNumber: msg.attemptCount,
          cycleAttemptNumber: msg.cycleAttempts,
          createdAt: new Date(msg.createdAt),
          expiresAt: msg.expiresAt === null ? null : new Date(msg.expiresAt),
        });
      }
      return tasks;
    },

    async completeQueueMessageAttempt(queueName, messageId, attemptNumber) {
      await store.enter();
      const t = queueTables(store, queueName);
      const msg = t.live.get(messageId);
      if (!msg || msg.attemptCount !== attemptNumber) return false;

      const finishedAt = store.nowMs();
      t.live.delete(messageId);
      t.archive.push({
        finishedAt,
        id: msg.id,
        payload: msg.payload,
        priority: msg.priority,
        attemptCount: msg.attemptCount,
        createdAt: msg.createdAt,
      });

      // Drop the successful attempt row (it never failed); archive prior failures.
      const remaining: QueueAttemptRow[] = [];
      for (const att of t.attemptsLive) {
        if (att.messageId !== messageId) {
          remaining.push(att);
        } else if (att.attemptNumber !== attemptNumber || att.failedAt !== null) {
          t.attemptsArchive.push({ ...att, finishedAt });
        }
      }
      t.attemptsLive = remaining;
      return true;
    },

    async renewQueueClaim(queueName, messageId, attemptNumber, leaseSeconds) {
      await store.enter();
      const msg = queueTables(store, queueName).live.get(messageId);
      if (!msg || msg.attemptCount !== attemptNumber || msg.leaseOwner === null) {
        return false;
      }
      msg.leaseExpiresAt = store.nowMs() + leaseSeconds * 1000;
      wakeAt(store, MEMORY_CHANNELS.queue(queueName), msg.id, msg.leaseExpiresAt);
      return true;
    },

    async recordQueueAttemptFailure(input) {
      await store.enter();
      const t = queueTables(store, input.queueName);
      const now = store.nowMs();

      for (const att of t.attemptsLive) {
        if (
          att.messageId === input.messageId &&
          att.attemptNumber === input.attemptNumber
        ) {
          att.deadLetter = input.deadLetter;
          att.code = input.code;
          att.message = input.message;
          att.errorType = input.errorType;
          att.details = jsonClone(input.details);
          att.failedAt = now;
        }
      }

      const msg = t.live.get(input.messageId);
      if (!msg || msg.attemptCount !== input.attemptNumber) return false;

      if (input.deadLetter) {
        return moveToDeadLetters(t, msg, input.deadLetterReason ?? "max_attempts", now);
      }

      msg.leaseOwner = null;
      msg.leaseExpiresAt = null;
      msg.eligibleAt = input.nextEligibleAt ? input.nextEligibleAt.getTime() : now;
      wakeAt(store, MEMORY_CHANNELS.queue(input.queueName), msg.id, msg.eligibleAt);
      return true;
    },

    // --- dead-letter operator actions ---------------------------------------

    async retryDeadLetter(raw, queueName, deadLetterId, spec) {
      await store.enter(raw);
      const t = queueTables(store, queueName);
      const dead = t.deadLetters.get(deadLetterId);
      if (!dead) return { status: "not_found" };

      const now = store.nowMs();
      let expiresAt: number | null = null;
      let windowSecs: number | null = null;
      if (spec?.ttlSpecified) {
        // Explicit override (an explicit `null` TTL means "never expires").
        if (spec.expiresAt) {
          expiresAt = spec.expiresAt.getTime();
          windowSecs = Math.max(0, (expiresAt - now) / 1000);
        } else if (spec.ttlSeconds !== null) {
          expiresAt = now + spec.ttlSeconds * 1000;
          windowSecs = spec.ttlSeconds;
        }
      } else if (dead.originalWindowSecs !== null) {
        // Preserve the original TTL window, restarted from now.
        expiresAt = now + dead.originalWindowSecs * 1000;
        windowSecs = dead.originalWindowSecs;
      }

      t.deadLetters.delete(deadLetterId);
      t.live.set(dead.id, {
        id: dead.id,
        payload: dead.payload,
        priority: dead.priority,
        attemptCount: dead.attemptCount,
        cycleAttempts: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
        eligibleAt: now,
        expiresAt,
        originalWindowSecs: windowSecs,
        createdAt: dead.createdAt,
      });

      const channel = MEMORY_CHANNELS.queue(queueName);
      store.notify(channel, deadLetterId);
      wakeAt(store, channel, deadLetterId, expiresAt);
      return { status: "retried" };
    },

    async purgeDeadLetter(raw, queueName, deadLetterId) {
      await store.enter(raw);
      const t = queueTables(store, queueName);
      if (!t.deadLetters.delete(deadLetterId)) return { status: "not_found" };
      t.attemptsLive = t.attemptsLive.filter((att) => att.messageId !== deadLetterId);
      return { status: "purged" };
    },

    async subscribeQueueNotify(queueName, callback) {
      await store.enter();
      return store.subscribe(MEMORY_CHANNELS.queue(queueName), callback);
    },
  };
}

// =============================================================================
// RETENTION SWEEP
// =============================================================================

export function sweepExpiredQueueRows(
  store: MemoryStore,
  catalog: StorageSchemaCatalog,
  batchSize: number,
): number {
  const now = store.nowMs();
  let total = 0;

  for (const q of catalog.queuesByName.values()) {
    const t = queueTables(store, q.name);

    if (typeof q.retention === "number" && q.retention > 0) {
      const cutoff = now - q.retention * 1000;
      const archive = removeBatch(t.archive, (r) => r.finishedAt < cutoff, batchSize);
      t.archive = archive.kept;
      const attempts = removeBatch(
        t.attemptsArchive,
        (r) => r.finishedAt !== null && r.finishedAt < cutoff,
        batchSize,
      );
      t.attemptsArchive = attempts.kept;
      total += archive.removed.length + attempts.removed.length;
    }

    if (typeof q.deadLetterRetention === "number" && q.deadLetterRetention > 0) {
      const cutoff = now - q.deadLetterRetention * 1000;
      const purged = new Set<string>();
      for (const dead of t.deadLetters.values()) {
        if (purged.size >= batchSize) break;
        if (dead.deadLetteredAt < cutoff) purged.add(dead.id);
      }
      for (const id of purged) t.deadLetters.delete(id);
      if (purged.size > 0) {
        t.attemptsLive = t.attemptsLive.filter((att) => !purged.has(att.messageId));
      }
      total += purged.size;
    }
  }
  return total;
}
