import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
} from "../src";
import {
  UnmockedDependencyError,
  WorkflowHaltedInTestError,
  WorkflowIdleTimeoutError,
  createCompensationTestHarness,
  createTestHarness,
  evaluateSchedule,
} from "../src/testing";

const never = async (): Promise<never> => {
  throw new Error("real implementation must never run in a unit test");
};

const chargeCard = defineStep({
  name: "chargeCard",
  args: z.object({ orderId: z.string(), amount: z.number() }),
  result: z.object({ chargeId: z.string() }),
  retryPolicy: { intervalSeconds: 30, backoffRate: 2 },
  compensation: {
    result: z.object({ refunded: z.boolean() }),
    undo: never,
  },
  execute: never,
});

const sendReceipt = defineStep({
  name: "sendReceipt",
  args: z.object({ orderId: z.string() }),
  result: z.object({ sent: z.boolean() }),
  execute: never,
});

const fraudApproval = defineRequest({
  name: "fraudApproval",
  payload: z.object({ amount: z.number() }),
  response: z.object({ approved: z.boolean() }),
});

const notifications = defineQueue({
  name: "notifications",
  message: z.object({ kind: z.string(), orderId: z.string() }),
});

const orderEvents = defineTopic({
  name: "orderEvents",
  record: z.object({ kind: z.string(), orderId: z.string() }),
});

const shipOrder = defineWorkflow({
  name: "ship-order",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ trackingId: z.string() }),
  errors: { OutOfStock: true },
  channels: { address: z.object({ city: z.string() }) },
  async execute() {
    return never();
  },
});

const checkout = defineWorkflow({
  name: "checkout",
  args: z.object({
    orderId: z.string(),
    amount: z.number(),
    waitForConfirm: z.boolean().optional(),
  }),
  metadata: z.object({ tenantId: z.string() }),
  result: z.object({ chargeId: z.string(), trackingId: z.string() }),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: ({ orderId }) => `checkout:${orderId}`,
  },
  errors: { Rejected: true, ShippingFailed: true },
  channels: { confirm: z.object({ ok: z.boolean() }) },
  attributes: { stage: z.string() },
  patches: { skipFraudUnder100: false },
  steps: { chargeCard, sendReceipt },
  requests: { fraudApproval },
  queues: { notifications },
  topics: { orderEvents },
  childWorkflows: { shipOrder },
  async execute(ctx) {
    ctx.attributes.stage.set("fraud");
    const skipFraud = ctx.patches.skipFraudUnder100 && ctx.args.amount < 100;
    if (!skipFraud) {
      const verdict = await ctx.requests.fraudApproval(
        { amount: ctx.args.amount },
        {},
      );
      if (!verdict.approved) throw ctx.errors.Rejected("fraud check failed");
    }

    ctx.attributes.stage.set("charging");
    const { chargeId } = await ctx.steps.chargeCard({
      orderId: ctx.args.orderId,
      amount: ctx.args.amount,
    });

    if (ctx.args.waitForConfirm) {
      const confirm = await ctx.channels.confirm.receive(3600);
      if (!confirm?.ok) throw ctx.errors.Rejected("not confirmed in time");
    }

    await ctx.sleep(86_400);

    const shipped = await ctx.childWorkflows.shipOrder(
      { orderId: ctx.args.orderId },
      { metadata: undefined },
    );
    if (!shipped.ok) throw ctx.errors.ShippingFailed("could not ship");

    await ctx.steps.sendReceipt({ orderId: ctx.args.orderId });
    ctx.queues.notifications.enqueue(
      { kind: "receipt", orderId: ctx.args.orderId },
      { ttl: 3600 },
    );
    ctx.topics.orderEvents.publish({ kind: "confirmed", orderId: ctx.args.orderId });
    ctx.attributes.stage.set("done");
    return { chargeId, trackingId: shipped.result.trackingId };
  },
});

