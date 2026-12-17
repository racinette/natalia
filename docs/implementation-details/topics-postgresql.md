# Topics — PostgreSQL implementation

Postgres schema, `xid8` transaction-watermark ordering, queries, and client-side scheduling for topics. For the authoring model and consumer registration API, see [topics.md](../primitives/topics.md) and [storage-postgresql.md](./storage-postgresql.md).

---

## Overview

Each `defineTopic({ name })` persists to its own append-only log table `topic_<name>` (a TimescaleDB hypertable partitioned on `created_at` when TimescaleDB is available, or a standard table with an indexed `(created_at)` sweeper). Each named consumer keeps a durable composite cursor `(last_xid, last_id)` in `topic_<name>_consumers`. Filters compile to SQL and run in Postgres — the client does not re-filter fetched rows.

On the client, one **fetcher** coroutine per connection owns `LISTEN`, watermark snapshotting, and batched fetches across eligible consumers. Each registered consumer runs as its own coroutine with an in-memory buffer and size/timer flush rules.

```
publish (workflow commit) → lock-free INSERT (with pg_current_xact_id()) + NOTIFY
                                     ↓
fetcher: NOTIFY / poll → xid < pg_snapshot_xmin watermark SELECT → dispatch rows
                                     ↓
consumer coroutines: buffer → handler on buffer.length >= maxRecords OR intervalSeconds timer
```

---

## Schema (Per Topic `<name>`)

No foreign keys are used so `topic_<name>` can drop expired TimescaleDB chunks or run batched retention deletes cleanly, and `topic_<name>_consumers` uses `fillfactor = 50` with no secondary indexes on cursor columns so every offset commit executes as a Postgres HOT update.

```sql
CREATE TABLE topic_audit (
  xid        xid8 NOT NULL DEFAULT pg_current_xact_id(),
  id         BIGSERIAL NOT NULL,
  record     JSONB NOT NULL,
  metadata   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX ON topic_audit (xid, id);
CREATE INDEX ON topic_audit (created_at);

CREATE TABLE topic_audit_consumers (
  name           TEXT PRIMARY KEY,
  lock_id        INT NOT NULL UNIQUE,   -- stable int4 for pg_advisory_lock(2, lock_id)
  status         TEXT NOT NULL DEFAULT 'active', -- 'active' | 'halted' | 'offset_expired'
  last_xid       xid8 NOT NULL DEFAULT '0'::xid8,
  last_id        BIGINT NOT NULL DEFAULT 0,
  last_error     JSONB,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The latest attempt, written before its handler runs:
  attempt_from_xid    xid8,     -- position of the batch's first record
  attempt_from_id     BIGINT,
  attempt_to_xid      xid8,
  attempt_to_id       BIGINT,
  attempt_number      INT NOT NULL DEFAULT 0,
  first_attempt_at    TIMESTAMPTZ,  -- first attempt at this position
  attempt_id          BIGINT        -- its row in topic_<name>_attempts
) WITH (fillfactor = 50);

CREATE TABLE topic_audit_attempts (
  id              BIGSERIAL PRIMARY KEY,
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
  interruption    TEXT           -- set on an interrupted attempt
);
```

Before each attempt the worker inserts its row into `topic_<name>_attempts` with `status = 'running'` and points the consumer row at it. Attempts at the same position are numbered on from `attempt_number`, by whichever worker holds the consumer. If the latest attempt is still running when the next one starts, the worker that made it died without recording an outcome: it is first ended as `interrupted` with `interruption = 'worker_lost'`. If the attempts at the position already reached the worker's limits, no attempt starts; the consumer is skipped past the batch or halted, as `onRetriesExhausted` says. A successful attempt is marked `succeeded` when the cursor commit moves past its batch.

---

## Lock-Free Publish & `xid8` Watermark Ordering

Sequence values (`BIGSERIAL`) are assigned at `INSERT` time rather than `COMMIT` time: transaction $T_2$ (`id = 101`) can commit before transaction $T_1$ (`id = 100`). Rather than serializing publishers with per-topic advisory locks (which would serialize unrelated workflow commits on hot topics and risk cross-topic lock-order deadlocks), Natalia uses PgQ-style transaction-id watermarking:

1. **Publish commit (lock-free):**
   ```sql
   INSERT INTO topic_audit (record, metadata) VALUES ($record, $metadata);
   NOTIFY natalia_topic_audit;
   ```
   Publishers never block each other.

