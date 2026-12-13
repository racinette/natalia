import { WORKER_LOST_FAILURE } from "../../internal/abandoned-attempts";
import { evaluatePredicateInMemory } from "../../internal/predicate-eval";
import type {
  StorageBackend,
  StorageSchemaCatalog,
  TopicConsumerState,
  TopicFetchedRecord,
  WorkflowOutboundCommand,
} from "../../internal/storage-backend";
import { deriveStableInt32 } from "../../internal/stable-hash";
import type {
  Attempt,
  TopicConsumerRow,
  TopicConsumerStatus,
  WorkflowErrorEnvelope,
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
// TABLES (one set per topic; all timestamps are epoch milliseconds)
//
// `xid` stands in for PostgreSQL's `xid8`: a store-wide monotonic number,
// exposed as a decimal string. Every stored record is committed, so there is
// no snapshot-visibility filter; `(xid, id)` ordering equals append order.
// =============================================================================

interface TopicRecordRow {
  xid: number;
  id: number;
  record: unknown;
  metadata: unknown;
  createdAt: number;
}

interface TopicConsumerRecord {
  name: string;
  lockId: number;
  status: TopicConsumerStatus;
  lastXid: number;
  lastId: number;
  haltedToXid: number | null;
  haltedToId: number | null;
  lastError: WorkflowErrorEnvelope | null;
  updatedAt: number;
  /** The latest attempt, at the batch starting at `attempt.fromXid/fromId`. */
  attempt: {
    fromXid: number;
    fromId: number;
    toXid: number;
    toId: number;
    number: number;
    startedAt: number;
    /** When the first attempt at this position started. */
    firstStartedAt: number;
    /** Started and not yet failed: its outcome is not recorded. */
    open: boolean;
  } | null;
}

interface TopicAttemptRow {
  id: number;
  consumerName: string;
  fromXid: number;
  fromId: number;
  toXid: number;
  toId: number;
  attemptNumber: number;
  errorType: string | null;
  errorMessage: string | null;
  errorDetails: unknown;
  startedAt: number;
  failedAt: number;
}

interface TopicTables {
  records: TopicRecordRow[];
  consumers: Map<string, TopicConsumerRecord>;
  attempts: TopicAttemptRow[];
  /** `topic_<name>_meta`: high-water mark of records removed by the retention sweep. */
  purgedXid: number;
  purgedId: number;
}

function topicTables(store: MemoryStore, topicName: string): TopicTables {
  return store.state<TopicTables>(`topic:${topicName}`, () => ({
    records: [],
    consumers: new Map(),
    attempts: [],
    purgedXid: 0,
    purgedId: 0,
  }))();
}

/** Row-value comparison `(ax, ai) <=> (bx, bi)`. */
function compareCursor(ax: number, ai: number, bx: number, bi: number): number {
  return ax - bx || ai - bi;
}

// =============================================================================
// ROW MAPPING
// =============================================================================

function mapConsumerRow(topicName: string, row: TopicConsumerRecord): TopicConsumerRow {
  return {
    topicName,
    name: row.name,
    status: row.status,
    lastId: row.lastId,
    lastError: jsonClone(row.lastError),
    updatedAt: new Date(row.updatedAt),
  };
}

function mappedConsumers(store: MemoryStore, topicName: string): TopicConsumerRow[] {
  return [...topicTables(store, topicName).consumers.values()].map((row) =>
    mapConsumerRow(topicName, row),
  );
}

function mapConsumerState(row: TopicConsumerRecord): TopicConsumerState {
  return {
    name: row.name,
    lockId: row.lockId,
    status: row.status,
    lastXid: String(row.lastXid),
    lastId: row.lastId,
    updatedAt: new Date(row.updatedAt),
  };
}

function mapAttemptRow(row: TopicAttemptRow): Attempt {
  return {
    attemptNumber: row.attemptNumber,
    startedAt: new Date(row.startedAt),
    failedAt: new Date(row.failedAt),
    message: row.errorMessage,
    type: row.errorType,
    details: jsonClone(row.errorDetails) as Attempt["details"],
  };
}

function mappedAttempts(
  store: MemoryStore,
  topicName: string,
  consumerName: string,
): Attempt[] {
  return topicTables(store, topicName)
    .attempts.filter((row) => row.consumerName === consumerName)
    .map(mapAttemptRow);
}

// =============================================================================
// SHARED MUTATIONS
// =============================================================================

type TopicPublishCommand = Extract<
  WorkflowOutboundCommand,
  { readonly kind: "topic_publish" }
>;

function publishTopicRecord(store: MemoryStore, cmd: TopicPublishCommand): void {
  topicTables(store, cmd.topicName).records.push({
    xid: store.nextSeq("topic:xid"),
    id: store.nextSeq(`topic:${cmd.topicName}:record_id`),
    record: jsonClone(cmd.record),
    metadata: jsonClone(cmd.metadata),
    createdAt: store.nowMs(),
  });
  store.notify(MEMORY_CHANNELS.topic(cmd.topicName), "published");
}

/** Cursor positioned just before `record` (so that `record` is the next one read). */
function cursorBefore(record: TopicRecordRow): { xid: number; id: number } {
  return { xid: record.xid, id: Math.max(0, record.id - 1) };
}

function resetConsumerCursor(
  consumer: TopicConsumerRecord,
  xid: number,
  id: number,
  now: number,
): void {
  consumer.lastXid = xid;
  consumer.lastId = id;
  consumer.lastError = null;
  consumer.haltedToXid = null;
  consumer.haltedToId = null;
  consumer.updatedAt = now;
}

// =============================================================================
// BACKEND OPERATIONS
// =============================================================================

type TopicOps = Pick<
  StorageBackend<MemoryTransaction>,
  | "fetchTopicConsumerRow"
  | "findTopicConsumers"
  | "countTopicConsumers"
  | "fetchTopicAttemptRow"
  | "findTopicAttempts"
  | "countTopicAttempts"
  | "ensureTopicConsumer"
  | "tryAcquireTopicConsumerLock"
  | "fetchTopicConsumerState"
  | "checkAndHandleTopicOffsetExpiry"
  | "fetchNextTopicRecords"
  | "commitTopicConsumerCursor"
  | "recordTopicConsumerAttemptFailure"
  | "startTopicConsumerAttempt"
  | "skipTopicConsumer"
  | "deleteTopicConsumer"
  | "subscribeTopicNotify"
>;

export function createTopicOps(store: MemoryStore): TopicOps {
  store.links.publishTopicRecord = (cmd) => {
    publishTopicRecord(store, cmd);
  };

  // Consumer singleton locks are session state (advisory locks in PostgreSQL),
  // deliberately kept outside the transactional table state.
  const heldLocks = new Set<number>();

  return {
    // --- consumers (operator reads) -----------------------------------------

    async fetchTopicConsumerRow(raw, topicName, consumerName, fields) {
      await store.enter(raw);
      const row = topicTables(store, topicName).consumers.get(consumerName);
      return row ? projectRow(mapConsumerRow(topicName, row), fields) : undefined;
    },

    async findTopicConsumers(raw, topicName, query) {
      await store.enter(raw);
      const rows = queryRows(mappedConsumers(store, topicName), query, (a, b) =>
        compareText(a.name, b.name),
      );
      return rows.map((row) => ({
        name: row.name,
        row: query.fields ? projectRow(row, query.fields) : {},
      }));
    },

    async countTopicConsumers(raw, topicName, where) {
      await store.enter(raw);
      return countRows(mappedConsumers(store, topicName), where);
    },

    // --- consumer attempts (operator reads) ---------------------------------

    async fetchTopicAttemptRow(raw, topicName, consumerName, attemptId, fields) {
      await store.enter(raw);
      const row = topicTables(store, topicName).attempts.find(
        (r) => r.consumerName === consumerName && r.id === attemptId,
      );
      return row ? projectRow(mapAttemptRow(row), fields) : undefined;
    },

    async findTopicAttempts(raw, topicName, consumerName, query) {
      await store.enter(raw);
      const idOf = new Map<Attempt, number>();
      for (const stored of topicTables(store, topicName).attempts) {
        if (stored.consumerName === consumerName) {
          idOf.set(mapAttemptRow(stored), stored.id);
        }
      }
      const rows = queryRows(
        [...idOf.keys()],
        query,
        (a, b) => a.attemptNumber - b.attemptNumber || idOf.get(a)! - idOf.get(b)!,
      );
      return rows.map((row) => ({
        id: idOf.get(row)!,
        row: query.fields ? projectRow(row, query.fields) : {},
      }));
    },

    async countTopicAttempts(raw, topicName, consumerName, where) {
      await store.enter(raw);
      return countRows(mappedAttempts(store, topicName, consumerName), where);
    },

    // --- worker runtime -----------------------------------------------------

    async ensureTopicConsumer(topicName, consumerName) {
      await store.enter();
      const consumers = topicTables(store, topicName).consumers;
      let consumer = consumers.get(consumerName);
      if (!consumer) {
        consumer = {
          name: consumerName,
          lockId: deriveStableInt32(`memory:${topicName}:${consumerName}`),
          status: "active",
          lastXid: 0,
          lastId: 0,
          haltedToXid: null,
          haltedToId: null,
          lastError: null,
          updatedAt: store.nowMs(),
          attempt: null,
        };
        consumers.set(consumerName, consumer);
      }
      return mapConsumerState(consumer);
    },

    async tryAcquireTopicConsumerLock(_topicName, lockId) {
      await store.enter();
      if (heldLocks.has(lockId)) return null;
      heldLocks.add(lockId);
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        heldLocks.delete(lockId);
      };
    },

    async fetchTopicConsumerState(topicName, consumerName) {
      await store.enter();
      const consumer = topicTables(store, topicName).consumers.get(consumerName);
      return consumer ? mapConsumerState(consumer) : null;
    },

    async checkAndHandleTopicOffsetExpiry(
      topicName,
      consumerName,
      policy,
    ) {
      await store.enter();
      const t = topicTables(store, topicName);
      const consumer = t.consumers.get(consumerName);
      if (!consumer) return null;

      const { status, lastXid, lastId } = consumer;
      const unchanged = {
        expired: false,
        status,
        lastXid: String(lastXid),
        lastId,
      };
      if (status !== "active" || lastId <= 0) return unchanged;

      const now = store.nowMs();
      const oldest = t.records[0];

      // The cursor sits behind the purged watermark: records it never read are gone.
      const expired =
        t.purgedId > 0 &&
        compareCursor(lastXid, lastId, t.purgedXid, t.purgedId) < 0;
      let target = { xid: t.purgedXid, id: t.purgedId };

      if (!expired) return unchanged;

      // Safe resume point: just before the oldest surviving record (or at `purged`).
      if (oldest) {
        const before = cursorBefore(oldest);
        if (compareCursor(before.xid, before.id, target.xid, target.id) > 0) {
          target = before;
        }
      }

      if (policy === "skip") {
        resetConsumerCursor(consumer, target.xid, target.id, now);
        return {
          expired: true,
          status: "active",
          lastXid: String(target.xid),
          lastId: target.id,
        };
      }

      consumer.status = "offset_expired";
      consumer.lastError = jsonClone<WorkflowErrorEnvelope>({
        type: "OffsetExpired",
        message: `Topic "${topicName}" records after cursor (${lastXid}, ${lastId}) expired before consumer "${consumerName}" read them`,
        details: { lastId, targetId: target.id },
      });
      consumer.haltedToXid = target.xid;
      consumer.haltedToId = target.id;
      consumer.updatedAt = now;
      return {
        expired: true,
        status: "offset_expired",
        lastXid: String(lastXid),
        lastId,
      };
    },

    async fetchNextTopicRecords(input) {
      await store.enter();
      const afterXid = Number(input.afterXid);
      const pending = topicTables(store, input.topicName).records.filter(
        (r) => compareCursor(r.xid, r.id, afterXid, input.afterId) > 0,
      );
      const ceiling = pending.at(-1);
      if (!ceiling) {
        return { records: [], ceilingXid: null, ceilingId: null, reachedCeiling: true };
      }

      // Fetch one row beyond the limit to learn whether more matches remain.
      const matched: TopicFetchedRecord[] = [];
      const limitPlusOne = Math.max(1, input.limit) + 1;
      for (const r of pending) {
        if (matched.length >= limitPlusOne) break;
        if (
          evaluatePredicateInMemory(
            { record: r.record, metadata: r.metadata },
            input.filter,
          )
        ) {
          matched.push({
            xid: String(r.xid),
            id: r.id,
            record: jsonClone(r.record),
            metadata: jsonClone(r.metadata),
          });
        }
      }

      const hasMore = matched.length > input.limit;
      return {
        records: hasMore ? matched.slice(0, input.limit) : matched,
        ceilingXid: String(ceiling.xid),
        ceilingId: ceiling.id,
        reachedCeiling: !hasMore,
      };
    },

    async commitTopicConsumerCursor(topicName, consumerName, xid, id) {
      await store.enter();
      const consumer = topicTables(store, topicName).consumers.get(consumerName);
      const nextXid = Number(xid);
      if (
        !consumer ||
        consumer.status !== "active" ||
        compareCursor(nextXid, id, consumer.lastXid, consumer.lastId) < 0
      ) {
        return false;
      }
      consumer.lastXid = nextXid;
      consumer.lastId = id;
      consumer.updatedAt = store.nowMs();
      return true;
    },

    async startTopicConsumerAttempt(input) {
      await store.enter();
      const t = topicTables(store, input.topicName);
      const consumer = t.consumers.get(input.consumerName);
      if (!consumer) return null;

      const now = store.nowMs();
      const fromXid = Number(input.fromXid);
      const previous = consumer.attempt;
      const samePosition =
        previous !== null &&
        previous.fromXid === fromXid &&
        previous.fromId === input.fromId;
      if (previous && samePosition && previous.open) {
        t.attempts.push({
          id: store.nextSeq(`topic:${input.topicName}:attempt_id`),
          consumerName: input.consumerName,
          fromXid: previous.fromXid,
          fromId: previous.fromId,
          toXid: previous.toXid,
          toId: previous.toId,
          attemptNumber: previous.number,
          errorType: WORKER_LOST_FAILURE.errorType,
          errorMessage: WORKER_LOST_FAILURE.message,
          errorDetails: jsonClone(WORKER_LOST_FAILURE.details),
          startedAt: previous.startedAt,
          failedAt: now,
        });
      }
      const firstStartedAt =
        previous && samePosition ? previous.firstStartedAt : now;
      consumer.attempt = {
        fromXid,
        fromId: input.fromId,
        toXid: Number(input.toXid),
        toId: input.toId,
        number: previous && samePosition ? previous.number + 1 : 1,
        startedAt: now,
        firstStartedAt,
        open: true,
      };
      return {
        attemptNumber: consumer.attempt.number,
        startedAt: new Date(now),
        elapsedMs: now - firstStartedAt,
      };
    },

    async recordTopicConsumerAttemptFailure(input) {
      await store.enter();
      const t = topicTables(store, input.topicName);
      const consumer = t.consumers.get(input.consumerName);
      if (!consumer) return false;

      const now = store.nowMs();
      if (consumer.attempt && consumer.attempt.number === input.attemptNumber) {
        consumer.attempt.open = false;
      }
      const toXid = Number(input.toXid);
      t.attempts.push({
        id: store.nextSeq(`topic:${input.topicName}:attempt_id`),
        consumerName: input.consumerName,
        fromXid: Number(input.fromXid),
        fromId: input.fromId,
        toXid,
        toId: input.toId,
        attemptNumber: input.attemptNumber,
        errorType: input.errorType,
        errorMessage: input.errorMessage,
        errorDetails: jsonClone(input.errorDetails),
        startedAt: input.startedAt.getTime(),
        failedAt: now,
      });

      if (input.disposition === "skip") {
        resetConsumerCursor(consumer, toXid, input.toId, now);
      } else if (input.disposition === "halt") {
        consumer.status = "halted";
        consumer.lastError = jsonClone<WorkflowErrorEnvelope>({
          type: input.errorType,
          message: input.errorMessage,
          details: input.errorDetails as WorkflowErrorEnvelope["details"],
        });
        consumer.haltedToXid = toXid;
        consumer.haltedToId = input.toId;
        consumer.updatedAt = now;
      }
      return true;
    },

    // --- consumer operator actions ------------------------------------------

    async skipTopicConsumer(raw, topicName, consumerName) {
      await store.enter(raw);
      const t = topicTables(store, topicName);
      const consumer = t.consumers.get(consumerName);
      if (!consumer) return { status: "not_found" };

      let next = { xid: consumer.lastXid, id: consumer.lastId };
      if (consumer.haltedToXid !== null && consumer.haltedToId !== null) {
        // Jump past the batch the consumer halted on.
        next = { xid: consumer.haltedToXid, id: consumer.haltedToId };
      } else if (consumer.status === "offset_expired") {
        next = { xid: t.purgedXid, id: t.purgedId };
        const oldest = t.records[0];
        if (oldest) {
          const before = cursorBefore(oldest);
          if (compareCursor(before.xid, before.id, next.xid, next.id) > 0) {
            next = before;
          }
        }
      } else {
        // Not halted: skip exactly the next record, if there is one.
        const nextRecord = t.records.find(
          (r) => compareCursor(r.xid, r.id, next.xid, next.id) > 0,
        );
        if (nextRecord) next = { xid: nextRecord.xid, id: nextRecord.id };
      }

      consumer.status = "active";
      resetConsumerCursor(consumer, next.xid, next.id, store.nowMs());
      store.notify(MEMORY_CHANNELS.topic(topicName), `skipped:${consumerName}`);
      return { status: "skipped" };
    },

    async deleteTopicConsumer(raw, topicName, consumerName) {
      await store.enter(raw);
      const t = topicTables(store, topicName);
      if (!t.consumers.delete(consumerName)) return { status: "not_found" };
      t.attempts = t.attempts.filter((row) => row.consumerName !== consumerName);
      store.notify(MEMORY_CHANNELS.topic(topicName), `deleted:${consumerName}`);
      return { status: "deleted" };
    },

    async subscribeTopicNotify(topicName, callback) {
      await store.enter();
      return store.subscribe(MEMORY_CHANNELS.topic(topicName), callback);
    },
  };
}

// =============================================================================
// RETENTION SWEEP
// =============================================================================

export function sweepExpiredTopicRows(
  store: MemoryStore,
  catalog: StorageSchemaCatalog,
  batchSize: number,
): number {
  const now = store.nowMs();
  let total = 0;

  for (const topic of catalog.topicsByName.values()) {
    if (typeof topic.retention !== "number" || topic.retention <= 0) continue;
    const t = topicTables(store, topic.name);
    const cutoff = now - topic.retention * 1000;
    const { kept, removed } = removeBatch(
      t.records,
      (r) => r.createdAt < cutoff,
      batchSize,
    );
    t.records = kept;
    total += removed.length;

    // Advance the purged watermark to the highest removed `(xid, id)`.
    const maxRemoved = removed.at(-1);
    if (
      maxRemoved &&
      compareCursor(maxRemoved.xid, maxRemoved.id, t.purgedXid, t.purgedId) > 0
    ) {
      t.purgedXid = maxRemoved.xid;
      t.purgedId = maxRemoved.id;
    }
  }
  return total;
}
