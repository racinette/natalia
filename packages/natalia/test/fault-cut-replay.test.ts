import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  WorkflowEngine,
  createWorkflowClient,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
} from "../src";
import {
  createMemoryDriver,
  type MemoryStorageDriver,
} from "../src/drivers/memory";
import { eq } from "../src/search";
import { VirtualClock } from "../src/internal/clock";
import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type WorkerRegistration,
} from "../src/internal/storage-backend";
import { StorageSevered } from "./conformance/crash";

const START_TIME = new Date("2026-01-01T00:00:00.000Z");
const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

const CLAIM_METHODS = new Set<string>([
  "claimEligibleWorkflows",
  "claimEligibleRequests",
  "claimEligibleRequestComps",
  "claimEligibleQueueMessages",
  "claimDueSchedules",
]);

const WRITE_METHODS = new Set<string>([
  "commitWorkflowBatch",
  "releaseWorkflowLease",
  "haltWorkflow",
  "finalizeWorkflow",
  "applyWorkflowInbox",
  "tryPopChannelAndCommitBatch",
  "upsertChildWorkflow",
  "commitChildWorkflowBatch",
  "haltChildWorkflow",
  "finalizeChildWorkflow",
  "terminateChildWorkflow",
  "upsertStepCompensation",
  "commitStepCompensationBatch",
  "haltStepCompensation",
  "finalizeStepCompensation",
  "upsertRequest",
  "completeRequestAttempt",
  "endRequestAttempt",
  "applyRequestInbox",
  "cancelRequest",
  "upsertRequestCompensation",
  "completeRequestCompAttempt",
  "endRequestCompAttempt",
  "applyRequestCompInbox",
  "completeQueueMessageAttempt",
  "endQueueAttempt",
  "startTopicConsumerAttempt",
  "commitTopicConsumerCursor",
  "endTopicConsumerAttempt",
  "applyTopicConsumerInbox",
  "completeScheduleTick",
]);

interface RecordedBoundary {
  readonly index: number;
  readonly method: string;
  readonly isClaim: boolean;
}

interface CutSpec {
  readonly index: number;
  readonly phase: "before" | "after";
}

interface FaultCutController {
  readonly driver: MemoryStorageDriver;
  readonly boundaries: readonly RecordedBoundary[];
  readonly didCut: () => boolean;
  readonly cutPromise: Promise<RecordedBoundary>;
  crashNow(): Promise<void>;
}

/**
 * Wraps `baseDriver` to record every mutating storage call made by an engine
 * and optionally sever the engine right before or right after the `cut.index`-th
 * boundary (releasing held locks and abandoning worker registrations like a
 * dead process).
 */
