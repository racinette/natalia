import assert from "node:assert/strict";
import { z } from "zod";
import {
  WorkflowEngine,
  defineQueue,
  defineRequest,
  defineStep,
  defineWorkflow,
} from "../../src";
import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type StorageBackend,
} from "../../src/internal/storage-backend";
import {
  FAST_POLLING,
  eventually,
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";

const LEASE_SECONDS = 1;
/** Long enough that an unrenewed lease runs out more than once. */
const OUTLASTS_LEASE_MS = 2_600;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const idArgs = z.object({ id: z.string() });
const identity = (prefix: string) => ({
  schema: idArgs,
  deriveIdentity: ({ args }: { args: { id: string } }) => ({ id: args.id }),
  deriveIdempotencyKey: ({ id }: { id: string }) => `${prefix}:${id}`,
});

const JOBS = "conf-leases-jobs";

const slowJobs = defineQueue({
  name: JOBS,
  message: idArgs,
  defaultTtl: 60,
});

const enqueueSlow = defineWorkflow({
  name: "conf-leases-enqueue",
  args: idArgs,
  metadata: z.undefined(),
  result: z.void(),
  identity: identity("conf-leases-enqueue"),
  queues: { slowJobs },
  async execute(ctx) {
    ctx.queues.slowJobs.enqueue({ id: ctx.args.id });
  },
});

const RESERVE = "conf-leases-reserve";

const reserve = defineRequest({
  name: RESERVE,
  payload: idArgs,
  response: z.object({ seat: z.string() }),
  compensation: { result: z.object({ released: z.boolean() }) },
});

/** Reserves a seat, then fails when asked to, which compensates the reservation. */
const booking = defineWorkflow({
  name: "conf-leases-booking",
  args: z.object({ id: z.string(), fail: z.boolean() }),
  metadata: z.undefined(),
  result: z.object({ seat: z.string() }),
  identity: {
    schema: idArgs,
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `conf-leases-booking:${id}`,
  },
  errors: { Declined: true },
  requests: { reserve },
  async execute(ctx) {
    const reserved = await ctx.requests.reserve({ id: ctx.args.id });
    if (ctx.args.fail) throw ctx.errors.Declined("payment declined");
    return reserved;
  },
});

/**
 * A view of `driver` whose workflow claims, once `hold()` is called, take
 * effect in storage but reach the engine only when `release()` is called.
 */
function heldClaims(driver: ConformanceDriver) {
  const backend = getStorageBackend(driver);
  let holding = false;
  let claimedWhileHolding: () => void = () => undefined;
  const claimHeld = new Promise<void>((resolve) => {
    claimedWhileHolding = resolve;
  });
  let releaseHeld: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  const gated = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (property !== "claimEligibleWorkflows" || typeof value !== "function") {
        return value;
      }
      return async (...args: unknown[]) => {
        const claimed = (await (value as (...a: unknown[]) => Promise<unknown[]>).apply(
          target,
          args,
        )) as unknown[];
        if (holding && claimed.length > 0) {
          claimedWhileHolding();
          await released;
        }
        return claimed;
      };
    },
  }) as StorageBackend<unknown>;
  const view = new Proxy(driver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return gated;
      if (property === "close") return async () => undefined;
      return Reflect.get(target, property, receiver);
    },
  });
  return {
    driver: view,
    hold: () => {
      holding = true;
    },
    claimHeld,
    release: () => releaseHeld(),
  };
}

const FAST_RETRY = { maxAttempts: 5, intervalSeconds: 0.02, backoffRate: 1 } as const;

