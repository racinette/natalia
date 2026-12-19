import { MS_PER_SECOND } from "../../internal/clock";
import { evaluatePredicateInMemory } from "../../internal/predicate-eval";
import {
  RETRY_LIMIT_ERROR,
  type AttemptEnding,
  type StorageBackend,
  type TopicConsumerState,
  type TopicFetchedRecord,
  type WorkflowOutboundCommand,
} from "../../internal/storage-backend";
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
  type MemoryTopicChannelEvent,
  type MemoryTransaction,
} from "./store";

const TOPIC_WAKE_EVENT: MemoryTopicChannelEvent = { kind: "wake" };

// =============================================================================
// TABLES (one set per topic; all timestamps are epoch milliseconds)
//
// Every stored record is committed immediately, so there is no
// snapshot-visibility filter; `id` ordering equals append order.
// =============================================================================

/** In-memory topic cursor: the append-order record `id`. */
export type MemoryTopicCursor = number;

interface TopicRecordRow {
  id: number;
  record: unknown;
  metadata: unknown;
  createdAt: number;
}

interface TopicConsumerRecord {
  name: string;
  status: TopicConsumerStatus;
  lastId: number;
  haltedToId: number | null;
  lastError: WorkflowErrorEnvelope | null;
  updatedAt: number;
  /** The latest attempt, at the batch starting at `attempt.fromId`. */
  attempt: {
    fromId: number;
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
  fromId: number;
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
    purgedId: 0,
    inbox: new Map(),
  }))();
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

