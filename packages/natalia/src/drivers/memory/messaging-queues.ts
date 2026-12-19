import { MS_PER_SECOND } from "../../internal/clock";
import type {
  ClaimedQueueTask,
  StorageBackend,
  WorkflowOutboundCommand,
} from "../../internal/storage-backend";
import type {
  DeadLetterId,
  DeadLetterReason,
  DeadLetterRow,
  QueueHandlerAttempt,
} from "../../types";
import {
  attemptRowBase,
  endStoredAttempt,
  runningAttemptColumns,
  type StoredAttemptColumns,
  type StoredAttemptEnding,
} from "./attempts";
import { compareText, earliestAfter } from "./messaging-shared";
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

interface QueueMessageRow {
  id: string;
  payload: unknown;
  priority: number;
  attemptCount: number;
  cycleAttempts: number;
  leaseOwner: string | null;
  eligibleAt: number;
  expiresAt: number | null;
  originalWindowSecs: number | null;
  deadLetterReason: DeadLetterReason | null;
  deadLetteredAt: number | null;
  createdAt: number;
}

interface QueueAttemptRow extends StoredAttemptColumns {
  messageId: string;
  deadLetter: boolean;
}

interface QueueTables {
  messages: Map<string, QueueMessageRow>;
  attempts: QueueAttemptRow[];
}

function queueTables(store: MemoryStore, queueName: string): QueueTables {
  return store.state<QueueTables>(`queue:${queueName}`, () => ({
    messages: new Map(),
    attempts: [],
  }))();
}

// =============================================================================
// ROW MAPPING
// =============================================================================

function mapDeadLetterRow(queueName: string, row: QueueMessageRow): DeadLetterRow {
  return {
    id: row.id as DeadLetterId,
    queueName,
    payload: jsonClone(row.payload),
    reason: row.deadLetterReason!,
    priority: row.priority,
    attemptCount: row.attemptCount,
    deadLetteredAt: new Date(row.deadLetteredAt!),
    createdAt: new Date(row.createdAt),
  };
}

function mappedDeadLetters(store: MemoryStore, queueName: string): DeadLetterRow[] {
  const rows: DeadLetterRow[] = [];
  for (const row of queueTables(store, queueName).messages.values()) {
    if (row.deadLetteredAt !== null) {
      rows.push(mapDeadLetterRow(queueName, row));
    }
  }
  return rows;
}

function mapQueueAttemptRow(row: QueueAttemptRow): QueueHandlerAttempt {
  // The shape of `error.details` depends on the queue's declared errors.
  return {
    ...attemptRowBase(row),
    deadLetter: row.deadLetter,
  } as QueueHandlerAttempt;
}

function attemptQueryRows(
  store: MemoryStore,
  queueName: string,
  messageId: string,
): QueueHandlerAttempt[] {
  return queueTables(store, queueName)
    .attempts.filter((row) => row.messageId === messageId)
    .map(mapQueueAttemptRow);
}

/** End the attempt `attemptNumber` of a message, if it is still running. */
function endQueueAttemptRow(
  t: QueueTables,
  messageId: string,
  attemptNumber: number,
  ending: StoredAttemptEnding,
  now: number,
): void {
  for (const att of t.attempts) {
    if (
      att.messageId === messageId &&
      att.attemptNumber === attemptNumber &&
      att.status === "running"
    ) {
      endStoredAttempt(att, ending, now);
    }
  }
}

/** Delete a message's attempts (mirrors FK ON DELETE CASCADE). */
function deleteQueueAttempts(t: QueueTables, messageId: string): void {
  t.attempts = t.attempts.filter((att) => att.messageId !== messageId);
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
    eligibleAt = now + cmd.delaySeconds * MS_PER_SECOND;
  }

  let expiresAt: number | null = null;
  let windowSecs: number | null = null;
  if (cmd.expiresAt) {
    expiresAt = cmd.expiresAt.getTime();
    windowSecs = Math.max(0, (expiresAt - eligibleAt) / MS_PER_SECOND);
  } else if (cmd.ttlSeconds !== null) {
    expiresAt = eligibleAt + cmd.ttlSeconds * MS_PER_SECOND;
    windowSecs = cmd.ttlSeconds;
  }

  const id = store.newId();
  queueTables(store, cmd.queueName).messages.set(id, {
    id,
    payload: jsonClone(cmd.payload),
    priority: cmd.priority,
    attemptCount: 0,
    cycleAttempts: 0,
    leaseOwner: null,
    eligibleAt,
    expiresAt,
    originalWindowSecs: windowSecs,
    deadLetterReason: null,
    deadLetteredAt: null,
    createdAt: now,
  });

  const channel = MEMORY_CHANNELS.queue(cmd.queueName);
  store.notify(channel, undefined);
  wakeAt(store, channel, eligibleAt);
  wakeAt(store, channel, expiresAt);
}