export function leaseScenarios(target: ConformanceTarget): void {
  scenarios(target, "Leases", (scenario) => {
    scenario("a step that outlasts the lease runs once", async (driver) => {
      let runs = 0;
      const slow = defineStep({
        name: "conf-leases-slow-step",
        args: z.undefined(),
        result: z.number(),
        async execute() {
          runs += 1;
          await sleep(OUTLASTS_LEASE_MS);
          return runs;
        },
      });
      const workflow = defineWorkflow({
        name: "conf-leases-slow-step-workflow",
        args: idArgs,
        metadata: z.undefined(),
        result: z.number(),
        identity: identity("conf-leases-slow-step-workflow"),
        steps: { slow },
        async execute(ctx) {
          return ctx.steps.slow(undefined);
        },
      });
      const engine = new WorkflowEngine({
        driver,
        workflows: { workflow },
        gcIntervalSeconds: null,
        polling: FAST_POLLING,
        leaseSeconds: LEASE_SECONDS,
      });
      await engine.start();
      try {
        const result = await engine.workflows.workflow.execute(
          { id: "a" },
          { metadata: undefined },
        );
        assert.deepEqual(result, { ok: true, status: "completed", data: 1 });
        assert.equal(runs, 1);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a workflow claimed as its engine shuts down is handed back, not held for the lease", async (driver) => {
      const workflow = defineWorkflow({
        name: "conf-leases-claimed-at-shutdown",
        args: idArgs,
        metadata: z.undefined(),
        result: z.string(),
        identity: identity("conf-leases-claimed-at-shutdown"),
        async execute(ctx) {
          return ctx.args.id;
        },
      });
      const engineOn = (on: ConformanceDriver) =>
        new WorkflowEngine({
          driver: on,
          workflows: { workflow },
          gcIntervalSeconds: null,
          polling: FAST_POLLING,
          leaseSeconds: 60,
        });
      const claims = heldClaims(driver);
      const first = engineOn(claims.driver);
      const second = engineOn(driver);
      await first.start();
      try {
        claims.hold();
        await first.workflows.workflow.start({ id: "a" }, { metadata: undefined });
        await claims.claimHeld;
        const stopping = first.shutdown();
        await sleep(20);
        claims.release();
        await stopping;

        await second.start();
        const result = await second.workflows.workflow
          .get({ id: "a" })
          .wait({ signal: AbortSignal.timeout(5_000) });
        assert.deepEqual(result, { ok: true, status: "completed", data: "a" });
      } finally {
        claims.release();
        await first.shutdown();
        await second.shutdown();
      }
    });

    scenario("a queue handler that outlasts the lease runs once", async (driver) => {
      const engine = new WorkflowEngine({
        driver,
        workflows: { enqueueSlow },
        gcIntervalSeconds: null,
        polling: FAST_POLLING,
        leaseSeconds: LEASE_SECONDS,
      });
      await engine.start();
      try {
        let runs = 0;
        let finished = 0;
        engine.queues[JOBS].registerHandler(
          async () => {
            runs += 1;
            await sleep(OUTLASTS_LEASE_MS);
            finished += 1;
          },
          { retryPolicy: FAST_RETRY },
        );
        await engine.workflows.enqueueSlow.execute({ id: "a" }, { metadata: undefined });
        await eventually(() => (finished >= 1 ? true : undefined), { timeoutMs: 10_000 });
        await sleep(300);
        assert.equal(runs, 1);
        assert.equal(await engine.queues[JOBS].deadLetters.count(), 0);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a request handler that outlasts the lease runs once", async (driver) => {
      const engine = new WorkflowEngine({
        driver,
        workflows: { booking },
        gcIntervalSeconds: null,
        polling: FAST_POLLING,
        leaseSeconds: LEASE_SECONDS,
      });
      await engine.start();
      try {
        let runs = 0;
        engine.requests[RESERVE].registerHandler(
          async (ctx) => {
            runs += 1;
            await sleep(OUTLASTS_LEASE_MS);
            return { seat: `seat:${ctx.payload.id}` };
          },
          { retryPolicy: FAST_RETRY },
        );
        const result = await engine.workflows.booking.execute(
          { id: "a", fail: false },
          { metadata: undefined },
        );
        assert.deepEqual(result, { ok: true, status: "completed", data: { seat: "seat:a" } });
        assert.equal(runs, 1);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a request compensation that outlasts the lease runs once", async (driver) => {
      const engine = new WorkflowEngine({
        driver,
        workflows: { booking },
        gcIntervalSeconds: null,
        polling: FAST_POLLING,
        leaseSeconds: LEASE_SECONDS,
      });
      await engine.start();
      try {
        let runs = 0;
        engine.requests[RESERVE].registerHandler(
          async (ctx) => ({ seat: `seat:${ctx.payload.id}` }),
          {
            retryPolicy: FAST_RETRY,
            compensation: {
              retryPolicy: FAST_RETRY,
              async handler() {
                runs += 1;
                await sleep(OUTLASTS_LEASE_MS);
                return { released: true };
              },
            },
          },
        );
        const result = await engine.workflows.booking.execute(
          { id: "a", fail: true },
          { metadata: undefined },
        );
        assert.equal(result.status, "failed");
        assert.equal(runs, 1);
      } finally {
        await engine.shutdown();
      }
    });
  });
}