function createFaultCutDriver(
  baseDriver: MemoryStorageDriver,
  cut?: CutSpec,
): FaultCutController {
  const backend = getStorageBackend(baseDriver);
  let crashed = false;
  let cutTriggered = false;
  let boundaryCount = 0;
  const boundaries: RecordedBoundary[] = [];
  const heldLocks = new Set<() => Promise<void>>();
  const registrations = new Set<WorkerRegistration>();

  let resolveCut!: (boundary: RecordedBoundary) => void;
  const cutPromise = new Promise<RecordedBoundary>((resolve) => {
    resolveCut = resolve;
  });

  const crashNow = async (): Promise<void> => {
    if (crashed) return;
    crashed = true;
    const locks = [...heldLocks];
    heldLocks.clear();
    await Promise.all(locks.map((release) => release().catch(() => undefined)));
    const regs = [...registrations];
    registrations.clear();
    await Promise.all(regs.map((r) => r.abandon().catch(() => undefined)));
  };

  const proxyBackend = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (
        typeof value !== "function" ||
        property === "registerDefinitions" ||
        property === "compareTopicCursors"
      ) {
        return value;
      }
      const method = value as (...args: unknown[]) => unknown;
      const name = String(property);

      if (name.startsWith("subscribe")) {
        return async (...args: unknown[]) => {
          if (crashed) throw new StorageSevered();
          const wrapped = args.map((arg) =>
            typeof arg === "function"
              ? (...cbArgs: unknown[]) => {
                  if (!crashed) (arg as (...a: unknown[]) => unknown)(...cbArgs);
                }
              : arg,
          );
          return method.apply(target, wrapped);
        };
      }

      if (name === "registerWorker") {
        return async () => {
          if (crashed) throw new StorageSevered();
          const reg = (await method.apply(target, [])) as WorkerRegistration;
          registrations.add(reg);
          return {
            workerId: reg.workerId,
            onLost: (cb: () => void) => reg.onLost(cb),
            release: async () => {
              registrations.delete(reg);
              if (crashed) throw new StorageSevered();
              await reg.release();
            },
            abandon: () => reg.abandon(),
          } satisfies WorkerRegistration;
        };
      }

      if (name === "tryAcquireTopicConsumerLock") {
        return async (...args: unknown[]) => {
          if (crashed) throw new StorageSevered();
          const release = (await method.apply(target, args)) as
            | (() => Promise<void>)
            | null;
          if (!release) return null;
          heldLocks.add(release);
          return async () => {
            heldLocks.delete(release);
            if (crashed) throw new StorageSevered();
            await release();
          };
        };
      }

      if (CLAIM_METHODS.has(name)) {
        return async (...args: unknown[]) => {
          if (crashed) throw new StorageSevered();
          const result = (await method.apply(target, args)) as unknown[];
          if (Array.isArray(result) && result.length > 0) {
            boundaryCount += 1;
            const entry: RecordedBoundary = {
              index: boundaryCount,
              method: name,
              isClaim: true,
            };
            boundaries.push(entry);
            if (
              cut &&
              !cutTriggered &&
              cut.phase === "after" &&
              boundaryCount === cut.index
            ) {
              cutTriggered = true;
              await crashNow();
              resolveCut(entry);
              throw new StorageSevered();
            }
          }
          return result;
        };
      }

      if (WRITE_METHODS.has(name)) {
        return async (...args: unknown[]) => {
          if (crashed) throw new StorageSevered();
          boundaryCount += 1;
          const entry: RecordedBoundary = {
            index: boundaryCount,
            method: name,
            isClaim: false,
          };
          boundaries.push(entry);

          if (
            cut &&
            !cutTriggered &&
            cut.phase === "before" &&
            entry.index === cut.index
          ) {
            cutTriggered = true;
            await crashNow();
            resolveCut(entry);
            throw new StorageSevered();
          }

          const result = await method.apply(target, args);

          if (
            cut &&
            !cutTriggered &&
            cut.phase === "after" &&
            entry.index === cut.index
          ) {
            cutTriggered = true;
            await crashNow();
            resolveCut(entry);
            throw new StorageSevered();
          }

          return result;
        };
      }

      return (...args: unknown[]) => {
        if (crashed) return Promise.reject(new StorageSevered());
        return method.apply(target, args);
      };
    },
  }) as typeof backend;

  const view = new Proxy(baseDriver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return proxyBackend;
      if (property === "close") return async () => undefined;
      return Reflect.get(target, property, receiver);
    },
  });

  return {
    driver: view,
    boundaries,
    didCut: () => cutTriggered,
    cutPromise,
    crashNow,
  };
}

/** Drive `clock` forward until `done()` returns true or `maxSteps` is exhausted. */
async function driveUntil(
  clock: VirtualClock,
  done: () => Promise<boolean> | boolean,
  options: {
    readonly maxSteps?: number;
    readonly stepSeconds?: number;
    readonly label?: string;
  } = {},
): Promise<void> {
  const maxSteps = options.maxSteps ?? 200;
  const stepSeconds = options.stepSeconds ?? 1;
  for (let i = 0; i < maxSteps; i++) {
    await clock.flushMicrotasks(20);
    if (await done()) return;
    const advanced = await clock.advanceToNextTimer();
    if (!advanced) {
      await clock.advance(stepSeconds);
    }
  }
  await clock.flushMicrotasks(20);
  assert.ok(
    await done(),
    `${options.label ?? "Workflow"} failed to converge within ${maxSteps} virtual clock steps`,
  );
}