const happyMocks = {
  steps: {
    chargeCard: {
      execute: async ({ args }: { args: { orderId: string } }) => ({
        chargeId: `ch_${args.orderId}`,
      }),
      compensation: async () => ({ refunded: true }),
    },
    sendReceipt: async () => ({ sent: true }),
  },
  requests: {
    fraudApproval: async ({ payload }: { payload: { amount: number } }) => ({
      approved: payload.amount < 1000,
    }),
  },
  childWorkflows: {
    shipOrder: async ({ args }: { args: { orderId: string } }) => ({
      trackingId: `trk_${args.orderId}`,
    }),
  },
};

describe("natalia/testing — createTestHarness", () => {
  it("execute() runs to completion on an auto-advancing clock and exposes spies", async () => {
    const harness = createTestHarness(checkout, happyMocks);
    const result = await harness.execute(
      { orderId: "o-1", amount: 250 },
      { metadata: { tenantId: "acme" } },
    );
    assert.deepEqual(result, {
      ok: true,
      status: "completed",
      data: { chargeId: "ch_o-1", trackingId: "trk_o-1" },
    });

    const run = harness.lastRun;
    assert.deepEqual(run.steps.chargeCard.calls, [{ orderId: "o-1", amount: 250 }]);
    assert.deepEqual(run.requests.fraudApproval.calls, [{ amount: 250 }]);
    assert.deepEqual(run.childWorkflows.shipOrder.calls, [{ orderId: "o-1" }]);
    assert.deepEqual(run.queues.notifications.enqueued, [
      { message: { kind: "receipt", orderId: "o-1" }, priority: 0 },
    ]);
    assert.equal(run.topics.orderEvents.published[0]?.record instanceof Object, true);
    assert.deepEqual(run.attributes.stage.history, ["fraud", "charging", "done"]);
    assert.deepEqual(run.compensations.executed, []);
    // The one-day sleep elapsed on the virtual clock.
    assert.ok(run.clock.now().getTime() >= Date.UTC(2026, 0, 2));
  });

  it("retries a flaky step through its backoff without real waiting", async () => {
    let attempts = 0;
    const harness = createTestHarness(checkout, {
      ...happyMocks,
      steps: {
        ...happyMocks.steps,
        chargeCard: {
          execute: async () => {
            attempts += 1;
            if (attempts < 3) throw new Error("gateway timeout");
            return { chargeId: "ch_retry" };
          },
        },
      },
    });
    const result = await harness.execute(
      { orderId: "o-2", amount: 10 },
      { metadata: { tenantId: "acme" } },
    );
    assert.equal(result.ok && result.data.chargeId, "ch_retry");
    assert.equal(harness.lastRun.steps.chargeCard.calls.length, 3);
  });

  it("rolls back in LIFO order when the workflow fails with a declared error", async () => {
    const harness = createTestHarness(checkout, {
      ...happyMocks,
      childWorkflows: {
        shipOrder: async ({ errors }) => {
          throw errors.OutOfStock?.("nothing left") ?? new Error("unreachable");
        },
      },
    });
    const result = await harness.execute(
      { orderId: "o-3", amount: 50 },
      { metadata: { tenantId: "acme" } },
    );
    assert.equal(result.ok, false);
    assert.equal(result.status, "failed");
    const executed = harness.lastRun.compensations.executed;
    assert.equal(executed.length, 1);
    assert.equal(executed[0]?.step, "chargeCard");
    assert.equal((executed[0]?.info as { status: string }).status, "completed");
  });

  it("fails fast with UnmockedDependencyError when the body reaches an unmocked slot", async () => {
    const harness = createTestHarness(checkout, {
      requests: happyMocks.requests,
    });
    await assert.rejects(
      harness.execute({ orderId: "o-4", amount: 5 }, { metadata: { tenantId: "acme" } }),
      (err: unknown) =>
        err instanceof UnmockedDependencyError &&
        err.kind === "step" &&
        err.slot === "chargeCard",
    );
  });

  it("start() drives channels, manual requests, and time explicitly", async () => {
    const harness = createTestHarness(checkout, {
      ...happyMocks,
      requests: { fraudApproval: "manual" },
    });
    const run = await harness.start(
      { orderId: "o-5", amount: 5000, waitForConfirm: true },
      { metadata: { tenantId: "acme" } },
    );
    await run.waitUntilIdle();
    assert.deepEqual(run.attributes.stage.history, ["fraud"]);

    await run.requests.fraudApproval.resolve({ approved: true });
    assert.deepEqual(run.steps.chargeCard.calls.length, 1);

    // 59 minutes in: still waiting for the confirmation.
    await run.clock.advance(59 * 60);
    await run.channels.confirm.send({ ok: true });

    await run.clock.advance(86_400);
    const result = await run.wait();
    assert.equal(result.ok, true);
  });

  it("times out a channel wait when the clock passes its deadline", async () => {
    const harness = createTestHarness(checkout, happyMocks);
    const run = await harness.start(
      { orderId: "o-6", amount: 20, waitForConfirm: true },
      { metadata: { tenantId: "acme" } },
    );
    await run.waitUntilIdle();
    await run.clock.advance(3600);
    const result = await run.wait();
    assert.equal(result.status, "failed");
    assert.equal(run.compensations.executed.length, 1);
  });

  it("reports a parked workflow in execute() instead of hanging", async () => {
    const waiting = defineWorkflow({
      name: "waits-forever",
      args: z.object({}),
      metadata: z.undefined(),
      result: z.string(),
      channels: { go: z.string() },
      async execute(ctx) {
        return ctx.channels.go.receive();
      },
    });
    await assert.rejects(
      createTestHarness(waiting).execute({}),
      WorkflowIdleTimeoutError,
    );
  });

  it("rejects when the workflow halts on an unhandled error", async () => {
    const broken = defineWorkflow({
      name: "broken",
      args: z.object({}),
      metadata: z.undefined(),
      result: z.string(),
      async execute() {
        throw new TypeError("bug in workflow body");
      },
    });
    await assert.rejects(
      createTestHarness(broken).execute({}),
      (err: unknown) =>
        err instanceof WorkflowHaltedInTestError && err.errorType === "TypeError",
    );
  });

  it("replays an exported history under a new workflow version with patch overrides", async () => {
    const v1 = createTestHarness(checkout, {
      ...happyMocks,
      requests: { fraudApproval: "manual" },
    });
    const v1Run = await v1.start(
      { orderId: "o-7", amount: 20 },
      { metadata: { tenantId: "acme" } },
    );
    await v1Run.waitUntilIdle();
    await v1Run.requests.fraudApproval.resolve({ approved: true });
    // Parked on the one-day sleep, after the fraud check and the charge.
    const history = v1Run.exportHistory();
    await v1Run.dispose();

    // The patched version skips fraud checks under 100, but this run already
    // took the old branch: replay must not re-run the charge or skip the request.
    const v2 = createTestHarness(checkout, {
      ...happyMocks,
      patches: { skipFraudUnder100: true },
      initialHistory: history,
    });
    const v2Run = await v2.resume();
    await v2Run.clock.advance(86_400);
    const result = await v2Run.wait();
    assert.equal(result.ok, true);
    assert.equal(v2Run.steps.chargeCard.calls.length, 0);
    assert.equal(v2Run.steps.sendReceipt.calls.length, 1);

    // A fresh run under the patched version does skip the request.
    const fresh = createTestHarness(checkout, {
      steps: happyMocks.steps,
      childWorkflows: happyMocks.childWorkflows,
      patches: { skipFraudUnder100: true },
    });
    const freshResult = await fresh.execute(
      { orderId: "o-8", amount: 20 },
      { metadata: { tenantId: "acme" } },
    );
    assert.equal(freshResult.ok, true);
    assert.equal(fresh.lastRun.requests.fraudApproval.calls.length, 0);
  });
});

