import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { WorkflowEngine, defineWorkflow } from "natalia";
import { eq } from "natalia/search";
import { NATALIA_TABLES } from "../src";
import { createPgliteDriver } from "../src/pglite";

describe("Slice 3 — Child workflows and external workflows", () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  after(async () => {
    await db.close();
  });

  it("supports attached childWorkflows (success, declared errors, deadline timeout, scope channel relay, scope-exit termination, operator introspection, and archive migration)", async () => {
    const schemaName = "slice3_child_workflows";
    const driver = createPgliteDriver({ db, schemaName });

    // Child-only workflow (omits `identity`!)
    const paymentChild = defineWorkflow({
      name: "payment-child",
      args: z.object({
        mode: z.enum(["ok", "decline", "wait-cmd", "hang"]),
      }),
      metadata: z.object({ tag: z.string() }),
      result: z.object({ receipt: z.string() }),
      errors: {
        CardDeclined: z.object({ reason: z.string() }),
      },
      channels: {
        command: z.object({ code: z.string() }),
      },
      streams: {
        audit: z.object({ msg: z.string() }),
      },
      events: {
        started: true,
      },
      attributes: {
        stage: z.string(),
      },
      async execute(ctx) {
        ctx.events.started.set();
        ctx.attributes.stage.set(ctx.args.mode);
        ctx.streams.audit.write({ msg: `mode:${ctx.args.mode}` });

        if (ctx.args.mode === "decline") {
          throw ctx.errors.CardDeclined("declined", { reason: "insufficient" });
        }
        if (ctx.args.mode === "hang") {
          await ctx.sleep(10);
          return { receipt: "never" };
        }
        if (ctx.args.mode === "wait-cmd") {
          const cmd = await ctx.channels.command.receive();
          ctx.attributes.stage.set(`got:${cmd.code}`);
          return { receipt: `cmd:${cmd.code}` };
        }
        return { receipt: "ok-receipt" };
      },
    });

    const parentWorkflow = defineWorkflow({
      name: "checkout-parent",
      args: z.object({ orderId: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        okReceipt: z.string(),
        declineReason: z.string(),
        timeoutStatus: z.string(),
        relayedReceipt: z.string(),
      }),
      identity: {
        schema: z.object({ orderId: z.string() }),
        deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
        deriveIdempotencyKey: (id) => `parent:${id.orderId}`,
      },
      childWorkflows: { payment: paymentChild },
      async execute(ctx) {
        // 1. Direct success
        const c1 = await ctx.childWorkflows.payment(
          { mode: "ok" },
          { metadata: { tag: "c1" } },
        );
        assert.equal(c1.ok, true);

        // 2. Declared child error
        const c2 = await ctx.childWorkflows.payment(
          { mode: "decline" },
          { metadata: { tag: "c2" } },
        );
        assert.equal(c2.ok, false);
        assert.equal(c2.status, "failed");

        // 3. Deadline timeout
        const c3 = await ctx.childWorkflows.payment(
          { mode: "hang" },
          { metadata: { tag: "c3" }, deadline: 0.05 },
        );
        assert.equal(c3.ok, false);
        assert.equal(c3.status, "timeout");

        // 4. Parent-to-child channel relay inside `ctx.scope` + unconsumed child termination!
        const relayed = await ctx.scope(
          "relay-scope",
          {
            active: ctx.childWorkflows.payment(
              { mode: "wait-cmd" },
              { metadata: { tag: "c4" } },
            ),
            cancelled: ctx.childWorkflows.payment(
              { mode: "hang" },
              { metadata: { tag: "c5" } },
            ),
          },
          async (sctx, handles) => {
            handles.active.channels.command.send({ code: "APPROVE-42" });
            const res = await sctx.join(handles.active);
            // Return without consuming `handles.cancelled` -> terminated_by_parent!
            assert.equal(res.ok, true);
            return res.result.receipt;
          },
        );

        return {
          okReceipt: c1.result.receipt,
          declineReason: c2.error.details.reason,
          timeoutStatus: c3.status,
          relayedReceipt: relayed,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { parentWorkflow },
      gcIntervalSeconds: null,
    });

    await engine.start();
    try {
      const { handle } = await engine.workflows.parentWorkflow.start(
        { orderId: "ord-1" },
        { metadata: undefined },
      );

      const outcome = await handle.wait();
      assert.deepEqual(outcome, {
        ok: true,
        status: "completed",
        data: {
          okReceipt: "ok-receipt",
          declineReason: "insufficient",
          timeoutStatus: "timeout",
          relayedReceipt: "cmd:APPROVE-42",
        },
      });

      // Operator introspection on parent.childWorkflows.payment after archival!
      const totalChildren = await handle.childWorkflows.payment.count();
      assert.equal(totalChildren, 5);

      const completedChildren = await handle.childWorkflows.payment.find(
        ({ status }) => eq(status, "completed"),
        { fields: { status: true, metadata: true, result: true } },
      );
      assert.equal(completedChildren.length, 2);

      const terminatedChildren = await handle.childWorkflows.payment.find(
        ({ status }) => eq(status, "terminated"),
        { fields: { status: true, metadata: true } },
      );
      assert.equal(terminatedChildren.length, 2);

      // Inspect archived child primitive plane (streams, events, attributes)!
      const relayedChild = completedChildren.find(
        (c) => c.row.metadata.tag === "c4",
      )!;
      assert.deepEqual(await relayedChild.events.started.isSet(), {
        ok: true,
        status: "set",
      });
      assert.deepEqual(await relayedChild.streams.audit.readNowait(0), {
        ok: true,
        status: "read",
        offset: 0,
        data: { msg: "mode:wait-cmd" },
      });
      assert.deepEqual(await relayedChild.attributes.stage.getNowait(), {
        ok: true,
        status: "ok",
        version: 2,
        value: "got:APPROVE-42",
      });

      // Verify workflows_live and workflow_events_live are completely drained into archive!
      const liveChildren = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM "${schemaName}"."${NATALIA_TABLES.workflows_live}"
         WHERE kind = 'child'`,
      );
      const archChildren = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM "${schemaName}"."${NATALIA_TABLES.workflows_archive}"
         WHERE kind = 'child'`,
      );
      const liveEvents = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${NATALIA_TABLES.workflow_events_live}"`,
      );
      assert.equal(liveChildren.rows[0]?.cnt, 0);
      assert.equal(archChildren.rows[0]?.cnt, 5);
      assert.equal(liveEvents.rows[0]?.cnt, 0);
    } finally {
      await engine.shutdown();
    }
  });

  it("supports detached externalWorkflows (start, get, channel send, replay dedup, and caller lineage introspection)", async () => {
    const schemaName = "slice3_external_workflows";
    const driver = createPgliteDriver({ db, schemaName });

    const workerWorkflow = defineWorkflow({
      name: "ext-worker",
      args: z.object({ jobId: z.string() }),
      metadata: z.undefined(),
      result: z.object({ jobId: z.string(), kickoffFrom: z.string() }),
      identity: {
        schema: z.object({ jobId: z.string() }),
        deriveIdentity: ({ args }) => ({ jobId: args.jobId }),
        deriveIdempotencyKey: (id) => `ext:${id.jobId}`,
      },
      channels: {
        kickoff: z.object({ from: z.string() }),
      },
      async execute(ctx) {
        const msg = await ctx.channels.kickoff.receive();
        return { jobId: ctx.args.jobId, kickoffFrom: msg.from };
      },
    });

    const coordinatorWorkflow = defineWorkflow({
      name: "ext-coordinator",
      args: z.object({ coordId: z.string(), existingJobId: z.string() }),
      metadata: z.undefined(),
      result: z.object({ startedKey: z.string(), gotKey: z.string() }),
      identity: {
        schema: z.object({ coordId: z.string() }),
        deriveIdentity: ({ args }) => ({ coordId: args.coordId }),
        deriveIdempotencyKey: (id) => `coord:${id.coordId}`,
      },
      evictAfterSeconds: 0.02,
      externalWorkflows: { worker: workerWorkflow },
      async execute(ctx) {
        // Start a brand-new external workflow and immediately send it a channel message
        const started = ctx.externalWorkflows.worker.start(
          { jobId: `spawned-${ctx.args.coordId}` },
          { metadata: undefined },
        );
        started.channels.kickoff.send({ from: "started-by-coord" });

        // Reference an existing external workflow via `.get(...)` (NO lineage link!)
        const existing = ctx.externalWorkflows.worker.get({
          jobId: ctx.args.existingJobId,
        });
        existing.channels.kickoff.send({ from: "messaged-via-get" });

        // Force passivation + replay to prove outbound start & sends are NOT duplicated!
        await ctx.sleep(0.05);

        return {
          startedKey: started.idempotencyKey,
          gotKey: existing.idempotencyKey,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { workerWorkflow, coordinatorWorkflow },
      gcIntervalSeconds: null,
    });

    await engine.start();
    try {
      // Pre-start the existing external workflow
      const { handle: existingHandle } =
        await engine.workflows.workerWorkflow.start(
          { jobId: "pre-existing" },
          { metadata: undefined },
        );

      const { handle: coordHandle } =
        await engine.workflows.coordinatorWorkflow.start(
          { coordId: "c-99", existingJobId: "pre-existing" },
          { metadata: undefined },
        );

      const coordOutcome = await coordHandle.wait();
      assert.deepEqual(coordOutcome, {
        ok: true,
        status: "completed",
        data: {
          startedKey: "ext:spawned-c-99",
          gotKey: "ext:pre-existing",
        },
      });

      // Both external workflows received their kickoff messages and completed independently
      const existingOutcome = await existingHandle.wait();
      assert.deepEqual(existingOutcome, {
        ok: true,
        status: "completed",
        data: { jobId: "pre-existing", kickoffFrom: "messaged-via-get" },
      });

      // Lineage namespace on coordinator returns ONLY the `.start(...)`ed workflow!
      const lineageCount = await coordHandle.externalWorkflows.worker.count();
      assert.equal(lineageCount, 1);

      const linkedHandles = await coordHandle.externalWorkflows.worker.find({
        fields: { idempotencyKey: true, args: true },
      });
      assert.equal(linkedHandles.length, 1);
      assert.equal(linkedHandles[0]!.row.idempotencyKey, "ext:spawned-c-99");
      assert.deepEqual(linkedHandles[0]!.row.args, { jobId: "spawned-c-99" });

      const spawnedOutcome = await linkedHandles[0]!.wait();
      assert.deepEqual(spawnedOutcome, {
        ok: true,
        status: "completed",
        data: { jobId: "spawned-c-99", kickoffFrom: "started-by-coord" },
      });

      // Verify `start_external` outbound event moved cleanly to `workflow_events_archive` when coordinator finalized
      const liveLinks = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM "${schemaName}"."${NATALIA_TABLES.workflow_events_live}"
         WHERE workflow_id = $1 AND kind = 'outbound_command' AND payload->>'cmdKind' = 'start_external'`,
        [coordHandle.id],
      );
      const archLinks = await db.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM "${schemaName}"."${NATALIA_TABLES.workflow_events_archive}"
         WHERE workflow_id = $1 AND kind = 'outbound_command' AND payload->>'cmdKind' = 'start_external'`,
        [coordHandle.id],
      );
      assert.equal(liveLinks.rows[0]?.cnt, 0);
      assert.equal(archLinks.rows[0]?.cnt, 1);
    } finally {
      await engine.shutdown();
    }
  });
});