describe("Exhaustive fault-cut replay across every storage commit boundary", () => {
  it("1. Multi-primitive workflow (steps, ctx.all, child workflow, request, channel, sleep) converges identically at every commit boundary", async () => {
    const runScenario = async (cut?: CutSpec) => {
      const stepRuns = { a: 0, b: 0, child: 0 };

      const stepA = defineStep({
        name: "fc1-step-a",
        args: z.object({ n: z.number() }),
        result: z.number(),
        async execute({ args }) {
          stepRuns.a += 1;
          return args.n * 2;
        },
      });

      const stepB = defineStep({
        name: "fc1-step-b",
        args: z.object({ n: z.number() }),
        result: z.number(),
        async execute({ args }) {
          stepRuns.b += 1;
          return args.n + 10;
        },
      });

      const childStep = defineStep({
        name: "fc1-child-step",
        args: z.object({ v: z.number() }),
        result: z.number(),
        async execute({ args }) {
          stepRuns.child += 1;
          return args.v + 5;
        },
      });

      const childWf = defineWorkflow({
        name: "fc1-child",
        args: z.object({ v: z.number() }),
        metadata: z.undefined(),
        result: z.number(),
        steps: { childStep },
        async execute(ctx) {
          const res = await ctx.steps.childStep({ v: ctx.args.v });
          await ctx.sleep(2);
          return res;
        },
      });

      const approveReq = defineRequest({
        name: "fc1-approve",
        payload: z.object({ amount: z.number() }),
        response: z.object({ approved: z.boolean(), code: z.string() }),
      });

      const mainWf = defineWorkflow({
        name: "fc1-main",
        args: z.object({ id: z.string(), seed: z.number() }),
        metadata: z.undefined(),
        result: z.object({
          sum: z.number(),
          child: z.number(),
          code: z.string(),
          msg: z.string(),
          ts: z.number(),
          rand: z.number(),
        }),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ args }) => ({ id: args.id }),
          deriveIdempotencyKey: ({ id }) => `fc1:${id}`,
        },
        channels: { inbox: z.object({ text: z.string() }) },
        steps: { stepA, stepB },
        childWorkflows: { childWf },
        requests: { approveReq },
        rng: { main: true },
        evictAfterSeconds: 1,
        async execute(ctx) {
          const ts = ctx.timestamp;
          const rand = ctx.rng.main.next();
          const pair = await ctx.all("pair", {
            a: ctx.steps.stepA({ n: ctx.args.seed }),
            b: ctx.steps.stepB({ n: ctx.args.seed }),
          });
          assert.equal(pair.ok, true);
          const { a, b } = pair.result;
          const childRes = await ctx.childWorkflows.childWf(
            { v: a + b },
            { metadata: undefined },
          );
          assert.equal(childRes.ok, true);

          const reqRes = await ctx.requests.approveReq({ amount: childRes.result });

          await ctx.sleep(3);
          const msg = await ctx.channels.inbox.receive();

          return {
            sum: a + b,
            child: childRes.result,
            code: reqRes.code,
            msg: msg.text,
            ts,
            rand,
          };
        },
      });

      const clock = new VirtualClock(START_TIME);
      const baseDriver = createMemoryDriver({ clock });
      const fault = createFaultCutDriver(baseDriver, cut);
      const client = createWorkflowClient({ mainWf }, baseDriver);

      const wireEngine = (driver: MemoryStorageDriver) => {
        const engine = new WorkflowEngine({
          driver,
          workflows: { mainWf },
          logger: SILENT_LOGGER,
          gcIntervalSeconds: null,
        });
        engine.requests["fc1-approve"].registerHandler(async ({ payload }) => ({
          approved: true,
          code: `OK-${payload.amount}`,
        }));
        return engine;
      };

      const engineA = wireEngine(fault.driver);
      await engineA.start();

      const { handle } = await client.workflows.mainWf.start(
        { id: "run-1", seed: 7 },
        { metadata: undefined, seed: "fc1-seed" },
      );

      // Deliver channel message once workflow exists (stored durably in channel inbox).
      await handle.channels.inbox.send({ text: "hello-durable" });

      if (!cut) {
        await driveUntil(clock, async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "completed";
        });
        const finalRow = await handle.fetchRow();
        await engineA.shutdown();
        await baseDriver.close();
        return {
          boundaries: fault.boundaries,
          finalRow,
          stepRuns,
        };
      }

      // Drive until the target boundary trips on Engine A.
      await driveUntil(clock, () => fault.didCut(), { maxSteps: 200 });
      await engineA.shutdown().catch(() => undefined);

      // Reap Engine A's lost worker registration and boot fresh Engine B.
      await getStorageBackend(baseDriver).reapLostWorkers();
      const engineB = wireEngine(baseDriver);
      await engineB.start();

      await driveUntil(clock, async () => {
        const row = await handle.fetchRow({ fields: { status: true } });
        return row?.status === "completed";
      });

      const finalRow = await handle.fetchRow();
      const liveReqs = await client.requests["fc1-approve"].count((r) =>
        eq(r.status, "pending"),
      );
      await engineB.shutdown();
      await baseDriver.close();
      return {
        boundaries: fault.boundaries,
        finalRow,
        liveReqs,
        stepRuns,
      };
    };

    const baseline = await runScenario();
    assert.equal(baseline.finalRow?.status, "completed");
    assert.deepEqual(baseline.stepRuns, { a: 1, b: 1, child: 1 });
    assert.ok(
      baseline.boundaries.length >= 10,
      `Expected >= 10 storage boundaries, got ${baseline.boundaries.length}`,
    );

    let cutsExecuted = 0;
    for (const boundary of baseline.boundaries) {
      const phases: ("before" | "after")[] = boundary.isClaim
        ? ["after"]
        : ["before", "after"];
      for (const phase of phases) {
        const res = await runScenario({ index: boundary.index, phase });
        assert.equal(
          res.finalRow?.status,
          "completed",
          `Cut ${phase} #${boundary.index} (${boundary.method}) did not complete`,
        );
        assert.deepEqual(
          res.finalRow?.result,
          baseline.finalRow?.result,
          `Cut ${phase} #${boundary.index} (${boundary.method}) produced divergent result`,
        );
        assert.equal(res.liveReqs, 0);
        // Each step executes at least once and at most twice (only re-running if cut before its commit).
        for (const [k, count] of Object.entries(res.stepRuns)) {
          assert.ok(
            count >= 1 && count <= 2,
            `Step ${k} ran ${count} times on cut ${phase} #${boundary.index} (${boundary.method})`,
          );
        }
        cutsExecuted += 1;
      }
    }
    assert.ok(cutsExecuted >= 15, `Expected >= 15 fault cuts, ran ${cutsExecuted}`);
  });

  it("2. Saga failure & LIFO unwind (steps + child saga + request compensation) survives every boundary including mid-unwind", async () => {
    const runScenario = async (cut?: CutSpec) => {
      const undoCompleted: string[] = [];

      const step1 = defineStep({
        name: "fc2-step-1",
        args: z.undefined(),
        result: z.string(),
        async execute() {
          return "s1";
        },
        compensation: {
          result: z.void(),
          async undo() {
            undoCompleted.push("step1");
          },
        },
      });

      const childStep = defineStep({
        name: "fc2-child-step",
        args: z.undefined(),
        result: z.string(),
        async execute() {
          return "cs1";
        },
        compensation: {
          result: z.void(),
          async undo() {
            undoCompleted.push("childStep");
          },
        },
      });

      const step2 = defineStep({
        name: "fc2-step-2",
        args: z.undefined(),
        result: z.string(),
        async execute() {
          return "s2";
        },
        compensation: {
          result: z.void(),
          async undo() {
            undoCompleted.push("step2");
          },
        },
      });

      const reserveReq = defineRequest({
        name: "fc2-reserve",
        payload: z.object({ item: z.string() }),
        response: z.object({ holdId: z.string() }),
        compensation: {
          result: z.object({ released: z.boolean() }),
        },
      });

      const childWf = defineWorkflow({
        name: "fc2-child",
        args: z.undefined(),
        metadata: z.undefined(),
        result: z.string(),
        steps: { childStep },
        async execute(ctx) {
          return ctx.steps.childStep(undefined);
        },
      });

      const sagaWf = defineWorkflow({
        name: "fc2-saga",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.string(),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ args }) => ({ id: args.id }),
          deriveIdempotencyKey: ({ id }) => `fc2:${id}`,
        },
        errors: {
          declined: z.object({ reason: z.string() }),
        },
        steps: { step1, step2 },
        childWorkflows: { childWf },
        requests: { reserveReq },
        async execute(ctx) {
          await ctx.steps.step1(undefined);
          await ctx.requests.reserveReq({ item: "widget" });
          await ctx.childWorkflows.childWf(undefined, { metadata: undefined });
          await ctx.steps.step2(undefined);
          throw ctx.errors.declined("out of stock", { reason: "out_of_stock" });
        },
      });

      const clock = new VirtualClock(START_TIME);
      const baseDriver = createMemoryDriver({ clock });
      const fault = createFaultCutDriver(baseDriver, cut);
      const client = createWorkflowClient({ sagaWf }, baseDriver);

      const wireEngine = (driver: MemoryStorageDriver) => {
        const engine = new WorkflowEngine({
          driver,
          workflows: { sagaWf },
          logger: SILENT_LOGGER,
          gcIntervalSeconds: null,
        });
        engine.requests["fc2-reserve"].registerHandler(
          async ({ payload }) => ({ holdId: `hold-${payload.item}` }),
          {
            compensation: {
              retryPolicy: { intervalSeconds: 0.05, backoffRate: 1 },
              async handler() {
                undoCompleted.push("reqComp");
                return { released: true };
              },
            },
          },
        );
        return engine;
      };

      const engineA = wireEngine(fault.driver);
      await engineA.start();

      const { handle } = await client.workflows.sagaWf.start(
        { id: "saga-1" },
        { metadata: undefined },
      );

      if (!cut) {
        await driveUntil(clock, async () => {
          const row = await handle.fetchRow({ fields: { status: true } });
          return row?.status === "failed";
        });
        const finalRow = await handle.fetchRow();
        await engineA.shutdown();
        await baseDriver.close();
        return { boundaries: fault.boundaries, finalRow, undoCompleted };
      }

      await driveUntil(clock, () => fault.didCut(), { maxSteps: 200 });
      await engineA.shutdown().catch(() => undefined);

      await getStorageBackend(baseDriver).reapLostWorkers();
      const engineB = wireEngine(baseDriver);
      await engineB.start();

      await driveUntil(clock, async () => {
        const row = await handle.fetchRow({ fields: { status: true } });
        return row?.status === "failed";
      });

      const finalRow = await handle.fetchRow();
      const reqCompHandles = await client.compensations.requests["fc2-reserve"].find();
      const reqCompRows = await Promise.all(
        reqCompHandles.map((h) => h.fetchRow({ fields: { status: true } })),
      );
      await engineB.shutdown();
      await baseDriver.close();
      return {
        boundaries: fault.boundaries,
        finalRow,
        undoCompleted,
        reqCompStatuses: reqCompRows.map((r) => r?.status),
      };
    };

    const baseline = await runScenario();
    assert.equal(baseline.finalRow?.status, "failed");
    assert.deepEqual(baseline.undoCompleted, [
      "step2",
      "childStep",
      "reqComp",
      "step1",
    ]);

    let cutsExecuted = 0;
    for (const boundary of baseline.boundaries) {
      const phases: ("before" | "after")[] = boundary.isClaim
        ? ["after"]
        : ["before", "after"];
      for (const phase of phases) {
        const res = await runScenario({ index: boundary.index, phase });
        assert.equal(
          res.finalRow?.status,
          "failed",
          `Cut ${phase} #${boundary.index} (${boundary.method}) did not fail cleanly`,
        );
        assert.deepEqual(
          res.finalRow?.error,
          baseline.finalRow?.error,
          `Cut ${phase} #${boundary.index} (${boundary.method}) error mismatch`,
        );
        assert.deepEqual(res.reqCompStatuses, ["completed"]);

        // Collapse consecutive retries from a pre-commit crash (at-least-once before
        // commit); strict LIFO order must still be preserved with zero out-of-order undos.
        const dedupedOrder: string[] = [];
        for (const name of res.undoCompleted) {
          if (dedupedOrder[dedupedOrder.length - 1] !== name) {
            dedupedOrder.push(name);
          }
        }
        assert.deepEqual(
          dedupedOrder,
          ["step2", "childStep", "reqComp", "step1"],
          `Cut ${phase} #${boundary.index} (${boundary.method}) broke LIFO unwind order: ${JSON.stringify(res.undoCompleted)}`,
        );
        cutsExecuted += 1;
      }
    }
    assert.ok(cutsExecuted >= 20, `Expected >= 20 saga fault cuts, ran ${cutsExecuted}`);
  });

  it("3. Messaging pipeline (queue, single & batch topic consumers, schedule tick) converges at every boundary", async () => {
    const runScenario = async (cut?: CutSpec) => {
      const handledQueueIds = new Set<string>();
      const singleTopicSeqs = new Set<number>();
      const batchTopicSeqs = new Set<number>();
      const ticksCompleted = new Set<string>();

      const jobsQueue = defineQueue({
        name: "fc3-jobs",
        message: z.object({ jobId: z.string() }),
        defaultTtl: 60,
      });

      const eventsTopic = defineTopic({
        name: "fc3-events",
        record: z.object({ seq: z.number() }),
        metadata: z.undefined(),
        retention: 3600,
      });

      const tickWf = defineWorkflow({
        name: "fc3-tick-wf",
        args: z.object({ at: z.string() }),
        metadata: z.undefined(),
        result: z.string(),
        identity: {
          schema: z.object({ at: z.string() }),
          deriveIdentity: ({ args }) => ({ at: args.at }),
          deriveIdempotencyKey: ({ at }) => `fc3-tick:${at}`,
        },
        async execute(ctx) {
          ticksCompleted.add(ctx.args.at);
          return ctx.args.at;
        },
      });

      const hourlySched = defineSchedule({
        name: "fc3-sched",
        workflow: tickWf,
        params: z.object({ tag: z.string() }),
        metadata: z.undefined(),
        identity: {
          schema: z.object({ tag: z.string() }),
          deriveIdentity: ({ params }) => ({ tag: params.tag }),
          deriveIdempotencyKey: ({ tag }) => `fc3-sched:${tag}`,
        },
        expression: "0 * * * *",
        timezone: "UTC",
        start: ({ tick }) => ({
          args: { at: tick.scheduledAt.toISOString() },
          metadata: undefined,
        }),
      });

      const producerWf = defineWorkflow({
        name: "fc3-producer",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.void(),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ args }) => ({ id: args.id }),
          deriveIdempotencyKey: ({ id }) => `fc3-prod:${id}`,
        },
        queues: { jobsQueue },
        topics: { eventsTopic },
        schedules: { hourlySched },
        async execute(ctx) {
          ctx.queues.jobsQueue.enqueue({ jobId: "j1" });
          ctx.queues.jobsQueue.enqueue({ jobId: "j2" });
          ctx.topics.eventsTopic.publish({ seq: 1 }, { metadata: undefined });
          ctx.topics.eventsTopic.publish({ seq: 2 }, { metadata: undefined });
          ctx.topics.eventsTopic.publish({ seq: 3 }, { metadata: undefined });
          ctx.schedules.hourlySched.create({ tag: "t1" }, { metadata: undefined });
        },
      });

      const clock = new VirtualClock(START_TIME);
      const baseDriver = createMemoryDriver({ clock });
      const fault = createFaultCutDriver(baseDriver, cut);
      const client = createWorkflowClient({ producerWf, tickWf }, baseDriver, {
        schedules: { hourlySched },
        topics: { eventsTopic },
      });

      const wireEngine = (driver: MemoryStorageDriver) => {
        const engine = new WorkflowEngine({
          driver,
          workflows: { producerWf, tickWf },
          schedules: { hourlySched },
          topics: { eventsTopic },
          logger: SILENT_LOGGER,
          gcIntervalSeconds: null,
        });
        engine.queues["fc3-jobs"].registerHandler(async ({ message }) => {
          handledQueueIds.add(message.jobId);
        });
        engine.topics["fc3-events"].registerConsumer(
          "single-c",
          async ({ record }) => {
            singleTopicSeqs.add(record.seq);
          },
        );
        engine.topics["fc3-events"].registerBatchConsumer(
          "batch-c",
          async ({ records }) => {
            for (const item of records) {
              batchTopicSeqs.add(item.record.seq);
            }
          },
          { batch: { maxRecords: 2, intervalSeconds: 1 } },
        );
        return engine;
      };

      const engineA = wireEngine(fault.driver);
      await engineA.start();

      const { handle } = await client.workflows.producerWf.start(
        { id: "p1" },
        { metadata: undefined },
      );

      const isConverged = async () => {
        const row = await handle.fetchRow({ fields: { status: true } });
        if (row?.status !== "completed") return false;
        if (handledQueueIds.size < 2) return false;
        if (singleTopicSeqs.size < 3 || batchTopicSeqs.size < 3) return false;
        if (ticksCompleted.size < 1) return false;
        const tickCount = await client.workflows.tickWf.count((w) =>
          eq(w.status, "completed"),
        );
        return tickCount >= 1;
      };

      if (!cut) {
        await driveUntil(clock, isConverged, { maxSteps: 300, stepSeconds: 600 });
        await engineA.shutdown();
        await baseDriver.close();
        return {
          boundaries: fault.boundaries,
          handledQueueIds: [...handledQueueIds].sort(),
          singleTopicSeqs: [...singleTopicSeqs].sort((a, b) => a - b),
          batchTopicSeqs: [...batchTopicSeqs].sort((a, b) => a - b),
          ticksCount: ticksCompleted.size,
        };
      }

      await driveUntil(clock, () => fault.didCut(), {
        maxSteps: 300,
        stepSeconds: 600,
        label: `Scenario 3 waiting for cut ${cut.phase} #${cut.index}`,
      });
      await engineA.shutdown().catch(() => undefined);

      await getStorageBackend(baseDriver).reapLostWorkers();
      const engineB = wireEngine(baseDriver);
      await engineB.start();

      await driveUntil(clock, isConverged, {
        maxSteps: 300,
        stepSeconds: 600,
        label: `Scenario 3 converging after cut ${cut.phase} #${cut.index}`,
      });

      const deadLetters = await client.queues["fc3-jobs"].deadLetters.count();
      await engineB.shutdown();
      await baseDriver.close();
      return {
        boundaries: fault.boundaries,
        handledQueueIds: [...handledQueueIds].sort(),
        singleTopicSeqs: [...singleTopicSeqs].sort((a, b) => a - b),
        batchTopicSeqs: [...batchTopicSeqs].sort((a, b) => a - b),
        ticksCount: ticksCompleted.size,
        deadLetters,
      };
    };

    const baseline = await runScenario();
    assert.deepEqual(baseline.handledQueueIds, ["j1", "j2"]);
    assert.deepEqual(baseline.singleTopicSeqs, [1, 2, 3]);
    assert.deepEqual(baseline.batchTopicSeqs, [1, 2, 3]);
    assert.ok(baseline.ticksCount >= 1);

    let cutsExecuted = 0;
    for (const boundary of baseline.boundaries) {
      const phases: ("before" | "after")[] = boundary.isClaim
        ? ["after"]
        : ["before", "after"];
      for (const phase of phases) {
        const res = await runScenario({ index: boundary.index, phase });
        assert.deepEqual(
          res.handledQueueIds,
          ["j1", "j2"],
          `Cut ${phase} #${boundary.index} (${boundary.method}) lost queue messages`,
        );
        assert.deepEqual(
          res.singleTopicSeqs,
          [1, 2, 3],
          `Cut ${phase} #${boundary.index} (${boundary.method}) lost single-topic records`,
        );
        assert.deepEqual(
          res.batchTopicSeqs,
          [1, 2, 3],
          `Cut ${phase} #${boundary.index} (${boundary.method}) lost batch-topic records`,
        );
        assert.ok(
          res.ticksCount >= 1,
          `Cut ${phase} #${boundary.index} (${boundary.method}) lost schedule tick`,
        );
        assert.equal(res.deadLetters, 0);
        cutsExecuted += 1;
      }
    }
    assert.ok(cutsExecuted >= 20, `Expected >= 20 messaging cuts, ran ${cutsExecuted}`);
  });
});