/** Wake the queue worker when a message becomes eligible / reclaimable / expired later. */
function wakeAt(
  store: MemoryStore,
  channel: string,
  atMs: number | null,
): void {
  if (atMs !== null && atMs > store.nowMs()) {
    store.notifyAt(new Date(atMs), channel, undefined);
  }
}

/** Mark a live message dead-lettered in place. */
function markDeadLettered(
  msg: QueueMessageRow,
  reason: DeadLetterReason,
  now: number,
): boolean {
  if (msg.deadLetteredAt !== null) return false;
  msg.deadLetterReason = reason;
  msg.deadLetteredAt = now;
  msg.leaseOwner = null;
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
  | "endQueueAttempt"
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
      const row = queueTables(store, queueName).messages.get(deadLetterId);
      return row && row.deadLetteredAt !== null
        ? projectRow(mapDeadLetterRow(queueName, row), fields)
        : undefined;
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
      return row ? projectRow(row, fields) : undefined;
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
        row: query.fields ? projectRow(row, query.fields) : {},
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
      for (const msg of t.messages.values()) {
        if (msg.deadLetteredAt !== null) continue;
        const expired = msg.expiresAt !== null && msg.expiresAt <= now;
        if (expired && !store.holds(msg.leaseOwner) && markDeadLettered(msg, "ttl_expired", now)) {
          count++;
        }
      }
      return count;
    },

    async claimEligibleQueueMessages(queueName, workerId, limit, limits) {
      await store.enter();
      if (limit <= 0) return [];
      const t = queueTables(store, queueName);
      const now = store.nowMs();

      const candidates = [...t.messages.values()]
        .filter(
          (m) =>
            m.deadLetteredAt === null &&
            m.eligibleAt <= now &&
            (m.expiresAt === null || m.expiresAt > now) &&
            !store.holds(m.leaseOwner),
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
        // An attempt still running here was abandoned: its worker is gone.
        endQueueAttemptRow(
          t,
          msg.id,
          msg.attemptCount,
          { status: "interrupted", interruption: "worker_lost" },
          now,
        );
        // Its earlier attempts (the last one interrupted) used up the limit.
        if (limits.maxAttempts !== null && msg.cycleAttempts >= limits.maxAttempts) {
          markDeadLettered(msg, "max_attempts", now);
          continue;
        }
        msg.attemptCount += 1;
        msg.cycleAttempts += 1;
        msg.leaseOwner = workerId;

        // Write-ahead attempt row before the handler executes.
        t.attempts.push({
          ...runningAttemptColumns(msg.attemptCount, now),
          messageId: msg.id,
          deadLetter: false,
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
      const msg = t.messages.get(messageId);
      if (!msg || msg.deadLetteredAt !== null || msg.attemptCount !== attemptNumber) {
        return false;
      }

      t.messages.delete(messageId);
      deleteQueueAttempts(t, messageId);
      return true;
    },

    async endQueueAttempt(input) {
      await store.enter();
      const t = queueTables(store, input.queueName);
      const now = store.nowMs();

      for (const att of t.attempts) {
        if (
          att.messageId === input.messageId &&
          att.attemptNumber === input.attemptNumber &&
          att.status === "running"
        ) {
          endStoredAttempt(att, input.ending, now);
          att.deadLetter = input.deadLetterReason !== null;
        }
      }

      const msg = t.messages.get(input.messageId);
      if (!msg || msg.deadLetteredAt !== null || msg.attemptCount !== input.attemptNumber) {
        return false;
      }

      if (input.deadLetterReason !== null) {
        return markDeadLettered(msg, input.deadLetterReason, now);
      }

      msg.leaseOwner = null;
      msg.eligibleAt =
        input.retryAfterSeconds !== null && input.retryAfterSeconds > 0
          ? now + input.retryAfterSeconds * MS_PER_SECOND
          : now;
      wakeAt(store, MEMORY_CHANNELS.queue(input.queueName), msg.eligibleAt);
      return true;
    },

    // --- dead-letter operator actions ---------------------------------------

    async retryDeadLetter(raw, queueName, deadLetterId, spec) {
      await store.enter(raw);
      const t = queueTables(store, queueName);
      const dead = t.messages.get(deadLetterId);
      if (!dead || dead.deadLetteredAt === null) return { status: "not_found" };

      const now = store.nowMs();
      let expiresAt: number | null = null;
      let windowSecs: number | null = null;
      if (spec?.ttlSpecified) {
        // Explicit override (an explicit `null` TTL means "never expires").
        if (spec.expiresAt) {
          expiresAt = spec.expiresAt.getTime();
          windowSecs = Math.max(0, (expiresAt - now) / MS_PER_SECOND);
        } else if (spec.ttlSeconds !== null) {
          expiresAt = now + spec.ttlSeconds * MS_PER_SECOND;
          windowSecs = spec.ttlSeconds;
        }
      } else if (dead.originalWindowSecs !== null) {
        // Preserve the original TTL window, restarted from now.
        expiresAt = now + dead.originalWindowSecs * MS_PER_SECOND;
        windowSecs = dead.originalWindowSecs;
      }

      dead.deadLetterReason = null;
      dead.deadLetteredAt = null;
      dead.cycleAttempts = 0;
      dead.leaseOwner = null;
      dead.eligibleAt = now;
      dead.expiresAt = expiresAt;
      dead.originalWindowSecs = windowSecs;

      const channel = MEMORY_CHANNELS.queue(queueName);
      store.notify(channel, undefined);
      wakeAt(store, channel, expiresAt);
      return { status: "retried" };
    },

    async purgeDeadLetter(raw, queueName, deadLetterId) {
      await store.enter(raw);
      const t = queueTables(store, queueName);
      const dead = t.messages.get(deadLetterId);
      if (!dead || dead.deadLetteredAt === null) return { status: "not_found" };
      t.messages.delete(deadLetterId);
      deleteQueueAttempts(t, deadLetterId);
      return { status: "purged" };
    },

    async subscribeQueueNotify(queueName, callback) {
      await store.enter();
      return store.subscribeWake(MEMORY_CHANNELS.queue(queueName), callback);
    },
  };
}

// =============================================================================
// RETENTION SWEEP
// =============================================================================

export function sweepExpiredQueueRows(
  store: MemoryStore,
  batchSize: number,
): number {
  const deadLetterRetention = store.retention.deadLetters;
  if (typeof deadLetterRetention !== "number" || deadLetterRetention <= 0) {
    return 0;
  }

  const now = store.nowMs();
  const cutoff = now - deadLetterRetention * MS_PER_SECOND;
  let total = 0;

  for (const t of store.statesByPrefix<QueueTables>("queue:")) {
    const purged = new Set<string>();
    for (const msg of t.messages.values()) {
      if (purged.size >= batchSize) break;
      if (msg.deadLetteredAt !== null && msg.deadLetteredAt < cutoff) {
        purged.add(msg.id);
      }
    }
    for (const id of purged) t.messages.delete(id);
    if (purged.size > 0) {
      t.attempts = t.attempts.filter((att) => !purged.has(att.messageId));
    }
    total += purged.size;
  }
  return total;
}

/**
 * When a message of `queueName` that no worker holds next becomes
 * deliverable or expires, after now.
 */
export function nextQueueDueAt(store: MemoryStore, queueName: string): Date | null {
  const now = store.nowMs();
  const times: (number | null)[] = [];
  for (const msg of queueTables(store, queueName).messages.values()) {
    if (msg.deadLetteredAt !== null || store.holds(msg.leaseOwner)) continue;
    times.push(msg.eligibleAt, msg.expiresAt);
  }
  return earliestAfter(now, times);
}
