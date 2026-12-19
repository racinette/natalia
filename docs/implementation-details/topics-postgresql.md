# Topics — PostgreSQL implementation

Postgres schema, `xid8` transaction-watermark ordering, queries, and client-side scheduling for topics. For the authoring model and consumer registration API, see [topics.md](../primitives/topics.md) and [storage-postgresql.md](./storage-postgresql.md).

---

## Overview

All topics persist to the shared append-only log table `topic_records`, scoped by `topic_name` (a TimescaleDB hypertable partitioned on `created_at` when TimescaleDB is available, or a standard table with an indexed `(created_at)` sweeper). Each named consumer keeps a durable composite cursor `(last_xid, last_id)` in `topic_consumers`. Filters compile to SQL and run in Postgres — the client does not re-filter fetched rows.

On the client, each registered consumer subscribes through the driver's event hub and runs its own fetch/buffer loop with size and timer flush rules.

```
publish (workflow commit) → lock-free INSERT (with pg_current_xact_id()) + NOTIFY
                                     ↓
consumer loop: NOTIFY / wake → xid < pg_snapshot_xmin watermark SELECT → buffer rows
                                     ↓
handler invoked on buffer.length >= maxRecords OR intervalSeconds timer
```

---

## Static Schema

`topic_records` has no foreign keys so it can run as a TimescaleDB hypertable or run batched retention deletes cleanly. `topic_attempts` and `topic_inbox` carry `ON DELETE CASCADE` foreign keys to `topic_consumers(topic_name, name)`. `topic_consumers` and `topic_meta` use `fillfactor = 50` with no secondary indexes on cursor columns so every offset commit executes as a Postgres HOT update.

```sql
CREATE TABLE topic_records (
  topic_name TEXT NOT NULL,
  xid        xid8 NOT NULL DEFAULT pg_current_xact_id(),
  id         BIGSERIAL NOT NULL,
  record     JSONB,
  metadata   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX topic_records_topic_xid_id_idx ON topic_records (topic_name, xid, id);
CREATE INDEX topic_records_created_idx ON topic_records (created_at);

CREATE TABLE topic_consumers (
  topic_name          TEXT COLLATE "C" NOT NULL,
  name                TEXT COLLATE "C" NOT NULL,
  lock_id             INT GENERATED ALWAYS AS IDENTITY NOT NULL UNIQUE, -- per-consumer identity key for pg_advisory_lock(namespace, lock_id)
  status              TEXT COLLATE "C" NOT NULL DEFAULT 'active', -- 'active' | 'halted' | 'offset_expired'
  last_xid            xid8 NOT NULL DEFAULT '0'::xid8,
  last_id             BIGINT NOT NULL DEFAULT 0,
  halted_to_xid       xid8,
  halted_to_id        BIGINT,
  last_error          JSONB,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The latest attempt, written before its handler runs:
  attempt_from_xid    xid8,     -- position of the batch's first record
  attempt_from_id     BIGINT,
  attempt_to_xid      xid8,
  attempt_to_id       BIGINT,
  attempt_number      INT NOT NULL DEFAULT 0,
  first_attempt_at    TIMESTAMPTZ,  -- first attempt at this position
  attempt_id          BIGINT,       -- its row in topic_attempts
  PRIMARY KEY (topic_name, name)
) WITH (fillfactor = 50);

CREATE TABLE topic_meta (
  topic_name  TEXT PRIMARY KEY,
  purged_xid  xid8 NOT NULL DEFAULT '0'::xid8,
  purged_id   BIGINT NOT NULL DEFAULT 0
) WITH (fillfactor = 50);

CREATE TABLE topic_attempts (
  id              BIGSERIAL PRIMARY KEY,
  topic_name      TEXT NOT NULL,
  consumer_name   TEXT NOT NULL,
  from_xid        xid8 NOT NULL,
  from_id         BIGINT NOT NULL,
  to_xid          xid8 NOT NULL,
  to_id           BIGINT NOT NULL,
  attempt_number  INT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'running', -- 'running' | 'succeeded' | 'failed' | 'interrupted'
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at        TIMESTAMPTZ,
  error_type      TEXT,          -- set on a failed attempt
  error_message   TEXT,
  error_details   JSONB,
  interruption    TEXT,          -- set on an interrupted attempt
  FOREIGN KEY (topic_name, consumer_name) REFERENCES topic_consumers(topic_name, name) ON DELETE CASCADE
);
```

