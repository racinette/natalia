import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  SchemaValidationError,
  SessionClosedError,
  WorkflowEngine,
  createWorkflowClient,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
  ensureClientSchema,
} from "natalia";
import { createPgliteDriver } from "../src/pglite";
import { TableNaming } from "../src";

const naming = new TableNaming();
const topicTableNames = (name: string) => naming.topicTableNames(name);
const workflowTableNames = (name: string) => naming.workflowTableNames(name);

// =============================================================================
// TEST DOMAIN DEFINITIONS
// =============================================================================

const packChildWorkflow = defineWorkflow({
  name: "pack-shipment",
  args: z.object({ boxCount: z.number() }),
  metadata: z.undefined(),
  result: z.object({ trackingCode: z.string() }),
  async execute(ctx) {
    return { trackingCode: `trk-${ctx.args.boxCount}` };
  },
});

const billingExternalWorkflow = defineWorkflow({
  name: "billing-invoice",
  args: z.object({ invoiceId: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ invoiceId: z.string() }),
    deriveIdentity: ({ args }) => ({ invoiceId: args.invoiceId }),
    deriveIdempotencyKey: ({ invoiceId }) => `inv:${invoiceId}`,
  },
  retention: 60,
  async execute() {},
});

const reserveStockStep = defineStep({
  name: "reserveStock",
  args: z.object({ sku: z.string(), qty: z.number() }),
  result: z.object({ reservationId: z.string() }),
  compensation: {
    result: z.object({ releasedQty: z.number() }),
    async undo(ctx) {
      return { releasedQty: ctx.args.qty };
    },
  },
  async execute(ctx) {
    return { reservationId: `res-${ctx.args.sku}` };
  },
});

const approveHighValueRequest = defineRequest({
  name: "approveHighValue",
  payload: z.object({ orderId: z.string(), amountCents: z.number() }),
  response: z.object({ approved: z.boolean() }),
  errors: {
    ReviewerOffline: z.object({ queueDepth: z.number() }),
  },
  retention: 120,
  compensation: {
    result: z.object({ voided: z.boolean() }),
  },
});

const emailDispatchQueue = defineQueue({
  name: "emailDispatch",
  message: z.object({ recipient: z.string(), subject: z.string() }),
  errors: {
    SmtpRejected: z.object({ smtpCode: z.number() }),
  },
  defaultTtl: 300,
  retention: 120,
  deadLetterRetention: 60,
});

const orderAuditTopic = defineTopic({
  name: "orderAudit",
  record: z.object({ orderId: z.string(), event: z.string() }),
  metadata: z.object({ tenantId: z.string() }),
  retention: 120,
});

const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
  decode: (iso) => new Date(iso),
  encode: (date) => date.toISOString(),
});

const orderArgsSchema = z.object({
  orderId: z.string(),
  path: z.string(),
  amountCents: z.number(),
  dueAt: isoDateCodec,
  coupon: z.string().nullable(),
  notes: z.string().optional(),
  overrideReason: z.string().nullable().optional(),
  tags: z.array(z.string()),
  lineItems: z.array(
    z.object({
      sku: z.string(),
      qty: z.number(),
    }),
  ),
  matrix: z.array(z.array(z.number())),
});

const orderMetadataSchema = z.object({
  tenantId: z.string(),
  priorityScore: z.number(),
  vip: z.boolean(),
});

const orderWorkflow = defineWorkflow({
  name: "fulfill-order",
  args: orderArgsSchema,
  metadata: orderMetadataSchema,
  result: z.object({ shipmentId: z.string() }),
  identity: {
    schema: z.object({ tenantId: z.string(), orderId: z.string() }),
    deriveIdentity: ({ args, metadata }) => ({
      tenantId: metadata.tenantId,
      orderId: args.orderId,
    }),
    deriveIdempotencyKey: ({ tenantId, orderId }) => `${tenantId}:${orderId}`,
  },
  steps: { reserveStock: reserveStockStep },
  requests: { approveHighValue: approveHighValueRequest },
  queues: { emailDispatch: emailDispatchQueue },
  topics: { orderAudit: orderAuditTopic },
  childWorkflows: { pack: packChildWorkflow },
  externalWorkflows: { billing: billingExternalWorkflow },
  retention: 60,
  async execute(ctx) {
    return { shipmentId: `ship-${ctx.args.orderId}` };
  },
});