const lookupHold = defineStep({
  name: "lookupHold",
  args: z.object({ idempotencyKey: z.string() }),
  result: z.object({ holdId: z.string().nullable() }),
  execute: never,
});

const releaseHold = defineStep({
  name: "releaseHold",
  args: z.object({ holdId: z.string() }),
  result: z.object({ released: z.boolean() }),
  execute: never,
});

const placeHold = defineStep({
  name: "placeHold",
  args: z.object({ idempotencyKey: z.string(), amount: z.number() }),
  result: z.object({ holdId: z.string() }),
  compensation: {
    steps: { lookupHold, releaseHold },
    result: z.object({ status: z.enum(["released", "no_hold_found"]) }),
    async undo(ctx) {
      // A cancelled forward call may still have created the hold remotely.
      const holdId =
        ctx.info.status === "completed"
          ? ctx.info.result.holdId
          : (await ctx.steps.lookupHold({ idempotencyKey: ctx.args.idempotencyKey }))
              .holdId;
      if (!holdId) return { status: "no_hold_found" as const };
      await ctx.steps.releaseHold({ holdId });
      return { status: "released" as const };
    },
  },
  execute: never,
});

describe("natalia/testing — createCompensationTestHarness", () => {
  it("runs undo for a completed forward call with mocked dependencies", async () => {
    const harness = createCompensationTestHarness(placeHold, {
      steps: { releaseHold: async () => ({ released: true }) },
    });
    const outcome = await harness.run({
      args: { idempotencyKey: "k-1", amount: 10 },
      info: { status: "completed", result: { holdId: "h-1" } },
    });
    assert.deepEqual(outcome.result, { status: "released" });
    assert.deepEqual(outcome.steps.releaseHold.calls, [{ holdId: "h-1" }]);
    assert.deepEqual(outcome.steps.lookupHold.calls, []);
  });

  it("runs undo for a cancelled forward call, which reconciles before deciding", async () => {
    const harness = createCompensationTestHarness(placeHold, {
      steps: {
        lookupHold: async () => ({ holdId: null }),
        releaseHold: async () => ({ released: true }),
      },
    });
    const outcome = await harness.run({
      args: { idempotencyKey: "k-2", amount: 10 },
      info: { status: "cancelled" },
    });
    assert.deepEqual(outcome.result, { status: "no_hold_found" });
    assert.deepEqual(outcome.steps.lookupHold.calls, [{ idempotencyKey: "k-2" }]);
    assert.deepEqual(outcome.steps.releaseHold.calls, []);
  });

  it("fails with UnmockedDependencyError when undo reaches an unmocked step", async () => {
    const harness = createCompensationTestHarness(placeHold);
    await assert.rejects(
      harness.run({
        args: { idempotencyKey: "k-3", amount: 10 },
        info: { status: "completed", result: { holdId: "h-3" } },
      }),
      (err: unknown) =>
        err instanceof UnmockedDependencyError && err.slot === "releaseHold",
    );
  });
});