Before each attempt the worker inserts its row into `topic_attempts` with `status = 'running'` and points the consumer row at it. Attempts at the same position are numbered on from `attempt_number`, by whichever worker holds the consumer. If the latest attempt is still running when the next one starts, the worker that made it died without recording an outcome: it is first ended as `interrupted` with `interruption = 'worker_lost'`. If the attempts at the position already reached the worker's limits, no attempt starts; the consumer is skipped past the batch or halted, as `onRetriesExhausted` says. A successful attempt is marked `succeeded` when the cursor commit moves past its batch.

---

## Lock-Free Publish & `xid8` Watermark Ordering

Sequence values (`BIGSERIAL`) are assigned at `INSERT` time rather than `COMMIT` time: transaction $T_2$ (`id = 101`) can commit before transaction $T_1$ (`id = 100`). Rather than serializing publishers with per-topic advisory locks (which would serialize unrelated workflow commits on hot topics and risk cross-topic lock-order deadlocks), Natalia uses PgQ-style transaction-id watermarking:

1. **Publish commit (lock-free):**
   ```sql
   INSERT INTO topic_records (topic_name, record, metadata) VALUES ($topic, $record, $metadata);
   SELECT pg_notify($topic_channel, 'published');
   ```
   Publishers never block each other.

2. **Safe visibility watermark on fetch:**
   Consumers only read rows whose inserting transaction `xid` is strictly older than `pg_snapshot_xmin(pg_current_snapshot())` (the oldest currently running transaction in the database), ordered by `(xid, id) ASC`:
   ```sql
   WHERE topic_name = $topic
     AND (xid, id) > ($ghost_xid, $ghost_id)
     AND xid < pg_snapshot_xmin(pg_current_snapshot())
   ORDER BY xid ASC, id ASC
   ```
   Because no transaction with `xid < xmin` is still in flight, no late-committing row can ever appear behind `(ghost_xid, ghost_id)`.

3. **Operational trade-off:**
   - Records are delivered in a deterministic, stable per-topic order `(xid, id)`.
   - A long-running transaction *anywhere* in the PostgreSQL database holds back `pg_snapshot_xmin`, adding delivery latency without affecting correctness.
   - The end of that transaction sends no notification. When a fetch sees committed records past the cursor sitting at or above `xmin`, the PostgreSQL driver schedules a local backoff wake (starting at 25 ms, doubling up to once a second) to notify subscribed consumers until they become deliverable.

---

## Consumer Singleton Lock

Only one client process may actively run a named consumer for a topic at a time, enforced via a session-level advisory lock on `(topicLockNamespace(schemaName), topic_consumers.lock_id)` where `lock_id` is generated by `INT GENERATED ALWAYS AS IDENTITY` and the per-schema namespace lies in `[2^29, 2^30)` (disjoint from worker registrations in `[2^30, 2^31)`):

```sql
SELECT pg_try_advisory_lock($topic_lock_namespace, $lock_id);
```

If another worker holds the lock, registration retries lock acquisition in the background. When the session holding the lock drops, the worker immediately relinquishes leadership, aborts any in-flight handler attempt, and clears its in-memory buffer; cursor commits, attempt updates, offset-expiry checks, and inbox drains also fence on `pg_locks` (`pid = pg_backend_pid()`) so a retried write on a reconnected session cannot mutate state after another instance has taken over.

---

## Consumer Cursors & Buffer-Safe Leapfrog

Each consumer tracks three positions using composite `(xid, id)` cursors:

