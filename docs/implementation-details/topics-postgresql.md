# Topics — PostgreSQL implementation

Postgres schema, locks, queries, and client-side scheduling for topics. For the authoring model and registration API, see [topics.md](../primitives/topics.md).

---

## Overview

Topics persist as an append-only log in `topic_records`. Each named consumer keeps a durable read position in `topic_consumers.last_id`. Filters compile to SQL and run in Postgres — the client does not re-filter fetched rows.

On the client, one **fetcher** coroutine owns `LISTEN`, fetch scheduling, and a single global `SELECT` per wake. Each registered consumer runs as its own coroutine with an in-memory buffer and batch rules. One connection serves all topics and all consumers registered on that client.

```
publish (workflow commit) → INSERT + NOTIFY
                                    ↓
fetcher: NOTIFY / poll → global SELECT → dispatch rows
                                    ↓
consumer coroutines: buffer → handler when buffer.length >= min
```

---

## Runtime architecture

### Fetcher

The fetcher maintains:

- `LISTEN` on per-topic append channels
- Per-topic **notify counters** since the last completed fetch
- A **debounce slot** for proactive wakes (non-trailing)
- A **poll timer**
- At most one in-flight global `SELECT`

On each wake it runs one cross-topic query including only **eligible** consumers (see [In-flight exclusion](#in-flight-exclusion)), dispatches returned rows, and resets notify counters as appropriate.

### Consumer coroutines

Each consumer maintains:

| State | Storage |
| --- | --- |
| Committed offset (`last_id`) | `topic_consumers` row |
| Ghost offset (`ghost_offset`) | In-memory |
| Buffer | In-memory matched rows |
| Batch config (`min`, `max`) | Registration options |

After registration and lock acquisition, the fetcher runs a catch-up fetch. The consumer coroutine invokes the handler when `buffer.length >= min`, taking up to `max` records per call (default `min: 1`, `max` unbounded).

### Invoke rule

The handler runs only when the buffer holds at least `min` matching records. There is no partial flush below `min`.

---

## Schema

### Topic catalog

Topics are stable catalog rows — not created per publish. Every `defineTopic()` name is upserted once at client bootstrap.

```sql
CREATE TABLE topics (
  id                SERIAL PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  retention_seconds INT
);
```

```sql
INSERT INTO topics (name, retention_seconds)
VALUES ($name, $retention_seconds)
ON CONFLICT (name) DO UPDATE SET
  retention_seconds = EXCLUDED.retention_seconds;
```

The client caches `name → topics.id` in memory.

### Log, consumers, attempts

```sql
CREATE TABLE topic_records (
  id         BIGSERIAL PRIMARY KEY,
  topic_id   INT NOT NULL REFERENCES topics(id),
  payload    JSONB NOT NULL,
  metadata   JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX ON topic_records (topic_id, id);

CREATE TABLE topic_consumers (
  id             SERIAL PRIMARY KEY,
  topic_id       INT NOT NULL REFERENCES topics(id),
  name           TEXT NOT NULL,
  last_id        BIGINT NOT NULL DEFAULT 0,
  offset_expired BOOLEAN NOT NULL DEFAULT FALSE,
  never_expire   BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at   TIMESTAMPTZ,
  UNIQUE (topic_id, name)
);

CREATE TABLE topic_consumer_attempt (
  id              BIGSERIAL PRIMARY KEY,
  consumer_id     INT NOT NULL REFERENCES topic_consumers(id) ON DELETE CASCADE,
  from_record_id  BIGINT NOT NULL REFERENCES topic_records(id) ON DELETE CASCADE,
  to_record_id    BIGINT NOT NULL REFERENCES topic_records(id) ON DELETE CASCADE,
  attempt         INT NOT NULL,
  error_message   TEXT,
  error_type      TEXT,
  error_details   JSONB,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  failed_at       TIMESTAMPTZ NOT NULL
);
```

| Column | Role |
| --- | --- |
| `topic_records.id` | Global `BIGSERIAL` ordering key across all topics |
| `topic_records.payload` / `metadata` | Filter predicates compile against these columns |
| `topic_consumers.last_id` | Durable committed offset |
| `topic_consumers.id` | Consumer session lock identity |
| `topic_consumer_attempt.from_record_id` / `to_record_id` | Inclusive failed batch range |

---

## Advisory locks

Postgres two-int advisory locks: `pg_advisory_lock(classid, objid)` / `pg_advisory_xact_lock(classid, objid)`. `classid` namespaces the resource kind; `objid` is a stable `int4` catalog row id.

| `classid` | Name | Function | `objid` |
| --- | --- | --- | --- |
| `1` | `TOPIC_PUBLISH` | `pg_advisory_xact_lock` | `topics.id` |
| `2` | `TOPIC_CONSUMER` | `pg_advisory_lock` (session) | `topic_consumers.id` |

Publish (transaction-scoped, per append within the workflow commit):

```sql
SELECT pg_advisory_xact_lock(1, $topic_id);
```

Consumer singleton (session-scoped, held for the life of the registration):

```sql
SELECT pg_advisory_lock(2, $topic_consumer_id);
```

`topic_consumers.id` is globally unique. Do not recycle ids while a session lock may still exist.

---

## Publish commit

Within the workflow durable commit transaction, per buffered append:

1. Resolve `topic_id` from the in-memory catalog cache.
2. `SELECT pg_advisory_xact_lock(1, $topic_id)` — serializes commits for the same topic so consumers never observe a higher `id` before a lower one from an in-flight publisher.
3. `INSERT INTO topic_records (topic_id, payload, metadata, ...)`.
4. `NOTIFY` on a per-topic channel. Payload carries append metadata only (`topic_id`, optional new record `id`). Payload is not filterable; notifications are transient.

---

## Consumer registration

```sql
INSERT INTO topic_consumers (topic_id, name)
VALUES ($topic_id, $consumer_name)
ON CONFLICT (topic_id, name) DO UPDATE SET name = EXCLUDED.name
RETURNING id;
```

Then `SELECT pg_advisory_lock(2, $id)`. If the lock is not granted immediately, another instance holds it — retry per `registration.retryPolicy`.

The lock holder updates `topic_consumers.last_seen_at` periodically. The retention sweeper classifies consumers as **live** (holds the session lock, `last_seen_at` within grace) or **dead**.

After lock acquisition: `ghost_offset = last_id`, buffer empty, fetcher runs a catch-up fetch, consumer coroutine starts.

---

## Consumer offsets

Each consumer tracks three positions. Only **committed** is durable.

| Position | Storage | Meaning |
| --- | --- | --- |
| **Committed** (`last_id`) | Database | Handler-success high water; leapfrog filter-skips persisted immediately |
| **Ghost** (`ghost_offset`) | In-memory | Highest `topic_records.id` ingested from SQL; drives the next fetch disjunct |
| **Buffer** | In-memory | Rows with `affected_consumers[consumer] = true` not yet successfully handled |

```
committed ≤ ghost_offset
buffer rows have id > committed and id ≤ ghost_offset
```

Ghost records SQL scan progress separately from handler progress. A fetch can return matching rows that sit in the buffer while `last_id` stays put — for example when `buffer.length < min`. The next fetch uses `id > ghost_offset` so buffered rows are not re-read.

### Row dispatch

For each returned row `R` in global `id` order, for each eligible consumer `C`:

| Condition | Ghost | Buffer | Committed (`last_id`) |
| --- | --- | --- | --- |
| `R.id <= C.ghost_offset` | — | — | — |
| `affected[C] = true` | `R.id` | append `R` | unchanged |
| `affected[C] = false` (leapfrog) | `R.id` | — | `R.id` (persist) |

Leapfrog covers a row that entered the result set via another consumer's disjunct but does not match `C`'s filter. `C` advances past it without invoking the handler.

### Lifecycle transitions

| Event | Ghost | Buffer | Committed |
| --- | --- | --- | --- |
| Lock acquired / restart | `last_id` | empty | unchanged |
| Handler success on batch | already `≥` batch high `id` | remove batch rows | batch high `id` |
| Handler failure | unchanged | retained | unchanged; insert `topic_consumer_attempt` |
| Process restart after failure | `last_id` | empty (lost) | unchanged; rows re-fetched (at-least-once) |

---

## In-flight exclusion

While consumer `C` is handling a batch (first attempt or retry), `C` is **ineligible** for fetch:

- `C`'s disjunct is omitted from the global `WHERE` and `affected_consumers` for that wake
- `C`'s ghost does not advance
- `C`'s buffer does not grow

Other consumers keep their own disjuncts and progress independently. When `C`'s batch settles (success or terminal `onConsumeError` outcome), `C` becomes eligible again. The next fetch uses `id > ghost_C` and normal dispatch resumes — matches and leapfrogs catch up in order.

If every registered consumer is in-flight at once, the fetcher skips the `SELECT` for that wake.

---

## Global fetch query

Each wake issues one `SELECT` for all **eligible** consumers across all topics on the connection. `topic_records.id` is global; the result includes `topic_id` for routing.

Each consumer contributes one `OR` disjunct and one `affected_consumers` entry:

```sql
(topic_id = $topic_id AND id > $ghost_offset AND <filter SQL>)
```

`id > min(ghost_offset)` across eligible consumers is an optional index lower bound — not a shared cursor.

### Worked example

| Consumer | Eligible | `topic_id` | `ghost_offset` | Filter |
| --- | --- | --- | --- | --- |
| `analytics` | yes | 7 | 1042 | `tenantId = 'acme'` AND `payload.type = 'booking.confirmed'` |
| `billing` | no (in-flight) | 12 | 5098 | `metadata.type = 'payment'` |

Only `analytics` appears in the query:

```sql
SELECT
  id,
  topic_id,
  payload,
  metadata,
  jsonb_build_object(
    'analytics',
      (topic_id = 7
       AND id > 1042
       AND metadata->>'tenantId' = 'acme'
       AND payload->>'type' = 'booking.confirmed')
  ) AS affected_consumers
FROM topic_records
WHERE id > 1042
  AND (
    topic_id = 7
    AND id > 1042
    AND metadata->>'tenantId' = 'acme'
    AND payload->>'type' = 'booking.confirmed'
  )
ORDER BY id ASC
LIMIT 100;
```

Row `id = 2500`, `topic_id = 7`, `affected_consumers = {"analytics": true}`: append to `analytics` buffer, `ghost_offset = 2500`, `last_id` unchanged.

With `min = 50` and 40 rows already buffered, `last_id` stays at the last successful batch high water while `ghost_offset` advances — extra matches wait in the buffer.

### Predicate compilation

Authoring filters compile to boolean SQL over `metadata` and `payload`. The same expression appears in the `WHERE` disjunct and the matching `affected_consumers` entry.

| Authoring pattern | Compiled SQL |
| --- | --- |
| `q.metadata.tenantId.eq("acme")` | `metadata->>'tenantId' = 'acme'` |
| `q.payload.type.eq("payment")` | `payload->>'type' = 'payment'` |
| `q.and(A, B)` | `(<A>) AND (<B>)` |
| `q.or(A, B)` | `(<A>) OR (<B>)` |
| `q.payload.amount.gte(100)` | `(payload->>'amount')::numeric >= 100` |

Compile-time restrictions:

- String equality uses `->>` text extraction.
- Numeric ranges only on homogeneous numeric schema fields; cast via `::numeric`.
- Heterogeneous unions — equality only.
- Only fields declared on the topic `record` / `metadata` schemas.

---

## Fetch scheduling

Two paths trigger the same global `SELECT`. At most one fetch runs at a time; NOTIFYs during an in-flight fetch bump per-topic counters and may schedule a follow-up fetch after completion.

### Proactive — `LISTEN` / `NOTIFY`

On `NOTIFY` for topic `T`:

1. Increment `notifyCount[T]` (since last completed fetch).
2. If a fetch is already scheduled or in-flight, do nothing.
3. Else if the **optimism gate** passes, schedule a fetch at `now + debounce`.

**Optimism gate** (proactive only):

```
∃ consumer C on topic T where C is eligible:
  notifyCount[T] + C.buffer.length >= C.min
```

NOTIFY counts are per-topic, not per-consumer. The gate is exact for unfiltered consumers and approximate for filtered ones — a passing gate may yield fewer SQL matches than expected.

**Debounce** is non-trailing: the first NOTIFY in a quiet window schedules one fetch; later NOTIFYs before that fetch runs do not push the deadline. `debounce: 0` schedules immediately when the gate passes.

When the scheduled fetch runs, execute the global `SELECT` and reset notify counters.

### Safety — poll

On each `pollInterval` tick, run the global `SELECT` unconditionally. No optimism gate. This path keeps consumers moving when `LISTEN` / `NOTIFY` is broken, optimism is wrong, or filtered consumers need progress without enough NOTIFYs.

### Engine defaults

Configured at client level (not per consumer registration):

| Option | Role |
| --- | --- |
| `debounce` | Proactive fetch coalescing after NOTIFY (milliseconds) |
| `pollInterval` | Unconditional periodic fetch (milliseconds) |

---

## Failed attempts

```sql
INSERT INTO topic_consumer_attempt (
  consumer_id, from_record_id, to_record_id,
  attempt, error_message, error_type, error_details,
  started_at, failed_at
) VALUES (...);
```

Only failures are recorded. Success advances `last_id` only.

---

## Retention sweeper

Delete `topic_records` row `r` when:

- `now() - r.created_at > topics.retention_seconds` for `r.topic_id`, and
- every **live** consumer on that topic has `last_id >= r.id`, and
- no live consumer with `never_expire = true` has `last_id < r.id`

For dead consumers whose `last_id` points at purged rows, set `offset_expired = TRUE`.

---

## Invariants

| Invariant | Mechanism |
| --- | --- |
| Stable topic identity | `topics` catalog row per `defineTopic()` name |
| Publish ordering per topic | `pg_advisory_xact_lock(1, topics.id)` on commit |
| One active consumer instance | `pg_advisory_lock(2, topic_consumers.id)` |
| Filters evaluated in SQL | Predicates in `WHERE` and `affected_consumers` |
| No universally irrelevant rows in a fetch | `OR` of eligible per-consumer disjuncts |
| One round trip per wake | Single `SELECT` across all topics and eligible consumers |
| Independent consumer progress | Per-consumer `ghost_offset` and `last_id` |
| Leapfrog over filter gaps | Persist `last_id` on non-match rows returned via another disjunct |
| Buffered work not durably committed | `last_id` advances on handler success only |
| At-least-once delivery | Restart replays from `last_id`; buffer is not persisted |
| No buffer growth during handler | In-flight consumers omitted from fetch disjuncts |