const explicitKeyAuditWorkflow = defineWorkflow({
  name: "nightly-audit",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ day: z.string() }),
    deriveIdempotencyKey: ({ day }) => `audit:${day}`,
  },
  retention: 30,
  async execute() {},
});

const nightlyAuditSchedule = defineSchedule({
  name: "nightly-audit-schedule",
  workflow: explicitKeyAuditWorkflow,
  params: z.object({ region: z.string(), hourUtc: z.number() }),
  metadata: z.object({ owner: z.string() }),
  identity: {
    schema: z.object({ region: z.string() }),
    deriveIdentity: ({ params }) => ({ region: params.region }),
    deriveIdempotencyKey: ({ region }) => `sched:${region}`,
  },
  expression: ({ params }) => `0 ${params.hourUtc} * * *`,
  timezone: "UTC",
  retention: 60,
  start: ({ tick, params }) => ({
    args: undefined,
    metadata: undefined,
    identity: { day: `${params.region}:${tick.scheduledAt.toISOString()}` },
  }),
});

// =============================================================================
// INTEGRATION TEST SUITE (PGLITE)
// =============================================================================

describe("Slice 1 — Storage foundation, DDL invariants, and sessions", () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  after(async () => {
    await db.close();
  });

  it("provisions per-entity _live / _archive tables without FKs, with HOT fillfactors, and without event-log UNIQUE indexes", async () => {
    const schemaName = "slice1_ddl";
    const driver = createPgliteDriver({ db, schemaName });
    const engine = new WorkflowEngine({
      driver,
      workflows: {
        order: orderWorkflow,
        audit: explicitKeyAuditWorkflow,
        billing: billingExternalWorkflow,
      },
      schedules: { nightlyAudit: nightlyAuditSchedule },
      gcIntervalSeconds: null,
    });

    await engine.start();
    // Idempotent second call:
    await ensureClientSchema(
      { order: orderWorkflow, audit: explicitKeyAuditWorkflow },
      driver,
      { schedules: { nightlyAudit: nightlyAuditSchedule } },
    );

    // 1. Verify zero foreign keys exist anywhere in the schema.
    const fkRes = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_constraint c
       JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = $1 AND c.contype = 'f'`,
      [schemaName],
    );
    assert.equal(fkRes.rows[0]?.cnt, 0);

    // 2. Verify fillfactor = 70 on workflow _live and fillfactor = 50 on topic _consumers.
    const wfTables = workflowTableNames("fulfill-order");
    const topicTables = topicTableNames("orderAudit");

    const relOpts = await db.query<{ relname: string; reloptions: string[] | null }>(
      `SELECT c.relname, c.reloptions
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = ANY($2::text[])`,
      [schemaName, [wfTables.live, topicTables.consumers]],
    );
    const optsByName = new Map(
      relOpts.rows.map((r) => [r.relname, r.reloptions ?? []]),
    );
    assert.deepEqual(optsByName.get(wfTables.live), ["fillfactor=70"]);
    assert.deepEqual(optsByName.get(topicTables.consumers), ["fillfactor=50"]);

    // 3. Verify zero UNIQUE indexes on workflow events_live and events_archive.
    const uniqueEventsIdx = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_index i
       JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = tbl.relnamespace
       WHERE n.nspname = $1
         AND tbl.relname = ANY($2::text[])
         AND i.indisunique = TRUE`,
      [schemaName, [wfTables.eventsLive, wfTables.eventsArchive]],
    );
    assert.equal(uniqueEventsIdx.rows[0]?.cnt, 0);

    // 4. Verify xid8 + pg_snapshot_xmin topic columns work natively in PGlite.
    await db.query(
      `INSERT INTO "${schemaName}"."${topicTables.records}" (record, metadata)
       VALUES ($1::jsonb, $2::jsonb)`,
      [
        JSON.stringify({ orderId: "o-1", event: "created" }),
        JSON.stringify({ tenantId: "acme" }),
      ],
    );
    const topicVisible = await db.query<{ id: string }>(
      `SELECT id
       FROM "${schemaName}"."${topicTables.records}"
       WHERE xid < pg_snapshot_xmin(pg_current_snapshot())`,
    );
    assert.equal(topicVisible.rows.length, 1);

    // 5. Verify HOT-update invariant: no mutable column is indexed on any _live table,
    //    and immutable/archive read & expiry indexes are provisioned.
    const mutableLiveIndexes = await db.query<{
      tbl: string;
      idx: string;
      col: string;
    }>(
      `SELECT tbl.relname AS tbl, idx.relname AS idx, att.attname AS col
       FROM pg_index i
       JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_class idx ON idx.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = tbl.relnamespace
       JOIN pg_attribute att ON att.attrelid = tbl.oid AND att.attnum = ANY(i.indkey)
       WHERE n.nspname = $1
         AND tbl.relname LIKE '%_live'
         AND att.attname = ANY($2::text[])`,
      [
        schemaName,
        [
          "status",
          "last_seq",
          "lease_owner",
          "lease_epoch",
          "wake_at",
          "eligible_at",
          "next_tick_at",
          "attributes",
          "events",
          "patches",
          "consumed",
        ],
      ],
    );
    assert.deepEqual(mutableLiveIndexes.rows, []);

    const expectedIndexes = [
      `${wfTables.live}_created_idx`,
      `${wfTables.live}_deadline_idx`,
      `${wfTables.archive}_created_idx`,
      `${wfTables.archive}_status_idx`,
      `${wfTables.haltsLive}_comp_idx`,
    ];
    const presentIndexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = ANY($2::text[])`,
      [schemaName, expectedIndexes],
    );
    assert.deepEqual(
      presentIndexes.rows.map((r) => r.indexname).sort(),
      [...expectedIndexes].sort(),
    );

    await engine.shutdown();
    await driver.close();
  });

  it("handles workflow start, duplicate attach across _live and _archive, Date coercion, undefined args, and GC retention sweep", async () => {
    const schemaName = "slice1_lifecycle";
    const driver = createPgliteDriver({ db, schemaName });
    const engine = new WorkflowEngine({
      driver,
      workflows: {
        order: orderWorkflow,
        audit: explicitKeyAuditWorkflow,
      },
      gcIntervalSeconds: null,
    });
    await engine.start();

    const dueIso = "2026-08-15T12:00:00.000Z";
    const first = await engine.workflows.order.start(
      {
        orderId: "ord-100",
        path: "/checkout/v2",
        amountCents: 4500,
        dueAt: new Date(dueIso),
        coupon: null,
        tags: ["priority"],
        lineItems: [{ sku: "sku-a", qty: 2 }],
        matrix: [[1, 2]],
      },
      {
        metadata: { tenantId: "acme", priorityScore: 10, vip: true },
        delay: 30,
        deadline: 120,
        seed: "seed-100",
      },
    );
    assert.equal(first.created, true);
    assert.equal(first.handle.idempotencyKey, "acme:ord-100");

    // Duplicate start attaches idempotently to the live row.
    const dupLive = await engine.workflows.order.start(
      {
        orderId: "ord-100",
        path: "/checkout/v2",
        amountCents: 99999,
        dueAt: new Date(dueIso),
        coupon: null,
        tags: [],
        lineItems: [],
        matrix: [],
      },
      {
        metadata: { tenantId: "acme", priorityScore: 1, vip: false },
      },
    );
    assert.equal(dupLive.created, false);
    assert.equal(dupLive.handle.id, first.handle.id);

    // Synchronous `.get(identity)` grounding + `fetchRow()` with bidirectional codec decoding:
    const grounded = engine.workflows.order.get({
      tenantId: "acme",
      orderId: "ord-100",
    });
    const fullRow = await grounded.fetchRow();
    assert.ok(fullRow);
    assert.equal(fullRow.id, first.handle.id);
    assert.equal(fullRow.status, "pending");
    assert.equal(fullRow.args.amountCents, 4500);
    assert.ok(fullRow.args.dueAt instanceof Date);
    assert.equal(fullRow.args.dueAt.toISOString(), dueIso);
    assert.equal(fullRow.args.coupon, null);
    assert.equal(fullRow.args.notes, undefined);
    assert.ok(fullRow.scheduledAt instanceof Date);
    assert.ok(fullRow.deadlineAt instanceof Date);
    assert.equal(
      fullRow.deadlineAt.getTime() - fullRow.scheduledAt.getTime(),
      120_000,
    );

    // Non-existent grounded handle returns `undefined` on `fetchRow()`.
    const missing = engine.workflows.order.get({
      tenantId: "acme",
      orderId: "does-not-exist",
    });
    assert.equal(await missing.fetchRow(), undefined);

    // Explicit-identity workflow with `z.undefined()` args & metadata:
    const auditStart = await engine.workflows.audit.start(undefined, {
      metadata: undefined,
      identity: { day: "2026-12-09" },
    });
    assert.equal(auditStart.created, true);
    const auditRow = await auditStart.handle.fetchRow();
    assert.ok(auditRow);
    assert.equal(auditRow.args, undefined);
    assert.equal(auditRow.metadata, undefined);

    // Simulate live -> archive finalization with an already-expired `finished_at`
    // and verify duplicate start still attaches BEFORE GC, then becomes reusable AFTER GC!
    const auditTables = workflowTableNames("nightly-audit");
    await db.query(
      `WITH moved AS (
         DELETE FROM "${schemaName}"."${auditTables.live}"
         WHERE id = $1
         RETURNING *
       )
       INSERT INTO "${schemaName}"."${auditTables.archive}" (
         finished_at, id, idempotency_key, status, result, result_defined,
         args, metadata, created_at, completed_at
       )
       SELECT
         NOW() - INTERVAL '120 seconds', id, idempotency_key, 'completed',
         NULL, TRUE, args, metadata, created_at, NOW() - INTERVAL '120 seconds'
       FROM moved`,
      [auditStart.handle.id],
    );

    const dupArchived = await engine.workflows.audit.start(undefined, {
      metadata: undefined,
      identity: { day: "2026-12-09" },
    });
    assert.equal(dupArchived.created, false);
    assert.equal(dupArchived.handle.id, auditStart.handle.id);

    const archivedFetch = await engine.workflows.audit
      .get({ day: "2026-12-09" })
      .fetchRow({ fields: { status: true, result: true } });
    assert.deepEqual(archivedFetch, {
      status: "completed",
      result: undefined,
    });

    // Run GC (`retention: 30` seconds < 120 seconds age) -> purges the
    // archived row and frees its idempotency key.
    const sweptCount = await engine.runGarbageCollection();
    assert.equal(sweptCount, 2);

    const afterSweep = await engine.workflows.audit.start(undefined, {
      metadata: undefined,
      identity: { day: "2026-12-09" },
    });
    assert.equal(afterSweep.created, true);
    assert.notEqual(afterSweep.handle.id, auditStart.handle.id);

    // An archived workflow removed outside the sweep (as TimescaleDB drops a
    // chunk) leaves its key behind; the next start takes the key over.
    await db.query(
      `WITH moved AS (
         DELETE FROM "${schemaName}"."${auditTables.live}"
         WHERE id = $1
         RETURNING *
       )
       INSERT INTO "${schemaName}"."${auditTables.archive}" (
         finished_at, id, idempotency_key, status, result, result_defined,
         args, metadata, created_at, completed_at
       )
       SELECT NOW(), id, idempotency_key, 'completed', NULL, TRUE, args, metadata, created_at, NOW()
       FROM moved`,
      [afterSweep.handle.id],
    );
    await db.query(`DELETE FROM "${schemaName}"."${auditTables.archive}" WHERE id = $1`, [
      afterSweep.handle.id,
    ]);
    const afterDrop = await engine.workflows.audit.start(undefined, {
      metadata: undefined,
      identity: { day: "2026-12-09" },
    });
    assert.equal(afterDrop.created, true);
    assert.notEqual(afterDrop.handle.id, afterSweep.handle.id);
    assert.equal(
      (await engine.workflows.audit.get({ day: "2026-12-09" }).fetchRow())?.id,
      afterDrop.handle.id,
    );

    // Invalid schema input rejects with SchemaValidationError.
    await assert.rejects(
      () =>
        engine.workflows.order.start(
          {
            orderId: "bad",
            path: "/bad",
            amountCents: "not-a-number" as unknown as number,
            dueAt: new Date(dueIso),
            coupon: null,
            tags: [],
            lineItems: [],
            matrix: [],
          },
          { metadata: { tenantId: "acme", priorityScore: 0, vip: false } },
        ),
      (err: unknown) => err instanceof SchemaValidationError,
    );

    assert.throws(
      () =>
        engine.workflows.audit.get({
          day: 123 as unknown as string,
        }),
      (err: unknown) => err instanceof SchemaValidationError,
    );

    await engine.shutdown();
    await driver.close();
  });

  it("enforces operator session atomicity, rollback, SessionClosedError, watch omission, and foreign adoptSession", async () => {
    const schemaName = "slice1_sessions";
    const driver = createPgliteDriver({ db, schemaName });
    const client = createWorkflowClient({ audit: explicitKeyAuditWorkflow }, driver);
    await ensureClientSchema({ audit: explicitKeyAuditWorkflow }, driver);

    await db.exec(
      `CREATE TABLE IF NOT EXISTS "${schemaName}".app_ledger (entry_key TEXT PRIMARY KEY)`,
    );

    let leakedSession: unknown;
    let leakedHandle: { fetchRow(): Promise<unknown> } | undefined;

    await client.session(async (s) => {
      leakedSession = s;
      assert.equal(s.origin, "engine");
      assert.deepEqual(s.capabilities, { atomic: true, isolated: true });

      // Watch methods are omitted at runtime on session-bound namespaces & handles:
      assert.equal("execute" in s.workflows.audit, false);
      const { handle } = await s.workflows.audit.start(undefined, {
        metadata: undefined,
        identity: { day: "tx-committed" },
      });
      assert.equal("wait" in handle, false);
      leakedHandle = handle;

      const visibleInsideTx = await s.workflows.audit.count();
      assert.equal(visibleInsideTx, 1);
    });

    assert.equal(await client.workflows.audit.count(), 1);

    // Using `s` or a handle bound to `s` after `client.session` settles throws `SessionClosedError`:
    assert.throws(
      () => (leakedSession as { readonly raw: unknown }).raw,
      (err: unknown) => err instanceof SessionClosedError,
    );
    assert.throws(
      () =>
        (
          leakedSession as {
            workflows: { audit: { get(id: { day: string }): unknown } };
          }
        ).workflows.audit.get({ day: "tx-committed" }),
      (err: unknown) => err instanceof SessionClosedError,
    );
    await assert.rejects(
      () => leakedHandle!.fetchRow(),
      (err: unknown) => err instanceof SessionClosedError,
    );

    // Throwing inside `client.session` rolls back all writes in the transaction:
    await assert.rejects(async () => {
      await client.session(async (s) => {
        await s.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { day: "tx-rolled-back" },
        });
        assert.equal(await s.workflows.audit.count(), 2);
        throw new Error("boom");
      });
    }, /boom/);

    assert.equal(await client.workflows.audit.count(), 1);

    // `adoptSession(tx)` shares a foreign PGlite transaction atomically:
    await assert.rejects(async () => {
      await db.transaction(async (foreignTx) => {
        const s = client.adoptSession(foreignTx);
        assert.equal(s.origin, "adopted");
        await foreignTx.query(
          `INSERT INTO "${schemaName}".app_ledger (entry_key) VALUES ($1)`,
          ["rolled-back-entry"],
        );
        await s.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { day: "adopted-rolled-back" },
        });
        throw new Error("foreign-abort");
      });
    }, /foreign-abort/);

    assert.equal(await client.workflows.audit.count(), 1);

    await db.transaction(async (foreignTx) => {
      const s = client.adoptSession(foreignTx);
      await foreignTx.query(
        `INSERT INTO "${schemaName}".app_ledger (entry_key) VALUES ($1)`,
        ["committed-entry"],
      );
      await s.workflows.audit.start(undefined, {
        metadata: undefined,
        identity: { day: "adopted-committed" },
      });
    });

    assert.equal(await client.workflows.audit.count(), 2);
    const ledgerCount = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM "${schemaName}".app_ledger`,
    );
    assert.equal(ledgerCount.rows[0]?.cnt, 1);

    await driver.close();
  });
});
