import { MS_PER_SECOND } from "../../internal/clock";
import { evaluatePredicateInMemory } from "../../internal/predicate-eval";
import {
  RETRY_LIMIT_ERROR,
  type AttemptEnding,
  type StorageBackend,
  type StorageSchemaCatalog,
  type TopicConsumerState,
  type TopicFetchedRecord,
  type WorkflowOutboundCommand,
} from "../../internal/storage-backend";
import { deriveStableInt32 } from "../../internal/stable-hash";
import type {
  AttemptInterruption,
  AttemptStatus,
  JsonInput,
  TopicConsumerAttempt,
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
    /** When the first attempt at this position started. */
    firstStartedAt: number;
    /** Its row in `attempts`. */
    rowId: number;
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
  status: Exclude<AttemptStatus, "cancelled">;
  startedAt: number;
  endedAt: number | null;
  /** The error fields are set when `status` is `failed`. */
  errorType: string | null;
  errorMessage: string | null;
  errorDetails: unknown;
  interruption: AttemptInterruption | null;
}

interface TopicTables {
  records: TopicRecordRow[];
  consumers: Map<string, TopicConsumerRecord>;
  attempts: TopicAttemptRow[];
  /** `topic_<name>_meta`: high-water mark of records removed by the retention sweep. */
  purgedXid: number;
  purgedId: number;
  /** Skips and deletes left for the holders of consumers, by consumer, in arrival order. */
  inbox: Map<string, ConsumerSignal[]>;
}

/** What an outsider left for the worker holding a consumer. */
type ConsumerSignal = "skip" | "delete";