2. **Safe visibility watermark on fetch:**
   Consumers only read rows whose inserting transaction `xid` is strictly older than `pg_snapshot_xmin(pg_current_snapshot())` (the oldest currently running transaction in the database), ordered by `(xid, id) ASC`:
   ```sql
   WHERE (xid, id) > ($ghost_xid, $ghost_id)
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

Only one client process may actively run a named consumer for a topic at a time, enforced via a session-level advisory lock on `topic_<name>_consumers.lock_id`:

```sql
SELECT pg_try_advisory_lock(2, $lock_id);
```

If another worker holds the lock, registration retries lock acquisition in the background. When the session holding the lock drops, the worker immediately relinquishes leadership, aborts any in-flight handler attempt, and clears its in-memory buffer; cursor commits, attempt updates, offset-expiry checks, and inbox drains also fence on `pg_locks` (`pid = pg_backend_pid()`) so a retried write on a reconnected session cannot mutate state after another instance has taken over.

---

## Consumer Cursors & Buffer-Safe Leapfrog

Each consumer tracks three positions using composite `(xid, id)` cursors:

| Position | Storage | Meaning |
| --- | --- | --- |
| **Committed** (`(last_xid, last_id)`) | `topic_<name>_consumers` | Safe crash-recovery resume point |
| **Ghost** (`ghost_cursor`) | In-memory | Highest `(xid, id)` scanned from SQL; drives the next fetch query |
| **Buffer** | In-memory | Matched rows awaiting handler completion (`maxRecords` / `intervalSeconds`) |

### Invariant

The committed database cursor must **never** advance past a row still sitting in the in-memory buffer:

```
committed_cursor < buffer[0].cursor ≤ buffer[last].cursor ≤ ghost_cursor
```

### Committed cursor formula

Whenever persisting progress — whether after a batch succeeds **or** when leapfrogging a non-matching row fetched on behalf of another consumer on the same topic — compute the persisted cursor as:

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

While a consumer's handler is in flight (including retries), that consumer is excluded from fetch queries so its buffer does not grow mid-attempt.

---

## Multi-Consumer Topic Fetch Query

For a given topic with eligible (non-in-flight, `active`) consumers, one query evaluates all consumer filters in SQL and tags matching consumers in `affected_consumers`:

```sql
WITH snap AS (
  SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin
)
SELECT
  r.xid,
  r.id,
  r.record,
  r.metadata,
  jsonb_build_object(
    'analytics',
      ((r.xid, r.id) > ($g1_xid, $g1_id)
       AND r.metadata->>'tenantId' = 'acme'
       AND r.record->>'type' = 'booking.confirmed'),
    'warehouseSync',
      ((r.xid, r.id) > ($g2_xid, $g2_id)
       AND r.metadata->>'tenantId' = 'acme')
  ) AS affected_consumers
FROM topic_audit r, snap
WHERE r.xid < snap.xmin
  AND (
    ((r.xid, r.id) > ($g1_xid, $g1_id)
     AND r.metadata->>'tenantId' = 'acme'
     AND r.record->>'type' = 'booking.confirmed')
    OR
    ((r.xid, r.id) > ($g2_xid, $g2_id)
     AND r.metadata->>'tenantId' = 'acme')
  )
ORDER BY r.xid ASC, r.id ASC
LIMIT $limit;
```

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

## Per-Topic Retention & Expired Offsets

Topic retention is purely time-based per `defineTopic({ retention })` (`number` seconds or `null` to keep forever) and has **no consumer awareness**:
- The garbage-collection sweeper deletes rows where `created_at < NOW() - make_interval(secs => $retention)` in bounded batches and records the highest deleted `(xid, id)` as the topic's purge watermark (`topic_<name>_meta`). This holds on TimescaleDB too: `topic_<name>` is a hypertable there but gets no chunk-drop retention policy, because dropping chunks would not advance the watermark.

When a consumer's `(last_xid, last_id)` is behind the purge watermark (and `last_id > 0`), records it never read have been removed: the engine detects an **expired offset** and applies the consumer's `onOffsetExpired` policy. A consumer that had read everything before the sweep is at or past the watermark and keeps going, however long it was idle:
- `"skip"` (default): advance `(last_xid, last_id)` to just before the oldest surviving row and resume consumption.
- `"halt"`: transition `topic_<name>_consumers.status` to `'offset_expired'` and stop until an operator calls `consumer.skip()` or `consumer.delete()`.