describe("natalia/testing — evaluateSchedule", () => {
  const nightlyCheckout = defineSchedule({
    name: "nightly-checkout",
    workflow: checkout,
    params: z.object({ orderPrefix: z.string(), hourUtc: z.number() }),
    metadata: z.object({ createdBy: z.string() }),
    identity: {
      schema: z.object({ orderPrefix: z.string() }),
      deriveIdentity: ({ params }) => ({ orderPrefix: params.orderPrefix }),
      deriveIdempotencyKey: (id) => `nightly:${id.orderPrefix}`,
    },
    expression: ({ params }) => `0 ${params.hourUtc} * * *`,
    timezone: "UTC",
    start: ({ tick, params }) => ({
      args: {
        orderId: `${params.orderPrefix}-${tick.scheduledAt.toISOString().slice(0, 10)}`,
        amount: 1,
      },
      metadata: { tenantId: "acme" },
    }),
  });

  it("computes the next ticks and the workflow start each one produces", async () => {
    const ticks = await evaluateSchedule(nightlyCheckout, {
      params: { orderPrefix: "ord", hourUtc: 3 },
      metadata: { createdBy: "ops" },
      from: new Date("2026-03-01T12:00:00Z"),
      count: 2,
    });
    assert.deepEqual(
      ticks.map((t) => t.tick.scheduledAt.toISOString()),
      ["2026-03-02T03:00:00.000Z", "2026-03-03T03:00:00.000Z"],
    );
    assert.equal(ticks[0]?.tick.secondsUntilNext, 86_400);
    assert.deepEqual(ticks.map((t) => t.tick.index), [0, 1]);
    assert.equal(ticks[0]?.start.args.orderId, "ord-2026-03-02");
    assert.equal(ticks[1]?.targetIdempotencyKey, "checkout:ord-2026-03-03");
  });
});