function topicTables(store: MemoryStore, topicName: string): TopicTables {
  return store.state<TopicTables>(`topic:${topicName}`, () => ({
    records: [],
    consumers: new Map(),
    attempts: [],
    purgedXid: 0,
    purgedId: 0,
    inbox: new Map(),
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

function mapAttemptRow(row: TopicAttemptRow): TopicConsumerAttempt {
  return {
    attemptNumber: row.attemptNumber,
    status: row.status,
    startedAt: new Date(row.startedAt),
    endedAt: row.endedAt === null ? null : new Date(row.endedAt),
    error:
      row.status === "failed"
        ? {
            type: row.errorType,
            message: row.errorMessage,
            details: jsonClone(row.errorDetails) as JsonInput | undefined,
          }
        : null,
    interruption: row.interruption,
  };
}

/** End a topic attempt row that is still running. */
function endTopicAttemptRow(
  row: TopicAttemptRow | undefined,
  ending:
    | AttemptEnding
    | { readonly status: "succeeded" }
    | { readonly status: "interrupted"; readonly interruption: AttemptInterruption },
  now: number,
): void {
  if (!row || row.status !== "running") return;
  row.status = ending.status;
  row.endedAt = now;
  if (ending.status === "failed") {
    row.errorType = ending.errorType;
    row.errorMessage = ending.message;
    row.errorDetails = jsonClone(ending.details);
  }
  row.interruption = ending.status === "interrupted" ? ending.interruption : null;
}

/** The row of a consumer's latest attempt, if it is attempt `attemptNumber`. */
function latestAttemptRow(
  t: TopicTables,
  consumer: TopicConsumerRecord,
  attemptNumber?: number,
): TopicAttemptRow | undefined {
  const latest = consumer.attempt;
  if (!latest) return undefined;
  if (attemptNumber !== undefined && latest.number !== attemptNumber) return undefined;
  return t.attempts.find((row) => row.id === latest.rowId);
}

/** Skip a consumer past `(toXid, toId)`, or halt it there with `error`. */
function applyTopicDisposition(
  consumer: TopicConsumerRecord,
  disposition: "retry" | "skip" | "halt",
  toXid: number,
  toId: number,
  error: WorkflowErrorEnvelope,
  now: number,
): void {
  if (disposition === "skip") {
    resetConsumerCursor(consumer, toXid, toId, now);
  } else if (disposition === "halt") {
    consumer.status = "halted";
    consumer.lastError = jsonClone(error);
    consumer.haltedToXid = toXid;
    consumer.haltedToId = toId;
    consumer.updatedAt = now;
  }
}

function mappedAttempts(
  store: MemoryStore,
  topicName: string,
  consumerName: string,
): TopicConsumerAttempt[] {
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
  | "endTopicConsumerAttempt"
  | "startTopicConsumerAttempt"
  | "skipTopicConsumer"
  | "deleteTopicConsumer"
  | "applyTopicConsumerInbox"
  | "settleTopicConsumerInbox"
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
      const idOf = new Map<TopicConsumerAttempt, number>();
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

    async tryAcquireTopicConsumerLock(topicName, lockId) {
      await store.enter();
      if (heldLocks.has(lockId)) return null;
      heldLocks.add(lockId);
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        heldLocks.delete(lockId);
        // A standby instance of the consumer can take over now.
        store.notify(MEMORY_CHANNELS.topic(topicName), "released");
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
        // Every stored record is committed: none is ever held back.
        return {
          records: [],
          ceilingXid: null,
          ceilingId: null,
          reachedCeiling: true,
          heldBack: false,
        };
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
        heldBack: false,
      };
    },

    async commitTopicConsumerCursor(topicName, consumerName, xid, id, succeededAttempt) {
      await store.enter();
      const t = topicTables(store, topicName);
      const consumer = t.consumers.get(consumerName);
      if (consumer && succeededAttempt !== null) {
        endTopicAttemptRow(
          latestAttemptRow(t, consumer, succeededAttempt),
          { status: "succeeded" },
          store.nowMs(),
        );
      }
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
      // An attempt still running was abandoned by a worker that stopped
      // without recording an outcome.
      endTopicAttemptRow(
        latestAttemptRow(t, consumer),
        { status: "interrupted", interruption: "worker_lost" },
        now,
      );

      const fromXid = Number(input.fromXid);
      const toXid = Number(input.toXid);
      const previous = consumer.attempt;
      const samePosition =
        previous !== null &&
        previous.fromXid === fromXid &&
        previous.fromId === input.fromId;
      const attemptsSoFar = previous && samePosition ? previous.number : 0;
      const firstStartedAt =
        previous && samePosition ? previous.firstStartedAt : now;

      const { maxAttempts, totalTimeoutSeconds } = input.limits;
      const exhausted =
        attemptsSoFar >= 1 &&
        ((maxAttempts !== null && attemptsSoFar >= maxAttempts) ||
          (totalTimeoutSeconds !== null &&
            now - firstStartedAt >= totalTimeoutSeconds * MS_PER_SECOND));
      if (exhausted) {
        applyTopicDisposition(
          consumer,
          input.onRetriesExhausted,
          toXid,
          input.toId,
          RETRY_LIMIT_ERROR,
          now,
        );
        return { kind: "exhausted", disposition: input.onRetriesExhausted };
      }

      const rowId = store.nextSeq(`topic:${input.topicName}:attempt_id`);
      const attemptNumber = attemptsSoFar + 1;
      t.attempts.push({
        id: rowId,
        consumerName: input.consumerName,
        fromXid,
        fromId: input.fromId,
        toXid,
        toId: input.toId,
        attemptNumber,
        status: "running",
        startedAt: now,
        endedAt: null,
        errorType: null,
        errorMessage: null,
        errorDetails: undefined,
        interruption: null,
      });
      consumer.attempt = {
        fromXid,
        fromId: input.fromId,
        toXid,
        toId: input.toId,
        number: attemptNumber,
        firstStartedAt,
        rowId,
      };
      return {
        kind: "started",
        attemptNumber,
        startedAt: new Date(now),
        elapsedMs: now - firstStartedAt,
      };
    },

    async endTopicConsumerAttempt(input) {
      await store.enter();
      const t = topicTables(store, input.topicName);
      const consumer = t.consumers.get(input.consumerName);
      if (!consumer) return false;

      const now = store.nowMs();
      endTopicAttemptRow(
        latestAttemptRow(t, consumer, input.attemptNumber),
        input.ending,
        now,
      );
      const batch = consumer.attempt;
      if (batch && batch.number === input.attemptNumber) {
        applyTopicDisposition(
          consumer,
          input.disposition,
          batch.toXid,
          batch.toId,
          input.ending.status === "failed"
            ? {
                type: input.ending.errorType,
                message: input.ending.message,
                details: input.ending.details as WorkflowErrorEnvelope["details"],
              }
            : RETRY_LIMIT_ERROR,
          now,
        );
      }
      return true;
    },

    // --- consumer operator actions ------------------------------------------

    async skipTopicConsumer(raw, topicName, consumerName) {
      await store.enter(raw);
      const t = topicTables(store, topicName);
      const consumer = t.consumers.get(consumerName);
      if (!consumer) return { status: "not_found" };
      if (heldLocks.has(consumer.lockId)) {
        queueConsumerSignal(store, t, topicName, consumerName, "skip");
        return { status: "signalled" };
      }
      if (!applyConsumerSignals(store, t, topicName, consumerName, ["skip"])) {
        return { status: "not_found" };
      }
      return { status: "skipped" };
    },

    async deleteTopicConsumer(raw, topicName, consumerName) {
      await store.enter(raw);
      const t = topicTables(store, topicName);
      const consumer = t.consumers.get(consumerName);
      if (!consumer) return { status: "not_found" };
      if (heldLocks.has(consumer.lockId)) {
        queueConsumerSignal(store, t, topicName, consumerName, "delete");
        return { status: "signalled" };
      }
      applyConsumerSignals(store, t, topicName, consumerName, ["delete"]);
      return { status: "deleted" };
    },

    async applyTopicConsumerInbox(topicName, consumerName) {
      await store.enter();
      const t = topicTables(store, topicName);
      applyConsumerSignals(store, t, topicName, consumerName, []);
      const consumer = t.consumers.get(consumerName);
      return consumer ? mapConsumerState(consumer) : null;
    },

    async settleTopicConsumerInbox(topicName, consumerName) {
      await store.enter();
      const t = topicTables(store, topicName);
      if (!t.inbox.has(consumerName)) return true;
      const consumer = t.consumers.get(consumerName);
      if (consumer && heldLocks.has(consumer.lockId)) return false;
      applyConsumerSignals(store, t, topicName, consumerName, []);
      return true;
    },

    async subscribeTopicNotify(topicName, callback) {
      await store.enter();
      return store.subscribe(MEMORY_CHANNELS.topic(topicName), callback);
    },
  };
}

// =============================================================================
// CONSUMER INBOX
//
// The worker holding a consumer's lock is the only one that changes it. An
// outsider's skip or delete of a held consumer waits in its inbox until the
// holder applies it, between batches; one nobody holds is applied by the
// outsider, after anything a lost holder left behind.
// =============================================================================

/** Leave `signal` for the holder of `consumerName`, unless one of its kind already waits. */
function queueConsumerSignal(
  store: MemoryStore,
  t: TopicTables,
  topicName: string,
  consumerName: string,
  signal: ConsumerSignal,
): void {
  const waiting = t.inbox.get(consumerName) ?? [];
  if (!waiting.includes(signal)) waiting.push(signal);
  t.inbox.set(consumerName, waiting);
  store.notify(MEMORY_CHANNELS.topic(topicName), `inbox:${consumerName}`);
}

/**
 * Apply what waits in the inbox of `consumerName`, then `more`, in order.
 * Returns whether the consumer still exists.
 */
function applyConsumerSignals(
  store: MemoryStore,
  t: TopicTables,
  topicName: string,
  consumerName: string,
  more: readonly ConsumerSignal[],
): boolean {
  const signals = [...(t.inbox.get(consumerName) ?? []), ...more];
  t.inbox.delete(consumerName);
  for (const signal of signals) {
    const consumer = t.consumers.get(consumerName);
    if (!consumer) return false;
    if (signal === "skip") {
      skipConsumer(store, t, topicName, consumer);
    } else {
      t.consumers.delete(consumerName);
      t.attempts = t.attempts.filter((row) => row.consumerName !== consumerName);
      store.notify(MEMORY_CHANNELS.topic(topicName), `deleted:${consumerName}`);
    }
  }
  return t.consumers.has(consumerName);
}

/**
 * Reactivate a consumer past whatever stopped it: the batch it halted on, the
 * purged gap of an expired offset, or otherwise its next record.
 */
function skipConsumer(
  store: MemoryStore,
  t: TopicTables,
  topicName: string,
  consumer: TopicConsumerRecord,
): void {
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
  store.notify(MEMORY_CHANNELS.topic(topicName), `skipped:${consumer.name}`);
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
    const cutoff = now - topic.retention * MS_PER_SECOND;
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