| Position | Storage | Meaning |
| --- | --- | --- |
| **Committed** (`(last_xid, last_id)`) | `topic_consumers` | Safe crash-recovery resume point |
| **Ghost** (`ghost_cursor`) | In-memory | Highest `(xid, id)` scanned from SQL; drives the next fetch query |
| **Buffer** | In-memory | Matched rows awaiting handler completion (`maxRecords` / `intervalSeconds`) |

### Invariant

The committed database cursor must **never** advance past a row still sitting in the in-memory buffer:

```
committed_cursor < buffer[0].cursor ≤ buffer[last].cursor ≤ ghost_cursor
```

### Committed cursor formula

Whenever persisting progress — whether after a batch succeeds **or** when leapfrogging non-matching records — compute the persisted cursor as:

```
committed_cursor = buffer.empty
  ? ghost_cursor
  : predecessor(buffer[0].cursor)   -- i.e. (buffer[0].xid, buffer[0].id - 1)
```

- When `buffer` is empty, leapfrog advances `(last_xid, last_id)` all the way to `ghost_cursor` so non-matching stretches are never scanned again after a restart.
- When `buffer` holds pending rows (e.g. waiting for `maxRecords` or `intervalSeconds`), `ghost_cursor` advances in memory so the live fetcher does not re-read rows, while `(last_xid, last_id)` stays pinned right before `buffer[0]`. If the process crashes before the buffered batch flushes, restart resumes from `buffer[0]` with zero lost records.

---

## Batch Flush Rules

- **Single-record consumers** (`registerConsumer`) invoke the handler per record (`maxRecords = 1`).
- **Batch consumers** (`registerBatchConsumer`) configure `{ maxRecords, intervalSeconds }` and flush whenever **either** condition triggers:
  1. `buffer.length >= maxRecords` (size trigger), or
  2. The oldest row in `buffer` has waited `intervalSeconds` (timer trigger, preventing low-traffic topics from stalling indefinitely).

While a consumer's handler is in flight (including retries), that consumer does not fetch further records so its buffer does not grow mid-attempt.

---

## Topic Fetch Query

Each fetch evaluates the consumer's compiled SQL filter against `topic_records` under one `pg_snapshot_xmin(pg_current_snapshot())` snapshot, returning the matching rows, the ceiling cursor `(max_xid, max_id)` of all visible records past `afterCursor`, and whether any committed records are currently held back at `xid >= xmin`.

### Predicate compilation

Consumer `filter: ({ record, metadata }) => ...` predicates use the functional `natalia/search` combinators and compile directly to boolean SQL:

| Authoring pattern | Compiled SQL |
| --- | --- |
| `eq(metadata.tenantId, "acme")` | `metadata->>'tenantId' = 'acme'` |
| `eq(record.type, "payment")` | `record->>'type' = 'payment'` |
| `and(A, B)` | `(<A>) AND (<B>)` |
| `or(A, B)` | `(<A>) OR (<B>)` |
| `gte(record.amount, 100)` | `(record->>'amount')::numeric >= 100` |

---

## Retention & Expired Offsets

Topic retention is purely time-based via the storage driver's `retention` policy (`retention.topics`, `number` seconds or `null` to keep forever) and has **no consumer awareness**:
- The garbage-collection sweeper deletes rows where `created_at < NOW() - make_interval(secs => $retention)` in bounded batches and upserts the highest deleted `(xid, id)` per `topic_name` into `topic_meta`. This holds on TimescaleDB too: `topic_records` is a hypertable there but gets no chunk-drop retention policy, because dropping chunks would not advance `topic_meta`.

When a consumer's `(last_xid, last_id)` is behind its topic's purge watermark in `topic_meta` (and `last_id > 0`), records it never read have been removed: the engine detects an **expired offset** and applies the consumer's `onOffsetExpired` policy. A consumer that had read everything before the sweep is at or past the watermark and keeps going, however long it was idle:
- `"skip"` (default): advance `(last_xid, last_id)` to just before the oldest surviving row and resume consumption.
- `"halt"`: transition `topic_consumers.status` to `'offset_expired'` and stop until an operator calls `consumer.skip()` or `consumer.delete()`.
