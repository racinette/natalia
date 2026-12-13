import assert from "node:assert/strict";
import { z } from "zod";
import { defineStep, defineWorkflow } from "../../src";
import { eventually, scenarios, type ConformanceTarget } from "./harness";
import {
  SETTLE_TIMEOUT_MS,
  aborted,
  engineOn,
  gate,
  identityById,
  running,
  within,
} from "./workflows-support";

const idArgs = z.object({ id: z.string() });

// Workflows below sleep for SLEEP_SECONDS and are evicted after
// EVICT_AFTER_SECONDS, so every one of them resumes by replay.
const EVICT_AFTER_SECONDS = 0.01;
const SLEEP_SECONDS = 0.15;

// An engine that stops mid-run keeps its lease on the workflow, and the next
// engine can claim the workflow only once that lease has run out. Engines
// that are stopped mid-run get a lease short enough to wait for.
const SHORT_LEASE = { leaseSeconds: 0.5 };

const SHUTDOWN_KEEPS_LEASE =
  "engine.shutdown() aborts active runs without releasing their lease, so the run is stuck until leaseSeconds elapse";

export function workflowReplayScenarios(target: ConformanceTarget): void {
  scenarios(target, "Workflow replay", (scenario) => {
    scenario("a workflow evicted while sleeping resumes by replay without re-running its steps", async (driver) => {
      let bodyRuns = 0;
      const stepRuns: string[] = [];
      const visit = defineStep({
        name: "conf-workflows-evict-visit",
        args: z.object({ label: z.string() }),
        result: z.object({ visitNumber: z.number() }),
        async execute(ctx) {
          stepRuns.push(ctx.args.label);
          return { visitNumber: stepRuns.length };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-evict",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ before: z.number(), after: z.number() }),
        identity: identityById("conf-workflows-evict"),
        steps: { visit },
        evictAfterSeconds: EVICT_AFTER_SECONDS,
        async execute(ctx) {
          bodyRuns += 1;
          const before = await ctx.steps.visit({ label: "before" });
          await ctx.sleep(SLEEP_SECONDS);
          const after = await ctx.steps.visit({ label: "after" });
          return { before: before.visitNumber, after: after.visitNumber };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { before: 1, after: 2 } },
        );
        assert.deepEqual(stepRuns, ["before", "after"]);
        assert.ok(bodyRuns >= 2, `body ran ${bodyRuns} time(s)`);
      });
    });

    scenario("the engine-wide defaultEvictAfterSeconds evicts workflows that set no threshold", async (driver) => {
      let bodyRuns = 0;
      const wf = defineWorkflow({
        name: "conf-workflows-evict-default",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-evict-default"),
        async execute(ctx) {
          bodyRuns += 1;
          await ctx.sleep(SLEEP_SECONDS);
        },
      });
      const engine = engineOn(
        driver,
        { wf },
        { defaultEvictAfterSeconds: EVICT_AFTER_SECONDS },
      );
      await running(engine, async () => {
        const result = await within(
          engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.equal(result.status, "completed");
        assert.ok(bodyRuns >= 2, `body ran ${bodyRuns} time(s)`);
      });
    });

    scenario("evictAfterSeconds: null keeps a workflow resident despite the engine default", async (driver) => {
      let bodyRuns = 0;
      const wf = defineWorkflow({
        name: "conf-workflows-evict-disabled",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-evict-disabled"),
        evictAfterSeconds: null,
        async execute(ctx) {
          bodyRuns += 1;
          await ctx.sleep(SLEEP_SECONDS);
        },
      });
      const engine = engineOn(
        driver,
        { wf },
        { defaultEvictAfterSeconds: EVICT_AFTER_SECONDS },
      );
      await running(engine, async () => {
        const result = await within(
          engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.equal(result.status, "completed");
        assert.equal(bodyRuns, 1);
      });
    });

    scenario("ctx.timestamp read before a suspension has the same value on replay", async (driver) => {
      const recorded: number[] = [];
      const record = defineStep({
        name: "conf-workflows-replay-clock-record",
        args: z.object({ timestamp: z.number() }),
        result: z.void(),
        async execute(ctx) {
          recorded.push(ctx.args.timestamp);
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-replay-clock",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ first: z.number(), afterSleep: z.number() }),
        identity: identityById("conf-workflows-replay-clock"),
        steps: { record },
        evictAfterSeconds: EVICT_AFTER_SECONDS,
        async execute(ctx) {
          const first = ctx.timestamp;
          await ctx.steps.record({ timestamp: first });
          await ctx.sleep(SLEEP_SECONDS);
          return { first, afterSleep: ctx.timestamp };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        const result = await within(
          engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.ok(result.ok, JSON.stringify(result));
        assert.deepEqual(recorded, [result.data.first]);
        assert.ok(
          result.data.afterSleep - result.data.first >= SLEEP_SECONDS * 1000,
        );
      });
    });

    scenario("random draws made before a suspension have the same values on replay", async (driver) => {
      const recorded: { uuid: string; draw: number }[] = [];
      const record = defineStep({
        name: "conf-workflows-replay-rng-record",
        args: z.object({ uuid: z.string(), draw: z.number() }),
        result: z.void(),
        async execute(ctx) {
          recorded.push(ctx.args);
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-replay-rng",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ uuid: z.string(), draw: z.number() }),
        identity: identityById("conf-workflows-replay-rng"),
        steps: { record },
        rng: { correlation: true, bucket: (name: string) => `bucket:${name}` },
        evictAfterSeconds: EVICT_AFTER_SECONDS,
        async execute(ctx) {
          const uuid = ctx.rng.correlation.uuidv4();
          const draw = ctx.rng.bucket("alpha").int(1, 1_000_000);
          await ctx.steps.record({ uuid, draw });
          await ctx.sleep(SLEEP_SECONDS);
          return { uuid, draw };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        const result = await within(
          engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.ok(result.ok, JSON.stringify(result));
        assert.deepEqual(recorded, [result.data]);
      });
    });

    scenario("two runs started with the same seed make the same random draws", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-workflows-seed",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({
          uuid: z.string(),
          draws: z.array(z.number()),
          order: z.array(z.string()),
        }),
        identity: identityById("conf-workflows-seed"),
        rng: { correlation: true, bucket: (name: string) => `bucket:${name}` },
        async execute(ctx) {
          return {
            uuid: ctx.rng.correlation.uuidv4(),
            draws: [
              ctx.rng.bucket("alpha").int(1, 1_000_000),
              ctx.rng.bucket("beta").int(1, 1_000_000),
              ctx.rng.bucket("alpha").int(1, 1_000_000),
            ],
            order: ctx.rng.correlation.shuffle(["a", "b", "c", "d", "e", "f"]),
          };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        const run = (id: string, seed: string) =>
          within(
            engine.workflows.wf.execute({ id }, { metadata: undefined, seed }),
          );
        const first = await run("one", "seed-A");
        const second = await run("two", "seed-A");
        const other = await run("three", "seed-B");
        assert.ok(first.ok && second.ok && other.ok);
        assert.deepEqual(second.data, first.data);
        assert.notEqual(other.data.uuid, first.data.uuid);
      });
    });

    scenario("drawing from one keyed random stream does not shift another key's draws", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-workflows-rng-isolation",
        args: z.object({ id: z.string(), extraAlphaDraws: z.number() }),
        metadata: z.undefined(),
        result: z.object({ beta: z.number() }),
        identity: identityById("conf-workflows-rng-isolation"),
        rng: { bucket: (name: string) => `bucket:${name}` },
        async execute(ctx) {
          for (let i = 0; i < ctx.args.extraAlphaDraws; i++) {
            ctx.rng.bucket("alpha").next();
          }
          return { beta: ctx.rng.bucket("beta").int(1, 1_000_000) };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        const run = (id: string, extraAlphaDraws: number) =>
          within(
            engine.workflows.wf.execute(
              { id, extraAlphaDraws },
              { metadata: undefined, seed: "shared-seed" },
            ),
          );
        const plain = await run("plain", 0);
        const busy = await run("busy", 5);
        assert.ok(plain.ok && busy.ok);
        assert.equal(busy.data.beta, plain.data.beta);
      });
    });

    scenario("ctx.logger lines written before a suspension are not repeated on replay", async (driver) => {
      const lines: string[] = [];
      const logger = {
        debug: () => {},
        info: (message: string) => {
          if (message.startsWith("conf-workflows-log:")) lines.push(message);
        },
        warn: () => {},
        error: () => {},
      };
      const wf = defineWorkflow({
        name: "conf-workflows-replay-logger",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: identityById("conf-workflows-replay-logger"),
        evictAfterSeconds: EVICT_AFTER_SECONDS,
        async execute(ctx) {
          ctx.logger.info("conf-workflows-log:before-sleep");
          await ctx.sleep(SLEEP_SECONDS);
          ctx.logger.info("conf-workflows-log:after-sleep");
        },
      });
      await running(engineOn(driver, { wf }, { logger }), async (engine) => {
        await within(
          engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
        );
        assert.deepEqual(lines, [
          "conf-workflows-log:before-sleep",
          "conf-workflows-log:after-sleep",
        ]);
      });
    });

    scenario("a workflow left sleeping by a stopped engine is finished by the next engine without re-running its steps", async (driver) => {
      const stepRuns: string[] = [];
      const visit = defineStep({
        name: "conf-workflows-restart-visit",
        args: z.object({ label: z.string() }),
        result: z.void(),
        async execute(ctx) {
          stepRuns.push(ctx.args.label);
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-restart",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ done: z.boolean() }),
        identity: identityById("conf-workflows-restart"),
        steps: { visit },
        async execute(ctx) {
          await ctx.steps.visit({ label: "before" });
          await ctx.sleep(0.3);
          await ctx.steps.visit({ label: "after" });
          return { done: true };
        },
      });

      await running(engineOn(driver, { wf }, SHORT_LEASE), async (engine) => {
        await engine.workflows.wf.start({ id: "x" }, { metadata: undefined });
        await eventually(() => (stepRuns.length === 1 ? true : undefined));
      });
      assert.deepEqual(stepRuns, ["before"]);

      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await engine.workflows.wf
            .get({ id: "x" })
            .wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { done: true } },
        );
        assert.deepEqual(stepRuns, ["before", "after"]);
      });
    });

    scenario(
      "a workflow in flight at a graceful shutdown is resumed by the next engine without waiting out the lease",
      async (driver) => {
        const stepRan = gate();
        const visit = defineStep({
          name: "conf-workflows-graceful-shutdown-visit",
          args: z.undefined(),
          result: z.void(),
          async execute() {
            stepRan.open();
          },
        });
        const wf = defineWorkflow({
          name: "conf-workflows-graceful-shutdown",
          args: idArgs,
          metadata: z.undefined(),
          result: z.object({ done: z.boolean() }),
          identity: identityById("conf-workflows-graceful-shutdown"),
          steps: { visit },
          async execute(ctx) {
            await ctx.steps.visit(undefined);
            await ctx.sleep(0.2);
            return { done: true };
          },
        });

        // Both engines keep the default 30s lease.
        await running(engineOn(driver, { wf }), async (engine) => {
          await engine.workflows.wf.start({ id: "x" }, { metadata: undefined });
          await within(stepRan.opened);
        });

        await running(engineOn(driver, { wf }), async (engine) => {
          assert.deepEqual(
            await engine.workflows.wf
              .get({ id: "x" })
              .wait({ signal: AbortSignal.timeout(1500) }),
            { ok: true, status: "completed", data: { done: true } },
          );
        });
      },
      {
        knownFailures: {
          memory: SHUTDOWN_KEEPS_LEASE,
          pglite: SHUTDOWN_KEEPS_LEASE,
          postgres: SHUTDOWN_KEEPS_LEASE,
        },
      },
    );

    scenario("a step interrupted by an engine shutdown is attempted again by the next engine", async (driver) => {
      const firstAttemptStarted = gate();
      let attempts = 0;
      const interrupted = defineStep({
        name: "conf-workflows-restart-step-interrupted",
        args: z.undefined(),
        result: z.object({ attempt: z.number() }),
        retryPolicy: { intervalSeconds: 0.02, backoffRate: 1 },
        async execute(ctx) {
          attempts += 1;
          if (attempts === 1) {
            firstAttemptStarted.open();
            await aborted(ctx.signal);
            throw new Error("worker stopped");
          }
          return { attempt: attempts };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-restart-step",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ attempt: z.number() }),
        identity: identityById("conf-workflows-restart-step"),
        steps: { interrupted },
        async execute(ctx) {
          return ctx.steps.interrupted(undefined);
        },
      });

      await running(engineOn(driver, { wf }, SHORT_LEASE), async (engine) => {
        await engine.workflows.wf.start({ id: "x" }, { metadata: undefined });
        await within(firstAttemptStarted.opened);
      });

      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await engine.workflows.wf
            .get({ id: "x" })
            .wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { attempt: 2 } },
        );
      });
    });

    scenario("a workflow started while no engine is running is picked up when one starts", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-workflows-start-before-engine",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ done: z.boolean() }),
        identity: identityById("conf-workflows-start-before-engine"),
        async execute() {
          return { done: true };
        },
      });

      // The first engine only provisions storage and enqueues the run: it is
      // shut down before the run becomes eligible.
      await running(engineOn(driver, { wf }), async (engine) => {
        await engine.workflows.wf.start(
          { id: "x" },
          { metadata: undefined, delay: 0.2 },
        );
      });

      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await engine.workflows.wf
            .get({ id: "x" })
            .wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { done: true } },
        );
      });
    });

    scenario("two engines on one driver run each workflow's steps exactly once", async (driver) => {
      const runsById = new Map<string, number>();
      const work = defineStep({
        name: "conf-workflows-two-engines-work",
        args: idArgs,
        result: z.object({ id: z.string() }),
        async execute(ctx) {
          runsById.set(ctx.args.id, (runsById.get(ctx.args.id) ?? 0) + 1);
          // Hold the step open briefly so the other engine has a chance to
          // claim the same workflow if claiming is not exclusive.
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { id: ctx.args.id };
        },
      });
      const wf = defineWorkflow({
        name: "conf-workflows-two-engines",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ id: z.string() }),
        identity: identityById("conf-workflows-two-engines"),
        steps: { work },
        async execute(ctx) {
          const first = await ctx.steps.work({ id: `${ctx.args.id}/1` });
          await ctx.steps.work({ id: `${ctx.args.id}/2` });
          return { id: first.id };
        },
      });
      const ids = Array.from({ length: 12 }, (_, i) => `wf-${i}`);

      const left = engineOn(driver, { wf });
      const right = engineOn(driver, { wf });
      await left.start();
      await right.start();
      try {
        const started = await Promise.all(
          ids.map((id, i) =>
            (i % 2 === 0 ? left : right).workflows.wf.start(
              { id },
              { metadata: undefined },
            ),
          ),
        );
        const signal = AbortSignal.timeout(SETTLE_TIMEOUT_MS);
        const results = await Promise.all(
          started.map(({ handle }) => handle.wait({ signal })),
        );
        assert.deepEqual(
          results,
          ids.map((id) => ({
            ok: true,
            status: "completed",
            data: { id: `${id}/1` },
          })),
        );
        assert.deepEqual(
          [...runsById.entries()].sort(),
          ids
            .flatMap((id) => [`${id}/1`, `${id}/2`])
            .map((id) => [id, 1])
            .sort(),
        );
      } finally {
        await left.shutdown();
        await right.shutdown();
      }
    });

    scenario("a run started on one engine can be awaited from another engine on the same driver", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-workflows-cross-engine-wait",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ done: z.boolean() }),
        identity: identityById("conf-workflows-cross-engine-wait"),
        async execute(ctx) {
          await ctx.sleep(0.05);
          return { done: true };
        },
      });
      const left = engineOn(driver, { wf });
      const right = engineOn(driver, { wf });
      await left.start();
      await right.start();
      try {
        await left.workflows.wf.start({ id: "x" }, { metadata: undefined });
        assert.deepEqual(
          await right.workflows.wf
            .get({ id: "x" })
            .wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { done: true } },
        );
      } finally {
        await left.shutdown();
        await right.shutdown();
      }
    });

    scenario("a new run takes the patched branch when the patch is enabled", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-workflows-patch-on",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ branch: z.string() }),
        identity: identityById("conf-workflows-patch-on"),
        patches: { newBranch: true },
        async execute(ctx) {
          return { branch: ctx.patches.newBranch ? "new" : "legacy" };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { branch: "new" } },
        );
      });
    });

    scenario("a new run takes the legacy branch when the patch is declared false", async (driver) => {
      const wf = defineWorkflow({
        name: "conf-workflows-patch-off",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ branch: z.string() }),
        identity: identityById("conf-workflows-patch-off"),
        patches: { newBranch: false },
        async execute(ctx) {
          return { branch: ctx.patches.newBranch ? "new" : "legacy" };
        },
      });
      await running(engineOn(driver, { wf }), async (engine) => {
        assert.deepEqual(
          await within(
            engine.workflows.wf.execute({ id: "x" }, { metadata: undefined }),
          ),
          { ok: true, status: "completed", data: { branch: "legacy" } },
        );
      });
    });

    scenario("a recorded patch decision is reused on replay after the definition flips it", async (driver) => {
      const stepRuns: string[] = [];
      const visit = defineStep({
        name: "conf-workflows-patch-recorded-visit",
        args: z.object({ branch: z.string() }),
        result: z.void(),
        async execute(ctx) {
          stepRuns.push(ctx.args.branch);
        },
      });
      const version = (enabled: boolean) =>
        defineWorkflow({
          name: "conf-workflows-patch-recorded",
          args: idArgs,
          metadata: z.undefined(),
          result: z.object({ branch: z.string() }),
          identity: identityById("conf-workflows-patch-recorded"),
          patches: { newBranch: enabled },
          steps: { visit },
          async execute(ctx) {
            const branch = ctx.patches.newBranch ? "new" : "legacy";
            await ctx.steps.visit({ branch });
            await ctx.sleep(0.3);
            return { branch };
          },
        });

      await running(engineOn(driver, { wf: version(true) }, SHORT_LEASE), async (engine) => {
        await engine.workflows.wf.start({ id: "x" }, { metadata: undefined });
        await eventually(() => (stepRuns.length === 1 ? true : undefined));
      });

      await running(engineOn(driver, { wf: version(false) }), async (engine) => {
        assert.deepEqual(
          await engine.workflows.wf
            .get({ id: "x" })
            .wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { branch: "new" } },
        );
        assert.deepEqual(stepRuns, ["new"]);
      });
    });

    scenario("a run that passed a point before a patch existed takes the legacy branch on replay", async (driver) => {
      const stepRuns: string[] = [];
      const visit = defineStep({
        name: "conf-workflows-patch-late-visit",
        args: z.object({ branch: z.string() }),
        result: z.void(),
        async execute(ctx) {
          stepRuns.push(ctx.args.branch);
        },
      });
      const version = (patched: boolean) =>
        defineWorkflow({
          name: "conf-workflows-patch-late",
          args: idArgs,
          metadata: z.undefined(),
          result: z.object({ branch: z.string() }),
          identity: identityById("conf-workflows-patch-late"),
          patches: patched ? { newBranch: true } : {},
          steps: { visit },
          async execute(ctx) {
            const patches: { readonly newBranch?: boolean } = ctx.patches;
            const branch = patches.newBranch ? "new" : "legacy";
            await ctx.steps.visit({ branch });
            await ctx.sleep(0.3);
            return { branch };
          },
        });

      await running(engineOn(driver, { wf: version(false) }, SHORT_LEASE), async (engine) => {
        await engine.workflows.wf.start({ id: "x" }, { metadata: undefined });
        await eventually(() => (stepRuns.length === 1 ? true : undefined));
      });

      await running(engineOn(driver, { wf: version(true) }), async (engine) => {
        assert.deepEqual(
          await engine.workflows.wf
            .get({ id: "x" })
            .wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { branch: "legacy" } },
        );
        assert.deepEqual(stepRuns, ["legacy"]);
      });
    });

    scenario("a recorded marker for a patch that was later removed is ignored on replay", async (driver) => {
      const stepRuns: string[] = [];
      const visit = defineStep({
        name: "conf-workflows-patch-retired-visit",
        args: z.undefined(),
        result: z.void(),
        async execute() {
          stepRuns.push("visit");
        },
      });
      const version = (retired: boolean) =>
        defineWorkflow({
          name: "conf-workflows-patch-retired",
          args: idArgs,
          metadata: z.undefined(),
          result: z.object({ done: z.boolean() }),
          identity: identityById("conf-workflows-patch-retired"),
          patches: retired ? {} : { newBranch: true },
          steps: { visit },
          async execute(ctx) {
            if (!retired) {
              const patches: { readonly newBranch?: boolean } = ctx.patches;
              if (!patches.newBranch) return { done: false };
            }
            await ctx.steps.visit(undefined);
            await ctx.sleep(0.3);
            return { done: true };
          },
        });

      await running(engineOn(driver, { wf: version(false) }, SHORT_LEASE), async (engine) => {
        await engine.workflows.wf.start({ id: "x" }, { metadata: undefined });
        await eventually(() => (stepRuns.length === 1 ? true : undefined));
      });

      await running(engineOn(driver, { wf: version(true) }), async (engine) => {
        assert.deepEqual(
          await engine.workflows.wf
            .get({ id: "x" })
            .wait({ signal: AbortSignal.timeout(SETTLE_TIMEOUT_MS) }),
          { ok: true, status: "completed", data: { done: true } },
        );
        assert.deepEqual(stepRuns, ["visit"]);
      });
    });
  });
}
