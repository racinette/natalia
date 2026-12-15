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
  defineWorkflowHeader,
  ensureClientSchema,
} from "natalia";
import { createPgliteDriver } from "../src/pglite";
import {
  and,
  asc,
  contains,
  desc,
  eq,
  every,
  gt,
  gte,
  in_,
  isMissing,
  isNull,
  isNullish,
  lt,
  lte,
  ne,
  not,
  notIn,
  or,
  some,
  whereTrue,
} from "natalia/search";
import { TableNaming } from "../src";

const naming = new TableNaming();
const queueTableNames = (name: string) => naming.queueTableNames(name);
const requestTableNames = (name: string) => naming.requestTableNames(name);
const scheduleTableNames = (name: string) => naming.scheduleTableNames(name);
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

const orderArgsSchema = z.object({
  orderId: z.string(),
  path: z.string(),
  amountCents: z.number(),
  dueAt: z.coerce.date(),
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

const orderHeader = defineWorkflowHeader({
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

describe("Slice 1 — Storage foundation, DDL invariants, sessions, and search SQL compiler", () => {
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
        dueAt: dueIso,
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
        dueAt: dueIso,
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

    // Synchronous `.get(identity)` grounding + `fetchRow()` with `z.coerce.date()` output decoding:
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
            dueAt: dueIso,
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

  it("compiles the full natalia/search DSL, fields prefetch vs fresh fetchRow, and JSONB/scalar sorting", async () => {
    const schemaName = "slice1_search";
    const driver = createPgliteDriver({ db, schemaName });
    const client = createWorkflowClient(
      { order: orderHeader },
      driver,
    );
    await ensureClientSchema({ order: orderWorkflow }, driver);

    await client.workflows.order.start(
      {
        orderId: "o-1",
        path: "/api/v1/orders",
        amountCents: 1500,
        dueAt: "2026-03-01T00:00:00.000Z",
        coupon: null,
        // `notes` omitted (`undefined`), `overrideReason` explicitly `null`
        overrideReason: null,
        tags: ["vip", "express"],
        lineItems: [
          { sku: "keyboard", qty: 1 },
          { sku: "cable", qty: 3 },
        ],
        matrix: [
          [0, 0],
          [0, 5],
        ],
      },
      {
        metadata: { tenantId: "acme", priorityScore: 20, vip: true },
      },
    );

    await client.workflows.order.start(
      {
        orderId: "o-2",
        path: "/api/v2/orders",
        amountCents: 12000,
        dueAt: "2026-04-01T00:00:00.000Z",
        coupon: "SAVE20",
        notes: "leave at door",
        // `overrideReason` omitted (`undefined`)
        tags: ["standard"],
        lineItems: [{ sku: "monitor", qty: 12 }],
        matrix: [
          [-1, -2],
          [0, 0],
        ],
      },
      {
        metadata: { tenantId: "acme", priorityScore: 100, vip: false },
      },
    );

    await client.workflows.order.start(
      {
        orderId: "o-3",
        path: "/api/v2/orders",
        amountCents: 500,
        dueAt: "2026-05-01T00:00:00.000Z",
        coupon: null,
        notes: "gift wrap",
        overrideReason: "manager-approved",
        tags: ["vip", "gift"],
        lineItems: [{ sku: "sticker", qty: 2 }],
        matrix: [[10]],
      },
      {
        metadata: { tenantId: "globex", priorityScore: 5, vip: true },
      },
    );

    // 1. Unconditional `count` & `whereTrue`
    assert.equal(await client.workflows.order.count(), 3);
    assert.equal(await client.workflows.order.count(whereTrue), 3);

    // 2. Field literally named `path` + `contains` + nested `some` over 2D scalar `matrix`
    const matrixAndPath = await client.workflows.order.find(
      (w) =>
        and(
          eq(w.args.path, "/api/v1/orders"),
          contains(w.args.tags, "express"),
          some(w.args.matrix, (row) => some(row, (cell) => gt(cell, 0))),
        ),
      { fields: { idempotencyKey: true, args: true } },
    );
    assert.equal(matrixAndPath.length, 1);
    assert.equal(matrixAndPath[0]!.row.idempotencyKey, "acme:o-1");

    // 3. `isNull` vs `isMissing` vs `isNullish` in PostgreSQL JSONB!
    const couponNull = await client.workflows.order.count((w) =>
      isNull(w.args.coupon),
    );
    assert.equal(couponNull, 2); // o-1 and o-3

    const notesMissing = await client.workflows.order.find(
      (w) => isMissing(w.args.notes),
      { fields: { idempotencyKey: true } },
    );
    assert.deepEqual(
      notesMissing.map((h) => h.row.idempotencyKey),
      ["acme:o-1"],
    );

    // `overrideReason` is `null` on o-1, `undefined` (missing) on o-2, `"manager-approved"` on o-3:
    const overrideNullOnly = await client.workflows.order.find(
      (w) => isNull(w.args.overrideReason),
      { fields: { idempotencyKey: true } },
    );
    assert.deepEqual(
      overrideNullOnly.map((h) => h.row.idempotencyKey),
      ["acme:o-1"],
    );

    const overrideMissingOnly = await client.workflows.order.find(
      (w) => isMissing(w.args.overrideReason),
      { fields: { idempotencyKey: true } },
    );
    assert.deepEqual(
      overrideMissingOnly.map((h) => h.row.idempotencyKey),
      ["acme:o-2"],
    );

    const overrideNullish = await client.workflows.order.count((w) =>
      isNullish(w.args.overrideReason),
    );
    assert.equal(overrideNullish, 2); // o-1 and o-2

    // 4. `every` over array of objects & array of scalars + `in_` / `notIn` / `or` / `not` / ranges
    const complex = await client.workflows.order.find(
      (w) =>
        and(
          in_(w.metadata.tenantId, ["acme", "globex"]),
          notIn(w.args.orderId, ["o-3"]),
          or(gte(w.args.amountCents, 10000), eq(w.metadata.vip, true)),
          lt(w.args.amountCents, 20000),
          lte(w.metadata.priorityScore, 100),
          not(eq(w.status, "failed")),
          every(w.args.lineItems, (item) =>
            and(ne(item.sku, ""), gte(item.qty, 1)),
          ),
        ),
      {
        fields: { idempotencyKey: true, metadata: true },
        // Numeric JSONB sort: 100 > 20 > 5 (not lexicographic "20" > "100"!)
        sort: [{ path: "metadata.priorityScore", direction: "desc" }],
      },
    );
    assert.deepEqual(
      complex.map((h) => h.row.idempotencyKey),
      ["acme:o-2", "acme:o-1"],
    );

    // 5. `asc` / `desc` helpers + `limit`
    const ascScopeCheck = asc(
      (
        { __kind: "field", path: "createdAt" } as unknown as Parameters<
          typeof asc
        >[0]
      ),
    );
    const descScopeCheck = desc(
      (
        { __kind: "field", path: "createdAt" } as unknown as Parameters<
          typeof desc
        >[0]
      ),
    );
    assert.equal(ascScopeCheck.direction, "asc");
    assert.equal(descScopeCheck.direction, "desc");

    const topOne = await client.workflows.order.find({
      fields: { idempotencyKey: true, status: true },
      sort: [{ path: "metadata.priorityScore", direction: "desc" }],
      limit: 1,
    });
    assert.equal(topOne.length, 1);
    assert.equal(topOne[0]!.row.idempotencyKey, "acme:o-2");
    assert.deepEqual(Object.keys(topOne[0]!.row).sort(), [
      "idempotencyKey",
      "status",
    ]);

    // 6. Verify `fetchRow()` always performs a fresh DB read without mutating `handle.row`
    const wfTables = workflowTableNames("fulfill-order");
    await db.query(
      `UPDATE "${schemaName}"."${wfTables.live}" SET status = 'halted' WHERE idempotency_key = 'acme:o-2'`,
    );
    assert.equal(topOne[0]!.row.status, "pending");
    const fresh = await topOne[0]!.fetchRow({ fields: { status: true } });
    assert.deepEqual(fresh, { status: "halted" });
    assert.equal(topOne[0]!.row.status, "pending");

    // 7. Header handle `.extend(orderWorkflow)` widens the handle cleanly without I/O
    const widened = topOne[0]!.extend(orderWorkflow);
    assert.equal(widened.idempotencyKey, "acme:o-2");
    const widenedHalts = await widened.halts.count();
    assert.equal(widenedHalts, 0);

    await driver.close();
  });

  it("supports schedule lifecycle (create, duplicate attach, pause, resume, delete to archive) and nested operator namespaces", async () => {
    const schemaName = "slice1_schedules_and_nested";
    const driver = createPgliteDriver({ db, schemaName });
    const client = createWorkflowClient(
      {
        order: orderWorkflow,
        audit: explicitKeyAuditWorkflow,
        billing: billingExternalWorkflow,
      },
      driver,
      { schedules: { "nightly-audit-schedule": nightlyAuditSchedule } },
    );
    await ensureClientSchema(
      {
        order: orderWorkflow,
        audit: explicitKeyAuditWorkflow,
        billing: billingExternalWorkflow,
      },
      driver,
      { schedules: { "nightly-audit-schedule": nightlyAuditSchedule } },
    );

    // 1. Schedule lifecycle
    const s1 = await client.schedules["nightly-audit-schedule"].create(
      { region: "eu-central", hourUtc: 3 },
      { metadata: { owner: "ops-team" } },
    );
    assert.equal(s1.created, true);
    assert.equal(s1.handle.idempotencyKey, "sched:eu-central");

    const s1Dup = await client.schedules["nightly-audit-schedule"].create(
      { region: "eu-central", hourUtc: 5 },
      { metadata: { owner: "other" } },
    );
    assert.equal(s1Dup.created, false);
    assert.equal(s1Dup.handle.id, s1.handle.id);

    const sRowActive = await s1.handle.fetchRow();
    assert.ok(sRowActive);
    assert.equal(sRowActive.status, "active");
    assert.equal(sRowActive.expression, "0 3 * * *");
    assert.deepEqual(sRowActive.params, { region: "eu-central", hourUtc: 3 });

    assert.deepEqual(await s1.handle.pause(), { status: "paused" });
    assert.equal(
      (await s1.handle.fetchRow({ fields: { status: true } }))?.status,
      "paused",
    );

    assert.deepEqual(await s1.handle.resume(), { status: "active" });
    assert.deepEqual(await s1.handle.delete(), { status: "deleted" });
    assert.deepEqual(await s1.handle.pause(), {
      status: "already_terminal",
      current: "deleted",
    });

    // Deleted schedule moved to `_archive` and remains queryable via `find` / `fetchRow`:
    const deletedSchedules = await client.schedules[
      "nightly-audit-schedule"
    ].find((s) => eq(s.status, "deleted"), {
      fields: { status: true, deletedAt: true },
    });
    assert.equal(deletedSchedules.length, 1);
    assert.ok(deletedSchedules[0]!.row.deletedAt instanceof Date);

    // 2. Seed and query nested operator namespaces (halts, children, external lineage, compensations, requests, deadLetters, topic consumers, attempts)
    const { handle: parentOrder } = await client.workflows.order.start(
      {
        orderId: "ord-nested",
        path: "/orders",
        amountCents: 8000,
        dueAt: "2026-09-01T00:00:00.000Z",
        coupon: null,
        tags: [],
        lineItems: [{ sku: "item-1", qty: 4 }],
        matrix: [],
      },
      { metadata: { tenantId: "acme", priorityScore: 5, vip: false } },
    );

    const { handle: targetBilling } = await client.workflows.billing.start(
      { invoiceId: "inv-nested" },
      { metadata: undefined },
    );

    const wfTables = workflowTableNames("fulfill-order");
    const reqTables = requestTableNames("approveHighValue");
    const qTables = queueTableNames("emailDispatch");
    const tTables = topicTableNames("orderAudit");
    const sTables = scheduleTableNames("nightly-audit-schedule");
    void sTables;

    // Seed halt, child, external lineage link, step comp, request + attempt + comp, dead letter + attempt, topic consumer + attempt
    await db.query(
      `INSERT INTO "${schemaName}"."${wfTables.haltsLive}"
       (id, workflow_id, after_step_id, status, error_type, error_message)
       VALUES (1, $1, 2, 'pending', 'TypeError', 'unexpected null')`,
      [parentOrder.id],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${wfTables.childrenLive}"
       (id, parent_id, parent_is_comp, child_slot, definition_name, status, args)
       VALUES ('child-1', $1, FALSE, 'pack', 'pack-shipment', 'running', $2::jsonb)`,
      [parentOrder.id, JSON.stringify({ boxCount: 3 })],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${wfTables.linksLive}"
       (workflow_id, slot, target_definition_name, target_idempotency_key, target_workflow_id)
       VALUES ($1, 'billing', 'billing-invoice', $2, $3)`,
      [parentOrder.id, targetBilling.idempotencyKey, targetBilling.id],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${wfTables.compLive}"
       (id, workflow_id, step_name, status, args)
       VALUES ('comp-step-1', $1, 'reserveStock', 'halted', $2::jsonb)`,
      [parentOrder.id, JSON.stringify({ sku: "item-1", qty: 4 })],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${reqTables.live}"
       (id, workflow_id, workflow_definition, status, priority, payload)
       VALUES ('req-1', $1, 'fulfill-order', 'manual', 15, $2::jsonb)`,
      [
        parentOrder.id,
        JSON.stringify({ orderId: "ord-nested", amountCents: 8000 }),
      ],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${reqTables.attemptsLive}"
       (request_id, attempt_number, status, ended_at, manual, code, message, details)
       VALUES ('req-1', 1, 'failed', NOW(), TRUE, 'ReviewerOffline', 'escalated', $1::jsonb)`,
      [
        JSON.stringify({
          ok: true,
          status: "serialized",
          result: { queueDepth: 7 },
        }),
      ],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${reqTables.compLive}"
       (id, request_id, workflow_id, workflow_definition, status, payload)
       VALUES ('req-comp-1', 'req-1', $1, 'fulfill-order', 'pending', $2::jsonb)`,
      [
        parentOrder.id,
        JSON.stringify({ orderId: "ord-nested", amountCents: 8000 }),
      ],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${qTables.deadLetters}"
       (id, payload, reason, priority, attempt_count, created_at)
       VALUES ('dl-1', $1::jsonb, 'max_attempts', 5, 3, NOW())`,
      [JSON.stringify({ recipient: "ops@acme.test", subject: "Alert" })],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${qTables.attemptsArchive}"
       (finished_at, message_id, attempt_number, status, ended_at, dead_letter, code, message, started_at)
       VALUES (NOW(), 'dl-1', 1, 'failed', NOW(), FALSE, NULL, 'socket hang up', NOW())`,
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${tTables.consumers}"
       (name, lock_id, status, last_id)
       VALUES ('warehouse-proj', 4242, 'halted', 19)`,
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${tTables.attempts}"
       (consumer_name, from_xid, from_id, to_xid, to_id, attempt_number, status, ended_at, error_type, error_message)
       VALUES ('warehouse-proj', '1'::xid8, 19, '1'::xid8, 20, 1, 'failed', NOW(), 'Error', 'warehouse down')`,
    );

    // Query every nested namespace!
    const groundedOrder = client.workflows.order.get({
      tenantId: "acme",
      orderId: "ord-nested",
    });

    const halts = await groundedOrder.halts.find({
      fields: { status: true, errorMessage: true },
    });
    assert.equal(halts.length, 1);
    assert.equal(halts[0]!.row.errorMessage, "unexpected null");

    const children = await groundedOrder.childWorkflows.pack.find({
      fields: { status: true, args: true, attached: true },
    });
    assert.equal(children.length, 1);
    assert.equal(children[0]!.row.attached, true);
    assert.deepEqual(children[0]!.row.args, { boxCount: 3 });

    const lineage = await groundedOrder.externalWorkflows.billing.find({
      fields: { idempotencyKey: true },
    });
    assert.equal(lineage.length, 1);
    assert.equal(lineage[0]!.row.idempotencyKey, "inv:inv-nested");

    const stepComps = await groundedOrder.compensations.steps.reserveStock.find(
      (c) => eq(c.status, "halted"),
      { fields: { status: true, args: true } },
    );
    assert.equal(stepComps.length, 1);
    assert.deepEqual(stepComps[0]!.row.args, { sku: "item-1", qty: 4 });
    assert.equal(
      await client.compensations.steps.reserveStock.count(),
      1,
    );

    const manualReqs = await client.requests.approveHighValue.find(
      (r) => eq(r.status, "manual"),
      { fields: { priority: true, payload: true } },
    );
    assert.equal(manualReqs.length, 1);
    assert.equal(manualReqs[0]!.row.priority, 15);
    assert.equal(await manualReqs[0]!.attempts.count(), 1);
    const reqCompRow = await manualReqs[0]!.compensation.fetchRow({
      fields: { status: true },
    });
    assert.deepEqual(reqCompRow, { status: "pending" });
    assert.equal(
      await groundedOrder.compensations.requests.approveHighValue.count(),
      1,
    );

    const deadLetters = await client.queues.emailDispatch.deadLetters.find({
      fields: { reason: true, payload: true },
    });
    assert.equal(deadLetters.length, 1);
    assert.equal(deadLetters[0]!.row.reason, "max_attempts");
    const dlAttempts = await deadLetters[0]!.attempts.find({
      fields: { attemptNumber: true, error: true },
    });
    assert.equal(dlAttempts.length, 1);
    assert.equal(dlAttempts[0]!.row.error?.message, "socket hang up");

    const consumers = await client.topics.orderAudit.consumers.find(
      (c) => eq(c.status, "halted"),
      { fields: { name: true, lastId: true } },
    );
    assert.equal(consumers.length, 1);
    assert.equal(consumers[0]!.row.lastId, 19);
    assert.equal(await consumers[0]!.attempts.count(), 1);

    await driver.close();
  });
});