function mapConsumerState(
  row: TopicConsumerRecord,
): TopicConsumerState<MemoryTopicCursor> {
  return {
    name: row.name,
    status: row.status,
    cursor: row.lastId,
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

/** Skip a consumer past `toId`, or halt it there with `error`. */
function applyTopicDisposition(
  consumer: TopicConsumerRecord,
  disposition: "retry" | "skip" | "halt",
  toId: number,
  error: WorkflowErrorEnvelope,
  now: number,
): void {
  if (disposition === "skip") {
    resetConsumerCursor(consumer, toId, now);
  } else if (disposition === "halt") {
    consumer.status = "halted";
    consumer.lastError = jsonClone(error);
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
    id: store.nextSeq(`topic:${cmd.topicName}:record_id`),
    record: jsonClone(cmd.record),
    metadata: jsonClone(cmd.metadata),
    createdAt: store.nowMs(),
  });
  store.notify(MEMORY_CHANNELS.topic(cmd.topicName), TOPIC_WAKE_EVENT);
}

/** Cursor positioned just before `record` (so that `record` is the next one read). */
function cursorBefore(record: TopicRecordRow): MemoryTopicCursor {
  return Math.max(0, record.id - 1);
}

function resetConsumerCursor(
  consumer: TopicConsumerRecord,
  id: number,
  now: number,
): void {
  consumer.lastId = id;
  consumer.lastError = null;
  consumer.haltedToId = null;
  consumer.updatedAt = now;
}

// =============================================================================
// BACKEND OPERATIONS
// =============================================================================

type TopicOps = Pick<
  StorageBackend<MemoryTransaction, MemoryTopicCursor>,
  | "compareTopicCursors"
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
  const heldLocks = new Set<string>();
  const lockKey = (topicName: string, consumerName: string): string =>
    `${topicName.length}:${topicName}:${consumerName}`;

  return {
    compareTopicCursors(a, b) {
      return a - b;
    },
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
          status: "active",
          lastId: 0,
          haltedToId: null,
          lastError: null,
          updatedAt: store.nowMs(),
          attempt: null,
        };
        consumers.set(consumerName, consumer);
      }
      return mapConsumerState(consumer);
    },

    async tryAcquireTopicConsumerLock(topicName, consumerName) {
      await store.enter();
      if (!topicTables(store, topicName).consumers.has(consumerName)) {
        return { status: "deleted" };
      }
      const key = lockKey(topicName, consumerName);
      if (heldLocks.has(key)) return { status: "held" };
      heldLocks.add(key);
      let released = false;
      return {
        status: "acquired",
        release: async () => {
          if (released) return;
          released = true;
          heldLocks.delete(key);
          // A standby instance of the consumer can take over now.
          store.notify(MEMORY_CHANNELS.topic(topicName), TOPIC_WAKE_EVENT);
        },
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

      const { status, lastId } = consumer;
      const unchanged = {
        expired: false,
        status,
        cursor: lastId,
      };
      if (status !== "active" || lastId <= 0) return unchanged;

      const now = store.nowMs();
      const oldest = t.records[0];

      // The cursor sits behind the purged watermark: records it never read are gone.
      const expired = t.purgedId > 0 && lastId < t.purgedId;
      let target = t.purgedId;

      if (!expired) return unchanged;

      // Safe resume point: just before the oldest surviving record (or at `purged`).
      if (oldest) {
        const before = cursorBefore(oldest);
        if (before > target) {
          target = before;
        }
      }

      if (policy === "skip") {
        resetConsumerCursor(consumer, target, now);
        return {
          expired: true,
          status: "active",
          cursor: target,
        };
      }

      consumer.status = "offset_expired";
      consumer.lastError = jsonClone<WorkflowErrorEnvelope>({
        type: "OffsetExpired",
        message: `Topic "${topicName}" records after cursor ${lastId} expired before consumer "${consumerName}" read them`,
        details: { lastId, targetId: target },
      });
      consumer.haltedToId = target;
      consumer.updatedAt = now;
      return {
        expired: true,
        status: "offset_expired",
        cursor: lastId,
      };
    },

    async fetchNextTopicRecords(input) {
      await store.enter();
      const pending = topicTables(store, input.topicName).records.filter(
        (r) => r.id > input.afterCursor,
      );
      const ceiling = pending.at(-1);
      if (!ceiling) {
        return {
          records: [],
          ceilingCursor: null,
          reachedCeiling: true,
        };
      }

      // Fetch one row beyond the limit to learn whether more matches remain.
      const matched: TopicFetchedRecord<MemoryTopicCursor>[] = [];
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
            id: r.id,
            cursor: r.id,
            beforeCursor: cursorBefore(r),
            record: jsonClone(r.record),
            metadata: jsonClone(r.metadata),
          });
        }
      }

      const hasMore = matched.length > input.limit;
      return {
        records: hasMore ? matched.slice(0, input.limit) : matched,
        ceilingCursor: ceiling.id,
        reachedCeiling: !hasMore,
      };
    },

    async commitTopicConsumerCursor(topicName, consumerName, cursor, succeededAttempt) {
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
      if (
        !consumer ||
        consumer.status !== "active" ||
        cursor < consumer.lastId
      ) {
        return false;
      }
      consumer.lastId = cursor;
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

      const previous = consumer.attempt;
      const samePosition =
        previous !== null && previous.fromId === input.fromCursor;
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
          input.toCursor,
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
        fromId: input.fromCursor,
        toId: input.toCursor,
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
        fromId: input.fromCursor,
        toId: input.toCursor,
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
      if (heldLocks.has(lockKey(topicName, consumerName))) {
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
      if (heldLocks.has(lockKey(topicName, consumerName))) {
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
      if (consumer && heldLocks.has(lockKey(topicName, consumerName))) return false;
      applyConsumerSignals(store, t, topicName, consumerName, []);
      return true;
    },

    async subscribeTopicNotify(topicName, consumerName, callback) {
      await store.enter();
      return store.subscribe(
        MEMORY_CHANNELS.topic(topicName),
        (event) => {
          if (event.kind === "wake") {
            callback({ kind: "wake" });
          } else if (event.consumerName === consumerName) {
            callback({ kind: event.kind });
          }
        },
        () => callback({ kind: "wake" }),
      );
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
  store.notify(MEMORY_CHANNELS.topic(topicName), {
    kind: "inbox",
    consumerName,
  });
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
      store.notify(MEMORY_CHANNELS.topic(topicName), {
        kind: "deleted",
        consumerName,
      });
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
  let next = consumer.lastId;
  if (consumer.haltedToId !== null) {
    // Jump past the batch the consumer halted on.
    next = consumer.haltedToId;
  } else if (consumer.status === "offset_expired") {
    next = t.purgedId;
    const oldest = t.records[0];
    if (oldest) {
      const before = cursorBefore(oldest);
      if (before > next) {
        next = before;
      }
    }
  } else {
    // Not halted: skip exactly the next record, if there is one.
    const nextRecord = t.records.find((r) => r.id > next);
    if (nextRecord) next = nextRecord.id;
  }

  consumer.status = "active";
  resetConsumerCursor(consumer, next, store.nowMs());
  store.notify(MEMORY_CHANNELS.topic(topicName), {
    kind: "skipped",
    consumerName: consumer.name,
  });
}

// =============================================================================
// RETENTION SWEEP
// =============================================================================

export function sweepExpiredTopicRows(
  store: MemoryStore,
  batchSize: number,
): number {
  const retention = store.retention.topics;
  if (typeof retention !== "number" || retention <= 0) return 0;
  const now = store.nowMs();
  const cutoff = now - retention * MS_PER_SECOND;
  let total = 0;

  for (const t of store.statesByPrefix<TopicTables>("topic:")) {
    const { kept, removed } = removeBatch(
      t.records,
      (r) => r.createdAt < cutoff,
      batchSize,
    );
    t.records = kept;
    total += removed.length;

    // Advance the purged watermark to the highest removed record id.
    const maxRemoved = removed.at(-1);
    if (maxRemoved && maxRemoved.id > t.purgedId) {
      t.purgedId = maxRemoved.id;
    }

    // Sweep settled topic consumer attempts past retention, keeping each
    // consumer's current attempt row (e.g. while retrying or halted).
    const activeAttemptIds = new Set<number>();
    for (const c of t.consumers.values()) {
      if (c.attempt) {
        activeAttemptIds.add(c.attempt.rowId);
      }
    }
    const sweptAttempts = removeBatch(
      t.attempts,
      (a) =>
        a.status !== "running" &&
        a.endedAt !== null &&
        a.endedAt < cutoff &&
        !activeAttemptIds.has(a.id),
      batchSize,
    );
    t.attempts = sweptAttempts.kept;
    total += sweptAttempts.removed.length;
  }
  return total;
}
