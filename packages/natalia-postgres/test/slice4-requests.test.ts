import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  WorkflowEngine,
  defineRequest,
  defineStep,
  defineWorkflow,
} from "natalia";
import { eq } from "natalia/search";
import { createPgliteDriver } from "../src/pglite";

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

describe("Slice 4 — Requests and request compensations", () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  after(async () => {
    await db.close();
  });

  it("supports forward requests: priority ordering, handler retries & manual escalation, adoptSession resolve, operator escalateToManual, timeout, and scope_exit cancel", async () => {
    const schemaName = "slice4_forward_requests";
    const driver = createPgliteDriver({ db, schemaName });

    const approveReq = defineRequest({
      name: "approvePayment",
      payload: z.object({
        key: z.string(),
        behavior: z.enum([
          "succeed",
          "retry_once",
          "manual_err",
          "hang_for_ops",
          "hang_timeout",
        ]),
      }),
      response: z.object({ approvalCode: z.string() }),
      errors: {
        rateLimited: true,
        fraudFlag: z.object({ score: z.number() }),
      },
    });

    const wf = defineWorkflow({
      name: "req-forward-wf",
      args: z.object({
        id: z.string(),
        priority: z.number().optional(),
        behavior: z.enum([
          "succeed",
          "retry_once",
          "manual_err",
          "hang_for_ops",
          "hang_timeout",
          "scope_exit",
        ]),
      }),
      metadata: z.undefined(),
      result: z.object({
        status: z.string(),
        code: z.string().optional(),
      }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `rf:${id.id}`,
      },
      evictAfterSeconds: 0.03,
      requests: { approveReq },
      async execute(ctx) {
        if (ctx.args.behavior === "hang_timeout") {
          const res = await ctx.requests.approveReq(
            { key: ctx.args.id, behavior: "hang_timeout" },
            { timeout: 0.06 },
          );
          return {
            status: res.ok ? "resolved" : res.status,
            code: res.ok ? res.result.approvalCode : undefined,
          };
        }

        if (ctx.args.behavior === "scope_exit") {
          await ctx.scope(
            "req-scope",
            {
              req: ctx.requests.approveReq({
                key: ctx.args.id,
                behavior: "hang_timeout",
              }),
            },
            async (s) => {
              await s.sleep(0.05);
            },
          );
          return { status: "scope_done" };
        }

        const res =
          ctx.args.priority !== undefined
            ? await ctx.requests.approveReq(
                { key: ctx.args.id, behavior: ctx.args.behavior },
                { priority: ctx.args.priority },
              )
            : await ctx.requests.approveReq({
                key: ctx.args.id,
                behavior: ctx.args.behavior,
              });
        return {
          status: "resolved",
          code: res.approvalCode,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      polling: { fallbackIntervalMs: 60_000 },
      gcIntervalSeconds: null,
    });
    await engine.start();

    try {
      // 1. Priority ordering (priority 10 before priority 0, then FIFO created_at)
      const claimOrder: string[] = [];
      const hLow1 = (
        await engine.workflows.wf.start(
          { id: "p-low-1", priority: 0, behavior: "succeed" },
          { metadata: undefined },
        )
      ).handle;
      await new Promise((r) => setTimeout(r, 15));
      const hHigh = (
        await engine.workflows.wf.start(
          { id: "p-high", priority: 10, behavior: "succeed" },
          { metadata: undefined },
        )
      ).handle;
      await new Promise((r) => setTimeout(r, 15));
      const hLow2 = (
        await engine.workflows.wf.start(
          { id: "p-low-2", priority: 0, behavior: "succeed" },
          { metadata: undefined },
        )
      ).handle;

      await waitUntil(async () => {
        const cnt = await engine.requests.approvePayment.count((r) =>
          eq(r.status, "pending"),
        );
        return cnt === 3;
      });

      const retryCounters = new Map<string, number>();
      let opsHangStarted = false;
      let opsHangAborted = false;

      const unsub = engine.requests.approvePayment.registerHandler(
        async (ctx) => {
          const { key, behavior } = ctx.payload;
          if (behavior === "succeed") {
            claimOrder.push(key);
            return { approvalCode: `OK:${key}` };
          }
          if (behavior === "retry_once") {
            const n = (retryCounters.get(key) ?? 0) + 1;
            retryCounters.set(key, n);
            if (n === 1) {
              throw ctx.errors.rateLimited("slow down", { manual: false });
            }
            return { approvalCode: `RETRIED:${key}` };
          }
          if (behavior === "manual_err") {
            throw ctx.errors.fraudFlag(
              "suspected fraud",
              { score: 97 },
              { manual: true },
            );
          }
          if (behavior === "hang_for_ops") {
            opsHangStarted = true;
            try {
              await sleepAbortable(5000, ctx.signal);
            } catch (err) {
              opsHangAborted = ctx.signal.aborted;
              throw err;
            }
            return { approvalCode: "UNREACHABLE" };
          }
          await sleepAbortable(5000, ctx.signal);
          return { approvalCode: "UNREACHABLE" };
        },
        {
          maxConcurrent: 1,
          retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        },
      );

      try {
        const [oLow1, oHigh, oLow2] = await Promise.all([
          hLow1.wait(),
          hHigh.wait(),
          hLow2.wait(),
        ]);
        assert.equal(oLow1.ok, true);
        assert.equal(oHigh.ok, true);
        assert.equal(oLow2.ok, true);
        assert.deepEqual(claimOrder, ["p-high", "p-low-1", "p-low-2"]);

        // 2. Retry with { manual: false } succeeds on attempt 2
        const retryOut = await engine.workflows.wf.execute(
          { id: "r-retry", behavior: "retry_once" },
          { metadata: undefined },
        );
        assert.equal(retryOut.ok, true);
        if (retryOut.ok) assert.equal(retryOut.data.code, "RETRIED:r-retry");

        const retriedReqs = await engine.requests.approvePayment.find((r) =>
          eq(r.payload.key, "r-retry"),
        );
        assert.equal(retriedReqs.length, 1);
        const retryAttCount = await retriedReqs[0]!.attempts.count();
        assert.equal(retryAttCount, 2);
        const att1 = await retriedReqs[0]!.attempts.get(1).fetchRow();
        assert.equal(att1?.status, "failed");
        assert.equal(att1?.error?.code, "rateLimited");
        assert.equal(att1?.manual, false);

        // 3. Handler throws { manual: true } -> parks at manual -> adoptSession atomic resolve!
        const { handle: hManual } = await engine.workflows.wf.start(
          { id: "r-manual", behavior: "manual_err" },
          { metadata: undefined },
        );

        let manualReq:
          | ReturnType<typeof engine.requests.approvePayment.get>
          | undefined;
        await waitUntil(async () => {
          const list = await engine.requests.approvePayment.find(
            (r) => eq(r.payload.key, "r-manual"),
            { fields: { status: true, manualAt: true } },
          );
          if (list[0]?.row.status === "manual") {
            manualReq = list[0];
            return true;
          }
          return false;
        });
        assert.ok(manualReq);
        const manualAtt = await manualReq.attempts.get(1).fetchRow();
        assert.equal(manualAtt?.error?.code, "fraudFlag");
        assert.equal(manualAtt?.manual, true);
        if (manualAtt?.error?.code === "fraudFlag") {
          assert.deepEqual(manualAtt.error.details, {
            ok: true,
            status: "serialized",
            result: { score: 97 },
          });
        }

        // Atomic resolve via adoptSession alongside a domain table write
        await db.exec(
          `CREATE TABLE IF NOT EXISTS "${schemaName}".domain_audit (req_id TEXT PRIMARY KEY, note TEXT NOT NULL)`,
        );
        await db.transaction(async (foreignTx) => {
          const adopted = engine.adoptSession(foreignTx);
          await foreignTx.query(
            `INSERT INTO "${schemaName}".domain_audit (req_id, note) VALUES ($1, $2)`,
            [manualReq!.id, "ops-approved"],
          );
          const resOutcome = await adopted.requests.approvePayment
            .get(manualReq!.id)
            .resolve({ approvalCode: "OPS:97" });
          assert.deepEqual(resOutcome, { status: "resolved" });
        });

        const manualWfOut = await hManual.wait();
        assert.equal(manualWfOut.ok, true);
        if (manualWfOut.ok) {
          assert.equal(manualWfOut.data.code, "OPS:97");
        }
        const dupResolve = await manualReq.resolve({ approvalCode: "DUP" });
        assert.deepEqual(dupResolve, {
          status: "already_terminal",
          current: "resolved",
        });

        // 4. Operator escalateToManual aborts in-flight handler and parks at manual
        const { handle: hOps } = await engine.workflows.wf.start(
          { id: "r-ops", behavior: "hang_for_ops" },
          { metadata: undefined },
        );
        await waitUntil(() => opsHangStarted);

        const opsReqs = await engine.requests.approvePayment.find((r) =>
          eq(r.payload.key, "r-ops"),
        );
        assert.equal(opsReqs.length, 1);
        const escOutcome = await opsReqs[0]!.escalateToManual({
          code: "fraudFlag",
          message: "operator intervened",
          details: { score: 80 },
        });
        assert.deepEqual(escOutcome, { status: "manual" });
        await waitUntil(() => opsHangAborted);

        const opsRow = await opsReqs[0]!.fetchRow();
        assert.equal(opsRow?.status, "manual");
        const opsResolved = await opsReqs[0]!.resolve({
          approvalCode: "OPS:ESC",
        });
        assert.deepEqual(opsResolved, { status: "resolved" });
        const opsWfOut = await hOps.wait();
        assert.equal(opsWfOut.ok, true);
        if (opsWfOut.ok) assert.equal(opsWfOut.data.code, "OPS:ESC");

        // 5. Call-site timeout cancels request with cancelledReason: "timeout"
        const toOut = await engine.workflows.wf.execute(
          { id: "r-timeout", behavior: "hang_timeout" },
          { metadata: undefined },
        );
        assert.equal(toOut.ok, true);
        if (toOut.ok) assert.equal(toOut.data.status, "timeout");
        const toReqs = await engine.requests.approvePayment.find(
          (r) => eq(r.payload.key, "r-timeout"),
          { fields: { status: true, cancelledReason: true } },
        );
        assert.equal(toReqs[0]?.row.status, "cancelled");
        assert.equal(toReqs[0]?.row.cancelledReason, "timeout");
        const lateResolve = await toReqs[0]!.resolve({ approvalCode: "LATE" });
        assert.deepEqual(lateResolve, {
          status: "already_terminal",
          current: "cancelled",
        });

        // 6. Unconsumed request on scope exit cancels with cancelledReason: "scope_exit"
        const scOut = await engine.workflows.wf.execute(
          { id: "r-scope", behavior: "scope_exit" },
          { metadata: undefined },
        );
        assert.equal(scOut.ok, true);
        const scReqs = await engine.requests.approvePayment.find(
          (r) => eq(r.payload.key, "r-scope"),
          { fields: { status: true, cancelledReason: true } },
        );
        assert.equal(scReqs[0]?.row.status, "cancelled");
        assert.equal(scReqs[0]?.row.cancelledReason, "scope_exit");
      } finally {
        unsub();
      }
    } finally {
      await engine.shutdown();
    }
  });

  it("supports request compensations: 0-attempt skip, eager compensation on cancelled attempt, LIFO unwind with steps, retries/manual escalation, and operator skip/escalateToManual", async () => {
    const schemaName = "slice4_request_compensations";
    const driver = createPgliteDriver({ db, schemaName });

    const lifoLog: string[] = [];

    const seatReq = defineRequest({
      name: "reserveSeat",
      payload: z.object({
        tag: z.string(),
        mode: z.enum(["hang", "ok", "comp_manual", "comp_ops_escalate"]),
      }),
      response: z.object({ seatId: z.string() }),
      errors: {
        soldOut: true,
      },
      compensation: {
        result: z.object({ released: z.boolean() }),
        errors: {
          seatLockBusy: z.object({ lockId: z.string() }),
        },
      },
    });

    const stepBefore = defineStep({
      name: "stepBeforeSeat",
      args: z.object({ tag: z.string() }),
      result: z.object({ ok: z.boolean() }),
      async execute() {
        return { ok: true };
      },
      compensation: {
        result: z.object({ ok: z.boolean() }),
        async undo(ctx) {
          lifoLog.push(`stepBefore:${ctx.args.tag}`);
          return { ok: true };
        },
      },
    });

    const wf = defineWorkflow({
      name: "seat-booking-wf",
      args: z.object({
        id: z.string(),
        mode: z.enum([
          "zero_attempt_timeout",
          "eager_cancelled",
          "lifo_manual_skip",
          "ops_escalate_comp",
        ]),
      }),
      metadata: z.undefined(),
      result: z.object({ status: z.string() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `seat:${id.id}`,
      },
      evictAfterSeconds: 0.03,
      errors: {
        BOOKING_FAILED: true,
      },
      steps: { stepBefore },
      requests: { seatReq },
      async execute(ctx) {
        if (ctx.args.mode === "zero_attempt_timeout") {
          const r = await ctx.requests.seatReq(
            { tag: ctx.args.id, mode: "hang" },
            { timeout: 0.05 },
          );
          return { status: r.ok ? "ok" : r.status };
        }

        if (ctx.args.mode === "eager_cancelled") {
          const r = await ctx.requests.seatReq(
            { tag: ctx.args.id, mode: "hang" },
            { timeout: 0.08 },
          );
          return { status: r.ok ? "ok" : r.status };
        }

        await ctx.steps.stepBefore({ tag: ctx.args.id });
        const seatMode =
          ctx.args.mode === "lifo_manual_skip"
            ? "comp_manual"
            : "comp_ops_escalate";
        await ctx.requests.seatReq({ tag: ctx.args.id, mode: seatMode });
        throw ctx.errors.BOOKING_FAILED("payment declined");
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      polling: { fallbackIntervalMs: 60_000 },
      gcIntervalSeconds: null,
    });
    await engine.start();

    try {
      // 1. 0-attempt timeout -> NO compensation created
      const zeroOut = await engine.workflows.wf.execute(
        { id: "zero-1", mode: "zero_attempt_timeout" },
        { metadata: undefined },
      );
      assert.equal(zeroOut.ok, true);
      if (zeroOut.ok) assert.equal(zeroOut.data.status, "timeout");
      const zeroCompCount =
        await engine.compensations.requests.reserveSeat.count();
      assert.equal(zeroCompCount, 0);

      // Register forward + compensation handlers
      const compObservations: {
        tag: string;
        forwardStatus: string;
        forwardReason?: string;
        forwardSeat?: string;
        forwardAttemptCount: number;
      }[] = [];
      const compTryCounts = new Map<string, number>();
      let opsCompStarted = false;
      let opsCompAborted = false;

      const unsub = engine.requests.reserveSeat.registerHandler(
        async (ctx) => {
          if (ctx.payload.mode === "hang") {
            await sleepAbortable(5000, ctx.signal);
            return { seatId: "UNREACHABLE" };
          }
          return { seatId: `SEAT-${ctx.payload.tag}` };
        },
        {
          compensation: {
            retryPolicy: {
              intervalSeconds: 0.02,
              backoffRate: 1,
              maxAttempts: 3,
            },
            async handler(ctx) {
              const fwdAttempts = await ctx.forward.attempts.count();
              compObservations.push({
                tag: ctx.payload.tag,
                forwardStatus: ctx.forward.status,
                forwardReason:
                  ctx.forward.status === "cancelled"
                    ? ctx.forward.reason
                    : undefined,
                forwardSeat:
                  ctx.forward.status === "completed"
                    ? ctx.forward.response.seatId
                    : undefined,
                forwardAttemptCount: fwdAttempts,
              });

              if (ctx.payload.mode === "comp_manual") {
                const tries = (compTryCounts.get(ctx.payload.tag) ?? 0) + 1;
                compTryCounts.set(ctx.payload.tag, tries);
                if (tries === 1) {
                  throw ctx.errors.seatLockBusy(
                    "transient lock",
                    { lockId: "L-1" },
                    { manual: false },
                  );
                }
                lifoLog.push(`reqCompManual:${ctx.payload.tag}`);
                throw ctx.errors.seatLockBusy(
                  "stuck lock",
                  { lockId: "L-7" },
                  { manual: true },
                );
              }

              if (ctx.payload.mode === "comp_ops_escalate") {
                opsCompStarted = true;
                try {
                  await sleepAbortable(5000, ctx.signal);
                } catch (err) {
                  opsCompAborted = ctx.signal.aborted;
                  throw err;
                }
                return { released: true };
              }

              return { released: true };
            },
          },
        },
      );

      try {
        // 2. Cancelled after 1 attempt -> eager request compensation runs with ctx.forward.status === "cancelled"
        const eagerOut = await engine.workflows.wf.execute(
          { id: "eager-req-1", mode: "eager_cancelled" },
          { metadata: undefined },
        );
        assert.equal(eagerOut.ok, true);
        if (eagerOut.ok) assert.equal(eagerOut.data.status, "timeout");

        const eagerObs = compObservations.find((o) => o.tag === "eager-req-1");
        assert.deepEqual(eagerObs, {
          tag: "eager-req-1",
          forwardStatus: "cancelled",
          forwardReason: "timeout",
          forwardSeat: undefined,
          forwardAttemptCount: 1,
        });

        // 3. Completed request + workflow failure -> LIFO unwind (req comp -> stepBefore),
        //    comp retries once, escalates to manual, operator skips via wfHandle.compensations.requests
        const { handle: hLifo } = await engine.workflows.wf.start(
          { id: "lifo-1", mode: "lifo_manual_skip" },
          { metadata: undefined },
        );

        let compHandle:
          | ReturnType<typeof hLifo.compensations.requests.seatReq.get>
          | undefined;
        await waitUntil(async () => {
          const list = await hLifo.compensations.requests.seatReq.find({
            fields: { status: true },
          });
          if (list[0]?.row.status === "manual") {
            compHandle = list[0];
            return true;
          }
          return false;
        });
        assert.ok(compHandle);

        // Verify via reqHandle.compensation as well
        const lifoReqs = await engine.requests.reserveSeat.find((r) =>
          eq(r.payload.tag, "lifo-1"),
        );
        assert.equal(lifoReqs.length, 1);
        const viaReqRow = await lifoReqs[0]!.compensation.fetchRow();
        assert.equal(viaReqRow?.status, "manual");

        const compAttCount = await compHandle.attempts.count();
        assert.equal(compAttCount, 2);
        const compAtt2 = await compHandle.attempts.get(2).fetchRow();
        assert.equal(compAtt2?.error?.code, "seatLockBusy");
        assert.equal(compAtt2?.manual, true);
        if (compAtt2?.error?.code === "seatLockBusy") {
          assert.deepEqual(compAtt2.error.details, {
            ok: true,
            status: "serialized",
            result: { lockId: "L-7" },
          });
        }

        // stepBefore must NOT have run yet (strict LIFO waits for reqComp to settle!)
        assert.deepEqual(lifoLog, ["reqCompManual:lifo-1"]);

        const skipRes = await compHandle.skip({ released: true });
        assert.deepEqual(skipRes, { status: "skipped" });

        const lifoOut = await hLifo.wait();
        assert.equal(lifoOut.ok, false);
        assert.equal(lifoOut.status, "failed");

        assert.deepEqual(lifoLog, [
          "reqCompManual:lifo-1",
          "stepBefore:lifo-1",
        ]);
        const finalCompRow = await compHandle.fetchRow();
        assert.equal(finalCompRow?.status, "skipped");
        assert.deepEqual(finalCompRow?.result, { released: true });

        // Forward info seen by compensation handler had status === "completed" + response
        const lifoObs = compObservations.find((o) => o.tag === "lifo-1");
        assert.deepEqual(lifoObs, {
          tag: "lifo-1",
          forwardStatus: "completed",
          forwardReason: undefined,
          forwardSeat: "SEAT-lifo-1",
          forwardAttemptCount: 1,
        });

        // 4. Operator reqHandle.compensation.escalateToManual aborts running comp handler, then skip finishes
        const { handle: hEsc } = await engine.workflows.wf.start(
          { id: "esc-comp-1", mode: "ops_escalate_comp" },
          { metadata: undefined },
        );
        await waitUntil(() => opsCompStarted);

        const escReqs = await engine.requests.reserveSeat.find((r) =>
          eq(r.payload.tag, "esc-comp-1"),
        );
        assert.equal(escReqs.length, 1);
        const compEscOutcome =
          await escReqs[0]!.compensation.escalateToManual({
            message: "halt comp for ops",
            type: "OperatorHold",
          });
        assert.deepEqual(compEscOutcome, { status: "manual" });
        await waitUntil(() => opsCompAborted);

        const skipEsc = await escReqs[0]!.compensation.skip({
          released: false,
        });
        assert.deepEqual(skipEsc, { status: "skipped" });

        const escWfOut = await hEsc.wait();
        assert.equal(escWfOut.ok, false);
        assert.equal(escWfOut.status, "failed");
      } finally {
        unsub();
      }
    } finally {
      await engine.shutdown();
    }
  });
});
