import assert from "node:assert/strict";
import { z } from "zod";
import {
  WorkflowEngine,
  defineRequest,
  defineStep,
  defineWorkflow,
} from "../../src";
import { eq } from "../../src/search";
import {
  FAST_POLLING,
  eventually,
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";

const RESERVE = "conf-requests-reserve";
const CONFIRM = "conf-requests-confirm";

const reserve = defineRequest({
  name: RESERVE,
  payload: z.object({ key: z.string() }),
  response: z.object({ seatId: z.string() }),
  compensation: {
    result: z.object({ released: z.boolean() }),
    errors: {
      LockBusy: z.object({ lockId: z.string() }),
    },
  },
});

/** A request nobody handles: an operator resolves it to let a workflow move on. */
const confirm = defineRequest({
  name: CONFIRM,
  payload: z.object({ key: z.string() }),
  response: z.object({ go: z.boolean() }),
});

/**
 * The booking definitions. `log` receives one line per step compensation, so
 * each scenario observes its own ordering.
 */
function defineBooking(log: string[]) {
  const hold = defineStep({
    name: "conf-requests-hold",
    args: z.object({ label: z.string() }),
    result: z.object({ held: z.boolean() }),
    async execute() {
      return { held: true };
    },
    compensation: {
      result: z.object({ undone: z.boolean() }),
      async undo(ctx) {
        log.push(`undo:${ctx.args.label}`);
        return { undone: true };
      },
    },
  });

  /**
   * Reserves a seat and then fails, so the reservation is compensated.
   * - `fail`: reserve, then fail.
   * - `steps`: a compensable step before and after the reservation, then fail.
   * - `confirm`: reserve, wait for the `confirm` request, then fail.
   * - `timeout`: reserve with a call-time timeout and complete.
   * - `scope`: reserve inside a scope that exits once `confirm` is resolved.
   */
  const bookingWorkflow = defineWorkflow({
    name: "conf-requests-booking",
    args: z.object({
      key: z.string(),
      plan: z.enum(["fail", "steps", "confirm", "timeout", "scope"]),
      timeout: z.number().optional(),
    }),
    metadata: z.undefined(),
    result: z.object({ outcome: z.enum(["reserved", "timeout", "left-scope"]) }),
    identity: {
      schema: z.object({ key: z.string() }),
      deriveIdentity: ({ args }) => ({ key: args.key }),
      deriveIdempotencyKey: ({ key }) => `conf-requests-booking:${key}`,
    },
    errors: { BookingFailed: true },
    steps: { hold },
    requests: { reserve, confirm },
    async execute(ctx) {
      const payload = { key: ctx.args.key };
      const { plan } = ctx.args;

      if (plan === "timeout") {
        const bounded = await ctx.requests.reserve(payload, {
          timeout: ctx.args.timeout ?? 0.1,
        });
        return { outcome: bounded.ok ? ("reserved" as const) : ("timeout" as const) };
      }
      if (plan === "scope") {
        await ctx.scope(
          "conf-requests-reserve-scope",
          { seat: ctx.requests.reserve(payload) },
          async (sctx) => {
            await sctx.requests.confirm(payload);
          },
        );
        return { outcome: "left-scope" as const };
      }

      if (plan === "steps") await ctx.steps.hold({ label: "before" });
      await ctx.requests.reserve(payload);
      if (plan === "steps") await ctx.steps.hold({ label: "after" });
      if (plan === "confirm") await ctx.requests.confirm(payload);
      throw ctx.errors.BookingFailed("payment declined");
    },
  });

  /** Reserves, waits for `confirm`, then fails; passivates quickly while waiting. */
  const patientBookingWorkflow = defineWorkflow({
    name: "conf-requests-patient-booking",
    args: z.object({ key: z.string() }),
    metadata: z.undefined(),
    result: z.object({ outcome: z.literal("reserved") }),
    identity: {
      schema: z.object({ key: z.string() }),
      deriveIdentity: ({ args }) => ({ key: args.key }),
      deriveIdempotencyKey: ({ key }) => `conf-requests-patient-booking:${key}`,
    },
    evictAfterSeconds: 0.03,
    errors: { BookingFailed: true },
    requests: { reserve, confirm },
    async execute(ctx) {
      await ctx.requests.reserve({ key: ctx.args.key });
      await ctx.requests.confirm({ key: ctx.args.key });
      throw ctx.errors.BookingFailed("payment declined");
    },
  });

  return { bookingWorkflow, patientBookingWorkflow };
}

function createEngine(driver: ConformanceDriver, log: string[]) {
  return new WorkflowEngine({
    driver,
    workflows: defineBooking(log),
    gcIntervalSeconds: null,
    polling: FAST_POLLING,
  });
}

type Engine = ReturnType<typeof createEngine>;

/**
 * Start an engine on `driver`, run `body`, and always shut the engine down.
 * `log` collects the step compensations that ran.
 */
async function withEngine(
  driver: ConformanceDriver,
  body: (engine: Engine, log: string[]) => Promise<void>,
): Promise<void> {
  const log: string[] = [];
  const engine = createEngine(driver, log);
  await engine.start();
  try {
    await body(engine, log);
  } finally {
    await engine.shutdown();
  }
}

const NO_METADATA = { metadata: undefined };
const FAST_RETRY = { intervalSeconds: 0.02, backoffRate: 1 };

/** A handler body that never returns; it rejects when the attempt is aborted. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const onAbort = () => reject(new Error("attempt aborted"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Wait well past the patient booking's eviction threshold, so it has passivated. */
const untilPassivated = () => new Promise((resolve) => setTimeout(resolve, 120));

/**
 * Bring the patient booking for `key` to its `confirm` wait with the seat
 * reserved. Every response is delivered while the workflow is passivated.
 */
async function reservePatiently(engine: Engine, key: string) {
  const request = await reserveRequest(engine, key);
  await untilPassivated();
  assert.deepEqual(await request.resolve({ seatId: `seat:${key}` }), {
    status: "resolved",
  });
  await eventually(async () => {
    const found = await engine.requests[CONFIRM].count((r) => eq(r.payload.key, key));
    return found === 1 ? true : undefined;
  });
  await untilPassivated();
  return request;
}

const seatFor = async (ctx: { readonly payload: { readonly key: string } }) => ({
  seatId: `seat:${ctx.payload.key}`,
});

/** The `reserve` request issued for `key`, once it exists. */
function reserveRequest(engine: Engine, key: string) {
  return eventually(async () => {
    const found = await engine.requests[RESERVE].find((r) => eq(r.payload.key, key));
    return found[0];
  });
}

/** The `reserve` request for `key`, once a handler attempt is in flight. */
async function claimedReserveRequest(engine: Engine, key: string) {
  const request = await reserveRequest(engine, key);
  await eventually(async () => {
    const row = await request.fetchRow({ fields: { status: true } });
    return row?.status === "claimed" ? true : undefined;
  });
  return request;
}

/** Resolve the `confirm` request the booking for `key` is waiting on. */
async function resolveConfirm(engine: Engine, key: string) {
  const request = await eventually(async () => {
    const found = await engine.requests[CONFIRM].find((r) => eq(r.payload.key, key));
    return found[0];
  });
  assert.deepEqual(await request.resolve({ go: true }), { status: "resolved" });
}

/** The compensation of the `reserve` request for `key`, once it is in `status`. */
async function compensationInStatus(
  engine: Engine,
  key: string,
  status: "pending" | "running" | "manual" | "completed" | "skipped",
) {
  const request = await reserveRequest(engine, key);
  await eventually(async () => {
    const row = await request.compensation.fetchRow({ fields: { status: true } });
    return row?.status === status ? true : undefined;
  });
  return request.compensation;
}

export function requestCompensationScenarios(target: ConformanceTarget): void {
  scenarios(target, "Request compensations", (scenario) => {
    // --- When a compensation runs -------------------------------------------

    scenario("compensates a resolved request when the workflow fails", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seen: unknown[] = [];
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              seen.push({
                payload: ctx.payload,
                status: ctx.forward.status,
                response:
                  ctx.forward.status === "completed" ? ctx.forward.response : undefined,
                forwardAttempts: await ctx.forward.attempts.count(),
              });
              return { released: true };
            },
          },
        });

        const result = await engine.workflows.bookingWorkflow.execute(
          { key: "failed", plan: "fail" },
          NO_METADATA,
        );
        assert.equal(result.ok, false);
        assert.equal(result.status, "failed");
        assert.equal(result.status === "failed" && result.error.code, "BookingFailed");

        assert.deepEqual(seen, [
          {
            payload: { key: "failed" },
            status: "completed",
            response: { seatId: "seat:failed" },
            forwardAttempts: 1,
          },
        ]);
        const request = await reserveRequest(engine, "failed");
        const row = await request.compensation.fetchRow();
        assert.equal(row?.status, "completed");
        assert.equal(row?.requestName, RESERVE);
        assert.deepEqual(row?.payload, { key: "failed" });
        assert.deepEqual(row?.result, { released: true });
        assert.ok(row?.completedAt instanceof Date);
      });
    });

    scenario("does not compensate a request cancelled before any handler attempt started", async (driver) => {
      await withEngine(driver, async (engine) => {
        const result = await engine.workflows.bookingWorkflow.execute(
          { key: "untouched", plan: "timeout", timeout: 0.05 },
          NO_METADATA,
        );
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { outcome: "timeout" },
        });

        const request = await reserveRequest(engine, "untouched");
        assert.equal((await request.fetchRow())?.status, "cancelled");
        assert.equal(await engine.compensations.requests[RESERVE].count(), 0);
        assert.equal(await request.compensation.fetchRow(), undefined);
        assert.deepEqual(await request.compensation.skip({ released: false }), {
          status: "not_found",
        });
      });
    });

    scenario("compensates eagerly when a request times out during a handler attempt", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seen: unknown[] = [];
        engine.requests[RESERVE].registerHandler((ctx) => untilAborted(ctx.signal), {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              seen.push({
                status: ctx.forward.status,
                reason: ctx.forward.status === "cancelled" ? ctx.forward.reason : undefined,
                forwardAttempts: await ctx.forward.attempts.count(),
              });
              return { released: true };
            },
          },
        });

        const result = await engine.workflows.bookingWorkflow.execute(
          { key: "cut-off", plan: "timeout", timeout: 0.4 },
          NO_METADATA,
        );
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { outcome: "timeout" },
        });

        // Eager: the compensation has finished before the workflow moves on.
        assert.deepEqual(seen, [
          { status: "cancelled", reason: "timeout", forwardAttempts: 1 },
        ]);
        const request = await reserveRequest(engine, "cut-off");
        assert.equal((await request.compensation.fetchRow())?.status, "completed");
      });
    });

    scenario("compensates eagerly when a scope exits during a handler attempt", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seen: unknown[] = [];
        engine.requests[RESERVE].registerHandler((ctx) => untilAborted(ctx.signal), {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              seen.push({
                status: ctx.forward.status,
                reason: ctx.forward.status === "cancelled" ? ctx.forward.reason : undefined,
              });
              return { released: true };
            },
          },
        });
        const { handle } = await engine.workflows.bookingWorkflow.start(
          { key: "scoped", plan: "scope" },
          NO_METADATA,
        );
        await claimedReserveRequest(engine, "scoped");

        await resolveConfirm(engine, "scoped");
        assert.deepEqual(await handle.wait(), {
          ok: true,
          status: "completed",
          data: { outcome: "left-scope" },
        });
        assert.deepEqual(seen, [{ status: "cancelled", reason: "scope_exit" }]);
      });
    });

    scenario("compensates a request resolved by an operator without any handler attempt", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.bookingWorkflow.start(
          { key: "by-operator", plan: "confirm" },
          NO_METADATA,
        );
        const request = await reserveRequest(engine, "by-operator");
        await request.resolve({ seatId: "seat:manual" });

        const seen: unknown[] = [];
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              seen.push({
                status: ctx.forward.status,
                response:
                  ctx.forward.status === "completed" ? ctx.forward.response : undefined,
                forwardAttempts: await ctx.forward.attempts.count(),
              });
              return { released: true };
            },
          },
        });
        await resolveConfirm(engine, "by-operator");

        assert.equal((await handle.wait()).status, "failed");
        assert.deepEqual(seen, [
          { status: "completed", response: { seatId: "seat:manual" }, forwardAttempts: 0 },
        ]);
      });
    });

    scenario("compensates a resolved request when the workflow is terminated with sigterm", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seen: string[] = [];
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              seen.push(ctx.forward.status);
              return { released: true };
            },
          },
        });
        const { handle } = await engine.workflows.bookingWorkflow.start(
          { key: "stopped", plan: "confirm" },
          NO_METADATA,
        );
        const request = await reserveRequest(engine, "stopped");
        await eventually(async () =>
          (await request.fetchRow())?.status === "resolved" ? true : undefined,
        );

        await handle.sigterm();
        assert.deepEqual(await handle.wait(), {
          ok: false,
          status: "terminated",
          reason: "terminated_by_signal",
        });
        assert.deepEqual(seen, ["completed"]);
        assert.equal((await request.compensation.fetchRow())?.status, "completed");
      });
    });

    scenario("compensates a request whose handler attempt was in flight when the workflow was terminated", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seen: unknown[] = [];
        engine.requests[RESERVE].registerHandler((ctx) => untilAborted(ctx.signal), {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              seen.push({
                status: ctx.forward.status,
                reason: ctx.forward.status === "cancelled" ? ctx.forward.reason : undefined,
              });
              return { released: true };
            },
          },
        });
        const { handle } = await engine.workflows.bookingWorkflow.start(
          { key: "interrupted", plan: "fail" },
          NO_METADATA,
        );
        const request = await claimedReserveRequest(engine, "interrupted");

        await handle.sigterm();
        assert.equal((await handle.wait()).status, "terminated");
        assert.deepEqual(seen, [{ status: "cancelled", reason: "workflow_ended" }]);
        const row = await request.fetchRow();
        assert.equal(row?.status, "cancelled");
        assert.equal(row?.cancelledReason, "workflow_ended");
      });
    });

    scenario("compensates a resolved request when a passivated workflow is terminated with sigterm", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.patientBookingWorkflow.start(
          { key: "asleep" },
          NO_METADATA,
        );
        const request = await reservePatiently(engine, "asleep");
        const seen: string[] = [];
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              seen.push(ctx.forward.status);
              return { released: true };
            },
          },
        });

        await handle.sigterm();
        assert.equal((await handle.wait()).status, "terminated");
        assert.deepEqual(seen, ["completed"]);
        assert.equal((await request.compensation.fetchRow())?.status, "completed");
      });
    });

    scenario("unwinds request and step compensations in reverse completion order", async (driver) => {
      await withEngine(driver, async (engine, log) => {
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              log.push(`release:${ctx.payload.key}`);
              return { released: true };
            },
          },
        });

        const result = await engine.workflows.bookingWorkflow.execute(
          { key: "lifo", plan: "steps" },
          NO_METADATA,
        );
        assert.equal(result.status, "failed");
        assert.deepEqual(log, ["undo:after", "release:lifo", "undo:before"]);
      });
    });

    // --- Compensation handler failure ---------------------------------------

    scenario("retries a compensation handler that throws until it returns a result", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler() {
              calls += 1;
              if (calls < 3) throw new Error(`release failed ${calls}`);
              return { released: true };
            },
          },
        });

        const result = await engine.workflows.bookingWorkflow.execute(
          { key: "flaky", plan: "fail" },
          NO_METADATA,
        );
        assert.equal(result.status, "failed");
        assert.equal(calls, 3);

        const { compensation } = await reserveRequest(engine, "flaky");
        assert.equal((await compensation.fetchRow())?.status, "completed");
        assert.equal(await compensation.attempts.count(), 3);
        const first = await compensation.attempts.get(1).fetchRow();
        assert.equal(first?.status, "failed");
        assert.equal(first?.error?.code, null);
        assert.equal(first?.error?.message, "release failed 1");
        assert.equal(first?.manual, false);
        assert.equal((await compensation.attempts.get(3).fetchRow())?.status, "succeeded");
      });
    });

    scenario("parks a compensation at manual once its handler has used all its attempts, holding the workflow open", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: { ...FAST_RETRY, maxAttempts: 2 },
            async handler() {
              calls += 1;
              throw new Error("provider down");
            },
          },
        });
        const { handle } = await engine.workflows.bookingWorkflow.start(
          { key: "exhausted", plan: "fail" },
          NO_METADATA,
        );

        const compensation = await compensationInStatus(engine, "exhausted", "manual");
        assert.equal(calls, 2);
        assert.equal(await compensation.attempts.count(), 2);
        const row = await compensation.fetchRow();
        assert.ok(row?.manualAt instanceof Date);
        assert.equal(row?.result, null);

        // The workflow does not reach `failed` while a compensation is unsettled.
        const workflow = await handle.fetchRow({ fields: { status: true } });
        assert.notEqual(workflow?.status, "failed");
      });
    });

    scenario("parks a compensation at manual when its handler throws a declared error with manual: true", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              calls += 1;
              if (calls === 1) {
                throw ctx.errors.LockBusy("transient", { lockId: "L-1" }, { manual: false });
              }
              throw ctx.errors.LockBusy("stuck", { lockId: "L-7" }, { manual: true });
            },
          },
        });
        await engine.workflows.bookingWorkflow.start(
          { key: "stuck", plan: "fail" },
          NO_METADATA,
        );

        const compensation = await compensationInStatus(engine, "stuck", "manual");
        const attempts = await compensation.attempts.find({
          fields: { attemptNumber: true, error: true, manual: true },
        });
        assert.deepEqual(
          attempts.map((a) => a.row),
          [
            {
              attemptNumber: 1,
              error: {
                code: "LockBusy",
                type: null,
                message: "transient",
                details: { ok: true, status: "serialized", result: { lockId: "L-1" } },
              },
              manual: false,
            },
            {
              attemptNumber: 2,
              error: {
                code: "LockBusy",
                type: null,
                message: "stuck",
                details: { ok: true, status: "serialized", result: { lockId: "L-7" } },
              },
              manual: true,
            },
          ],
        );
        assert.equal((await compensation.fetchRow())?.escalation?.source, "handler");
        assert.equal(await compensation.attempts.count((a) => eq(a.manual, true)), 1);
      });
    });

    // --- Operator actions ---------------------------------------------------

    scenario("lets the workflow finish failing once an operator skips a manual compensation", async (driver) => {
      await withEngine(driver, async (engine, log) => {
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              throw ctx.errors.LockBusy("stuck", { lockId: "L-7" }, { manual: true });
            },
          },
        });
        const { handle } = await engine.workflows.bookingWorkflow.start(
          { key: "skipped", plan: "steps" },
          NO_METADATA,
        );
        const compensation = await compensationInStatus(engine, "skipped", "manual");
        // Strict LIFO: the earlier step is not undone before this settles.
        assert.deepEqual(log, ["undo:after"]);

        assert.deepEqual(await compensation.skip({ released: false }), {
          status: "skipped",
        });
        const result = await handle.wait();
        assert.equal(result.status === "failed" && result.error.code, "BookingFailed");
        assert.deepEqual(log, ["undo:after", "undo:before"]);

        const row = await compensation.fetchRow();
        assert.equal(row?.status, "skipped");
        assert.deepEqual(row?.result, { released: false });
        assert.ok(row?.skippedAt instanceof Date);
      });
    });

    scenario("wakes a workflow that passivated behind a manual compensation when an operator skips it", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.patientBookingWorkflow.start(
          { key: "dozing" },
          NO_METADATA,
        );
        await reservePatiently(engine, "dozing");
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              throw ctx.errors.LockBusy("stuck", { lockId: "L-7" }, { manual: true });
            },
          },
        });
        await resolveConfirm(engine, "dozing");
        const compensation = await compensationInStatus(engine, "dozing", "manual");
        await untilPassivated();

        assert.deepEqual(await compensation.skip({ released: false }), {
          status: "skipped",
        });
        assert.equal((await handle.wait()).status, "failed");
      });
    });

    scenario("rejects a skip result that fails the compensation result schema and leaves the compensation manual", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              throw ctx.errors.LockBusy("stuck", { lockId: "L-7" }, { manual: true });
            },
          },
        });
        await engine.workflows.bookingWorkflow.start(
          { key: "strict", plan: "fail" },
          NO_METADATA,
        );
        const compensation = await compensationInStatus(engine, "strict", "manual");

        await assert.rejects(
          compensation.skip({ released: "yes" } as unknown as { released: boolean }),
        );
        assert.equal((await compensation.fetchRow())?.status, "manual");
      });
    });

    scenario("hands a running compensation back when its engine shuts down", async (driver) => {
      // The first engine claims the compensation and stops while its handler runs.
      await withEngine(driver, async (engine) => {
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            handler: (ctx) => untilAborted(ctx.signal),
          },
        });
        await engine.workflows.bookingWorkflow.start(
          { key: "handover", plan: "fail" },
          NO_METADATA,
        );
        await compensationInStatus(engine, "handover", "running");
      });

      // The abandoned attempt is recorded as interrupted and the compensation
      // is eligible again, so the next engine runs it at once rather than
      // after the lease.
      await withEngine(driver, async (engine) => {
        const { compensation } = await reserveRequest(engine, "handover");
        assert.equal((await compensation.fetchRow())?.status, "pending");
        const abandoned = await compensation.attempts.get(1).fetchRow();
        assert.equal(abandoned?.status, "interrupted");
        assert.equal(abandoned?.interruption, "worker_shutdown");
        assert.equal(abandoned?.manual, false);

        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler() {
              return { released: true };
            },
          },
        });
        const handle = engine.workflows.bookingWorkflow.get({ key: "handover" });
        const result = await handle.wait({ signal: AbortSignal.timeout(5000) });
        assert.equal(result.status, "failed");
        assert.equal((await compensation.fetchRow())?.status, "completed");
        assert.equal(await compensation.attempts.count(), 2);
      });
    });

    scenario("escalateToManual aborts a running compensation handler and parks the compensation", async (driver) => {
      await withEngine(driver, async (engine) => {
        let aborted = false;
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              ctx.signal.addEventListener("abort", () => {
                aborted = true;
              });
              return untilAborted(ctx.signal);
            },
          },
        });
        const { handle } = await engine.workflows.bookingWorkflow.start(
          { key: "held", plan: "fail" },
          NO_METADATA,
        );
        const compensation = await compensationInStatus(engine, "held", "running");
        assert.ok((await compensation.fetchRow())?.startedAt instanceof Date);

        assert.deepEqual(
          await compensation.escalateToManual({
            code: "LockBusy",
            message: "operator hold",
            details: { lockId: "L-9" },
          }),
          { status: "manual" },
        );
        await eventually(() => (aborted ? true : undefined));
        assert.equal((await compensation.fetchRow())?.status, "manual");
        const escalated = await compensation.fetchRow();
        assert.equal(escalated?.escalation?.source, "operator");
        assert.equal(escalated?.escalation?.code, "LockBusy");
        assert.equal(escalated?.escalation?.message, "operator hold");
        // The attempt that was running ends with the move to manual.
        const attempt = await compensation.attempts.get(1).fetchRow();
        assert.equal(attempt?.status, "cancelled");
        assert.equal(attempt?.cancelReason, "escalated");

        // Escalating again keeps the first escalation.
        const manualAt = (await compensation.fetchRow())?.manualAt;
        assert.deepEqual(
          await compensation.escalateToManual({ message: "second hold" }),
          { status: "manual" },
        );
        const reEscalated = await compensation.fetchRow();
        assert.equal(reEscalated?.escalation?.message, "operator hold");
        assert.deepEqual(reEscalated?.manualAt, manualAt);

        assert.deepEqual(await compensation.skip({ released: false }), {
          status: "skipped",
        });
        assert.equal((await handle.wait()).status, "failed");
      });
    });

    scenario("reports already_terminal for operator actions on a completed compensation", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            handler: async () => ({ released: true }),
          },
        });
        await engine.workflows.bookingWorkflow.execute(
          { key: "settled", plan: "fail" },
          NO_METADATA,
        );
        const { compensation } = await reserveRequest(engine, "settled");

        assert.deepEqual(await compensation.skip({ released: false }), {
          status: "already_terminal",
          current: "completed",
        });
        assert.deepEqual(await compensation.escalateToManual({ message: "too late" }), {
          status: "already_terminal",
          current: "completed",
        });
        assert.deepEqual((await compensation.fetchRow())?.result, { released: true });
      });
    });

    scenario("exposes one compensation through the engine, the workflow handle and the request handle", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.requests[RESERVE].registerHandler(seatFor, {
          compensation: {
            retryPolicy: FAST_RETRY,
            async handler(ctx) {
              if (ctx.payload.key === "lookup-manual") {
                throw ctx.errors.LockBusy("stuck", { lockId: "L-7" }, { manual: true });
              }
              return { released: true };
            },
          },
        });
        await engine.workflows.bookingWorkflow.execute(
          { key: "lookup-done", plan: "fail" },
          NO_METADATA,
        );
        const { handle } = await engine.workflows.bookingWorkflow.start(
          { key: "lookup-manual", plan: "fail" },
          NO_METADATA,
        );
        const viaRequest = await compensationInStatus(engine, "lookup-manual", "manual");

        const all = engine.compensations.requests[RESERVE];
        assert.equal(await all.count(), 2);
        assert.equal(await all.count((c) => eq(c.status, "completed")), 1);
        const manual = await all.find((c) => eq(c.status, "manual"), {
          fields: { id: true, status: true, payload: true },
        });
        assert.deepEqual(
          manual.map((c) => c.row.payload),
          [{ key: "lookup-manual" }],
        );

        const viaWorkflow = await handle.compensations.requests.reserve.find({
          fields: { id: true, status: true },
        });
        assert.equal(viaWorkflow.length, 1);
        assert.equal(viaWorkflow[0]!.row.status, "manual");
        assert.equal(viaWorkflow[0]!.row.id, manual[0]!.row.id);
        assert.equal((await viaRequest.fetchRow())?.id, manual[0]!.row.id);

        // A handle obtained by id from the engine namespace acts on the same row.
        const byId = all.get(manual[0]!.row.id);
        assert.deepEqual(await byId.skip({ released: false }), { status: "skipped" });
        assert.equal((await viaRequest.fetchRow())?.status, "skipped");
        assert.equal((await handle.wait()).status, "failed");
      });
    });
  });
}
