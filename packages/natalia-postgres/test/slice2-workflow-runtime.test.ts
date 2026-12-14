import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  AttemptError,
  WorkflowEngine,
  defineStep,
  defineWorkflow,
} from "natalia";
import { createPgliteDriver } from "../src/pglite";
import { eq } from "natalia/search";
import { TableNaming } from "../src";

const naming = new TableNaming();
const workflowTableNames = (name: string) => naming.workflowTableNames(name);

describe("Slice 2 — Core workflow runtime, replay, steps, errors/halts, passivation, and signals", () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  after(async () => {
    await db.close();
  });

  it("executes multi-step workflows via execute() and start()+wait(), moving _live and _events_live to _archive", async () => {
    const schemaName = "slice2_basic_exec";
    const driver = createPgliteDriver({ db, schemaName });

    const calcSubtotal = defineStep({
      name: "calcSubtotal",
      args: z.object({ prices: z.array(z.number()) }),
      result: z.object({ subtotal: z.number() }),
      async execute(ctx) {
        const subtotal = ctx.args.prices.reduce((a, b) => a + b, 0);
        return { subtotal };
      },
    });

    const applyTax = defineStep({
      name: "applyTax",
      args: z.object({ subtotal: z.number(), rate: z.number() }),
      result: z.object({ total: z.number() }),
      async execute(ctx) {
        return { total: Math.round(ctx.args.subtotal * (1 + ctx.args.rate)) };
      },
    });

    const invoiceWorkflow = defineWorkflow({
      name: "invoice-calc",
      args: z.object({
        invoiceId: z.string(),
        prices: z.array(z.number()),
        taxRate: z.number(),
      }),
      metadata: z.object({ tenantId: z.string() }),
      result: z.object({ invoiceId: z.string(), total: z.number() }),
      identity: {
        schema: z.object({ invoiceId: z.string() }),
        deriveIdentity: ({ args }) => ({ invoiceId: args.invoiceId }),
        deriveIdempotencyKey: ({ invoiceId }) => `inv:${invoiceId}`,
      },
      steps: { calcSubtotal, applyTax },
      async execute(ctx) {
        const { subtotal } = await ctx.steps.calcSubtotal({
          prices: ctx.args.prices,
        });
        const { total } = await ctx.steps.applyTax({
          subtotal,
          rate: ctx.args.taxRate,
        });
        return { invoiceId: ctx.args.invoiceId, total };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { invoice: invoiceWorkflow },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();

    const outcome = await engine.workflows.invoice.execute(
      { invoiceId: "inv-1", prices: [100, 250, 50], taxRate: 0.1 },
      { metadata: { tenantId: "acme" } },
    );
    assert.deepEqual(outcome, {
      ok: true,
      status: "completed",
      data: { invoiceId: "inv-1", total: 440 },
    });

    // Verify `_live` and `_events_live` are empty and moved to `_archive` & `_events_archive`:
    const tables = workflowTableNames("invoice-calc");
    const liveCnt = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${tables.live}"`,
    );
    const liveEventsCnt = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${tables.eventsLive}"`,
    );
    const archCnt = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${tables.archive}"`,
    );
    const archEventsCnt = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${tables.eventsArchive}"`,
    );
    assert.equal(liveCnt.rows[0]?.cnt, 0);
    assert.equal(liveEventsCnt.rows[0]?.cnt, 0);
    assert.equal(archCnt.rows[0]?.cnt, 1);
    assert.ok((archEventsCnt.rows[0]?.cnt ?? 0) >= 6); // 2 steps * (dispatched + attempt_started + settled)

    // `wait()` on a non-existent grounded handle returns `{ ok: false, status: "not_found" }`:
    const missingWait = await engine.workflows.invoice
      .get({ invoiceId: "does-not-exist" })
      .wait();
    assert.deepEqual(missingWait, { ok: false, status: "not_found" });

    await engine.shutdown();
    await driver.close();
  });

  it("retries failed steps with backoff and delivers StepBoundary timeouts as { ok: false, status: 'timeout' } values", async () => {
    const schemaName = "slice2_step_retries";
    const driver = createPgliteDriver({ db, schemaName });

    let flakyCalls = 0;
    const flakyStep = defineStep({
      name: "flakyStep",
      args: z.object({ key: z.string() }),
      result: z.object({ attemptsTaken: z.number() }),
      retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
      async execute() {
        flakyCalls += 1;
        if (flakyCalls < 3) {
          throw new AttemptError({
            type: "TransientGateway503",
            message: `fail #${flakyCalls}`,
            details: { retryable: true },
          });
        }
        return { attemptsTaken: flakyCalls };
      },
    });

    let cappedCalls = 0;
    const alwaysFailStep = defineStep({
      name: "alwaysFailStep",
      args: z.undefined(),
      result: z.string(),
      retryPolicy: { intervalSeconds: 0.01, backoffRate: 1 },
      async execute() {
        cappedCalls += 1;
        throw new Error("always broken");
      },
    });

    let slowStepAborted = false;
    const slowStep = defineStep({
      name: "slowStep",
      args: z.undefined(),
      result: z.string(),
      async execute(ctx) {
        return new Promise<string>((_resolve, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              slowStepAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

    const retryWorkflow = defineWorkflow({
      name: "retry-demo",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        flakyAttempts: z.number(),
        cappedTimedOut: z.boolean(),
        wallTimedOut: z.boolean(),
      }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => id,
      },
      steps: { flakyStep, alwaysFailStep, slowStep },
      async execute(ctx) {
        const okRes = await ctx.steps.flakyStep({ key: ctx.args.id });
        const cappedRes = await ctx.steps.alwaysFailStep(undefined, {
          timeout: { maxAttempts: 2 },
        });
        const wallRes = await ctx.steps.slowStep(undefined, {
          timeout: 0.06,
        });

        return {
          flakyAttempts: okRes.attemptsTaken,
          cappedTimedOut: !cappedRes.ok && cappedRes.status === "timeout",
          wallTimedOut: !wallRes.ok && wallRes.status === "timeout",
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { retry: retryWorkflow },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();

    const res = await engine.workflows.retry.execute(
      { id: "run-1" },
      { metadata: undefined },
    );

    assert.deepEqual(res, {
      ok: true,
      status: "completed",
      data: {
        flakyAttempts: 3,
        cappedTimedOut: true,
        wallTimedOut: true,
      },
    });
    assert.equal(flakyCalls, 3);
    assert.equal(cappedCalls, 2);
    assert.equal(slowStepAborted, true);

    await engine.shutdown();
    await driver.close();
  });

  it("supports passivation (evictAfterSeconds), deterministic replay without re-running steps or pre-replay logs, seeded RNG, and patches", async () => {
    const schemaName = "slice2_passivation_and_determinism";
    const driver = createPgliteDriver({ db, schemaName });

    const emittedLogs: string[] = [];
    const customLogger = {
      info: (msg: string) => {
        emittedLogs.push(`info:${msg}`);
      },
      warn: (msg: string) => {
        emittedLogs.push(`warn:${msg}`);
      },
      error: (msg: string) => {
        emittedLogs.push(`error:${msg}`);
      },
      debug: (msg: string) => {
        emittedLogs.push(`debug:${msg}`);
      },
    };

    let sideEffectCount = 0;
    const recordVisit = defineStep({
      name: "recordVisit",
      args: z.object({ label: z.string() }),
      result: z.object({ callNumber: z.number() }),
      async execute() {
        sideEffectCount += 1;
        return { callNumber: sideEffectCount };
      },
    });

    const passivatingWorkflow = defineWorkflow({
      name: "passivating-wf",
      args: z.object({ userId: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        firstCallNumber: z.number(),
        secondCallNumber: z.number(),
        uuid: z.string(),
        bucketDraws: z.tuple([z.number(), z.number()]),
        patchTaken: z.boolean(),
        clockAdvanced: z.boolean(),
      }),
      identity: {
        schema: z.object({ userId: z.string() }),
        deriveIdentity: ({ args }) => ({ userId: args.userId }),
        deriveIdempotencyKey: ({ userId }) => userId,
      },
      steps: { recordVisit },
      patches: { enablePostSleepBranch: true },
      rng: {
        correlation: true,
        bucket: (name: string) => `b:${name}`,
      },
      // Evict on any sleep > 10ms (such as the 90ms sleep below)!
      evictAfterSeconds: 0.01,
      async execute(ctx) {
        ctx.logger.info("before-sleep");
        const t0 = ctx.timestamp;
        const uuid = ctx.rng.correlation.uuidv4();
        const drawA1 = ctx.rng.bucket("alpha").int(1, 10000);

        const first = await ctx.steps.recordVisit({ label: "before" });

        // Triggers eviction (passivation) out of worker memory and wakes after 90ms!
        await ctx.sleep(0.09);

        ctx.logger.info("after-sleep");
        const t1 = ctx.timestamp;
        const drawA2 = ctx.rng.bucket("alpha").int(1, 10000);
        const patchTaken = ctx.patches.enablePostSleepBranch;
        const second = await ctx.steps.recordVisit({ label: "after" });

        return {
          firstCallNumber: first.callNumber,
          secondCallNumber: second.callNumber,
          uuid,
          bucketDraws: [drawA1, drawA2] as [number, number],
          patchTaken,
          clockAdvanced: t1 >= t0 + 70,
        };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { passivating: passivatingWorkflow },
      logger: customLogger,
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();

    const res1 = await engine.workflows.passivating.execute(
      { userId: "u-1" },
      { metadata: undefined, seed: "fixed-seed-abc" },
    );
    assert.equal(res1.ok, true);
    if (!res1.ok) throw new Error("expected completed");

    // Step 1 ran once before passivation and was NOT re-executed on wakeup replay!
    assert.equal(sideEffectCount, 2);
    assert.equal(res1.data.firstCallNumber, 1);
    assert.equal(res1.data.secondCallNumber, 2);
    assert.equal(res1.data.patchTaken, true);
    assert.equal(res1.data.clockAdvanced, true);

    // Replay-aware logger emitted "before-sleep" once and "after-sleep" once (never duplicated on replay!):
    assert.deepEqual(emittedLogs, ["info:before-sleep", "info:after-sleep"]);

    // Running a second workflow instance with the exact same `seed` produces identical RNG draws:
    const res2 = await engine.workflows.passivating.execute(
      { userId: "u-2" },
      { metadata: undefined, seed: "fixed-seed-abc" },
    );
    assert.equal(res2.ok, true);
    if (!res2.ok) throw new Error("expected completed");
    assert.equal(res2.data.uuid, res1.data.uuid);
    assert.deepEqual(res2.data.bucketDraws, res1.data.bucketDraws);

    await engine.shutdown();
    await driver.close();
  });

  it("distinguishes declared ctx.errors (failed) from unmodeled throws (halted) and recovers halted instances via patch-and-replay", async () => {
    const schemaName = "slice2_errors_and_halts";
    const driver = createPgliteDriver({ db, schemaName });

    let chargeStepRuns = 0;
    const chargeCard = defineStep({
      name: "chargeCard",
      args: z.object({ cents: z.number() }),
      result: z.object({ chargeId: z.string() }),
      async execute(ctx) {
        chargeStepRuns += 1;
        return { chargeId: `ch-${ctx.args.cents}-${chargeStepRuns}` };
      },
    });

    // Version 1 has a bug after `chargeCard` when `mode === "bug"`, and throws a declared error when `mode === "decline"`:
    const makeCheckoutWorkflow = (fixDeployed: boolean) =>
      defineWorkflow({
        name: "checkout-halt-test",
        args: z.object({
          orderId: z.string(),
          mode: z.enum(["decline", "bug"]),
          cents: z.number(),
        }),
        metadata: z.undefined(),
        result: z.object({ chargeId: z.string(), fixedByPatch: z.boolean() }),
        identity: {
          schema: z.object({ orderId: z.string() }),
          deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
          deriveIdempotencyKey: ({ orderId }) => orderId,
        },
        errors: {
          CardDeclined: z.object({ reason: z.string() }),
          Cancelled: true,
        },
        patches: fixDeployed ? { fixNullBug: true } : {},
        steps: { chargeCard },
        async execute(ctx) {
          if (ctx.args.mode === "decline") {
            throw ctx.errors.CardDeclined("Issuer rejected card", {
              reason: "insufficient_funds",
            });
          }

          const charge = await ctx.steps.chargeCard({ cents: ctx.args.cents });

          const patchesMap = ctx.patches as Record<string, boolean | undefined>;
          if (!patchesMap.fixNullBug) {
            throw new TypeError("Unexpected null shipping address in v1");
          }

          return {
            chargeId: charge.chargeId,
            fixedByPatch: true,
          };
        },
      });

    const engineV1 = new WorkflowEngine({
      driver,
      workflows: { checkout: makeCheckoutWorkflow(false) },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engineV1.start();

    // 1. Declared business error -> terminal `failed` with typed `ExplicitError`
    const declined = await engineV1.workflows.checkout.execute(
      { orderId: "ord-decline", mode: "decline", cents: 5000 },
      { metadata: undefined },
    );
    assert.deepEqual(declined, {
      ok: false,
      status: "failed",
      error: {
        type: "ExplicitError",
        code: "CardDeclined",
        message: "Issuer rejected card",
        details: { reason: "insufficient_funds" },
      },
    });
    const declinedRow = await engineV1.workflows.checkout
      .get({ orderId: "ord-decline" })
      .fetchRow({ fields: { status: true, error: true } });
    assert.deepEqual(declinedRow, {
      status: "failed",
      error: {
        type: "CardDeclined",
        message: "Issuer rejected card",
        details: { reason: "insufficient_funds" },
      },
    });

    // 2. Unhandled `TypeError` -> workflow pauses at `status: "halted"` with a `pending` HaltRecord!
    const { handle: buggyHandle } = await engineV1.workflows.checkout.start(
      { orderId: "ord-bug", mode: "bug", cents: 3200 },
      { metadata: undefined },
    );

    // Poll until status reaches `halted`:
    for (let i = 0; i < 40; i++) {
      const snap = await buggyHandle.fetchRow({ fields: { status: true } });
      if (snap?.status === "halted") break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const haltedSnap = await buggyHandle.fetchRow({ fields: { status: true } });
    assert.deepEqual(haltedSnap, { status: "halted" });
    assert.equal(chargeStepRuns, 1);

    const pendingHalts = await buggyHandle.halts.find(
      (h) => eq(h.status, "pending"),
      { fields: { id: true, status: true, errorType: true, errorMessage: true } },
    );
    assert.equal(pendingHalts.length, 1);
    assert.equal(pendingHalts[0]!.row.errorType, "TypeError");
    assert.match(pendingHalts[0]!.row.errorMessage ?? "", /Unexpected null/);

    await engineV1.shutdown();

    // 3. Deploy v2 (`fixNullBug: true`) and boot `engineV2`:
    //    Halted workflow automatically requeues, replays `chargeCard` from `_events_live`
    //    WITHOUT charging the card a second time, resolves the halt, and completes!
    const engineV2 = new WorkflowEngine({
      driver,
      workflows: { checkout: makeCheckoutWorkflow(true) },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engineV2.start();

    const recovered = await engineV2.workflows.checkout
      .get({ orderId: "ord-bug" })
      .wait({ signal: AbortSignal.timeout(5000) });

    assert.deepEqual(recovered, {
      ok: true,
      status: "completed",
      data: {
        chargeId: "ch-3200-1",
        fixedByPatch: true,
      },
    });
    // `chargeCard` still executed only ONCE across the entire crash + patch + replay!
    assert.equal(chargeStepRuns, 1);

    const resolvedHalts = await engineV2.workflows.checkout
      .get({ orderId: "ord-bug" })
      .halts.find({ fields: { status: true } });
    assert.equal(resolvedHalts.length, 1);
    assert.equal(resolvedHalts[0]!.row.status, "resolved");

    await engineV2.shutdown();
    await driver.close();
  });

  it("handles sigkill/sigterm cancellation (aborting in-flight steps) and workflow deadline_exceeded termination", async () => {
    const schemaName = "slice2_signals_and_deadlines";
    const driver = createPgliteDriver({ db, schemaName });

    let stepStartedResolve: (() => void) | null = null;
    const stepStartedPromise = new Promise<void>((r) => {
      stepStartedResolve = r;
    });
    let inFlightStepAborted = false;

    const hangStep = defineStep({
      name: "hangStep",
      args: z.undefined(),
      result: z.void(),
      async execute(ctx) {
        stepStartedResolve?.();
        return new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              inFlightStepAborted = true;
              reject(new Error("step-aborted"));
            },
            { once: true },
          );
        });
      },
    });

    const longWorkflow = defineWorkflow({
      name: "long-running",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => id,
      },
      steps: { hangStep },
      async execute(ctx) {
        await ctx.steps.hangStep(undefined);
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { long: longWorkflow },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();

    // 1. In-flight `sigkill()` aborts step signal and terminates with `terminated_by_signal`:
    const { handle } = await engine.workflows.long.start(
      { id: "kill-me" },
      { metadata: undefined },
    );
    await stepStartedPromise;

    const killOutcome = await handle.sigkill();
    assert.deepEqual(killOutcome, { status: "terminated" });

    const waitOutcome = await handle.wait({
      signal: AbortSignal.timeout(3000),
    });
    assert.deepEqual(waitOutcome, {
      ok: false,
      status: "terminated",
      reason: "terminated_by_signal",
    });
    assert.equal(inFlightStepAborted, true);

    // Calling `sigterm()` on an already-terminated workflow returns `already_terminal`:
    const secondSignal = await handle.sigterm();
    assert.deepEqual(secondSignal, {
      status: "already_terminal",
      current: "terminated",
    });

    // Calling `sigkill()` on an unknown handle returns `not_found`:
    const unknownSignal = await engine.workflows.long
      .get({ id: "never-started" })
      .sigkill();
    assert.deepEqual(unknownSignal, { status: "not_found" });

    // 2. Workflow started with `deadline: 0.06` terminates automatically with `deadline_exceeded`:
    const deadlineRes = await engine.workflows.long.execute(
      { id: "expire-me" },
      { metadata: undefined, deadline: 0.06 },
    );
    assert.deepEqual(deadlineRes, {
      ok: false,
      status: "terminated",
      reason: "deadline_exceeded",
    });

    await engine.shutdown();
    await driver.close();
  });
});
